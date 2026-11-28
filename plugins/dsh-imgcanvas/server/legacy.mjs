/**
 * legacy.mjs — aigc「无限画布」兼容后端（零依赖，只 import node: 内置模块）。
 *
 * 来源：`<aigc>\server.js`（单文件零依赖 node 后端，已跑通几个月）。
 * 搬运口径：**路由与业务逻辑原样复制**，只做三件事：
 *   1. 去掉 `http.createServer` / `listen` / 静态文件服务 / 自动开浏览器；
 *   2. 数据目录从 aigc 的 `data/` 改到 `<dataDir>/legacy/`（不写 aigc 目录）；
 *   3. 所有 `/api/...` 前缀改成 `/imgcanvas/api/legacy/...`（页面侧由 tools/legacy-patch.mjs 同步）。
 *
 * 挂载：Host 插件把 `/imgcanvas/api/legacy` 前缀交给本模块；standalone/测试也可直接喂完整 URL。
 *
 *   export function createLegacy({ dataDir, libRoots, log }) → { handle(req,res) }
 *
 * 数据落盘（文件名照 aigc 原样，迁移时直接拷进来就能跑）：
 *   <dataDir>/legacy/workspace.json    整份画布存档（本机实测 242MB，base64 图片在里面）
 *   <dataDir>/legacy/keys-backup.json  密钥备份（机器读）
 *   <dataDir>/legacy/密钥备份.txt       密钥备份（人读，记事本能打开）
 *   <dataDir>/legacy/versions/workspace-YYYYMMDD-HHMMSS(-n)?.json  版本快照
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { joinLocal, localRoot } from './local-paths.mjs'

/** 静态别名目录的 MIME 表（照 aigc）。 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

/** 页面用到的库图片别名（URL 前缀 → 目录）。顺序有意义：长的在前。 */
const ASSET_ALIASES = [
  ['/assets/costume-t/', 'costumeThumb'],
  ['/assets/costume/', 'costumeImg'],
  ['/assets/depth-t/', 'depthThumb'],
  ['/assets/depth/', 'depthImg'],
  ['/assets/pose/', 'poseThumb'],
  ['/assets/face-full/', 'faceFull'],
  ['/assets/face/', 'faceThumb'],
]

const VERSION_RE = /^workspace-\d{8}-\d{6}(-\d+)?\.json$/

/** 内置兜底模型（`/models` 拉不到上游时用，也永远并进列表）。 */
const JIMENG_MODEL = { id: 'jimeng-free', label: '即梦 · 0积分', type: 'jimeng', note: '本机浏览器 · 0积分/张' }
const FALLBACK_MODELS = [
  { id: 'gpt-image-2', label: 'gpt-image-2', type: 'gpt', note: '中转' },
  { id: 'gemini-3-pro-image-preview', label: '香蕉 Pro', type: 'gpt', note: '中转' },
  { id: 'gemini-3.1-flash-image-preview', label: '香蕉2', type: 'gpt', note: '中转' },
]

const noop = () => {}

function num(v, dflt) {
  const n = Number(v)
  return Number.isFinite(n) ? n : dflt
}

function str(v) {
  return v == null ? '' : String(v)
}

/** Windows 下 rel 用正斜杠，方便页面显示（照 aigc 的 `path.relative(...).replace(/\\/g,'/')`）。 */
function slashed(p) {
  return p.split(path.sep).join('/')
}

/* ------------------------------------------------------------------ *
 * 库根目录：本机路径从 server/local-roots.json（gitignore 掉）取，
 * 可用 createLegacy({libRoots}) / 配置里的 settings.libRoots / 环境变量覆盖。
 *   libRoots[kind] 可以是字符串（库根目录）或 {index,thumbDir,imgDir} 对象。
 * ------------------------------------------------------------------ */

const LIB_DEFAULTS = {
  costumeRoot: localRoot('costume'),
  faceRoot: localRoot('face'),
  depthRoot: localRoot('depth'),
}

function firstFile(candidates) {
  for (const p of candidates) {
    if (!p) continue
    try {
      if (fs.statSync(p).isFile()) return p
    } catch {
      /* 试下一个 */
    }
  }
  return candidates.find(Boolean) || ''
}

/**
 * 把各种写法的 libRoots 归一成一张「别名 → 绝对目录 / 索引文件」的表。
 * @returns {{poseThumb:string, poseIndex:string, costumeThumb:string, costumeImg:string, costumeIndex:string,
 *            faceThumb:string, faceCache:string, faceIndex:string,
 *            depthThumb:string, depthImg:string, depthIndex:string}}
 */
function resolveLibPaths(input) {
  const o = input && typeof input === 'object' ? input : {}
  const env = process.env

  const rootOf = (kind, fallback) => {
    const v = o[kind]
    if (typeof v === 'string' && v) return v
    if (v && typeof v === 'object') {
      if (typeof v.root === 'string' && v.root) return v.root
      if (typeof v.base === 'string' && v.base) return v.base
    }
    return fallback
  }

  const costumeRoot = rootOf('costume', str(env.LIB_ROOT) || LIB_DEFAULTS.costumeRoot)
  const faceRoot = rootOf('face', str(env.FACE_ROOT) || LIB_DEFAULTS.faceRoot)
  const depthRoot = rootOf('depth', str(env.DEPTH_ROOT) || LIB_DEFAULTS.depthRoot)

  // aigc 的目录布局：姿势在 <costume>/repo/data|thumbs，服装在 <costume>/data|thumbs|img
  const base = {
    poseIndex: firstFile([path.join(costumeRoot, 'repo', 'data', 'pose-zh.json')]),
    poseThumb: path.join(costumeRoot, 'repo', 'thumbs'),
    poseImg: path.join(costumeRoot, 'repo', 'thumbs'),
    costumeIndex: firstFile([path.join(costumeRoot, 'data', 'costumes-zh.json')]),
    costumeThumb: path.join(costumeRoot, 'thumbs'),
    costumeImg: path.join(costumeRoot, 'img'),
    faceIndex: firstFile([path.join(faceRoot, 'data', 'faces.json')]),
    faceThumb: path.join(faceRoot, 'thumbs'),
    faceCache: path.join(faceRoot, 'cache'),
    depthIndex: firstFile([
      path.join(depthRoot, 'data', 'depth-zh.json'),
      // 本机深度图库真实位置有变体，配了 depthAlt 就用备选的
      joinLocal(localRoot('depthAlt'), 'data', 'depth-zh.json'),
    ]),
    depthThumb: path.join(depthRoot, 'thumbs'),
    depthImg: path.join(depthRoot, 'img'),
  }

  // 逐字段覆盖：index / thumbDir / imgDir（插件 settings.libRoots 的口径），外加 aigc 风格的 base
  const FIELDS = {
    pose: { index: 'poseIndex', thumbDir: 'poseThumb', imgDir: 'poseImg' },
    costume: { index: 'costumeIndex', thumbDir: 'costumeThumb', imgDir: 'costumeImg' },
    face: { index: 'faceIndex', thumbDir: 'faceThumb', imgDir: 'faceCache' },
    depth: { index: 'depthIndex', thumbDir: 'depthThumb', imgDir: 'depthImg' },
  }
  for (const [kind, map] of Object.entries(FIELDS)) {
    const v = o[kind]
    if (!v || typeof v !== 'object') continue
    for (const [field, target] of Object.entries(map)) {
      if (typeof v[field] === 'string' && v[field]) base[target] = v[field]
    }
  }
  return base
}

/* ------------------------------------------------------------------ *
 * 主工厂
 * ------------------------------------------------------------------ */

