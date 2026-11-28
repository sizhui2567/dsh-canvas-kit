/**
 * service.mjs — 生图画布的核心服务（CONTRACT §4）。
 *
 *   const svc = createImgCanvas({ dataDir, config, gen })
 *   svc.handle(req, res)   // node:http 风格入口，挂在 /imgcanvas/api 前缀下
 *   svc.api.xxx()          // Host 插件（index.js）直接调，不走 HTTP
 *
 * 设计要点：
 *  - 生图不在这里实现：只调注入的 `gen`（server/gen/index.mjs 的产物）。
 *    gen 没注入时 `/gen` 回 `{ok:false, error:'generation channel not wired'}`，
 *    其余功能（画布 / 角色卡 / 技能 / 库 / 提示词）全部照常可用。
 *  - 沉淀也不在这里实现：动态 import `../tools/distill.mjs`，模块不在就回错误对象，不抛。
 *  - 首次启动：<dataDir> 的 cards 与 skills 都空时，从插件根的 seed/ 拷一份种子数据（只做一次）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createCards } from './cards.mjs'
import { createClipboard } from './clipboard.mjs'
import { createRouter } from './http.mjs'
import { createLibs } from './libs.mjs'
import { createPrompts } from './prompts.mjs'
import { createSkills } from './skills.mjs'
import { createStore, listJsonFiles, nowMs, numOr, strOr, stripBom, writeJsonAtomic } from './store.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')

const DEFAULT_VERSION = '0.1.0'

/** 没有生图通道时 channels 的形状（契约 §3 health + Lead 约定的 wired 标记）。 */
function coldChannels(hasYunfeiKey) {
  return {
    jimeng: { reachable: false, freeGate: false, balance: null, detail: '生图通道未装载' },
    yunfei: { configured: Boolean(hasYunfeiKey), ok: false },
    wired: false,
  }
}

/** gen.health() 的返回形状宽容处理：直接给 channels / 给 {channels} / 给 {jimeng,yunfei} 都认。 */
function normalizeChannels(raw, hasYunfeiKey) {
  if (!raw || typeof raw !== 'object') return coldChannels(hasYunfeiKey)
  const src = raw.channels && typeof raw.channels === 'object' ? raw.channels : raw
  const base = coldChannels(hasYunfeiKey)
  const jimeng = src.jimeng && typeof src.jimeng === 'object' ? src.jimeng : {}
  const yunfei = src.yunfei && typeof src.yunfei === 'object' ? src.yunfei : {}
  return {
    jimeng: {
      reachable: Boolean(jimeng.reachable),
      freeGate: Boolean(jimeng.freeGate),
      balance: jimeng.balance ?? null,
      detail: strOr(jimeng.detail, ''),
    },
    yunfei: {
      configured: Boolean(yunfei.configured ?? hasYunfeiKey),
      ok: Boolean(yunfei.ok),
      ...(yunfei.detail ? { detail: strOr(yunfei.detail) } : {}),
    },
    wired: true,
  }
}

/**
 * job 上「有就透传、没有就不带」的字段（契约 §3 /job 的扩展信息）。
 *
 * 原则：**别造值**。通道给了什么就带什么，没给就整个键都不出现——
 * 前端才能区分「这个通道没上报」和「上报了空值」。联调 / 排查时这些字段是刚需：
 * 是哪个画布哪个节点、走的什么模型、有没有降级、什么比例几张。
 */
const JOB_PASSTHROUGH = {
  jobId: 'string',
  nodeId: 'string',
  projectId: 'string',
  requestedChannel: 'string',
  fallbackFrom: 'string',
  model: 'string',
  modelUsed: 'string',
  modelRequested: 'string',
  ratio: 'string',
  size: 'any', // 可能是 "1024x1365" 也可能是 {width,height}，原样带
  count: 'number',
  output_format: 'string',
  frame_count: 'number',
  frame_duration_ms: 'number',
  refs: 'array',
  cancelled: 'boolean',
  createdAt: 'number',
  startedAt: 'number',
  finishedAt: 'number',
}

