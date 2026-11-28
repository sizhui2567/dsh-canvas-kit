/**
 * store.mjs — 落盘层：画布项目（rev 乐观锁 + op 事务）、设置、预设、素材。
 *
 * 规矩（见 CONTRACT.md §3.1 / §4）：
 *  - 原子写盘：先写 `<file>.<pid>.<rand>.tmp`，再 rename 覆盖，绝不写半截文件。
 *  - 大文件不整份读内存：素材 / 库图一律回 {status, headers, body:Readable}，由 http 层 pipe。
 *  - 路径穿越：safeResolve() 拒绝 `..`、绝对路径、盘符、UNC，并对软链接做 realpath 兜底。
 *  - 画布存档不写任何 API Key：写盘前 stripSecrets() 递归剔除密钥字段（密钥只存 settings.json）。
 *
 * 只用 node: 内置模块。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

/* ------------------------------------------------------------------ 常量 */

export const NODE_TYPES = ['prompt', 'image', 'card', 'gen', 'note']
export const GROUP_COLORS = ['blue', 'purple', 'green', 'orange', 'pink', 'gray']
export const TEMPLATES = ['A', 'B', 'C']

/** 节点默认标题 / 尺寸（前端可以在 node.add 里覆盖）。 */
const NODE_DEFAULTS = {
  prompt: { title: '提示词', w: 320, h: 180 },
  card: { title: '角色卡', w: 320, h: 220 },
  gen: { title: '生成', w: 320, h: 300 },
  image: { title: '图片', w: 320, h: 320 },
  note: { title: '便签', w: 240, h: 160 },
}

/** 项目 / 素材相关的默认目录（可用 settings 覆盖，见 §4）。 */
export const DEFAULT_PROMPT_LIB = '<workspace>/prompt_lib'
export const DEFAULT_AIGC_WORKSPACE = '<aigc>\\data\\workspace.json'
export const DEFAULT_LOOP_DIR = '<workspace>/loop'

export const DEFAULT_SETTINGS = {
  channel: 'auto',
  ratio: '3:4',
  assetRoot: '', // 空 = <dataDir>/assets
  libRoots: {}, // kind → {index, thumbDir, imgDir}
  promptLib: DEFAULT_PROMPT_LIB,
  aigcWorkspace: DEFAULT_AIGC_WORKSPACE,
  loopDir: DEFAULT_LOOP_DIR,
  jimeng: { cdpPort: 9333, genUrl: 'https://jimeng.jianying.com/ai-tool/generate?type=image&workspace=24514758677260' },
  yunfei: { baseUrl: 'https://img.yunfei.best', key: '', model: 'gpt-image-2' },
}

/* ------------------------------------------------------------------ 错误 */

/** 带 HTTP 状态码的业务错误；http.mjs 直接照 status 回。 */
export class ApiError extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.extra = extra
  }
}

/* ------------------------------------------------------------ 基础小工具 */

export function nowMs() {
  return Date.now()
}

/** 取 n 个十六进制字符（默认 8 → 4 字节）。 */
export function randHex(n = 8) {
  return crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n)
}

/** 统一 id 生成：uid('n') → n_1a2b3c4d（契约要求 n_<8hex> 形态）。 */
export function uid(prefix, n = 8) {
  return `${prefix}_${randHex(n)}`
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function deepClone(value) {
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value))
}

/**
 * 剥掉 UTF-8 BOM（`ef bb bf` / U+FEFF）。
 *
 * Windows 上这是常态坑：PowerShell 的 `Set-Content -Encoding UTF8`、`Out-File`、
 * 记事本「另存为 UTF-8」都会在文件头写 BOM，而 `JSON.parse('\uFEFF{...}')` 直接抛
 * `Unexpected token '\uFEFF'`。一旦解析失败又走 fallback，表现就是
 * 「settings.json 明明写了 key，服务却读不到、一切回默认值」这种极难查的 bug。
 * 所以所有读文本的地方统一先过这一道，不靠调用方自觉。
 */