export function createLegacy(options = {}) {
  if (!options || typeof options !== 'object') options = {}
  const config = options.config && typeof options.config === 'object' ? options.config : {}
  const log = typeof options.log === 'function' ? options.log : noop
  const dataDir = path.resolve(str(options.dataDir) || process.cwd())

  // ---- 路径（全部落在 <dataDir>/legacy/，绝不写 aigc 目录） ----
  const LEG_DIR = path.join(dataDir, 'legacy')
  const DATA_FILE = path.join(LEG_DIR, 'workspace.json')
  const VER_DIR = path.join(LEG_DIR, 'versions')
  const KEYS_FILE = path.join(LEG_DIR, 'keys-backup.json')
  const KEYS_TXT = path.join(LEG_DIR, '密钥备份.txt')

  const rel = (p) => slashed(path.relative(dataDir, p))

  // ---- 额度（照 aigc 的默认值，env 可覆盖，便于测试） ----
  const MAX_BODY = num(process.env.LEGACY_MAX_BODY_MB, 400) * 1024 * 1024
  const MAX_KEYS_BODY = 1024 * 1024
  const MAX_VERSIONS = num(process.env.LEGACY_MAX_VERSIONS, 6)
  const SNAPSHOT_GAP_MS = num(process.env.LEGACY_SNAPSHOT_GAP_MS, 5 * 60 * 1000)
  const KEY_HISTORY = 10
  const FACE_CONCURRENCY = num(process.env.LEGACY_FACE_CONCURRENCY, 3)
  const MODELS_CACHE_MS = num(process.env.LEGACY_MODELS_CACHE_MS, 10 * 60 * 1000)
  const MODELS_TIMEOUT_MS = num(process.env.LEGACY_MODELS_TIMEOUT_MS, 8000)

  const LIB = resolveLibPaths(options.libRoots || config.libRoots || {})
  const FACE_REMOTE = 'https://ai-portrait-gallery.pages.dev/img/full/'
  const MODELS_ENDPOINT = str(process.env.LEGACY_MODELS_ENDPOINT) || 'https://img.yunfei.best/v1/models'

  try {
    fs.mkdirSync(LEG_DIR, { recursive: true })
    fs.mkdirSync(VER_DIR, { recursive: true })
  } catch (e) {
    log(`legacy: 创建数据目录失败 ${LEG_DIR}：${e.message}`)
  }

  /** 上一次成功保存时的卡片数：挡住「空画布覆盖整份存档」。 */
  let knownCards = null

  /* ---------------------------------------------------------- 应答工具 */

  function send(res, status, body, type) {
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(str(body), 'utf8')
    res.writeHead(status, {
      'Content-Type': type || 'application/json; charset=utf-8',
      'Content-Length': String(payload.length),
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    })
    res.end(payload)
  }

  function sendJson(res, status, obj) {
    send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8')
  }

  const fail = (res, status, message, extra) => sendJson(res, status, { ok: false, error: message, ...(extra || {}) })

  /* ------------------------------------------------------ 版本快照（照抄） */

  function listVersions() {
    let names = []
    try {
      names = fs.readdirSync(VER_DIR)
    } catch {
      return []
    }
    return names
      .filter((n) => VERSION_RE.test(n))
      .map((n) => {
        const p = path.join(VER_DIR, n)
        try {
          const st = fs.statSync(p)
          return { file: n, bytes: st.size, mtime: st.mtimeMs, at: new Date(st.mtimeMs).toISOString() }
        } catch {
          return null
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime)
  }

  function stamp(d) {
    const p = (n) => String(n).padStart(2, '0')
    return (
      `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
      `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
    )
  }

  /** 同一秒内连建两份快照会撞名，撞了就用 -2、-3 递增。 */
  function newVersionName() {
    const baseName = 'workspace-' + stamp(new Date())
    let name = baseName + '.json'
    let i = 2
    while (fs.existsSync(path.join(VER_DIR, name))) {
      name = baseName + '-' + i + '.json'
      i++
    }
    return name
  }

  function pruneVersions(keep) {
    const vs = listVersions()
    let removed = 0
    vs.slice(Math.max(0, keep)).forEach((v) => {
      try {
        fs.unlinkSync(path.join(VER_DIR, v.file))
        removed++
      } catch {
        /* 删不掉就算了，下次再删 */
      }
    })
    return removed
  }

  /** 挡不住的破坏性保存（比如空画布覆盖）先把旧存档抄一份进版本目录，保证能回滚。 */
  function rescueSnapshot() {
    try {
      if (!fs.existsSync(DATA_FILE)) return null
      fs.mkdirSync(VER_DIR, { recursive: true })
      const name = newVersionName()
      fs.copyFileSync(DATA_FILE, path.join(VER_DIR, name))
      pruneVersions(MAX_VERSIONS)
      return name
    } catch {
      return null
    }
  }

  /**
   * 先写临时文件再改名：写到一半崩了也不会毁掉上一份存档。
   * 返回临时文件的 stat（改名保留 mtime/size），这样保存响应里的 rev 一定对应刚写进去这一版。
   */
  function writeAtomic(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, text, 'utf8')
    let st = null
    try {
      st = fs.statSync(tmp)
    } catch {
      /* 拿不到 stat 就退回目标路径的 stat */
    }
    fs.renameSync(tmp, file) // Windows 下 Node 的 rename 会覆盖目标
    return st
  }

  /** 从工程对象里摘出人看的统计信息（aigc 的 summarize，改成吃对象，省一次 JSON.parse）。 */
  function summarizeDoc(doc, bytes) {
    const out = { bytes: bytes || 0, canvases: 0, cards: 0, skills: 0, activeSkillId: '' }
    if (!doc || typeof doc !== 'object') return out
    out.canvases = Array.isArray(doc.canvases) ? doc.canvases.length : 0
    ;(doc.canvases || []).forEach((c) => {
      out.cards += Array.isArray(c?.cards) ? c.cards.length : 0
    })
    out.skills = Array.isArray(doc.skills) ? doc.skills.length : 0
    out.activeSkillId = doc.activeSkillId || ''
    return out
  }

  /**
   * 存档的「版本号」：文件 mtime + 大小。多标签页/多进程就靠它判断
   * 「我读到的那份，还是不是磁盘上现在这份」。
   */
  function workspaceRev() {
    try {
      const st = fs.statSync(DATA_FILE)
      return Math.round(st.mtimeMs) + '-' + st.size
    } catch {
      return null
    }
  }

  // 242MB 的存档统计信息按 rev 缓存：/meta 会被页面反复拉，不能每次都读一遍全文件再 parse
  let summaryCache = { rev: null, info: null }

  function summarizeCurrent() {
    const rev = workspaceRev()
    if (rev && summaryCache.rev === rev && summaryCache.info) return summaryCache.info
    let st = null
    let text = ''
    try {
      st = fs.statSync(DATA_FILE)
      text = fs.readFileSync(DATA_FILE, 'utf8')
    } catch {
      /* 没有存档 */
    }
    if (!st) return { exists: false, bytes: 0, canvases: 0, cards: 0, skills: 0, activeSkillId: '', savedAt: null }
    let doc = null
    try {
      doc = JSON.parse(text)
    } catch {
      /* 存档坏了：统计当作 0，页面只会看到 0 卡片 */
    }
    const info = { ...summarizeDoc(doc, Buffer.byteLength(text)), exists: true, savedAt: new Date(st.mtimeMs).toISOString() }
    text = ''
    doc = null
    summaryCache = { rev, info }
    return info
  }

  function metaPayload() {
    const versions = listVersions()
    const base = {
      ok: true,
      rev: workspaceRev(),
      file: rel(DATA_FILE),
      dir: rel(VER_DIR),
      // 面板里要原样显示「数据到底存在哪」，绝对路径给页面自己拼不出来
      dataPath: DATA_FILE,
      assetsDir: path.join(LEG_DIR, 'assets'),
      maxVersions: MAX_VERSIONS,
      snapshotGapMin: Math.round(SNAPSHOT_GAP_MS / 60000),
      versions: versions.map((v) => ({ file: v.file, bytes: v.bytes, at: v.at })),
      versionsBytes: versions.reduce((s, v) => s + v.bytes, 0),
    }
    const info = summarizeCurrent()
    if (!info.exists) {
      return { ...base, exists: false, bytes: 0, savedAt: null, canvases: 0, cards: 0, skills: 0 }
    }
    return { ...base, ...info }
  }

  /* ------------------------------------------------ 密钥备份（照抄 aigc） */

  function fmtLocal(d) {
    const p = (n) => String(n).padStart(2, '0')
    return (
      `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
      `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    )
  }

  function readKeysBackup() {
    try {
      const raw = fs.readFileSync(KEYS_FILE, 'utf8').replace(/^\uFEFF/, '')
      const o = JSON.parse(raw)
      if (o && Array.isArray(o.groups)) return o
    } catch {
      /* 没备份或坏了 */
    }
    return null
  }

  /** 一行一个密钥，方便手抄；分组为空时退回「默认分组」免得看不出归属。 */
  function keysToText(cur) {
    const L = []
    const groups = cur.groups || []
    const llm = cur.llm || {}
    L.push('# 生图画布 · API 密钥备份')
    L.push('# 生成时间：' + cur.updatedAt)
    L.push('# 用途：浏览器缓存丢失后恢复密钥。打开页面「API 设置」→「从备份恢复」，或照下面的值手工填。')
    L.push('# 注意：明文保存，请不要上传网盘 / 提交仓库 / 发给别人。')
    L.push('')
    L.push('## 当前密钥（' + groups.length + ' 个分组）')
    if (!groups.length) L.push('（无）')
    groups.forEach((g) => {
      const parts = ['[' + (g.group || '默认分组') + ']']
      if (g.label) parts.push('备注=' + g.label)
      parts.push(g.key || '')
      L.push('  ' + parts.join('  '))
    })
    L.push('')
    L.push('## 文本模型（AI 扩写）')
    L.push('  网址: ' + (llm.base || ''))
    L.push('  模型: ' + (llm.model || ''))
    L.push('  密钥: ' + (llm.key ? llm.key : '（留空，复用图片分组密钥）'))
    L.push('')
    const hist = cur.history || []
    if (hist.length) {
      L.push('## 历史（最近 ' + hist.length + ' 版，新的在上；误保存时可从这里找回）')
      hist.forEach((h) => {
        L.push('')
        L.push('### ' + h.at + '　' + (h.groups || []).length + ' 个分组')
        ;(h.groups || []).forEach((g) => {
          L.push('  [' + (g.group || '默认分组') + ']' + (g.label ? ' 备注=' + g.label : '') + '  ' + (g.key || ''))
        })
        if (h.llm && h.llm.key) L.push('  文本模型密钥: ' + h.llm.key)
      })
    }
    L.push('')
    return L.join('\r\n')
  }

  function saveKeysBackup(body) {
    const groups = (Array.isArray(body.groups) ? body.groups : [])
      .map((g) => ({ group: str(g.group).trim(), label: str(g.label).trim(), key: str(g.key).trim() }))
      .filter((g) => g.key)
    const llm = {
      base: str(body.llm && body.llm.base).trim(),
      model: str(body.llm && body.llm.model).trim(),
      key: str(body.llm && body.llm.key).trim(),
    }
    if (!groups.length && !llm.key) throw new Error('没有可备份的密钥')

    const prev = readKeysBackup()
    const sig = JSON.stringify([groups, llm])
    const prevSig = prev ? JSON.stringify([prev.groups || [], prev.llm || {}]) : ''
    // 内容没变就不重写文件，省得 txt 的时间戳一直跳，看着像刚改过
    if (prev && sig === prevSig) {
      return { ok: true, unchanged: true, updatedAt: prev.updatedAt, groups: groups.length, history: (prev.history || []).length }
    }

    const now = new Date()
    const history = prev && Array.isArray(prev.history) ? prev.history.slice() : []
    if (prev) history.unshift({ at: prev.updatedAt, groups: prev.groups || [], llm: prev.llm || {} })
    const cur = { updatedAt: fmtLocal(now), groups, llm, history: history.slice(0, KEY_HISTORY) }
    writeAtomic(KEYS_FILE, JSON.stringify(cur, null, 2))
    writeAtomic(KEYS_TXT, keysToText(cur))
    return { ok: true, updatedAt: cur.updatedAt, groups: groups.length, history: cur.history.length }
  }

  function keysMeta() {
    const cur = readKeysBackup()
    if (!cur) {
      return { ok: true, exists: false, file: rel(KEYS_TXT), groups: [], llm: {}, history: 0 }
    }
    return {
      ok: true,
      exists: true,
      file: rel(KEYS_TXT),
      updatedAt: cur.updatedAt,
      groups: cur.groups || [],
      llm: cur.llm || {},
      history: (cur.history || []).length,
    }
  }

  /* ------------------------------------------- 素材库索引（形状照抄 aigc） */

  const libCache = { pose: null, costume: null, face: null, depth: null }

  function readIndexJson(file) {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  }

  function countFacet(items, key, flat) {
    const m = new Map()
    items.forEach((it) => {
      const v = flat ? it[key] : [it[key]]
      ;(v || []).forEach((x) => m.set(x, (m.get(x) || 0) + 1))
    })
    return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n }))
  }

  function libPose() {
    if (libCache.pose) return libCache.pose
    const raw = readIndexJson(LIB.poseIndex)
    const items = raw.map((p) => ({
      id: p.id,
      sys: p.体系,
      cat: p.分类,
      name: p.姿势名称,
      angle: p.角度,
      thumb: path.basename(str(p.缩略图)),
    }))
    libCache.pose = {
      total: items.length,
      items,
      facets: { sys: countFacet(items, 'sys'), cat: countFacet(items, 'cat'), angle: countFacet(items, 'angle') },
    }
    return libCache.pose
  }

  function libCostume() {
    if (libCache.costume) return libCache.costume
    const raw = readIndexJson(LIB.costumeIndex)
    const items = raw.map((c) => ({
      id: c.id,
      cat: c.分类,
      title: c.标题,
      items: c.单品 || [],
      colors: c.颜色 || [],
      details: c.细节 || [],
      kw: c.英文关键词 || '',
      img: path.basename(str(c.图片)),
      thumb: path.basename(str(c.缩略图)),
    }))
    libCache.costume = {
      total: items.length,
      items,
      facets: {
        cat: countFacet(items, 'cat'),
        items: countFacet(items, 'items', true),
        colors: countFacet(items, 'colors', true),
        details: countFacet(items, 'details', true),
      },
    }
    return libCache.costume
  }

  /** 深度图库：索引结构与姿势库一致，多带一个 img（深度原图文件名）。 */
  function libDepth() {
    if (libCache.depth) return libCache.depth
    const raw = readIndexJson(LIB.depthIndex)
    const items = raw.map((p) => ({
      id: p.id,
      no: p.姿势编号,
      sys: p.体系,
      cat: p.分类,
      name: p.姿势名称,
      angle: p.角度,
      orig: p.原文 || '',
      thumb: path.basename(str(p.缩略图)),
      img: path.basename(str(p.原图)),
    }))
    libCache.depth = {
      total: items.length,
      items,
      facets: { sys: countFacet(items, 'sys'), cat: countFacet(items, 'cat'), angle: countFacet(items, 'angle') },
    }
    return libCache.depth
  }

  /** faces.json 在生成时就已经是扁平精简结构，直接透传，只补一层缓存。 */
  function libFace() {
    if (libCache.face) return libCache.face
    const raw = readIndexJson(LIB.faceIndex)
    libCache.face = { total: raw.total, items: raw.items, facets: raw.facets, source: raw.source, license: raw.license }
    return libCache.face
  }

  /* ------------------------------- 脸部库原图：本地缓存优先，缺了再去远端抓 */

  let faceSlots = FACE_CONCURRENCY
  const faceInflight = new Map()

  function faceCached(id) {
    const file = path.join(LIB.faceCache, id + '.png')
    try {
      if (fs.statSync(file).size > 2048) return fs.readFileSync(file)
    } catch {
      /* 没缓存 */
    }
    return null
  }

  function faceFetch(id) {
    if (faceInflight.has(id)) return faceInflight.get(id)
    const file = path.join(LIB.faceCache, id + '.png')
    const task = (async () => {
      while (faceSlots <= 0) await new Promise((r) => setTimeout(r, 80)) // 简单信号量，别把远端打挂
      faceSlots--
      try {
        let lastErr = null
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const ctrl = new AbortController()
            const timer = setTimeout(() => ctrl.abort(), 45000)
            let res
            try {
              res = await fetch(FACE_REMOTE + id + '.png', { signal: ctrl.signal })
            } finally {
              clearTimeout(timer)
            }
            if (!res.ok) throw new Error('远端返回 ' + res.status)
            const buf = Buffer.from(await res.arrayBuffer())
            if (buf.length < 2048) throw new Error('远端内容不完整（' + buf.length + ' 字节）')
            try {
              fs.mkdirSync(LIB.faceCache, { recursive: true })
              const tmp = file + '.tmp'
              fs.writeFileSync(tmp, buf)
              fs.renameSync(tmp, file)
            } catch {
              /* 缓存写不进去不影响本次返回 */
            }
            return buf
          } catch (e) {
            lastErr = e
            if (attempt < 3) await new Promise((r) => setTimeout(r, 700 * attempt))
          }
        }
        throw lastErr || new Error('未知错误')
      } finally {
        faceSlots++
        faceInflight.delete(id)
      }
    })()
    faceInflight.set(id, task)
    return task
  }

  function faceCacheStats() {
    let n = 0
    let bytes = 0
    try {
      fs.readdirSync(LIB.faceCache).forEach((f) => {
        if (!f.endsWith('.png')) return
        try {
          bytes += fs.statSync(path.join(LIB.faceCache, f)).size
          n++
        } catch {
          /* 文件刚刚消失 */
        }
      })
    } catch {
      /* 目录不存在 */
    }
    return { n, bytes }
  }

  /**
   * 静态别名路由：把 URL 后缀映射到库目录下的真实文件，并挡掉 ../ 穿越。
   * 与 aigc 的 serveFromDir 等价，只是流式发送（面部库原图单张 2~4MB，不整份读内存）。
   */
  function serveFromDir(res, dir, relPath) {
    const basePath = path.resolve(dir)
    if (!relPath || relPath.includes('..') || /^[\\/]/.test(relPath)) {
      send(res, 403, 'Forbidden', 'text/plain; charset=utf-8')
      return
    }
    let decoded = relPath
    try {
      decoded = decodeURIComponent(relPath)
    } catch {
      /* 非法编码按原样，下面路径校验会挡 */
    }
    if (decoded.includes('..')) {
      send(res, 403, 'Forbidden', 'text/plain; charset=utf-8')
      return
    }
    const filePath = path.resolve(basePath, decoded)
    if (filePath !== basePath && !filePath.startsWith(basePath + path.sep)) {
      send(res, 403, 'Forbidden', 'text/plain; charset=utf-8')
      return
    }
    let st = null
    try {
      st = fs.statSync(filePath)
      if (!st.isFile()) throw new Error('not a file')
    } catch {
      send(res, 404, 'Not found', 'text/plain; charset=utf-8')
      return
    }
    const ext = path.extname(filePath).toLowerCase()
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': String(st.size),
      'Access-Control-Allow-Origin': '*',
      // 图片一律长缓存：文件名带唯一 id，内容不会变
      'Cache-Control': 'public, max-age=604800, immutable',
    })
    const stream = fs.createReadStream(filePath)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  }

  /* ------------------------------------------------------- /models（新） */

  let modelsCache = { at: 0, body: null }

  function firstBackupKey() {
    const cur = readKeysBackup()
    const groups = (cur && Array.isArray(cur.groups) ? cur.groups : []).filter((g) => g && str(g.key).trim())
    if (groups.length) return str(groups[0].key).trim()
    const alt =
      (config.yunfei && str(config.yunfei.key)) ||
      (config.yunfeiKey && str(config.yunfeiKey)) ||
      ''
    return alt.trim()
  }

  async function fetchUpstreamModels() {
    const key = firstBackupKey()
    if (!key) throw new Error('no-key')
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), MODELS_TIMEOUT_MS)
    try {
      const res = await fetch(MODELS_ENDPOINT, {
        headers: { Authorization: 'Bearer ' + key },
        signal: ctrl.signal,
      })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const data = await res.json()
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
      const items = []
      for (const m of list) {
        const id = str(m && (m.id || m.model || m.name)).trim()
        if (!id) continue
        items.push({ id, label: id, type: 'gpt', note: '中转' })
      }
      if (!items.length) throw new Error('empty')
      return items
    } finally {
      clearTimeout(timer)
    }
  }

  async function modelsPayload() {
    const now = Date.now()
    if (modelsCache.body && now - modelsCache.at < MODELS_CACHE_MS) return modelsCache.body
    let body
    try {
      const items = await fetchUpstreamModels()
      body = { ok: true, items: [...items, JIMENG_MODEL], source: 'live' }
    } catch (e) {
      // 不把 key / 上游原文发给页面，只给一句话
      const why = e && e.name === 'AbortError' ? '请求超时' : '请求失败'
      log(`legacy/models: 拉取中转模型列表${why}（${e && e.message}）`)
      body = {
        ok: true,
        items: [...FALLBACK_MODELS.map((m) => ({ ...m })), JIMENG_MODEL],
        source: 'fallback',
        warning: `中转模型列表拉取${why}，已用内置列表（可在「API 设置」检查密钥与网络后重试）`,
      }
    }
    modelsCache = { at: now, body }
    return body
  }

  /* ------------------------------------------------ LLM 代理（文本模型） */
  /**
   * 页面里的「AI 扩写 / 对话改词」原来由浏览器直连 yunfei 中转的 /chat/completions，
   * 那条线路的**文本额度**经常是空的（new-api 风格的 Insufficient Balance）。
   * 这里改成服务端代理，按顺序尝试三级上游，第一个成功就返回：
   *   1. <dataDir>/settings.json 的 llm:{baseUrl,model,key}  —— 用户自己配过就优先
   *   2. DSH 本地网关 http://127.0.0.1:3425/v1                —— 默认能用，key=magpie
   *   3. keys-backup.json 里的 llm（老的 deepseek）            —— 仅兜底
   * 任何日志/响应里都不出现 key（scrub() 兜一遍）。
   */
  const LLM_TIMEOUT_MS = num(process.env.LEGACY_LLM_TIMEOUT_MS, 60000)
  const LLM_MAX_BODY = num(process.env.LEGACY_LLM_MAX_BODY_MB, 64) * 1024 * 1024
  const LLM_GATEWAY_BASE = str(process.env.LEGACY_LLM_GATEWAY) || 'http://127.0.0.1:3425/v1'
  const LLM_GATEWAY_MODEL = str(process.env.LEGACY_LLM_MODEL) || 'www/cn:deepseek-v4.1-flash'
  const LLM_GATEWAY_KEY = str(process.env.MAGPIE_GATEWAY_KEY) || 'magpie'
  const LLM_TIER_ORDER = ['settings', 'dsh-gateway', 'keys-backup']
  const LLM_MODES = ['auto', 'dsh', 'custom']
  const SETTINGS_FILE = path.join(dataDir, 'settings.json')

  let llmModelsCache = { at: 0, body: null }
  let gatewayProbeCache = { at: 0, ok: false }

  /** 把已知的 key 从任何要外发的文字里抹掉。 */
  function scrub(text) {
    let s = str(text)
    const keys = [LLM_GATEWAY_KEY, ...llmTiers().map((t) => t.key)].filter((k) => k && k.length >= 4)
    for (const k of keys) {
      while (s.includes(k)) s = s.split(k).join('***')
    }
    return s
  }

  function normBase(u) {
    return str(u).trim().replace(/\/+$/, '')
  }

  function readSettings() {
    try {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8').replace(/^\uFEFF/, '')) || {}
    } catch {
      return {}
    }
  }

  /** settings.json 里的 llm 配置（永远给出合法 mode）。 */
  function llmConf() {
    const l = (readSettings() || {}).llm || {}
    const mode = LLM_MODES.includes(str(l.mode).trim()) ? str(l.mode).trim() : 'auto'
    return { mode, baseUrl: normBase(l.baseUrl), key: str(l.key).trim(), model: str(l.model).trim() }
  }

  /** 用户自己配的那一级（auto 的第一级 / custom 的唯一一级）。 */
  function customLlm(upstreamName) {
    const c = llmConf()
    if (!c.baseUrl || !c.key) return null
    return { upstream: upstreamName || 'settings', baseUrl: c.baseUrl, key: c.key, model: c.model }
  }

  function settingsLlm() {
    // custom 模式下这一级在页面上要显示成「自定义通道」，别让人以为是别的通道
    return customLlm(llmConf().mode === 'custom' ? 'custom' : 'settings')
  }

  function gatewayLlm() {
    return { upstream: 'dsh-gateway', baseUrl: normBase(LLM_GATEWAY_BASE), key: LLM_GATEWAY_KEY, model: LLM_GATEWAY_MODEL }
  }

  function backupLlm() {
    const cur = readKeysBackup()
    const l = cur && cur.llm
    if (l && str(l.key).trim() && str(l.base).trim()) {
      return { upstream: 'keys-backup', baseUrl: normBase(l.base), key: str(l.key).trim(), model: str(l.model).trim() }
    }
    return null
  }

  /**
   * 按 mode 给出真正要试的上游：
   *   dsh    → 只有网关（用户明确选了这条，失败就直接报错，不悄悄换通道）
   *   custom → 只有 settings 里的 baseUrl/key
   *   auto   → settings → 网关 → keys-backup
   * 同一 base+key 只留一次。
   */
  function llmTiers() {
    const mode = llmConf().mode
    const map = { settings: settingsLlm, 'dsh-gateway': gatewayLlm, 'keys-backup': backupLlm }
    const names = mode === 'dsh' ? ['dsh-gateway'] : mode === 'custom' ? ['settings'] : LLM_TIER_ORDER
    const out = []
    const seen = new Set()
    for (const name of names) {
      const t = map[name]()
      if (!t) continue
      const sig = t.baseUrl + '|' + t.key
      if (seen.has(sig)) continue
      seen.add(sig)
      out.push(t)
    }
    return out
  }

  /** 网关探活（1.5s 超时，缓存 5s）。 */
  async function gatewayReachable() {
    const now = Date.now()
    if (now - gatewayProbeCache.at < 5000) return gatewayProbeCache.ok
    let ok = false
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 1500)
    try {
      const res = await fetch(normBase(LLM_GATEWAY_BASE) + '/models', {
        headers: { Authorization: 'Bearer ' + LLM_GATEWAY_KEY },
        signal: ctrl.signal,
      })
      ok = res.ok
    } catch {
      ok = false
    } finally {
      clearTimeout(timer)
    }
    gatewayProbeCache = { at: now, ok }
    return ok
  }

  /** 给页面看的配置（**绝不回传 key 明文**，只说有没有）。 */
  async function llmConfigPayload() {
    const c = llmConf()
    const reachable = await gatewayReachable()
    const model = c.mode === 'dsh' ? c.model || LLM_GATEWAY_MODEL : c.model
    const baseUrl = c.mode === 'custom' ? c.baseUrl : c.mode === 'dsh' ? normBase(LLM_GATEWAY_BASE) : c.baseUrl
    return {
      ok: true,
      mode: c.mode,
      model,
      baseUrl,
      hasKey: c.mode === 'dsh' ? !!LLM_GATEWAY_KEY : !!c.key,
      defaultModel: LLM_GATEWAY_MODEL,
      upstreams: {
        dsh: { url: normBase(LLM_GATEWAY_BASE), reachable },
        custom: { configured: !!(c.baseUrl && c.key) },
      },
    }
  }

  /** 写回 settings.json 的 llm（保留别的字段；key 只在传了非空值时才覆盖）。 */
  function writeLlmConfig(patch) {
    const cur = readSettings() || {}
    const prev = cur.llm || {}
    const mode = patch && patch.mode != null ? str(patch.mode).trim() : str(prev.mode).trim() || 'auto'
    if (!LLM_MODES.includes(mode)) {
      const err = new Error('mode 只能是 auto / dsh / custom')
      err.code = 'BAD_MODE'
      throw err
    }
    const next = { ...prev, mode }
    if (patch && patch.baseUrl != null) next.baseUrl = normBase(patch.baseUrl)
    if (patch && patch.model != null) next.model = str(patch.model).trim()
    if (patch && patch.key != null && str(patch.key).trim()) next.key = str(patch.key).trim()
    const out = { ...cur, llm: next }
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true })
    const tmp = SETTINGS_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8')
    fs.renameSync(tmp, SETTINGS_FILE)
    // 换了通道/模型，缓存必须失效，否则页面还拿旧列表
    llmModelsCache = { at: 0, body: null }
    gatewayProbeCache = { at: 0, ok: false }
    log(
      `legacy/llm/config: 已写入 mode=${mode}` +
        (next.baseUrl ? ` baseUrl=${next.baseUrl}` : '') +
        (next.model ? ` model=${next.model}` : '') +
        (patch && str(patch.key).trim() ? ' key=<已更新>' : ''),
    )
    return llmConfigPayload()
  }

  const TIER_LABEL = { settings: '设置里的 LLM', 'dsh-gateway': 'DSH 网关', 'keys-backup': '旧配置', custom: '自定义通道' }

  /** 上游错误 → 人话 + 错误码（消息里绝不能带 key）。 */
  function classifyLlmError(status, raw, data, tier, model) {
    const upstreamMsg = str(
      (data && data.error && (data.error.message || data.error)) || (data && data.message) || raw,
    ).slice(0, 400)
    const low = upstreamMsg.toLowerCase()
    const err = new Error(scrub(upstreamMsg).slice(0, 160) || '上游返回 HTTP ' + status)
    err.upstream = tier.upstream
    err.status = status
    err.model = model
    if (
      status === 402 ||
      /insufficient[_ ]?(balance|quota)|insufficient_quota|exceeded your current quota|余额不足|额度不足/.test(low)
    ) {
      err.code = 'INSUFFICIENT_BALANCE'
    } else if (status === 401 || status === 403) {
      err.code = 'AUTH'
    } else if (/image|vision|modalit|unsupported content|content type/.test(low)) {
      err.code = 'VISION_UNSUPPORTED'
    } else {
      err.code = 'UPSTREAM_' + status
    }
    return err
  }

  /** 打一次上游 /chat/completions。 */
  async function callLlmOnce(tier, payload) {
    const model = str(payload.model).trim() || tier.model || ''
    const body = {
      messages: payload.messages,
      temperature: payload.temperature == null ? 0.8 : payload.temperature,
    }
    if (model) body.model = model
    if (payload.maxTokens) body.max_tokens = Number(payload.maxTokens) || undefined

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), LLM_TIMEOUT_MS)
    const t0 = Date.now()
    try {
      const res = await fetch(tier.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + tier.key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      })
      const raw = await res.text()
      let data = null
      try {
        data = JSON.parse(raw)
      } catch {
        data = null
      }
      if (!res.ok) throw classifyLlmError(res.status, raw, data, tier, model)
      const content = data?.choices?.[0]?.message?.content
      const text = Array.isArray(content)
        ? content.map((p) => (typeof p === 'string' ? p : str(p && p.text))).join('')
        : str(content)
      if (!text.trim()) {
        const err = new Error('上游返回了空内容（模型可能不支持该请求）')
        err.code = 'EMPTY'
        err.upstream = tier.upstream
        err.status = res.status
        err.model = model
        throw err
      }
      return { text: text.trim(), modelUsed: str(data?.model).trim() || model, upstream: tier.upstream, ms: Date.now() - t0 }
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
        const err = new Error(`文本模型请求超时（${Math.round(LLM_TIMEOUT_MS / 1000)} 秒）`)
        err.code = 'TIMEOUT'
        err.upstream = tier.upstream
        err.model = model
        throw err
      }
      // 根本没连上（地址写错 / 服务没开）：给一句人话，别把 "fetch failed" 甩给用户
      if (e && !e.upstream) {
        const cause = str((e.cause && (e.cause.code || e.cause.message)) || e.message || '')
        if (
          e.name === 'TypeError' ||
          /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|bad port|socket hang up|certificate|invalid url/i.test(cause)
        ) {
          const err = new Error(`连不上 ${tier.baseUrl}（确认地址写对、服务正在运行）`)
          err.code = 'NETWORK'
          err.upstream = tier.upstream
          err.model = model
          throw err
        }
      }
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  /** 汇总所有失败 → { code, message, upstream, status?, attempts[] } */
  function summarizeLlmFailure(attempts, wantedModel, mode) {
    const codes = attempts.map((a) => a.code)
    const allBroke = attempts.length > 0 && codes.every((c) => c === 'INSUFFICIENT_BALANCE')
    const onlyTimeout = codes.length > 0 && codes.every((c) => c === 'TIMEOUT')
    const vision = codes.indexOf('VISION_UNSUPPORTED') >= 0
    const tried = attempts.map((a) => TIER_LABEL[a.upstream] || a.upstream).join(' → ')
    const picked = mode === 'dsh' ? 'DSH 本地网关' : mode === 'custom' ? '自定义通道' : ''
    let code = codes[codes.length - 1] || 'UNKNOWN'
    let message
    if (allBroke) {
      code = 'INSUFFICIENT_BALANCE'
      message =
        mode === 'auto' || !mode
          ? '文本模型通道余额不足（已依次尝试：设置里的 LLM → DSH 网关 → 旧配置）。' +
            '可以在「API 设置」里配自己的 LLM 账号，或换个有额度的模型。'
          : `${picked}余额不足（当前只走这一条通道，不会自动换）。可以在「API 设置」里换通道或换个有额度的模型。`
    } else if (onlyTimeout) {
      code = 'TIMEOUT'
      message = `文本模型请求超时（${Math.round(LLM_TIMEOUT_MS / 1000)} 秒），已尝试：${tried}。稍后重试或换个模型。`
    } else {
      message = `文本模型调用失败（已尝试：${tried}）。`
      const last = attempts[attempts.length - 1]
      if (last && last.message) message += last.message
      if (picked) message += `　当前通道：${picked}（不会自动切到别的通道）`
      if (mode === 'dsh' && attempts.some((a) => a.code === 'AUTH' || a.code === 'UPSTREAM_5')) {
        message += '　确认 DSH 正在运行。'
      }
    }
    if (vision) message += '（当前模型可能不支持看图，换一个支持视觉的模型再试）'
    if (wantedModel) message += `　当前模型：${wantedModel}`
    return {
      code,
      message: scrub(message),
      upstream: attempts.length ? attempts[attempts.length - 1].upstream : 'none',
      status: attempts.length ? attempts[attempts.length - 1].status : undefined,
      attempts: attempts.map((a) => ({ upstream: a.upstream, code: a.code, status: a.status, message: scrub(a.message || '') })),
    }
  }

  /** 这个错误是不是「模型名不认」（不是额度、不是看图不支持）？ */
  function isModelNameError(e) {
    if (!e) return false
    if (e.code === 'VISION_UNSUPPORTED' || e.code === 'INSUFFICIENT_BALANCE' || e.code === 'TIMEOUT') return false
    const msg = String(e.message || '')
    if (/knows no model|model[^.]{0,40}(not found|does not exist|invalid|unknown|unsupported)|unknown model|不支持的模型/i.test(msg)) {
      return true
    }
    return e.code === 'UPSTREAM_404'
  }

  async function llmPayload(payload) {
    const messages = Array.isArray(payload && payload.messages) ? payload.messages : null
    // 改词记录：kind / input / instruction 由页面带过来（revise=按指令改词 / caption=看图反推 / 其它=扩写）
    const rawKind = str(payload && payload.kind).trim()
    const logKind = ['revise', 'caption', 'expand'].includes(rawKind) ? rawKind : 'expand'
    const logInput = str(payload && payload.input)
    const logInstruction = payload && payload.instruction != null && str(payload.instruction).trim()
      ? str(payload.instruction)
      : null
    const startedAt = Date.now()
    const writeLog = (fields) => {
      const entry = {
        id: 'l_' + startedAt.toString(36) + Math.random().toString(36).slice(2, 6),
        at: startedAt,
        kind: logKind,
        model: fields.model || '',
        upstream: fields.upstream || '',
        ms: Date.now() - startedAt,
        input: scrub(logInput).slice(0, 4000),
        instruction: logInstruction ? scrub(logInstruction).slice(0, 2000) : null,
        output: scrub(fields.output || '').slice(0, LLM_LOG_OUT_CAP),
        fallback: false,
        error: fields.error ? scrub(String(fields.error)).slice(0, 400) : null,
        mode: llmConf().mode,
      }
      appendLlmLog(entry)
      return entry.id
    }
    if (!messages || !messages.length) {
      return { ok: false, error: { code: 'BAD_REQUEST', message: 'messages 不能为空', upstream: 'none' } }
    }
    const mode = llmConf().mode
    const tiers = llmTiers()
    if (!tiers.length) {
      const msg =
        mode === 'custom'
          ? '自定义文本模型通道还没配好：请在「API 设置 → 文本模型」里填请求网址和密钥'
          : mode === 'dsh'
            ? 'DSH 本地网关没有可用密钥（MAGPIE_GATEWAY_KEY 未设置）'
            : '没有任何可用的文本模型上游（设置里没配、网关也不可用）'
      return { ok: false, error: { code: 'NO_UPSTREAM', message: msg, upstream: 'none', attempts: [] } }
    }
    const wantedModel = str(payload.model).trim()
    const attempts = []
    for (const tier of tiers) {
      let r = null
      let err = null
      try {
        r = await callLlmOnce(tier, {
          messages,
          model: wantedModel,
          temperature: payload.temperature,
          maxTokens: payload.maxTokens,
        })
      } catch (e) {
        err = e
        // 老配置里可能留着 /v1 时代的模型名（deepseek-flash 之类），网关会说「knows no model」：
        // 同一级用本级默认模型再试一次，别为个过期模型名把整条链路判死。
        if (isModelNameError(e) && wantedModel && tier.model && wantedModel !== tier.model) {
          try {
            r = await callLlmOnce(tier, {
              messages,
              model: tier.model,
              temperature: payload.temperature,
              maxTokens: payload.maxTokens,
            })
            log(`legacy/llm: ${tier.upstream} 不认模型「${wantedModel}」，已回落到本级默认「${tier.model}」`)
            err = null
          } catch (e2) {
            err = e2
          }
        }
      }
      if (r) {
        log(
          `legacy/llm: ok upstream=${r.upstream} model=${r.modelUsed} ms=${r.ms} msgs=${messages.length}` +
            (wantedModel && wantedModel !== r.modelUsed ? ` (requested=${wantedModel})` : ''),
        )
        const logId = writeLog({ model: r.modelUsed, upstream: r.upstream, output: r.text })
        return { ok: true, text: r.text, modelUsed: r.modelUsed, upstream: r.upstream, ms: r.ms, logId }
      }
      const a = {
        upstream: (err && err.upstream) || tier.upstream,
        code: (err && err.code) || 'UPSTREAM_ERROR',
        status: err && err.status,
        message: scrub((err && err.message) || String(err)),
      }
      attempts.push(a)
      log(`legacy/llm: 失败 upstream=${a.upstream} code=${a.code}${a.status ? ' status=' + a.status : ''} msg=${a.message.slice(0, 120)}`)
    }
    const error = summarizeLlmFailure(attempts, wantedModel, mode)
    const logId = writeLog({ model: wantedModel, upstream: error.upstream, output: '', error: error.message })
    return { ok: false, logId, error: { code: error.code, message: error.message, upstream: error.upstream, status: error.status, attempts: error.attempts } }
  }

  async function llmModelsPayload() {
    const now = Date.now()
    const mode = llmConf().mode
    if (llmModelsCache.body && llmModelsCache.body.mode === mode && now - llmModelsCache.at < MODELS_CACHE_MS) {
      return llmModelsCache.body
    }
    const tiers = llmTiers()
    const primary = tiers[0] || gatewayLlm()
    const defaultId = primary.model || LLM_GATEWAY_MODEL
    let body = null
    for (const tier of tiers) {
      try {
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), Math.min(LLM_TIMEOUT_MS, 15000))
        let res
        try {
          res = await fetch(tier.baseUrl + '/models', {
            headers: { Authorization: 'Bearer ' + tier.key },
            signal: ctrl.signal,
          })
        } finally {
          clearTimeout(timer)
        }
        if (!res.ok) continue
        const data = await res.json()
        const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
        const seen = new Set()
        const items = []
        for (const m of list) {
          const id = str(m && (m.id || m.model || m.name)).trim()
          if (!id || seen.has(id)) continue
          seen.add(id)
          const label = str(m && (m.display_name || m.magpie_label || m.name)).trim() || id
          items.push({ id, label })
        }
        if (!items.length) continue
        body = {
          ok: true,
          mode,
          items,
          defaultId: items.some((i) => i.id === (tier.model || defaultId)) ? tier.model || defaultId : items[0].id,
          upstream: tier.upstream,
        }
        break
      } catch (e) {
        log(`legacy/llm/models: ${tier.upstream} 拉取失败（${scrub((e && e.message) || '').slice(0, 80)}）`)
      }
    }
    if (!body) {
      body = {
        ok: true,
        mode,
        items: [{ id: defaultId, label: defaultId }],
        defaultId,
        upstream: 'fallback',
        warning:
          mode === 'custom'
            ? '自定义通道的模型列表拉不到：先填请求网址和密钥，或确认地址对不对'
            : mode === 'dsh'
              ? 'DSH 网关的模型列表拉不到：确认 DSH 正在运行（127.0.0.1:3425）'
              : '文本模型列表拉取失败，已用默认模型；可在「API 设置」里配置自己的 LLM',
      }
    }
    llmModelsCache = { at: now, body }
    return body
  }

  /* --------------------------------------------- 改词记录（llm-log.jsonl） */

  const LLM_LOG_FILE = path.join(LEG_DIR, 'llm-log.jsonl')
  const LLM_LOG_MAX_BYTES = num(process.env.LEGACY_LLM_LOG_MAX_MB, 2) * 1024 * 1024
  const LLM_LOG_OUT_CAP = 4000

  /** 超过 2MB 就轮转成 llm-log.1.jsonl（只留一份）。 */
  function rotateLlmLog() {
    try {
      const st = fs.statSync(LLM_LOG_FILE)
      if (st.size > LLM_LOG_MAX_BYTES) fs.renameSync(LLM_LOG_FILE, path.join(LEG_DIR, 'llm-log.1.jsonl'))
    } catch {
      /* 文件还不存在 / 轮转失败都不影响本次写入 */
    }
  }

  function appendLlmLog(entry) {
    try {
      fs.mkdirSync(LEG_DIR, { recursive: true })
      rotateLlmLog()
      fs.appendFileSync(LLM_LOG_FILE, JSON.stringify(entry) + '\n', 'utf8')
      return entry.id
    } catch (e) {
      log('legacy/llm/log: 写入失败（' + ((e && e.message) || e) + '）')
      return null
    }
  }

  function readLlmLog() {
    try {
      return fs
        .readFileSync(LLM_LOG_FILE, 'utf8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => {
          try {
            return JSON.parse(l)
          } catch {
            return null
          }
        })
        .filter(Boolean)
    } catch {
      return []
    }
  }

  function llmLogPage(limit, offset) {
    const all = readLlmLog()
    const lim = Math.max(1, Math.min(200, num(limit, 50)))
    const off = Math.max(0, num(offset, 0))
    const desc = all.slice().reverse()
    const items = desc.slice(off, off + lim).map((e) => ({
      id: e.id,
      at: e.at,
      kind: e.kind || '',
      model: e.model || '',
      upstream: e.upstream || '',
      ms: e.ms || 0,
      mode: e.mode || '',
      fallback: !!e.fallback,
      error: e.error || null,
      // 列表只给前 80 字，全文走详情接口
      inputPreview: str(e.input).slice(0, 80),
      // 列表页要能区分「反推」，指令摘要只给短的（详情里有全文）
      instructionPreview: str(e.instruction).slice(0, 20),
      outputLength: str(e.output).length,
    }))
    return { ok: true, total: desc.length, items }
  }

  function patchLlmLog(id, patch) {
    const all = readLlmLog()
    let hit = false
    for (const e of all) {
      if (e.id !== id) continue
      hit = true
      if (patch && patch.fallback != null) e.fallback = !!patch.fallback
      if (patch && patch.fallbackReason != null) e.fallbackReason = str(patch.fallbackReason).slice(0, 200)
    }
    if (!hit) return false
    try {
      fs.mkdirSync(LEG_DIR, { recursive: true })
      const tmp = LLM_LOG_FILE + '.tmp'
      fs.writeFileSync(tmp, all.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
      fs.renameSync(tmp, LLM_LOG_FILE)
      return true
    } catch {
      return false
    }
  }

  function clearLlmLog() {
    try {
      fs.mkdirSync(LEG_DIR, { recursive: true })
      fs.writeFileSync(LLM_LOG_FILE, '', 'utf8')
      return true
    } catch {
      return false
    }
  }

  /* ------------------------------------- 生成队列（queue.json + 对账） */

  const QUEUE_FILE = path.join(LEG_DIR, 'queue.json')
  const QUEUE_MAX_ITEMS = num(process.env.LEGACY_QUEUE_MAX, 500)
  const QUEUE_STALE_MS = num(process.env.LEGACY_QUEUE_STALE_MS, 30 * 60 * 1000)
  const QUEUE_STATUSES = ['queued', 'running', 'done', 'error', 'interrupted', 'canceled']

  function readQueue() {
    try {
      const j = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8').replace(/^\uFEFF/, ''))
      return { updatedAt: num(j && j.updatedAt, 0), items: Array.isArray(j && j.items) ? j.items : [] }
    } catch {
      return { updatedAt: 0, items: [] }
    }
  }

  function writeQueue(items) {
    try {
      fs.mkdirSync(LEG_DIR, { recursive: true })
      const body = { updatedAt: Date.now(), items: items.slice(-QUEUE_MAX_ITEMS) }
      const tmp = QUEUE_FILE + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(body), 'utf8')
      fs.renameSync(tmp, QUEUE_FILE)
      return body
    } catch (e) {
      log('legacy/queue: 写盘失败（' + ((e && e.message) || e) + '）')
      return { updatedAt: Date.now(), items }
    }
  }

  let queueSeq = 0
  function newQueueId() {
    queueSeq = (queueSeq + 1) % 100000
    return 'q_' + Date.now().toString(36) + '_' + queueSeq.toString(36) + Math.random().toString(36).slice(2, 5)
  }

  function normQueueItem(raw) {
    const it = raw && typeof raw === 'object' ? raw : {}
    const status = QUEUE_STATUSES.includes(str(it.status)) ? str(it.status) : 'queued'
    return {
      id: str(it.id).trim() || newQueueId(),
      status,
      rawPrompt: str(it.rawPrompt).slice(0, 8000),
      prompt: str(it.prompt).slice(0, 12000),
      params: it.params && typeof it.params === 'object' ? it.params : {},
      kind: str(it.kind) === 'server' ? 'server' : 'browser',
      jobId: str(it.jobId).trim() || null,
      recoverable: it.recoverable !== false,
      cardIds: Array.isArray(it.cardIds) ? it.cardIds.map((x) => String(x)) : [],
      imageUrls: Array.isArray(it.imageUrls) ? it.imageUrls.map((x) => String(x)).filter(Boolean) : [],
      error: it.error == null || it.error === '' ? null : str(it.error.message || it.error).slice(0, 500),
      createdAt: num(it.createdAt, Date.now()),
      startedAt: num(it.startedAt, 0),
      finishedAt: num(it.finishedAt, 0),
    }
  }

  function queueUpsert(raw) {
    const q = readQueue()
    const item = normQueueItem(raw)
    const i = q.items.findIndex((x) => x.id === item.id)
    if (i >= 0) {
      const prev = q.items[i]
      q.items[i] = { ...prev, ...item, createdAt: prev.createdAt || item.createdAt }
    } else {
      q.items.push(item)
    }
    return writeQueue(q.items)
  }

  function queuePatch(raw) {
    const id = str(raw && raw.id).trim()
    if (!id) return null
    const q = readQueue()
    const i = q.items.findIndex((x) => x.id === id)
    if (i < 0) return null
    const merged = { ...q.items[i] }
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'id') continue
      if (v === undefined) continue
      if (k === 'params' && v && typeof v === 'object') merged.params = { ...(merged.params || {}), ...v }
      else merged[k] = v
    }
    merged.id = id
    q.items[i] = normQueueItem(merged)
    return writeQueue(q.items)
  }

  /** 读插件写下的任务记录（<dataDir>/jobs/<jobId>.json）。 */
  function readJobRecord(jobId) {
    if (!jobId) return null
    try {
      return JSON.parse(fs.readFileSync(path.join(dataDir, 'jobs', jobId + '.json'), 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      return null
    }
  }

  /**
   * 对账：把「服务端任务文件」的真相拉回队列。
   *   server + jobId：done→补 imageUrls；error→记错误；文件不存在且 running 超 30 分钟→interrupted
   *   browser：queued/running 一律 interrupted（浏览器直连抓不回来，参数留着供重试）
   */
  function reconcileQueue() {
    const q = readQueue()
    const now = Date.now()
    const st = { done: 0, error: 0, interrupted: 0, running: 0, unchanged: 0 }
    let changed = false
    for (const it of q.items) {
      const status = str(it.status)
      if (status !== 'queued' && status !== 'running') {
        st.unchanged++
        continue
      }
      if (str(it.kind) !== 'server') {
        it.status = 'interrupted'
        it.finishedAt = now
        it.error = it.error || '浏览器直连的任务，页面关掉就接不回来了'
        st.interrupted++
        changed = true
        continue
      }
      if (!it.jobId) {
        it.status = 'interrupted'
        it.finishedAt = now
        it.error = it.error || '这条任务没有任务号，接不回来'
        st.interrupted++
        changed = true
        continue
      }
      const rec = readJobRecord(it.jobId)
      if (!rec) {
        const age = now - num(it.startedAt, it.createdAt || now)
        if (status === 'running' && age > QUEUE_STALE_MS) {
          it.status = 'interrupted'
          it.finishedAt = now
          it.error = it.error || '任务超过 ' + Math.round(QUEUE_STALE_MS / 60000) + ' 分钟没有结果'
          st.interrupted++
          changed = true
        } else {
          st.unchanged++
        }
        continue
      }
      const jst = str(rec.status)
      if (jst === 'done') {
        const urls = (Array.isArray(rec.outputs) ? rec.outputs : []).map((o) => str(o && o.url)).filter(Boolean)
        it.status = 'done'
        if (urls.length) it.imageUrls = urls
        it.finishedAt = num(rec.finishedAt, now)
        if (!it.prompt && rec.prompt) it.prompt = str(rec.prompt)
        if (urls.length && !it.recoverable) it.recoverable = true
        st.done++
        changed = true
      } else if (jst === 'error') {
        const em = rec.error && (rec.error.message || rec.error)
        it.status = 'error'
        it.error = str(em || '生成失败').slice(0, 500)
        it.finishedAt = num(rec.finishedAt, now)
        st.error++
        changed = true
      } else {
        if (status === 'queued') {
          it.status = 'running'
          it.startedAt = it.startedAt || num(rec.startedAt, now)
          changed = true
        }
        st.running++
      }
    }
    if (changed) writeQueue(q.items)
    return { items: q.items, reconciled: st, changed }
  }

  /** 清掉早于 keepDays 的已完成条目；再按 keepFinished 只留最近 N 条已完成。 */
  function pruneQueue(body) {
    const keepDays = num(body && body.keepDays, 0)
    const keepFinished = Math.max(0, num(body && body.keepFinished, 200))
    const q = readQueue()
    const isFinished = (x) => ['done', 'error', 'interrupted', 'canceled'].includes(str(x.status))
    const cutoff = keepDays > 0 ? Date.now() - keepDays * 86400000 : 0
    const drop = new Set()
    for (const it of q.items) {
      if (isFinished(it) && cutoff && num(it.finishedAt, it.createdAt) < cutoff) drop.add(it.id)
    }
    const rest = q.items.filter((x) => isFinished(x) && !drop.has(x.id))
    if (rest.length > keepFinished) {
      rest.slice(0, rest.length - keepFinished).forEach((x) => drop.add(x.id))
    }
    const kept = q.items.filter((x) => !drop.has(x.id))
    writeQueue(kept)
    return { removed: q.items.length - kept.length, items: kept }
  }

  /* ------------------------------------------------------------ imageId 迁移 */

  // 旧存档缺 imageId 的补齐放在**页面读档时**做（app/legacy.html 的 applyProjectData，见补丁 P40）：
  // /load 的约定是把存档原样读回（tests/legacy.test.mjs 第一组测试逐字段比对），服务端往里塞字段
  // 会直接打破这个约定；而页面上所有读档路径都要过 applyProjectData，补一次就够。
  // 这里原来有个 ensureImageIds()，遍历 card.imageUrls 且只认对象，但存档卡片只有 cards[].dataUrl
  // （字符串），imageUrls 属于生成队列的记录 —— 永远命中 0 次，是段死代码，已删除。

  /* ------------------------------------------------------------ 请求体 */

  /**
   * 收 body。aigc 用 `body += chunk` 直接拼字符串——UTF-8 多字节字符被 chunk 边界劈开时会变成乱码，
   * 242MB 的存档里全是中文提示词，这里改成「先攒 Buffer 再一次性 decode」，语义不变但不掉字。
   */
  function collectBody(req, limit) {
    return new Promise((resolve) => {
      const chunks = []
      let size = 0
      let over = false
      req.on('data', (c) => {
        if (over) return
        size += c.length
        if (size > limit) {
          over = true
          chunks.length = 0
          return
        }
        chunks.push(c)
      })
      req.on('end', () => {
        if (over) return resolve({ tooLarge: true })
        resolve({ text: Buffer.concat(chunks, size).toString('utf8'), bytes: size })
      })
      req.on('error', (e) => resolve({ error: e }))
      req.on('aborted', () => resolve({ error: new Error('请求被中断') }))
    })
  }

  function sendLoadFile(res, file, version) {
    let st = null
    try {
      st = fs.statSync(file)
      if (!st.isFile()) throw new Error('not a file')
    } catch {
      return sendJson(res, 200, { ok: true, data: null, version: version || null, rev: workspaceRev() })
    }
    // 便宜合法性校验：首尾字符必须是花括号（不整份 parse，省下 242MB 的解析内存）
    let head = ''
    let tail = ''
    try {
      const fd = fs.openSync(file, 'r')
      try {
        const hb = Buffer.alloc(Math.min(64, st.size))
        fs.readSync(fd, hb, 0, hb.length, 0)
        head = hb.toString('utf8')
        const tb = Buffer.alloc(Math.min(64, st.size))
        fs.readSync(fd, tb, 0, tb.length, Math.max(0, st.size - tb.length))
        tail = tb.toString('utf8')
      } finally {
        fs.closeSync(fd)
      }
    } catch (e) {
      return fail(res, 500, '读存档失败：' + e.message)
    }
    if (!head.trimStart().startsWith('{') || !tail.trimEnd().endsWith('}')) {
      return fail(res, 500, '存档文件不是合法 JSON，已拒绝返回（可用版本快照回滚）')
    }

    const pre = Buffer.from(
      '{"ok":true,"data":',
      'utf8',
    )
    const post = Buffer.from(
      ',"version":' + JSON.stringify(version || null) + ',"rev":' + JSON.stringify(version ? null : workspaceRev()) + '}',
      'utf8',
    )
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(pre.length + st.size + post.length),
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    })
    res.write(pre)
    const stream = fs.createReadStream(file)
    stream.on('error', () => res.destroy())
    stream.on('end', () => {
      res.write(post)
      res.end()
    })
    stream.pipe(res, { end: false })
  }

  /* ------------------------------------------- 提示词工作台（Prompt Desk）推送 */

  // 卡片素材：内容寻址落盘（和 /card-asset/ 的读接口同名规则），这里只负责写
  const ASSET_MIME_EXT = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
  }

  function saveCardAsset(dataUrlOrB64, mime) {
    let b64 = String(dataUrlOrB64 || '')
    let mt = String(mime || '').toLowerCase()
    const m = /^data:([^;,]+)?(;base64)?,/.exec(b64)
    if (m) {
      if (!mt) mt = String(m[1] || '').toLowerCase()
      b64 = b64.slice(m[0].length)
    }
    if (!mt) mt = 'image/png'
    const ext = ASSET_MIME_EXT[mt]
    if (!ext) throw new Error('只支持 png / jpeg / webp / gif')
    const buf = Buffer.from(b64, 'base64')
    if (!buf.length) throw new Error('图片内容是空的')
    if (buf.length > 30 * 1024 * 1024) throw new Error('单张超过 30MB')
    const sha = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)
    const name = 'card-' + sha + '.' + ext
    const dir = path.join(LEG_DIR, 'assets')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, name)
    if (!fs.existsSync(file)) fs.writeFileSync(file, buf)
    return { name, url: '/imgcanvas/api/legacy/card-asset/' + name, bytes: buf.length }
  }

  const ASSET_URL_RE = /^\/imgcanvas\/api\/legacy\/card-asset\/card-[0-9a-f]{12}\.(png|jpg|jpeg|webp|gif)$/i

  /**
   * 推送台账：记下「这份存档是被工作台追加过卡片的」。
   *
   * 为什么要台账——主画布是「整份文档覆盖式保存」：另一个标签页内存里没有新卡片，
   * 它下一次自动保存会把它们冲掉。所以 /save 时把这些卡片再并回去，直到页面真正读到过它们。
   */
  const PUSH_FILE = path.join(LEG_DIR, 'pushed.json')
  const PUSH_KEEP = 400
  const PUSH_TTL_MS = 30 * 60 * 1000 // 推送后的兜底合并只管半小时，超时就不再「复活」

  function readPushLedger() {
    try {
      const o = JSON.parse(fs.readFileSync(PUSH_FILE, 'utf8'))
      if (o && typeof o === 'object') {
        return { revWindow: o.revWindow || null, pending: Array.isArray(o.pending) ? o.pending : [] }
      }
    } catch {
      /* 没有台账就是空的 */
    }
    return { revWindow: null, pending: [] }
  }

  function writePushLedger(o) {
    try {
      fs.mkdirSync(LEG_DIR, { recursive: true })
      fs.writeFileSync(PUSH_FILE, JSON.stringify(o), 'utf8')
    } catch {
      /* 台账写失败只影响兜底合并，不阻断保存 */
    }
  }

  function docCardIds(doc) {
    const ids = new Set()
    ;(doc && Array.isArray(doc.canvases) ? doc.canvases : []).forEach((c) => {
      ;(c && Array.isArray(c.cards) ? c.cards : []).forEach((cd) => ids.add(Number(cd && cd.id)))
    })
    return ids
  }

  /** 把台账里「页面还没读到过」的卡片并进这份文档；返回并了几张、已在文档里的哪些。 */
  function mergePushedCards(doc) {
    const ledger = readPushLedger()
    const out = { merged: 0, present: [], ledger }
    if (!ledger.pending.length) return out
    const have = docCardIds(doc)
    const canvases = doc && Array.isArray(doc.canvases) ? doc.canvases : []
    const expire = Date.now() - PUSH_TTL_MS
    for (const p of ledger.pending) {
      if (!p || !p.card) continue
      if (Number(p.at) && Number(p.at) < expire) continue // 太久没被读到：不再兜底，免得卡片「删不掉」
      if (have.has(Number(p.card.id))) {
        out.present.push(p.card.id)
        continue
      }
      const cv = canvases.find((c) => c && c.id === p.canvasId) || canvases.find((c) => c && !c.staging) || canvases[0]
      if (!cv) continue
      if (!Array.isArray(cv.cards)) cv.cards = []
      cv.cards.push(p.card)
      have.add(Number(p.card.id))
      out.merged++
    }
    return out
  }

  /** 这份 409 冲突是不是「只有我们推送造成的」——是就放行，让用户的保存照常成功。 */
  function conflictExplainedByPush(baseRev, curRev, ledger) {
    const w = ledger && ledger.revWindow
    return !!(w && baseRev && curRev && w.before === baseRev && w.after === curRev)
  }

  /* -------------------------------------------------------------- 路由 */

  function handle(req, res) {
    let url
    try {
      url = new URL(req.url || '/', 'http://legacy.local')
    } catch {
      return sendJson(res, 400, { ok: false, error: '请求 URL 非法' })
    }
    let pathname
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      return sendJson(res, 400, { ok: false, error: '路径编码非法' })
    }

    // 兼容四种挂载方式：/imgcanvas/api/legacy/*、/api/legacy/*、/legacy/*、直接 /*
    const PREFIXES = ['/imgcanvas/api/legacy', '/api/legacy', '/legacy']
    for (const p of PREFIXES) {
      if (pathname === p || pathname.startsWith(p + '/')) {
        pathname = pathname.slice(p.length) || '/'
        break
      }
    }
    if (!pathname.startsWith('/')) pathname = '/' + pathname

    const method = (req.method || 'GET').toUpperCase()
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Content-Length': '0',
      })
      res.end()
      return
    }

    // ---- 保存（可选建快照）snapshot=auto|force|none ----
    if (pathname === '/save' && method === 'POST') {
      const mode = url.searchParams.get('snapshot') || 'auto'
      const allowEmpty = url.searchParams.get('allowEmpty') === '1'
      const baseRev = url.searchParams.get('baseRev') || ''
      const allowConflict = url.searchParams.get('allowConflict') === '1'
      collectBody(req, MAX_BODY).then((raw) => {
        if (raw.error) return fail(res, 400, '读取请求体失败：' + raw.error.message)
        if (raw.tooLarge) return fail(res, 413, `工程超过 ${Math.round(MAX_BODY / 1048576)}MB 上限`)
        const body = raw.text

        let doc = null
        try {
          doc = JSON.parse(body) // 先校验是合法 JSON，避免把存档写坏
        } catch (e) {
          return fail(res, 400, 'JSON 解析失败：' + e.message)
        }

        // 提示词工作台（Prompt Desk）推过来的卡片：别的标签页内存里没有它们，
        // 整份保存会把它们冲掉 → 这里先并回去，再照常写盘。
        const merge = mergePushedCards(doc)
        let bodyOut = body
        let bytesOut = raw.bytes
        if (merge.merged) {
          bodyOut = JSON.stringify(doc)
          bytesOut = Buffer.byteLength(bodyOut, 'utf8')
        }
        const info = summarizeDoc(doc, bytesOut)
        doc = null // 大存档：统计完立刻放手，别和后面的写盘抢内存

        const curRev = workspaceRev()
        if (baseRev && curRev && !allowConflict && baseRev !== curRev) {
          // 这次 rev 变化如果是我们自己推送造成的，就不是「别人改了」，照常放行
          if (!conflictExplainedByPush(baseRev, curRev, merge.ledger)) {
            let m = { savedAt: null, cards: 0, bytes: 0 }
            try {
              m = metaPayload()
            } catch {
              /* meta 失败不影响冲突应答 */
            }
            return sendJson(res, 409, {
              ok: false,
              conflict: true,
              rev: curRev,
              savedAt: m.savedAt || null,
              cards: m.cards || 0,
              bytes: m.bytes || 0,
              error: '存档已被其他页面更新',
            })
          }
        }

        // 兜底护栏：不给「空画布把几十 MB 存档冲掉」这种事留后门
        let prev = knownCards
        if (prev == null) {
          try {
            prev = metaPayload().cards || 0
          } catch {
            prev = 0
          }
        }
        let rescued = null
        if (info.cards === 0 && prev > 0) {
          if (!allowEmpty) {
            return sendJson(res, 409, {
              ok: false,
              refused: true,
              guardCards: prev,
              error: `拒绝用空画布覆盖已有 ${prev} 张卡片的存档（确实要清空，请在「存档」面板里点「立即保存并建快照」）`,
            })
          }
          rescued = rescueSnapshot() // 用户确认要清空：先把旧存档抄一份
        }

        let writtenRev = null
        try {
          const st = writeAtomic(DATA_FILE, bodyOut)
          if (st) writtenRev = Math.round(st.mtimeMs) + '-' + st.size
          knownCards = info.cards
          summaryCache = { rev: writtenRev, info: { ...info, exists: true, savedAt: new Date().toISOString() } }
        } catch (e) {
          return fail(res, 500, '写入存档失败：' + e.message)
        }

        // 页面已经读到（或自己就带着）推过去的卡片了，台账里对应条目可以撤掉
        if (merge.ledger.pending.length || merge.ledger.revWindow) {
          const w = merge.ledger.revWindow
          // baseRev 正好等于推送后的 rev：这个页面读到过推送结果，缺卡就是它自己删的 → 全部撤掉
          const pageKnew = !!(w && baseRev && w.after === baseRev)
          const drop = new Set(merge.present.map(Number))
          const keep = pageKnew ? [] : merge.ledger.pending.filter((p) => p && p.card && !drop.has(Number(p.card.id)))
          writePushLedger({ revWindow: null, pending: keep })
        }

        // ---- 快照策略：none 不建；force 一定建；auto 要隔够时间且内容大小有变 ----
        let snapshot = null
        let skipped = ''
        const before = listVersions()
        if (mode === 'none') {
          skipped = '本次不建快照'
        } else if (mode !== 'force' && before.length) {
          if (Date.now() - before[0].mtime < SNAPSHOT_GAP_MS) {
            skipped = `距上一份快照不到 ${Math.round(SNAPSHOT_GAP_MS / 60000)} 分钟`
          } else if (before[0].bytes === bytesOut) {
            skipped = '内容大小与最新快照一致'
          }
        }
        if (!snapshot && !skipped) {
          const name = newVersionName()
          try {
            fs.mkdirSync(VER_DIR, { recursive: true })
            fs.writeFileSync(path.join(VER_DIR, name), bodyOut, 'utf8')
            snapshot = { file: name }
            pruneVersions(MAX_VERSIONS)
          } catch (e) {
            skipped = '快照写入失败：' + e.message
          }
        }

        const vs = listVersions()
        sendJson(res, 200, {
          ok: true,
          rev: writtenRev || workspaceRev(),
          bytes: info.bytes,
          canvases: info.canvases,
          cards: info.cards,
          skills: info.skills,
          savedAt: new Date().toISOString(),
          snapshot,
          snapshotSkipped: skipped || null,
          rescued,
          versions: vs.length,
          versionsBytes: vs.reduce((s, v) => s + v.bytes, 0),
        })
      })
      return
    }

    // ---- 工作台推送：先落一张卡片素材（内容寻址，和上面的读接口同一套文件名）----
    if (pathname === '/card-asset' && method === 'POST') {
      collectBody(req, 40 * 1024 * 1024).then((raw) => {
        if (raw.error) return fail(res, 400, '读取请求体失败：' + raw.error.message)
        if (raw.tooLarge) return fail(res, 413, '单张图片超过 40MB 上限')
        let body = null
        try {
          body = JSON.parse(raw.text)
        } catch (e) {
          return fail(res, 400, 'JSON 解析失败：' + e.message)
        }
        try {
          const asset = saveCardAsset(body && (body.data || body.base64), body && body.mime)
          return sendJson(res, 200, { ok: true, name: asset.name, url: asset.url, bytes: asset.bytes })
        } catch (e) {
          return fail(res, 400, (e && e.message) || String(e))
        }
      })
      return
    }

    // ---- 工作台推送：往某张画布追加卡片（服务端整份合并，页面不用参与）----
    if (pathname === '/push' && method === 'POST') {
      collectBody(req, MAX_BODY).then((raw) => {
        if (raw.error) return fail(res, 400, '读取请求体失败：' + raw.error.message)
        if (raw.tooLarge) return fail(res, 413, `请求超过 ${Math.round(MAX_BODY / 1048576)}MB 上限`)
        let body = null
        try {
          body = JSON.parse(raw.text)
        } catch (e) {
          return fail(res, 400, 'JSON 解析失败：' + e.message)
        }
        const incoming = Array.isArray(body && body.cards) ? body.cards : []
        if (!incoming.length) return fail(res, 400, '没有要加的卡片')

        let doc = null
        try {
          doc = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))
        } catch (e) {
          return fail(res, 500, '读存档失败：' + ((e && e.message) || e))
        }
        const canvases = Array.isArray(doc && doc.canvases) ? doc.canvases : []
        if (!canvases.length) return fail(res, 409, '存档里还没有画布')
        const cv = canvases.find((c) => c && c.id === body.canvasId) || canvases.find((c) => c && !c.staging) || canvases[0]
        const cards = Array.isArray(cv.cards) ? cv.cards : (cv.cards = [])

        // 版面：接在所有卡片右边，竖着排一列（页面读档时会自己 fitView，位置只要不压住旧的就够）
        let maxId = 0
        let maxX = null
        let minY = null
        for (const c of cards) {
          const id = Number(c && c.id) || 0
          if (id > maxId) maxId = id
          const cx = Number(c && c.x)
          const cy = Number(c && c.y)
          if (Number.isFinite(cx)) maxX = maxX == null ? cx : Math.max(maxX, cx)
          if (Number.isFinite(cy)) minY = minY == null ? cy : Math.min(minY, cy)
        }
        const hasOrigin = new Set(cards.map((c) => String((c && c.origin) || '')).filter(Boolean))
        let nextId = Math.max(maxId + 1, 900000)
        let x = maxX == null ? 0 : Math.round(maxX + 380)
        let y = minY == null ? 0 : Math.round(minY)
        const added = []
        let skipped = 0
        for (const it of incoming) {
          const dataUrl = String((it && it.dataUrl) || '')
          if (!ASSET_URL_RE.test(dataUrl)) {
            skipped++
            continue
          }
          const origin = String((it && it.origin) || '')
          if (origin && hasOrigin.has(origin) && !body.force) {
            skipped++
            continue
          }
          const w = 340
          const h = Math.max(60, Math.min(2000, Math.round(Number(it && it.h) || 340)))
          const card = {
            id: nextId++,
            x,
            y,
            w,
            h,
            dataUrl,
            prompt: String((it && it.prompt) || ''),
            rawPrompt: String((it && it.rawPrompt) || ''),
            skillName: '',
            origin,
            createdAt: Date.now(),
            model: String((it && it.model) || ''),
            imageId: 'img_pd_' + Date.now().toString(36) + '_' + added.length,
            chatUpdatedAt: 0,
          }
          cards.push(card)
          if (origin) hasOrigin.add(origin)
          added.push(card)
          y += h + 26
        }
        const canvasId = String(cv.id || '')
        const canvasName = String(cv.name || '画布')
        if (!added.length) return sendJson(res, 200, { ok: true, added: 0, skipped, canvasId, canvasName })

        const beforeRev = workspaceRev()
        let st = null
        try {
          st = writeAtomic(DATA_FILE, JSON.stringify(doc))
        } catch (e) {
          return fail(res, 500, '写入存档失败：' + ((e && e.message) || e))
        }
        const afterRev = st ? Math.round(st.mtimeMs) + '-' + st.size : workspaceRev()

        // 台账：页面拿着旧内存整份保存时，这几张会被 /save 并回来（直到它真读到过）
        const ledger = readPushLedger()
        const pending = ledger.pending.concat(added.map((c) => ({ canvasId, card: c, at: Date.now() })))
        writePushLedger({ revWindow: { before: beforeRev, after: afterRev, at: Date.now() }, pending: pending.slice(-PUSH_KEEP) })
        summaryCache = { rev: null, info: null }
        knownCards = (knownCards || 0) + added.length

        return sendJson(res, 200, {
          ok: true,
          added: added.length,
          skipped,
          rev: afterRev,
          canvasId,
          canvasName,
          ids: added.map((c) => c.id),
        })
      })
      return
    }

    // ---- 画布清单（工作台挑目标用：只回名字和数量，不带卡片）----
    if (pathname === '/canvases' && method === 'GET') {
      try {
        const doc = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))
        const cs = (Array.isArray(doc && doc.canvases) ? doc.canvases : []).map((c) => ({
          id: String((c && c.id) || ''),
          name: String((c && c.name) || '画布'),
          cards: Array.isArray(c && c.cards) ? c.cards.length : 0,
          pd: Array.isArray(c && c.cards) ? c.cards.filter((cd) => String((cd && cd.origin) || '').startsWith('pd:')).length : 0,
          staging: !!(c && c.staging),
        }))
        // active：页面最后停在哪张画布（纸面版本的存档会记 activeId，老存档没有）
        const activeId = String((doc && doc.activeId) || '')
        const active = cs.some((c) => c.id === activeId && !c.staging) ? activeId : ''
        return sendJson(res, 200, { ok: true, rev: workspaceRev(), active, canvases: cs })
      } catch (e) {
        return sendJson(res, 200, { ok: false, rev: workspaceRev(), active: '', canvases: [], error: '读存档失败：' + ((e && e.message) || e) })
      }
    }

    // ---- 读取：不带 v 取最新，带 v 取某个快照 ----
    if (pathname === '/load' && method === 'GET') {
      const v = url.searchParams.get('v')
      let file = DATA_FILE
      if (v) {
        if (!VERSION_RE.test(v)) return fail(res, 400, '版本名不合法')
        file = path.join(VER_DIR, v)
      }
      if (!fs.existsSync(file)) {
        return sendJson(res, 200, { ok: true, data: null, version: v || null, rev: workspaceRev() })
      }
      return sendLoadFile(res, file, v || null)
    }

    // ---- 存档信息 ----
    if (pathname === '/meta' && method === 'GET') {
      try {
        return sendJson(res, 200, metaPayload())
      } catch (e) {
        return fail(res, 500, '读取存档信息失败：' + e.message)
      }
    }

    // ---- 模型列表（页面「刷新模型」用；只回精简形状，不透传上游计费字段） ----
    if (pathname === '/models' && method === 'GET') {
      modelsPayload()
        .then((body) => sendJson(res, 200, body))
        .catch((e) => sendJson(res, 200, { ok: true, items: [...FALLBACK_MODELS.map((m) => ({ ...m })), JIMENG_MODEL], source: 'fallback', warning: '模型列表读取失败：' + (e && e.message ? e.message : e) }))
      return
    }

    // ---- 卡片图片（B2 图片外置：card.dataUrl 指向 /legacy/card-asset/<文件>）----
    // 内容寻址（文件名里带 sha256 前 12 位）→ 可以 immutable 长缓存；支持 Range，大图拖动查看才顺
    if (pathname.startsWith('/card-asset/') && (method === 'GET' || method === 'HEAD')) {
      const raw = pathname.slice('/card-asset/'.length)
      let name = ''
      try {
        name = decodeURIComponent(raw)
      } catch {
        return sendJson(res, 400, { ok: false, error: { code: 'BAD_NAME', message: '文件名编码不合法' } })
      }
      // 只允许单层文件名：挡掉 ../、绝对路径、子目录、别的扩展名
      if (!/^card-[0-9a-f]{12}\.(png|jpg|jpeg|webp|gif)$/i.test(name)) {
        return sendJson(res, 400, { ok: false, error: { code: 'BAD_NAME', message: '文件名不合法' } })
      }
      const dir = path.join(LEG_DIR, 'assets')
      const file = path.join(dir, name)
      if (path.dirname(path.resolve(file)) !== path.resolve(dir)) {
        return sendJson(res, 400, { ok: false, error: { code: 'BAD_NAME', message: '文件名不合法' } })
      }
      let st = null
      try {
        st = fs.statSync(file)
      } catch {
        st = null
      }
      if (!st || !st.isFile()) {
        return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '图片不存在：' + name } })
      }
      const ext = name.split('.').pop().toLowerCase()
      const type = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
      const baseHeaders = {
        'Content-Type': type,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Accept-Ranges': 'bytes',
      }
      // Range：拖动/大图查看要靠它
      const range = String(req.headers.range || '')
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
      if (m) {
        let start = m[1] === '' ? null : parseInt(m[1], 10)
        let end = m[2] === '' ? null : parseInt(m[2], 10)
        if (start == null && end != null) {
          // 后缀范围：最后 N 字节
          start = Math.max(0, st.size - end)
          end = st.size - 1
        } else {
          if (start == null) start = 0
          if (end == null || end >= st.size) end = st.size - 1
        }
        if (start > end || start >= st.size) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${st.size}` })
          return res.end()
        }
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Content-Length': String(end - start + 1),
        })
        if (method === 'HEAD') return res.end()
        return fs.createReadStream(file, { start, end }).pipe(res)
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Length': String(st.size) })
      if (method === 'HEAD') return res.end()
      return fs.createReadStream(file).pipe(res)
    }

    // ---- 生成队列（落盘 + 对账）----
    if (pathname === '/queue' && method === 'GET') {
      try {
        const r = reconcileQueue()
        return sendJson(res, 200, { ok: true, items: r.items, reconciled: r.reconciled, updatedAt: readQueue().updatedAt })
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: { code: 'QUEUE_ERROR', message: '读取队列失败：' + ((e && e.message) || e) }, items: [] })
      }
    }
    if (pathname === '/queue' && method === 'POST') {
      collectBody(req, MAX_KEYS_BODY).then((raw) => {
        if (raw.error) return fail(res, 400, '读取请求体失败：' + raw.error.message)
        if (raw.tooLarge) return fail(res, 413, '内容太大')
        let body = null
        try {
          body = JSON.parse(raw.text || '{}')
        } catch (e) {
          return fail(res, 400, 'JSON 解析失败：' + e.message)
        }
        const op = str(body && body.op) || 'upsert'
        const item = (body && (body.item || body.value)) || {}
        try {
          if (op === 'upsert') {
            const w = queueUpsert(item)
            return sendJson(res, 200, { ok: true, items: w.items })
          }
          if (op === 'patch') {
            const w = queuePatch({ ...item, id: item.id || (body && body.id) })
            if (!w) return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '没有这条队列记录' } })
            return sendJson(res, 200, { ok: true, items: w.items })
          }
          return fail(res, 400, 'op 只能是 upsert / patch')
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: { code: 'QUEUE_WRITE', message: '写队列失败：' + ((e && e.message) || e) } })
        }
      })
      return
    }
    if (pathname === '/queue/prune' && method === 'POST') {
      collectBody(req, MAX_KEYS_BODY).then((raw) => {
        let body = null
        try {
          body = raw.text ? JSON.parse(raw.text) : {}
        } catch {
          body = {}
        }
        try {
          const r = pruneQueue(body || {})
          return sendJson(res, 200, { ok: true, removed: r.removed, items: r.items })
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: { code: 'QUEUE_PRUNE', message: String((e && e.message) || e) } })
        }
      })
      return
    }

    // ---- 改词记录（llm-log.jsonl）----
    if (pathname === '/llm/log/clear' && method === 'POST') {
      const ok = clearLlmLog()
      return sendJson(res, ok ? 200 : 500, ok ? { ok: true } : { ok: false, error: { code: 'CLEAR_FAILED', message: '清空失败' } })
    }
    if (pathname === '/llm/log' && method === 'GET') {
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams
      return sendJson(res, 200, llmLogPage(q.get('limit'), q.get('offset')))
    }
    if (pathname.startsWith('/llm/log/')) {
      const logId = decodeURIComponent(pathname.slice('/llm/log/'.length))
      if (method === 'GET') {
        const hit = readLlmLog().find((e) => e.id === logId)
        if (!hit) return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '没有这条记录' } })
        return sendJson(res, 200, { ok: true, item: hit })
      }
      if (method === 'POST') {
        return collectBody(req, MAX_KEYS_BODY).then((raw) => {
          let body = null
          try {
            body = raw.text ? JSON.parse(raw.text) : {}
          } catch {
            body = {}
          }
          const ok = patchLlmLog(logId, body || {})
          return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: { code: 'NOT_FOUND', message: '没有这条记录' } })
        })
      }
    }

    // ---- 文本模型（LLM 代理）：页面里 AI 扩写 / 对话改词都走这里 ----
    // ---- 文本模型通道配置（mode: auto / dsh / custom）----
    if (pathname === '/llm/config' && method === 'GET') {
      llmConfigPayload()
        .then((body) => sendJson(res, 200, body))
        .catch((e) =>
          sendJson(res, 200, {
            ok: false,
            error: { code: 'CONFIG_ERROR', message: scrub('读取文本模型配置失败：' + ((e && e.message) || e)) },
          }),
        )
      return
    }
    if (pathname === '/llm/config' && method === 'POST') {
      collectBody(req, MAX_KEYS_BODY).then((raw) => {
        if (raw.error) return fail(res, 400, '读取请求体失败：' + raw.error.message)
        if (raw.tooLarge) return fail(res, 413, '内容太大')
        let body = null
        try {
          body = JSON.parse(raw.text || '{}')
        } catch (e) {
          return fail(res, 400, 'JSON 解析失败：' + e.message)
        }
        try {
          writeLlmConfig(body || {})
            .then((conf) => sendJson(res, 200, conf))
            .catch((e) => {
              const code = (e && e.code) || 'CONFIG_ERROR'
              const status = code === 'BAD_MODE' ? 400 : 500
              return sendJson(res, status, {
                ok: false,
                error: { code, message: scrub((e && e.message) || String(e)) },
              })
            })
        } catch (e) {
          const code = (e && e.code) || 'CONFIG_ERROR'
          return sendJson(res, code === 'BAD_MODE' ? 400 : 500, {
            ok: false,
            error: { code, message: scrub((e && e.message) || String(e)) },
          })
        }
      })
      return
    }
    if (pathname === '/llm/models' && method === 'GET') {
      llmModelsPayload()
        .then((body) => sendJson(res, 200, body))
        .catch((e) =>
          sendJson(res, 200, {
            ok: true,
            mode: llmConf().mode,
            items: [{ id: LLM_GATEWAY_MODEL, label: LLM_GATEWAY_MODEL }],
            defaultId: LLM_GATEWAY_MODEL,
            upstream: 'fallback',
            warning: '文本模型列表读取失败：' + scrub((e && e.message) || ''),
          }),
        )
      return
    }
    if (pathname === '/llm' && method === 'POST') {
      collectBody(req, LLM_MAX_BODY).then((raw) => {
        if (raw.error) return fail(res, 400, '读取请求体失败：' + raw.error.message)
        if (raw.tooLarge) {
          return fail(res, 413, `消息体超过 ${Math.round(LLM_MAX_BODY / 1048576)}MB 上限（参考图太大就压一下再发）`)
        }
        let payload = null
        try {
          payload = JSON.parse(raw.text || '{}')
        } catch (e) {
          return fail(res, 400, 'JSON 解析失败：' + e.message)
        }
        llmPayload(payload || {})
          .then((body) => sendJson(res, 200, body))
          .catch((e) =>
            sendJson(res, 200, {
              ok: false,
              error: { code: 'PROXY_ERROR', message: scrub('文本模型代理内部错误：' + ((e && e.message) || e)), upstream: 'none' },
            }),
          )
      })
      return
    }

    // ---- 密钥备份：读 / 写 ----
    if (pathname === '/keys' && method === 'GET') {
      return sendJson(res, 200, keysMeta())
    }
    if (pathname === '/keys' && method === 'POST') {
      collectBody(req, MAX_KEYS_BODY).then((raw) => {
        if (raw.error) return fail(res, 400, '读取请求体失败：' + raw.error.message)
        if (raw.tooLarge) return fail(res, 413, '内容太大')
        let payload = null
        try {
          payload = JSON.parse(raw.text || '{}')
        } catch (e) {
          return fail(res, 400, 'JSON 解析失败：' + e.message)
        }
        try {
          const r = saveKeysBackup(payload || {})
          return sendJson(res, 200, { file: rel(KEYS_TXT), ...r })
        } catch (e) {
          return fail(res, 400, e.message)
        }
      })
      return
    }
    // 浏览器里直接看那份明文 txt（记事本打开也行，这里方便点）
    if (pathname === '/keys/text' && method === 'GET') {
      if (!fs.existsSync(KEYS_TXT)) return send(res, 404, '还没有备份文件', 'text/plain; charset=utf-8')
      return send(res, 200, fs.readFileSync(KEYS_TXT), 'text/plain; charset=utf-8')
    }

    // ---- 清理旧快照 ----
    if (pathname === '/versions/prune' && method === 'POST') {
      collectBody(req, 64 * 1024).then((raw) => {
        let keep = 1
        try {
          keep = Math.max(0, parseInt(JSON.parse(raw.text || '{}').keep, 10) || 0)
        } catch {
          keep = 1
        }
        const removed = pruneVersions(keep)
        const vs = listVersions()
        sendJson(res, 200, {
          ok: true,
          removed,
          versions: vs.length,
          versionsBytes: vs.reduce((s, v) => s + v.bytes, 0),
        })
      })
      return
    }

    // ---- 素材库索引（形状照 aigc：{ok:true, ...libX()}，字段一个都不能改） ----
    if (pathname === '/libs/pose' && method === 'GET') {
      try {
        return sendJson(res, 200, { ok: true, ...libPose() })
      } catch (e) {
        return sendJson(res, 200, {
          ok: true,
          total: 0,
          items: [],
          facets: { sys: [], cat: [], angle: [] },
          degraded: true,
          warning: '姿势库索引读取失败：' + e.message,
        })
      }
    }
    if (pathname === '/libs/costume' && method === 'GET') {
      try {
        return sendJson(res, 200, { ok: true, ...libCostume() })
      } catch (e) {
        return sendJson(res, 200, {
          ok: true,
          total: 0,
          items: [],
          facets: { cat: [], items: [], colors: [], details: [] },
          degraded: true,
          warning: '服装库索引读取失败：' + e.message,
        })
      }
    }
    if (pathname === '/libs/depth' && method === 'GET') {
      try {
        return sendJson(res, 200, { ok: true, ...libDepth() })
      } catch (e) {
        return sendJson(res, 200, {
          ok: true,
          total: 0,
          items: [],
          facets: { sys: [], cat: [], angle: [] },
          degraded: true,
          warning: '深度图库索引读取失败：' + e.message,
        })
      }
    }
    if (pathname === '/libs/face' && method === 'GET') {
      try {
        const d = libFace()
        const c = faceCacheStats()
        return sendJson(res, 200, { ok: true, ...d, cache: { count: c.n, mb: +(c.bytes / 1048576).toFixed(1) } })
      } catch (e) {
        return sendJson(res, 200, {
          ok: true,
          total: 0,
          items: [],
          facets: [],
          degraded: true,
          cache: { count: 0, mb: 0 },
          warning: '脸部库索引读取失败：' + e.message,
        })
      }
    }

    // ---- 素材库批量按 id 查缩略图（资产工作台角色卡封面用）----
    if (pathname === '/libs/lookup' && method === 'GET') {
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams
      const ids = (q.get('ids') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 60)
      const PREFIX = { pose: '/assets/pose/', depth: '/assets/depth-t/', costume: '/assets/costume-t/', face: '/assets/face/' }
      const pools = { pose: libPose().items, costume: libCostume().items, face: libFace().items, depth: libDepth().items }
      const map = {}
      for (const id of ids) {
        const kind = id.split('/')[0]
        if (!PREFIX[kind]) continue
        const bare = id.slice(kind.length + 1)
        const hit = pools[kind].find((it) => it.id === bare || it.key === bare)
        if (hit && hit.thumb) map[id] = '/imgcanvas/api/legacy' + PREFIX[kind] + encodeURIComponent(hit.thumb)
      }
      return sendJson(res, 200, { ok: true, map })
    }

    // ---- 素材库图片（别名挂载）----
    for (const [prefix, target] of ASSET_ALIASES) {
      if (!pathname.startsWith(prefix)) continue
      const rest = pathname.slice(prefix.length)
      if (target === 'faceFull') {
        const id = rest.replace(/\.png$/i, '')
        if (!/^[A-Za-z0-9_-]{4,40}$/.test(id)) return fail(res, 400, '素材 id 不合法')
        const hit = faceCached(id)
        if (hit) {
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': String(hit.length),
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=604800, immutable',
            'X-Face-Cache': 'hit',
          })
          return res.end(hit)
        }
        faceFetch(id)
          .then((buf) => {
            res.writeHead(200, {
              'Content-Type': 'image/png',
              'Content-Length': String(buf.length),
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'public, max-age=604800, immutable',
              'X-Face-Cache': 'miss',
            })
            res.end(buf)
          })
          .catch((e) => {
            if (res.headersSent) return res.destroy()
            fail(res, 502, '取原图失败：' + e.message + '（这张还没缓存到本地，首次使用需要联网）')
          })
        return
      }
      return serveFromDir(res, LIB[target], rest)
    }

    return fail(res, 404, `未知接口：${method} ${pathname}`)
  }

  return { handle, paths: { LEG_DIR, DATA_FILE, VER_DIR, KEYS_FILE, KEYS_TXT }, libPaths: LIB }
}

export default createLegacy