/** 任务返回形状归一：契约 §3 /job 要求 status/progress/channel/outputs，缺字段补齐；其余有就带上。 */
function normalizeJob(raw) {
  const job = raw && typeof raw === 'object' ? raw : {}
  const status = ['queued', 'running', 'done', 'error'].includes(strOr(job.status, '')) ? strOr(job.status) : 'unknown'
  const outputs = Array.isArray(job.outputs)
    ? job.outputs
        .filter((o) => o && (o.url || o.path))
        .map((o) => {
          const item = {
            url: strOr(o.url, ''),
            width: numOr(o.width, 0),
            height: numOr(o.height, 0),
            path: strOr(o.path, ''),
          }
          const bytes = Number(o.bytes)
          if (Number.isFinite(bytes) && bytes >= 0) item.bytes = bytes // 文件大小，前端要显示、联调要断言
          if (typeof o.mediaType === 'string') item.mediaType = o.mediaType
          if (Number.isInteger(o.frameCount)) item.frameCount = o.frameCount
          if (Array.isArray(o.frameDurationsMs)) item.frameDurationsMs = o.frameDurationsMs.slice()
          return item
        })
    : []
  const out = { status, progress: numOr(job.progress, status === 'done' ? 100 : 0), channel: strOr(job.channel, ''), outputs }

  for (const [key, kind] of Object.entries(JOB_PASSTHROUGH)) {
    const value = job[key]
    if (value == null) continue
    if (kind === 'string') {
      const text = strOr(value, '').trim()
      if (text) out[key] = text
    } else if (kind === 'number') {
      const num = Number(value)
      if (Number.isFinite(num)) out[key] = num
    } else if (kind === 'boolean') {
      if (typeof value === 'boolean') out[key] = value
    } else if (kind === 'array') {
      if (Array.isArray(value)) out[key] = value.slice()
    } else {
      out[key] = value
    }
  }

  // 降级链路只回摘要（channel / ok / code），不把 message、stack 整段塞进响应
  if (Array.isArray(job.attempts)) {
    out.attempts = job.attempts
      .filter((attempt) => attempt && typeof attempt === 'object')
      .map((attempt) => {
        const summary = {}
        const channel = strOr(attempt.channel, '').trim()
        if (channel) summary.channel = channel
        if (typeof attempt.ok === 'boolean') summary.ok = attempt.ok
        const code = strOr(attempt.code, '').trim()
        if (code) summary.code = code
        return summary
      })
  }

  if (job.error != null) {
    // 通道可能把 error 给成对象（{code,message}），别让前端看到 [object Object]
    if (typeof job.error === 'string') out.error = job.error
    else {
      const message = strOr(job.error?.message, '')
      if (message) out.error = message
      else {
        try {
          out.error = JSON.stringify(job.error)
        } catch {
          out.error = String(job.error)
        }
      }
    }
  }
  return out
}

/**
 * @param {{dataDir?:string, config?:object, gen?:object, log?:Function}} options
 */