export function stripBom(text) {
  if (typeof text !== 'string') return text
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** 读 JSON；不存在 / 解析失败都回 fallback，绝不抛（存档坏了也不该把服务拖死）。 */
export function readJson(file, fallback = null) {
  try {
    const text = stripBom(fs.readFileSync(file, 'utf8'))
    if (!text.trim()) return fallback
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/** 原子写 JSON：tmp + rename（同目录，rename 才原子）。 */
export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${randHex(6)}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
  return file
}

/** 原子写二进制。 */
export function writeFileAtomic(file, buffer) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${randHex(6)}.tmp`
  fs.writeFileSync(tmp, buffer)
  fs.renameSync(tmp, file)
  return file
}

export function listJsonFiles(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
      .map((e) => e.name)
  } catch {
    return []
  }
}

/** 数字兜底：非有限数一律回默认值。 */
export function numOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 字符串数组化：去掉空值，非数组输入也容忍。 */
export function toStringArray(value) {
  if (Array.isArray(value)) return value.map((v) => String(v ?? '').trim()).filter(Boolean)
  if (value == null || value === '') return []
  return [String(value).trim()].filter(Boolean)
}

export function strOr(value, fallback = '') {
  return typeof value === 'string' ? value : value == null ? fallback : String(value)
}

/* -------------------------------------------------------------- 密钥剔除 */

const SECRET_KEY_RE = /^(api[_-]?key|apikey|key|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|password|passwd|authorization|bearer|yunfei[_-]?key)$/i

/**
 * 递归剔除「值像密钥」的字段。画布 / 角色卡 / 技能写盘前都过一遍，
 * 保证存档里永远不会出现 API Key（契约 §8）。密钥只活在 settings.json。
 */
export function stripSecrets(value, depth = 0) {
  if (value == null || depth > 12) return value
  if (Array.isArray(value)) return value.map((v) => stripSecrets(v, depth + 1))
  if (typeof value !== 'object') return value
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k) && (typeof v === 'string' || typeof v === 'number')) continue
    out[k] = stripSecrets(v, depth + 1)
  }
  return out
}

/* -------------------------------------------------------------- 路径安全 */

const DRIVE_RE = /^[a-zA-Z]:/

/**
 * 把相对路径解析到 root 之下，拒绝一切越界。
 * 抛 ApiError(400) —— 路径穿越属于「请求非法」，不是 500。
 */
export function safeResolve(root, rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new ApiError('缺少路径参数 path', 400)
  const raw = rel.trim().replace(/\\/g, '/')
  if (raw.includes('\0')) throw new ApiError('路径非法：含空字符', 400)
  if (raw.startsWith('/') || DRIVE_RE.test(raw) || raw.startsWith('//')) {
    throw new ApiError('路径非法：不允许绝对路径', 400)
  }
  const segments = raw.split('/').filter((s) => s && s !== '.')
  if (segments.some((s) => s === '..')) throw new ApiError('路径非法：不允许 ..', 400)

  const rootAbs = path.resolve(root)
  const abs = path.resolve(rootAbs, segments.join('/'))
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw new ApiError('路径非法：越出根目录', 400)
  }
  // 软链接兜底：真实路径也必须还在根目录里（文件不存在时跳过，交给调用方判 404）。
  try {
    const realRoot = fs.realpathSync(rootAbs)
    const realAbs = fs.realpathSync(abs)
    if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
      throw new ApiError('路径非法：越出根目录', 400)
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
  }
  return abs
}

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
}

export function mimeOf(file) {
  return MIME[path.extname(String(file || '')).toLowerCase()] || 'application/octet-stream'
}

const MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
}

export function extFromMime(mime) {
  return MIME_EXT[String(mime || '').toLowerCase()] || ''
}

/** 图片字节流的统一返回形状（契约 §4：libFile / assetFile 用）。 */
export function fileResponse(absPath, { cache = 'public, max-age=60' } = {}) {
  const stat = fs.statSync(absPath)
  return {
    status: 200,
    headers: {
      'Content-Type': mimeOf(absPath),
      'Content-Length': String(stat.size),
      'Cache-Control': cache,
      ...(mimeOf(absPath) === 'image/svg+xml' ? {
        'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        'X-Content-Type-Options': 'nosniff',
      } : {}),
    },
    body: fs.createReadStream(absPath),
  }
}

export function jsonError(status, message, extra = {}) {
  const payload = Buffer.from(JSON.stringify({ ok: false, error: message, ...extra }), 'utf8')
  return {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(payload.length) },
    body: payload,
  }
}

/* ---------------------------------------------------------------- 画布本体 */

export function emptyCanvas() {
  return { version: 1, view: { x: 0, y: 0, k: 1 }, nodes: [], edges: [], groups: [] }
}

/** 存档里 canvas 缺字段也补全，坏档不至于让整个项目打不开。 */
export function normalizeCanvas(input) {
  const canvas = input && typeof input === 'object' ? input : {}
  const view = canvas.view && typeof canvas.view === 'object' ? canvas.view : {}
  return {
    version: numOr(canvas.version, 1),
    view: { x: numOr(view.x, 0), y: numOr(view.y, 0), k: numOr(view.k, 1) || 1 },
    nodes: Array.isArray(canvas.nodes) ? canvas.nodes.filter((n) => n && typeof n === 'object') : [],
    edges: Array.isArray(canvas.edges) ? canvas.edges.filter((e) => e && typeof e === 'object') : [],
    groups: Array.isArray(canvas.groups) ? canvas.groups.filter((g) => g && typeof g === 'object') : [],
  }
}

/* ---------------------------------------------------------------- 工厂 */

/**
 * @param {{dataDir:string}} options
 */
export function createStore({ dataDir }) {
  const root = path.resolve(dataDir)
  const dirs = {
    root,
    projects: path.join(root, 'projects'),
    cards: path.join(root, 'cards'),
    skills: path.join(root, 'skills'),
    assets: path.join(root, 'assets'),
    jobs: path.join(root, 'jobs'),
    cache: path.join(root, 'cache'),
  }
  for (const dir of Object.values(dirs)) ensureDir(dir)

  const settingsFile = path.join(dirs.root, 'settings.json')
  const presetsFile = path.join(dirs.root, 'presets.json')

  /* 每个项目一把串行锁：并发 op 不会互相覆盖 rev（进程内）。 */
  const locks = new Map()
  function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve()
    const next = prev.then(fn, fn)
    locks.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    )
    return next
  }

  /* ------------------------------------------------------------- 设置 */

  function readSettingsRaw() {
    const saved = readJson(settingsFile, {}) || {}
    return {
      ...deepClone(DEFAULT_SETTINGS),
      ...saved,
      libRoots: { ...(saved.libRoots || {}) },
      jimeng: { ...DEFAULT_SETTINGS.jimeng, ...(saved.jimeng || {}) },
      yunfei: { ...DEFAULT_SETTINGS.yunfei, ...(saved.yunfei || {}) },
    }
  }

  /** 对外（HTTP / 前端）可见的设置：密钥只报 hasKey。 */
  function publicSettings() {
    const s = readSettingsRaw()
    return {
      channel: s.channel,
      ratio: s.ratio,
      assetRoot: s.assetRoot || dirs.assets,
      libRoots: s.libRoots,
      promptLib: s.promptLib,
      aigcWorkspace: s.aigcWorkspace,
      loopDir: s.loopDir,
      jimeng: { cdpPort: numOr(s.jimeng.cdpPort, 9333), genUrl: strOr(s.jimeng.genUrl) },
      yunfei: { baseUrl: strOr(s.yunfei.baseUrl), hasKey: Boolean(s.yunfei.key), model: strOr(s.yunfei.model, 'gpt-image-2') },
    }
  }

  /**
   * POST /settings：只认契约 §3 的字段（外加 aigcWorkspace / loopDir / libRoots / promptLib）。
   * 密钥落 settings.json，绝不进画布存档。
   */
  function saveSettings(patch = {}) {
    const next = readSettingsRaw()
    const p = patch && typeof patch === 'object' ? patch : {}
    if (p.channel != null) next.channel = ['auto', 'jimeng', 'yunfei'].includes(p.channel) ? p.channel : next.channel
    if (p.ratio != null && String(p.ratio).trim()) next.ratio = String(p.ratio).trim()
    if (p.yunfeiKey != null) next.yunfei.key = String(p.yunfeiKey)
    if (p.yunfeiBaseUrl != null && String(p.yunfeiBaseUrl).trim()) next.yunfei.baseUrl = String(p.yunfeiBaseUrl).trim()
    if (p.yunfeiModel != null && String(p.yunfeiModel).trim()) next.yunfei.model = String(p.yunfeiModel).trim()
    if (p.jimengGenUrl != null && String(p.jimengGenUrl).trim()) next.jimeng.genUrl = String(p.jimengGenUrl).trim()
    if (p.cdpPort != null) next.jimeng.cdpPort = numOr(p.cdpPort, next.jimeng.cdpPort)
    if (p.promptLib != null) next.promptLib = strOr(p.promptLib, next.promptLib)
    if (p.aigcWorkspace != null) next.aigcWorkspace = strOr(p.aigcWorkspace, next.aigcWorkspace)
    if (p.loopDir != null) next.loopDir = strOr(p.loopDir, next.loopDir)
    if (p.assetRoot != null) next.assetRoot = strOr(p.assetRoot, next.assetRoot)
    if (p.libRoots && typeof p.libRoots === 'object') next.libRoots = { ...next.libRoots, ...p.libRoots }
    writeJsonAtomic(settingsFile, next)
    return { saved: true, settings: publicSettings() }
  }

  /* ------------------------------------------------------------- 项目 */

  function projectFile(id) {
    const safe = String(id || '').replace(/[^a-zA-Z0-9._-]/g, '')
    if (!safe) throw new ApiError('项目 id 非法', 400)
    return path.join(dirs.projects, `${safe}.json`)
  }

  function makeProjectId() {
    const d = new Date()
    const p2 = (n) => String(n).padStart(2, '0')
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
    const clock = `${p2(d.getHours())}${p2(d.getMinutes())}`
    return `p_${stamp}_${clock}_${randHex(4)}`
  }

  /* 项目元信息缓存：列项目时不必把每份 canvas 都重新解析。 */
  const metaCache = new Map()

  function readProjectFile(file) {
    return readJson(file, null)
  }

  function projectMeta(id, file) {
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      return null
    }
    const hit = metaCache.get(id)
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.meta
    const project = readProjectFile(file)
    if (!project) return null
    const canvas = normalizeCanvas(project.canvas)
    const coverNode = canvas.nodes.find((n) => n && n.image && n.image.url)
    const meta = {
      id: project.id || id,
      name: strOr(project.name, '未命名画布'),
      updatedAt: numOr(project.updatedAt, stat.mtimeMs),
      rev: numOr(project.rev, 0),
      cover: coverNode ? String(coverNode.image.url) : '',
    }
    metaCache.set(id, { mtimeMs: stat.mtimeMs, size: stat.size, meta })
    return meta
  }

  function listProjects() {
    const items = []
    for (const name of listJsonFiles(dirs.projects)) {
      const id = name.replace(/\.json$/i, '')
      const meta = projectMeta(id, path.join(dirs.projects, name))
      if (meta) items.push(meta)
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt)
    return { items }
  }

  function createProject({ name, from } = {}) {
    const id = makeProjectId()
    let canvas = emptyCanvas()
    let title = strOr(name, '').trim() || '未命名画布'
    if (from) {
      const src = readProjectFile(projectFile(from))
      if (src) {
        canvas = normalizeCanvas(deepClone(src.canvas))
        if (!strOr(name, '').trim()) title = `${strOr(src.name, '未命名画布')} 副本`
      }
    }
    const now = nowMs()
    const project = {
      id,
      name: title,
      createdAt: now,
      updatedAt: now,
      rev: 1,
      canvas,
    }
    writeJsonAtomic(projectFile(id), stripSecrets(project))
    metaCache.delete(id)
    return project
  }

  function getProject(id) {
    const project = readProjectFile(projectFile(id))
    if (!project) throw new ApiError(`画布不存在：${id}`, 404)
    const canvas = normalizeCanvas(project.canvas)
    return {
      ...project,
      id: project.id || String(id),
      name: strOr(project.name, '未命名画布'),
      rev: numOr(project.rev, 0),
      createdAt: numOr(project.createdAt, 0),
      updatedAt: numOr(project.updatedAt, 0),
      canvas,
    }
  }

  function getProjectMeta(id) {
    const meta = projectMeta(String(id), projectFile(id))
    if (!meta) throw new ApiError(`画布不存在：${id}`, 404)
    return { rev: meta.rev, updatedAt: meta.updatedAt }
  }

  function deleteProject(id) {
    const file = projectFile(id)
    if (!fs.existsSync(file)) return { ok: false, error: `画布不存在：${id}` }
    fs.unlinkSync(file)
    metaCache.delete(String(id))
    return { ok: true }
  }

  /* ------------------------------------------------------------ op 应用 */

  function requireObject(value, what) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(`${what} 必须是对象`, 400)
    return value
  }

  function requireId(op, what = 'id') {
    const id = op[what]
    if (typeof id !== 'string' || !id.trim()) throw new ApiError(`op.${what} 缺失或非字符串`, 400)
    return id
  }

  function normalizeNode(input, generateId) {
    const raw = requireObject(input, 'node')
    const type = strOr(raw.type, '')
    if (!NODE_TYPES.includes(type)) throw new ApiError(`node.type 非法：${type || '(空)'}，应为 ${NODE_TYPES.join('|')}`, 400)
    const defaults = NODE_DEFAULTS[type]
    const node = { ...raw }
    node.id = raw.id != null && String(raw.id).trim() ? String(raw.id) : generateId()
    node.type = type
    node.title = strOr(raw.title, defaults.title)
    node.x = numOr(raw.x, 0)
    node.y = numOr(raw.y, 0)
    node.w = numOr(raw.w, defaults.w)
    node.h = numOr(raw.h, defaults.h)
    node.text = strOr(raw.text, '')
    if (raw.cardId != null) node.cardId = String(raw.cardId)
    if (raw.image && typeof raw.image === 'object') node.image = { ...raw.image }
    if (raw.params && typeof raw.params === 'object') node.params = { ...raw.params }
    if (raw.job && typeof raw.job === 'object') node.job = { ...raw.job }
    if (raw.ui && typeof raw.ui === 'object') node.ui = { ...raw.ui }
    return node
  }

  /** patch 里这几个是对象字段，做一层合并而不是整块替换（前端常只改一个键）。 */
  const MERGE_KEYS = ['ui', 'params', 'image', 'job']

  function applyOneOp(canvas, op) {
    if (!op || typeof op !== 'object') throw new ApiError('op 必须是对象', 400)
    const name = strOr(op.op, '')
    const nodeIndex = (id) => canvas.nodes.findIndex((n) => n && n.id === id)

    switch (name) {
      case 'node.add': {
        const node = normalizeNode(op.node, () => uid('n'))
        if (nodeIndex(node.id) >= 0) throw new ApiError(`node id 已存在：${node.id}`, 400)
        canvas.nodes.push(node)
        return { id: node.id }
      }
      case 'node.update': {
        const id = requireId(op)
        const idx = nodeIndex(id)
        if (idx < 0) throw new ApiError(`node 不存在：${id}`, 400)
        const patch = requireObject(op.patch, 'op.patch')
        if (patch.id != null && String(patch.id) !== id) throw new ApiError('不允许通过 patch 改 id', 400)
        if (patch.type != null && !NODE_TYPES.includes(String(patch.type))) {
          throw new ApiError(`node.type 非法：${patch.type}`, 400)
        }
        const node = canvas.nodes[idx]
        for (const [k, v] of Object.entries(patch)) {
          if (k === 'id') continue
          if (MERGE_KEYS.includes(k) && v && typeof v === 'object' && !Array.isArray(v)) {
            node[k] = { ...(node[k] && typeof node[k] === 'object' ? node[k] : {}), ...v }
          } else {
            node[k] = v
          }
        }
        for (const k of ['x', 'y', 'w', 'h']) if (k in patch) node[k] = numOr(node[k], 0)
        return { id }
      }
      case 'node.move': {
        const id = requireId(op)
        const idx = nodeIndex(id)
        if (idx < 0) throw new ApiError(`node 不存在：${id}`, 400)
        if (!Number.isFinite(Number(op.x)) || !Number.isFinite(Number(op.y))) {
          throw new ApiError('node.move 需要有限数字 x / y', 400)
        }
        canvas.nodes[idx].x = Number(op.x)
        canvas.nodes[idx].y = Number(op.y)
        return { id }
      }
      case 'node.remove': {
        const id = requireId(op)
        const idx = nodeIndex(id)
        // 删不存在的节点当作幂等成功（前端重复删除不该炸），但级联清理照做。
        if (idx >= 0) canvas.nodes.splice(idx, 1)
        canvas.edges = canvas.edges.filter((e) => e && e.from && e.to && e.from.node !== id && e.to.node !== id)
        for (const group of canvas.groups) {
          if (Array.isArray(group.nodeIds)) group.nodeIds = group.nodeIds.filter((x) => x !== id)
        }
        return { id }
      }
      case 'edge.add': {
        const input = requireObject(op.edge, 'op.edge')
        const from = requireObject(input.from, 'edge.from')
        const to = requireObject(input.to, 'edge.to')
        if (!from.node || nodeIndex(String(from.node)) < 0) throw new ApiError(`edge.from.node 不存在：${from.node}`, 400)
        if (!to.node || nodeIndex(String(to.node)) < 0) throw new ApiError(`edge.to.node 不存在：${to.node}`, 400)
        const fromPort = strOr(from.port, 'any')
        const toPort = strOr(to.port, 'any')
        const dup = canvas.edges.find(
          (e) =>
            e &&
            e.from &&
            e.to &&
            e.from.node === String(from.node) &&
            strOr(e.from.port, 'any') === fromPort &&
            e.to.node === String(to.node) &&
            strOr(e.to.port, 'any') === toPort,
        )
        if (dup) return { id: dup.id, existing: true } // 同方向重复连线幂等
        const id = input.id != null && String(input.id).trim() ? String(input.id) : uid('e')
        if (canvas.edges.some((e) => e && e.id === id)) return { id, existing: true }
        canvas.edges.push({ ...input, id, from: { node: String(from.node), port: fromPort }, to: { node: String(to.node), port: toPort } })
        return { id }
      }
      case 'edge.remove': {
        const id = requireId(op)
        canvas.edges = canvas.edges.filter((e) => !(e && e.id === id))
        return { id }
      }
      case 'group.add': {
        const input = requireObject(op.group, 'op.group')
        const id = input.id != null && String(input.id).trim() ? String(input.id) : uid('g')
        if (canvas.groups.some((g) => g && g.id === id)) throw new ApiError(`group id 已存在：${id}`, 400)
        const color = GROUP_COLORS.includes(strOr(input.color, '')) ? strOr(input.color) : 'gray'
        const nodeIds = toStringArray(input.nodeIds).filter((nid) => nodeIndex(nid) >= 0)
        canvas.groups.push({ ...input, id, title: strOr(input.title, '组'), color, nodeIds })
        return { id }
      }
      case 'group.update': {
        const id = requireId(op)
        const idx = canvas.groups.findIndex((g) => g && g.id === id)
        if (idx < 0) throw new ApiError(`group 不存在：${id}`, 400)
        const patch = requireObject(op.patch, 'op.patch')
        const group = canvas.groups[idx]
        for (const [k, v] of Object.entries(patch)) {
          if (k === 'id') continue
          if (k === 'nodeIds') group.nodeIds = toStringArray(v).filter((nid) => nodeIndex(nid) >= 0)
          else if (k === 'color') group.color = GROUP_COLORS.includes(strOr(v, '')) ? strOr(v) : group.color
          else group[k] = v
        }
        return { id }
      }
      case 'group.remove': {
        const id = requireId(op)
        canvas.groups = canvas.groups.filter((g) => !(g && g.id === id))
        return { id }
      }
      case 'view.set': {
        const view = requireObject(op.view, 'op.view')
        const x = numOr(view.x, canvas.view.x)
        const y = numOr(view.y, canvas.view.y)
        const k = numOr(view.k, canvas.view.k)
        if (k <= 0) throw new ApiError('view.k 必须大于 0', 400)
        canvas.view = { x, y, k }
        return { view: canvas.view }
      }
      default:
        throw new ApiError(`未知 op：${name || '(空)'}`, 400)
    }
  }

  /**
   * 应用一批 op —— 事务语义：在克隆出来的 canvas 上跑，任一 op 抛错就整批放弃，
   * 原存档一个字节都不动（契约 §3.1）。成功后 rev+1、updatedAt=now、原子写盘。
   */
  function applyOps(id, { baseRev, ops } = {}) {
    return withLock(String(id), () => {
      const file = projectFile(id)
      const project = readProjectFile(file)
      if (!project) throw new ApiError(`画布不存在：${id}`, 404)

      const currentRev = numOr(project.rev, 0)
      if (baseRev != null && Number(baseRev) !== currentRev) {
        return { ok: false, stale: true, rev: currentRev }
      }

      const list = Array.isArray(ops) ? ops : []
      const canvas = normalizeCanvas(deepClone(project.canvas))
      for (let i = 0; i < list.length; i += 1) {
        try {
          applyOneOp(canvas, list[i])
        } catch (error) {
          const detail = error instanceof ApiError ? error.message : String(error?.message ?? error)
          throw new ApiError(`第 ${i + 1} 个 op 非法（${strOr(list[i]?.op, '?')}）：${detail}`, 400)
        }
      }

      const next = {
        ...project,
        id: project.id || String(id),
        canvas,
        rev: currentRev + 1,
        updatedAt: nowMs(),
      }
      writeJsonAtomic(file, stripSecrets(next))
      metaCache.delete(String(id))
      return { ok: true, rev: next.rev, canvas }
    })
  }

  /* ------------------------------------------------------------- 预设 */

  function presets() {
    const raw = readJson(presetsFile, [])
    return Array.isArray(raw) ? raw : []
  }

  function savePresets(items) {
    writeJsonAtomic(presetsFile, Array.isArray(items) ? items : [])
    return presets()
  }

  /* ------------------------------------------------------------- 素材 */

  function assetsRoot() {
    const s = readSettingsRaw()
    return s.assetRoot ? path.resolve(s.assetRoot) : dirs.assets
  }

  function assetItem(absPath, base) {
    const rel = path.relative(base, absPath).split(path.sep).join('/')
    let stat
    try {
      stat = fs.statSync(absPath)
    } catch {
      return null
    }
    const name = path.basename(absPath)
    const source = /^up_/i.test(name) || rel.split('/')[0] === '_upload' ? 'upload' : 'output'
    const encoded = rel.split('/').map(encodeURIComponent).join('/')
    return {
      key: rel,
      name,
      source,
      url: `/imgcanvas/api/assets/file?path=${encoded}`,
      mtime: stat.mtimeMs,
      size: stat.size,
    }
  }

  function walkAssets(dir, base, out) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) walkAssets(abs, base, out)
      else if (entry.isFile()) {
        const item = assetItem(abs, base)
        if (item) out.push(item)
      }
    }
  }

  function listAssets(query = {}) {
    const base = assetsRoot()
    ensureDir(base)
    const q = query && typeof query === 'object' ? query : {}
    const keyword = strOr(q.q, '').trim().toLowerCase()
    const source = strOr(q.source, '').trim()
    const projectId = strOr(q.projectId, '').trim()

    const items = []
    walkAssets(base, base, items)
    const filtered = items.filter((item) => {
      if (source && item.source !== source) return false
      if (projectId && !item.key.startsWith(`${projectId}/`)) return false
      if (keyword && !`${item.key} ${item.name}`.toLowerCase().includes(keyword)) return false
      return true
    })
    filtered.sort((a, b) => b.mtime - a.mtime)
    return { root: base, items: filtered }
  }

  function safeSegment(value, fallback = '_adhoc') {
    const clean = String(value ?? '')
      .replace(/[^a-zA-Z0-9._-]/g, '')
      .replace(/^\.+/, '')
    return clean || fallback
  }

  function safeFileName(value) {
    const base = path.basename(String(value ?? '').replace(/\\/g, '/'))
    const clean = base.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').replace(/^\.+/, '')
    return clean || 'upload'
  }

  /** POST /assets：rename / delete / upload。返回 {ok, items}。 */
  function assetOp(payload = {}) {
    const op = strOr(payload.op, '')
    const base = assetsRoot()
    ensureDir(base)

    if (op === 'upload') {
      const data = strOr(payload.data, '')
      if (!data) return { ok: false, error: 'upload 需要 data（base64 或 dataURL）' }
      const m = /^data:([^;]+);base64,([\s\S]*)$/.exec(data)
      const mime = m ? m[1] : strOr(payload.mime, 'image/png')
      const b64 = (m ? m[2] : data).replace(/\s+/g, '')
      let buffer
      try {
        buffer = Buffer.from(b64, 'base64')
      } catch {
        return { ok: false, error: 'upload 的 base64 解析失败' }
      }
      if (!buffer.length) return { ok: false, error: 'upload 内容为空' }
      if (buffer.length > 40 * 1024 * 1024) return { ok: false, error: 'upload 单文件超过 40MB' }
      const folder = path.join(base, safeSegment(payload.projectId))
      const rawName = safeFileName(payload.name || `upload${extFromMime(mime) || '.png'}`)
      const fileName = `up_${randHex(8)}_${rawName}`
      const abs = path.join(folder, fileName)
      writeFileAtomic(abs, buffer)
      const item = assetItem(abs, base)
      const items = listAssets({ projectId: payload.projectId }).items
      return { ok: true, items: item ? [item, ...items.filter((i) => i.key !== item.key)] : items }
    }

    if (op === 'rename') {
      const from = safeResolve(base, payload.path)
      if (!fs.existsSync(from)) return { ok: false, error: '文件不存在' }
      const nextName = safeFileName(payload.name)
      const to = path.join(path.dirname(from), nextName)
      if (to !== from && fs.existsSync(to)) return { ok: false, error: '同名文件已存在' }
      fs.renameSync(from, to)
      return { ok: true, items: listAssets({}).items }
    }

    if (op === 'delete') {
      const target = safeResolve(base, payload.path)
      if (!fs.existsSync(target)) return { ok: false, error: '文件不存在' }
      fs.unlinkSync(target)
      return { ok: true, items: listAssets({}).items }
    }

    return { ok: false, error: `未知 op：${op || '(空)'}（应为 rename|delete|upload）` }
  }

  /** GET /assets/file：只读流，路径穿越由 safeResolve 拦。 */
  function assetFile(relPath) {
    const base = assetsRoot()
    ensureDir(base)
    const abs = safeResolve(base, relPath)
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return jsonError(404, '素材不存在')
    return fileResponse(abs)
  }

  /* ------------------------------------------------------------- 任务 */

  function jobFile(jid) {
    const safe = safeSegment(jid, '')
    if (!safe) return null
    return path.join(dirs.jobs, `${safe}.json`)
  }

  function readJob(jid) {
    const file = jobFile(jid)
    if (!file) return null
    return readJson(file, null)
  }

  function latestJob() {
    let best = null
    let bestM = -1
    for (const name of listJsonFiles(dirs.jobs)) {
      const file = path.join(dirs.jobs, name)
      try {
        const stat = fs.statSync(file)
        if (stat.mtimeMs > bestM) {
          const parsed = readJson(file, null)
          if (parsed) {
            bestM = stat.mtimeMs
            best = parsed
          }
        }
      } catch {
        /* 跳过读不到的任务文件 */
      }
    }
    return best
  }

  return {
    root,
    dirs,
    // 设置
    settings: readSettingsRaw,
    publicSettings,
    saveSettings,
    // 项目
    listProjects,
    createProject,
    getProject,
    getProjectMeta,
    deleteProject,
    applyOps,
    // 预设
    presets,
    savePresets,
    // 素材
    assetsRoot,
    listAssets,
    assetOp,
    assetFile,
    // 任务（gen 未注入时的兜底查询）
    readJob,
    latestJob,
  }
}