export function createImgCanvas(options = {}) {
  const config = options.config && typeof options.config === 'object' ? options.config : {}
  const gen = options.gen && typeof options.gen === 'object' ? options.gen : null
  const version = strOr(config.version, DEFAULT_VERSION)
  const dataDir = path.resolve(strOr(options.dataDir, '') || path.join(process.cwd(), 'data'))
  /** 日志：Host 传 ctx.logger.info 进来就用，没传就是空操作（不污染 stdout）。 */
  const log = typeof options.log === 'function' ? options.log : () => {}

  const store = createStore({ dataDir })
  /** 系统剪贴板兜底：浏览器写不进时，由 Node 进程写真位图（见 server/clipboard.mjs）。 */
  const clipboard = createClipboard({ assetsRoot: path.join(dataDir, 'assets') })

  /** 首次启动：把插件 config 里的路径类设置落进 settings.json（之后一律以 settings 为准）。 */
  function seedSettingsFromConfig() {
    if (fs.existsSync(path.join(dataDir, 'settings.json'))) return
    const patch = {}
    for (const key of ['channel', 'ratio', 'libRoots', 'promptLib', 'assetRoot', 'aigcWorkspace', 'loopDir']) {
      if (config[key] != null) patch[key] = config[key]
    }
    for (const key of ['yunfeiKey', 'yunfeiBaseUrl', 'yunfeiModel', 'jimengGenUrl', 'cdpPort']) {
      if (config[key] != null) patch[key] = config[key]
    }
    if (Object.keys(patch).length) store.saveSettings(patch)
  }

  seedSettingsFromConfig()

  const cards = createCards({ dataDir })
  const skills = createSkills({ dataDir })
  const libs = createLibs({ dataDir, getSettings: store.settings })
  const prompts = createPrompts({ dataDir, getSettings: store.settings, libs, cards, store })

  /* ------------------------------------------------------------ 首次种子 */

  function seedOnce() {
    if (config.seedDir === false) return // 明确不种子
    const marker = path.join(dataDir, '.seeded')
    if (fs.existsSync(marker)) return
    const cardsEmpty = listJsonFiles(store.dirs.cards).length === 0
    const skillsEmpty = listJsonFiles(store.dirs.skills).length === 0
    if (!cardsEmpty || !skillsEmpty) return // 已有数据，不覆盖
    const seedRoot = path.resolve(strOr(config.seedDir, '') || path.join(PLUGIN_ROOT, 'seed'))
    if (!fs.existsSync(seedRoot)) return // 没准备种子就跳过

    let copied = 0
    for (const kind of ['cards', 'skills']) {
      const from = path.join(seedRoot, kind)
      if (!fs.existsSync(from)) continue
      const to = kind === 'cards' ? store.dirs.cards : store.dirs.skills
      let names = []
      try {
        names = fs.readdirSync(from).filter((n) => n.toLowerCase().endsWith('.json'))
      } catch {
        continue
      }
      for (const name of names) {
        try {
          const value = JSON.parse(stripBom(fs.readFileSync(path.join(from, name), 'utf8')))
          if (!value || typeof value !== 'object') continue
          writeJsonAtomic(path.join(to, name), value)
          copied += 1
        } catch {
          /* 单条种子坏了就跳过，别影响启动 */
        }
      }
    }
    try {
      writeJsonAtomic(marker, { seededAt: nowMs(), copied })
    } catch {
      /* 标记写不进去最多下次再拷一遍 */
    }
  }

  seedOnce()

  /* -------------------------------------------------------------- 沉淀 */

  let distillModule = null
  let distillLoaded = false

  async function loadDistill() {
    if (distillLoaded) return distillModule
    distillLoaded = true
    // config.distillModule：false = 明确不装（测试 / 精简部署）；字符串 = 换成别的模块路径
    if (config.distillModule === false) {
      distillModule = null
      return distillModule
    }
    try {
      if (typeof config.distillModule === 'string' && config.distillModule.trim()) {
        distillModule = await import(pathToFileURL(path.resolve(config.distillModule)).href)
      } else {
        distillModule = await import('../tools/distill.mjs')
      }
    } catch {
      distillModule = null
    }
    return distillModule
  }

  function distillRoots(payload) {
    const s = store.settings()
    const over = payload && typeof payload.roots === 'object' && payload.roots ? payload.roots : {}
    return {
      aigcWorkspace: strOr(over.aigcWorkspace, s.aigcWorkspace),
      promptLib: strOr(over.promptLib, s.promptLib),
      loopDir: strOr(over.loopDir, s.loopDir),
    }
  }

  async function distillScan(payload = {}) {
    const mod = await loadDistill()
    if (!mod || typeof mod.scanSources !== 'function') {
      return {
        ok: false,
        notWired: true,
        error: 'distill module missing',
        candidates: { cards: [], skills: [] },
        notes: ['沉淀管线未装载：tools/distill.mjs 不存在或未导出 scanSources()'],
      }
    }
    try {
      const result = await mod.scanSources({ roots: distillRoots(payload), source: strOr(payload.source, 'all') || 'all' })
      return {
        ok: true,
        candidates: {
          cards: Array.isArray(result?.cards) ? result.cards : [],
          skills: Array.isArray(result?.skills) ? result.skills : [],
        },
        notes: Array.isArray(result?.notes) ? result.notes : [],
      }
    } catch (error) {
      return {
        ok: false,
        error: `沉淀扫描失败：${String(error?.message ?? error)}`,
        candidates: { cards: [], skills: [] },
        notes: [],
      }
    }
  }

  async function distillApply(payload = {}) {
    const mod = await loadDistill()
    if (!mod || typeof mod.applyTo !== 'function') {
      return { ok: false, notWired: true, error: 'distill module missing', added: { cards: 0, skills: 0 }, skipped: [] }
    }
    try {
      const result = await mod.applyTo(dataDir, {
        cards: Array.isArray(payload.cards) ? payload.cards : [],
        skills: Array.isArray(payload.skills) ? payload.skills : [],
        overwrite: Boolean(payload.overwrite),
      })
      return {
        ok: true,
        added: {
          cards: numOr(result?.added?.cards, 0),
          skills: numOr(result?.added?.skills, 0),
        },
        skipped: Array.isArray(result?.skipped) ? result.skipped : [],
      }
    } catch (error) {
      return { ok: false, error: `沉淀落库失败：${String(error?.message ?? error)}`, added: { cards: 0, skills: 0 }, skipped: [] }
    }
  }

  /* --------------------------------------------------------------- 生图 */

  let lastJid = ''

  /**
   * 库图片 URL → 本机绝对路径。
   *
   * 面板的「库」抽屉里点一张图当参考图时，refs 里会写成
   *   /imgcanvas/api/libs/pose/img?id=full_sexy_P005_diag
   *   /imgcanvas/api/libs/face/thumb?id=f71f980dde3
   * 但 gen 的 resolveRefs() 只认「绝对路径 / <dataDir>/assets 相对路径 /
   * /imgcanvas/api/assets/file?path=...」，库 URL 传下去直接 BAD_REFS。
   * 所以在这里翻成本机绝对路径：
   *  - `img` 找不到（例如 pose 库的原图目录本机缺失）→ 回落同一条目的 `thumb`；
   *  - `thumb` 也没有 → **保留原值**，让 gen 抛 BAD_REFS 并在错误里报出文件名，
   *    服务端不静默删除（用户至少能看到是哪张图缺了）。
   * 其它形态的 refs 一律原样透传，不预拼路径。
   */
  const LIB_REF_RE = /^\/imgcanvas\/api\/libs\/(pose|costume|face|depth)\/(img|thumb)\?id=([^&#]+)/i

  function parseLibRef(ref) {
    if (typeof ref !== 'string') return null
    const text = ref.trim()
    const marker = '/imgcanvas/api/libs/'
    const at = text.indexOf(marker)
    if (at < 0) return null
    // 允许带 origin（http://127.0.0.1:<port>/imgcanvas/api/libs/...），只认路径部分
    const match = LIB_REF_RE.exec(text.slice(at))
    if (!match) return null
    let id = match[3]
    try {
      id = decodeURIComponent(id)
    } catch {
      /* 编码坏了就按原样查，查不到会保留原值 */
    }
    return { kind: match[1].toLowerCase(), which: match[2].toLowerCase(), id }
  }

  function resolveLibRefs(refs) {
    if (!Array.isArray(refs) || !refs.length) return { refs, summary: null }
    const out = []
    const unresolved = []
    let total = 0
    let resolved = 0
    let usedThumb = 0

    for (const ref of refs) {
      const parsed = parseLibRef(ref)
      if (!parsed) {
        out.push(ref)
        continue
      }
      total += 1
      let abs = libs.resolveFilePath(parsed.kind, parsed.which, parsed.id)
      let fellBackToThumb = false
      if (!abs && parsed.which === 'img') {
        abs = libs.resolveFilePath(parsed.kind, 'thumb', parsed.id)
        fellBackToThumb = Boolean(abs)
      }
      if (abs) {
        out.push(abs)
        resolved += 1
        if (fellBackToThumb) usedThumb += 1
      } else {
        out.push(ref)
        unresolved.push(ref)
      }
    }

    if (!total) return { refs, summary: null }
    return { refs: out, summary: { total, resolved, usedThumb, unresolved } }
  }

  async function genSubmit(payload = {}) {
    if (!gen || typeof gen.submit !== 'function') {
      return { ok: false, error: 'generation channel not wired', notWired: true }
    }
    const input = payload && typeof payload === 'object' ? payload : {}
    const { refs, summary } = resolveLibRefs(input.refs)
    const next = summary ? { ...input, refs } : input
    if (summary) {
      const fallbackNote = summary.usedThumb ? `（${summary.usedThumb} 个回落到缩略图）` : ''
      const missingNote = summary.unresolved.length ? `，${summary.unresolved.length} 个未解析保留原值` : ''
      log(`refs: 库图片解析 ${summary.resolved}/${summary.total} 成功${fallbackNote}${missingNote}`)
    }
    try {
      const result = await gen.submit(next)
      if (result && result.jobId) lastJid = String(result.jobId)
      if (summary && result && typeof result === 'object') return { ...result, refsResolved: summary }
      return result
    } catch (error) {
      return { ok: false, error: `生图提交失败：${String(error?.message ?? error)}` }
    }
  }

  async function genJob(jid) {
    const id = strOr(jid, '').trim()
    if (gen && typeof gen.job === 'function') {
      try {
        const result = await gen.job(id || lastJid || undefined)
        const normalized = normalizeJob(result)
        if (normalized.jobId) lastJid = normalized.jobId
        return normalized
      } catch (error) {
        return { status: 'error', progress: 0, channel: '', outputs: [], error: String(error?.message ?? error) }
      }
    }
    // 没注入通道时还能查历史任务文件（gen 写进 <dataDir>/jobs/）
    const record = id ? store.readJob(id) : store.latestJob()
    if (!record) return { status: 'unknown', progress: 0, channel: '', outputs: [] }
    return normalizeJob(record)
  }

  async function genCancel(jid) {
    const id = strOr(jid, strOr(lastJid, '')).trim()
    if (!gen || typeof gen.cancel !== 'function') {
      return { ok: false, error: 'generation channel not wired', notWired: true }
    }
    if (!id) return { ok: false, error: 'cancel 需要 jid' }
    try {
      const result = await gen.cancel(id)
      return result && typeof result === 'object' ? { ok: Boolean(result.ok ?? true), ...result } : { ok: true }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  /* ----------------------------------------------------------------- api */

  const api = {
    async health() {
      const settings = store.publicSettings()
      let channels
      if (gen && typeof gen.health === 'function') {
        try {
          channels = normalizeChannels(await gen.health(), settings.yunfei.hasKey)
        } catch {
          channels = coldChannels(settings.yunfei.hasKey)
        }
      } else {
        channels = coldChannels(settings.yunfei.hasKey)
      }
      return {
        ok: true,
        version,
        dataDir,
        channels,
        counts: {
          projects: store.listProjects().items.length,
          cards: cards.all().length,
          skills: skills.all().length,
          assets: store.listAssets({}).items.length,
        },
      }
    },

    async settings(patch) {
      if (patch == null) return store.publicSettings()
      return store.saveSettings(patch)
    },

    async listProjects() {
      return store.listProjects()
    },
    async createProject(payload = {}) {
      return store.createProject(payload || {})
    },
    async getProject(id) {
      return store.getProject(id)
    },
    async getProjectMeta(id) {
      return store.getProjectMeta(id)
    },
    async deleteProject(id) {
      return store.deleteProject(id)
    },
    async applyOps(id, payload = {}) {
      return store.applyOps(id, payload || {})
    },

    async listCards(query) {
      return cards.list(query)
    },
    async getCard(id) {
      return cards.get(id)
    },
    async cardOp(payload = {}) {
      return cards.op(payload || {})
    },
    async compose(payload = {}) {
      return prompts.compose(payload || {})
    },

    async listSkills() {
      return skills.list()
    },
    async skillOp(payload = {}) {
      return skills.op(payload || {})
    },
    async exportSkill(id, opts = {}) {
      return skills.exportSkill(id, opts || {})
    },

    async libs(kind, query) {
      return libs.list(kind, query || {})
    },
    async libFile(kind, which, id) {
      return libs.file(kind, which, id)
    },

    async prompts(query) {
      return prompts.index(query || {})
    },
    async promptOp(payload = {}) {
      return prompts.presetOp(payload || {})
    },

    async gen(payload = {}) {
      return genSubmit(payload || {})
    },
    async job(jid) {
      return genJob(jid)
    },
    async cancel(jid) {
      return genCancel(jid)
    },

    async listAssets(query) {
      return store.listAssets(query || {})
    },
    async assetOp(payload = {}) {
      return store.assetOp(payload || {})
    },
    async assetFile(relPath) {
      return store.assetFile(relPath)
    },

    /** 系统剪贴板：POST /clipboard/set，写图片或文字（DSH 右栏 iframe 的兜底）。 */
    async clipboardSet(payload = {}) {
      return clipboard.set(payload || {})
    },

    async distillScan(payload = {}) {
      return distillScan(payload || {})
    },
    async distillApply(payload = {}) {
      return distillApply(payload || {})
    },
  }

  const router = createRouter({ api, version, notWiredStatus: config.notWiredStatus })

  return {
    handle: router.handle,
    api,
    // 便于测试 / 调试（不在契约里，附加字段）
    dataDir,
    dirs: store.dirs,
    genWired: Boolean(gen),
  }
}

export default createImgCanvas
