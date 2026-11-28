/**
 * 生图画布 · 全屏网页版 —— 应用逻辑
 * ---------------------------------------------------------------------------
 * 约束（见 CONTRACT.md §3 / §10）：
 *   - 零依赖、零构建、不引 CDN；原生 ES module。
 *   - 所有请求同源 fetch('/imgcanvas/api' + path)。
 *   - 本文件顶层**不访问** document / window（可在 node 里直接 import 做纯函数测试）；
 *     一切 DOM 操作收在 mount() → boot() 之内。
 *
 * 结构：
 *   §1 常量
 *   §2 纯函数（导出，node 可测）
 *   §3 api()（错误映射：409 → stale）
 *   §4 mount() / boot()（DOM、渲染、交互、自动保存、出图）
 */

/* ==========================================================================
   §1 常量
   ========================================================================== */

export const API_BASE = '/imgcanvas/api'

export const ZOOM_MIN = 0.15
export const ZOOM_MAX = 4
export const GRID_SIZE = 24

export const MAX_REFS = 8
export const LIB_PAGE = 24

export const VIEW_DEBOUNCE_MS = 600
export const OPS_DEBOUNCE_MS = 160
export const META_POLL_MS = 4000
export const JOB_POLL_MS = 2000
export const JOB_POLL_MAX = 900

export const NODE_TYPES = ['prompt', 'image', 'card', 'gen', 'note']

export const NODE_TYPE_LABELS = {
  prompt: '提示词',
  image: '图片',
  card: '角色卡',
  gen: '生成',
  note: '便签',
}

export const NODE_DEFAULTS = {
  prompt: { w: 320, h: 190, title: '提示词' },
  image: { w: 300, h: 260, title: '图片' },
  card: { w: 320, h: 230, title: '角色卡' },
  gen: { w: 340, h: 300, title: '生成' },
  note: { w: 260, h: 150, title: '便签' },
}

/** 端口硬约定（CONTRACT §2.2）：in 在左，out 在右。 */
export const PORTS = {
  prompt: { in: ['any'], out: ['text'] },
  card: { in: ['any'], out: ['text', 'image'] },
  gen: { in: ['text', 'image'], out: ['image'] },
  image: { in: ['any'], out: ['image'] },
  note: { in: [], out: [] },
}

/** 角色卡的八个槽位（检查器里逐段全文展示）。 */
export const CARD_SLOTS = ['face', 'hair', 'makeup', 'outfit', 'pose', 'scene', 'light', 'camera']

export const SLOT_LABELS = {
  face: '脸',
  hair: '发型',
  makeup: '妆造',
  outfit: '服装',
  pose: '姿势',
  scene: '场景',
  light: '光线',
  camera: '镜头',
}

export const CHANNELS = [
  { value: 'auto', label: '自动' },
  { value: 'jimeng', label: '即梦' },
  { value: 'yunfei', label: 'yunfei' },
]

export const RATIOS = ['3:4', '1:1', '4:3', '9:16', '16:9', '2:3']

export const LIB_KINDS = [
  { value: 'pose', label: '姿势' },
  { value: 'costume', label: '服装' },
  { value: 'face', label: '脸' },
  { value: 'depth', label: '深度' },
]

/** node.update 里这几个键做一层合并（与服务端 MERGE_KEYS 一致）。 */
export const MERGE_KEYS = ['ui', 'params', 'image', 'job']

const SVG_NS = 'http://www.w3.org/2000/svg'

/* ==========================================================================
   §2 纯函数
   ========================================================================== */

function isObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function str(v, fallback = '') {
  if (v == null) return fallback
  const s = String(v)
  return s.length ? s : fallback
}

/** 折行压缩成单行并截到 max 个字符（只在「摘要行」用，正文一律全文）。 */
export function truncateText(text, max = 80) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max).replace(/[，,。.；;、：:\s]+$/u, '')
  return `${cut}…`
}

/** 随机 id（n_ / e_ / g_ + 8 位 hex）。 */
export function makeId(prefix = 'n') {
  const bytes = new Uint8Array(4)
  const c = globalThis.crypto
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes)
  else for (let i = 0; i < 4; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${prefix}_${hex}`
}

/* -------------------------------------------------- 视口变换 ---------- */

export function clampZoom(k) {
  const n = Number(k)
  if (!Number.isFinite(n) || n <= 0) return 1
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, n))
}

/** 屏幕坐标（相对画布容器）→ 世界坐标。 */
export function screenToWorld(view, sx, sy) {
  const k = clampZoom(view?.k ?? 1)
  return { x: (num(sx) - num(view?.x)) / k, y: (num(sy) - num(view?.y)) / k }
}

/** 世界坐标 → 屏幕坐标（相对画布容器）。 */
export function worldToScreen(view, wx, wy) {
  const k = clampZoom(view?.k ?? 1)
  return { x: num(wx) * k + num(view?.x), y: num(wy) * k + num(view?.y) }
}

/**
 * 以屏幕上某点为锚缩放：缩放前后该点下方的世界坐标不变。
 * factor 是「乘数」（>1 放大）。
 */
export function zoomAt(view, sx, sy, factor) {
  const k0 = clampZoom(view?.k ?? 1)
  const k = clampZoom(k0 * num(factor, 1))
  const anchor = { x: (num(sx) - num(view?.x)) / k0, y: (num(sy) - num(view?.y)) / k0 }
  return { k, x: num(sx) - anchor.x * k, y: num(sy) - anchor.y * k }
}

/** 把一组节点框进给定视口尺寸（留 padding），返回新的 view。 */
export function fitView(nodes, width, height, padding = 90) {
  const list = (Array.isArray(nodes) ? nodes : []).filter(
    (n) => isObj(n) && Number.isFinite(Number(n.x)) && Number.isFinite(Number(n.y)),
  )
  const w = Math.max(1, num(width, 1))
  const h = Math.max(1, num(height, 1))
  if (!list.length) return { x: w / 2, y: h / 2, k: 1 }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const n of list) {
    const size = nodeSize(n)
    minX = Math.min(minX, num(n.x))
    minY = Math.min(minY, num(n.y))
    maxX = Math.max(maxX, num(n.x) + size.w)
    maxY = Math.max(maxY, num(n.y) + size.h)
  }
  const bw = Math.max(1, maxX - minX)
  const bh = Math.max(1, maxY - minY)
  const pad = Math.max(0, num(padding, 0))
  const k = clampZoom(Math.min((w - pad * 2) / bw, (h - pad * 2) / bh, 2))
  return { k, x: (w - bw * k) / 2 - minX * k, y: (h - bh * k) / 2 - minY * k }
}

/* -------------------------------------------------- 节点几何 ---------- */

export function nodeSize(node) {
  const d = NODE_DEFAULTS[node?.type] || NODE_DEFAULTS.note
  const w = num(node?.w, 0) > 0 ? num(node?.w) : d.w
  const h = num(node?.h, 0) > 0 ? num(node?.h) : d.h
  return { w, h }
}

/**
 * 端口在**世界坐标**里的中心点。
 * side='out' → 右边缘 x+w；side='in' → 左边缘 x。
 * 多个端口沿高度均分：第 i 个在 (i+1)/(n+1) 处。
 */
export function portPos(node, port, side) {
  const size = nodeSize(node)
  const x = num(node?.x)
  const y = num(node?.y)
  const names = (PORTS[node?.type] || {})[side] || []
  const idx = Math.max(0, names.indexOf(port))
  const count = names.length || 1
  const ratio = count === 1 ? 0.5 : (idx + 1) / (count + 1)
  return { x: side === 'out' ? x + size.w : x, y: y + size.h * ratio }
}

/** 贝塞尔连线路径（出→入）。 */
export function edgePath(a, b) {
  const p1 = { x: num(a?.x), y: num(a?.y) }
  const p2 = { x: num(b?.x), y: num(b?.y) }
  const dx = Math.max(40, Math.abs(p2.x - p1.x) * 0.5)
  return `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}`
}

/* -------------------------------------------------- 画布 op ---------- */

/** 深拷贝一份画布（只到需要的层级）。 */
export function cloneCanvas(canvas) {
  const base = isObj(canvas) ? canvas : {}
  const view = isObj(base.view) ? base.view : {}
  return {
    version: num(base.version, 1),
    view: { x: num(view.x, 0), y: num(view.y, 0), k: clampZoom(view.k ?? 1) },
    nodes: Array.isArray(base.nodes) ? base.nodes.filter(isObj).map((n) => ({ ...n })) : [],
    edges: Array.isArray(base.edges) ? base.edges.filter(isObj).map((e) => ({ ...e })) : [],
    groups: Array.isArray(base.groups)
      ? base.groups.filter(isObj).map((g) => ({ ...g, nodeIds: Array.isArray(g.nodeIds) ? g.nodeIds.slice() : [] }))
      : [],
  }
}

/** 连线的「方向指纹」：同方向重复连线视为同一条（幂等）。 */
export function edgeSignature(edge) {
  const from = isObj(edge?.from) ? edge.from : {}
  const to = isObj(edge?.to) ? edge.to : {}
  return `${str(from.node)}|${str(from.port, 'any')}|${str(to.node)}|${str(to.port, 'any')}`
}

function nextLocalId(prefix, list) {
  const used = new Set((Array.isArray(list) ? list : []).map((x) => str(x?.id)))
  let n = (Array.isArray(list) ? list.length : 0) + 1
  while (used.has(`${prefix}_l${n}`)) n += 1
  return `${prefix}_l${n}`
}

function findNodeIn(canvas, id) {
  return canvas.nodes.find((n) => n.id === id)
}

function applyOneOpLocal(canvas, op) {
  const name = str(op?.op)
  switch (name) {
    case 'node.add': {
      const src = isObj(op.node) ? op.node : null
      if (!src || !NODE_TYPES.includes(str(src.type))) return
      if (findNodeIn(canvas, src.id)) return
      const d = NODE_DEFAULTS[src.type]
      const node = {
        id: str(src.id, makeId('n')),
        type: src.type,
        title: str(src.title, d.title),
        x: num(src.x, 0),
        y: num(src.y, 0),
        w: num(src.w, d.w),
        h: num(src.h, d.h),
        text: str(src.text, ''),
      }
      if (src.cardId != null) node.cardId = String(src.cardId)
      if (isObj(src.image)) node.image = { ...src.image }
      if (isObj(src.params)) node.params = { ...src.params }
      if (isObj(src.job)) node.job = { ...src.job }
      if (isObj(src.ui)) node.ui = { ...src.ui }
      canvas.nodes.push(node)
      return
    }
    case 'node.update': {
      const node = findNodeIn(canvas, str(op.id))
      if (!node) return
      const patch = isObj(op.patch) ? op.patch : {}
      for (const [k, v] of Object.entries(patch)) {
        if (k === 'id') continue
        if (MERGE_KEYS.includes(k) && isObj(v)) {
          node[k] = { ...(isObj(node[k]) ? node[k] : {}), ...v }
        } else {
          node[k] = v
        }
      }
      return
    }
    case 'node.move': {
      const node = findNodeIn(canvas, str(op.id))
      if (!node) return
      node.x = num(op.x, node.x)
      node.y = num(op.y, node.y)
      return
    }
    case 'node.remove': {
      const id = str(op.id)
      canvas.nodes = canvas.nodes.filter((n) => n.id !== id)
      // 级联：相关连线、分组里的引用一起清掉
      canvas.edges = canvas.edges.filter((e) => str(e?.from?.node) !== id && str(e?.to?.node) !== id)
      for (const g of canvas.groups) g.nodeIds = g.nodeIds.filter((nid) => nid !== id)
      return
    }
    case 'edge.add': {
      const edge = isObj(op.edge) ? op.edge : null
      if (!edge) return
      const from = isObj(edge.from) ? edge.from : null
      const to = isObj(edge.to) ? edge.to : null
      if (!from || !to) return
      if (!findNodeIn(canvas, str(from.node)) || !findNodeIn(canvas, str(to.node))) return
      const sig = edgeSignature(edge)
      if (canvas.edges.some((e) => edgeSignature(e) === sig)) return // 幂等
      canvas.edges.push({
        id: str(edge.id, nextLocalId('e', canvas.edges)),
        from: { node: str(from.node), port: str(from.port, 'any') },
        to: { node: str(to.node), port: str(to.port, 'any') },
      })
      return
    }
    case 'edge.remove': {
      const id = str(op.id)
      canvas.edges = canvas.edges.filter((e) => e.id !== id)
      return
    }
    case 'group.add': {
      const g = isObj(op.group) ? op.group : null
      if (!g) return
      const id = str(g.id, nextLocalId('g', canvas.groups))
      if (canvas.groups.some((x) => x.id === id)) return
      canvas.groups.push({
        ...g,
        id,
        nodeIds: (Array.isArray(g.nodeIds) ? g.nodeIds : []).filter((nid) => Boolean(findNodeIn(canvas, nid))),
      })
      return
    }
    case 'group.update': {
      const g = canvas.groups.find((x) => x.id === str(op.id))
      if (!g) return
      const patch = isObj(op.patch) ? op.patch : {}
      for (const [k, v] of Object.entries(patch)) {
        if (k === 'id') continue
        if (k === 'nodeIds') g.nodeIds = (Array.isArray(v) ? v : []).filter((nid) => Boolean(findNodeIn(canvas, nid)))
        else g[k] = v
      }
      return
    }
    case 'group.remove': {
      const id = str(op.id)
      canvas.groups = canvas.groups.filter((g) => g.id !== id)
      return
    }
    case 'view.set': {
      const v = isObj(op.view) ? op.view : {}
      canvas.view = {
        x: num(v.x, canvas.view.x),
        y: num(v.y, canvas.view.y),
        k: clampZoom(num(v.k, canvas.view.k)),
      }
      return
    }
    default:
  }
}

/**
 * 在本地应用一批 op（乐观更新），返回**新** canvas，不改动入参。
 * 与服务端 store.applyOps 的语义对齐（含级联删边、连线幂等）。
 */
export function applyOpsLocal(canvas, ops) {
  const next = cloneCanvas(canvas)
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!isObj(op)) continue
    applyOneOpLocal(next, op)
  }
  return next
}

/* -------------------------------------------------- rev / job --------- */

/**
 * 服务端 rev 与本地 rev 不一致就该重载。
 * pending > 0 表示本地还有没发出去的 op，此时服务端 rev 落后是正常的，不重载。
 */
export function shouldReload(localRev, serverRev, pending = 0) {
  if (num(pending, 0) > 0) return false
  const a = Number(localRev)
  const b = Number(serverRev)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  return b !== a
}

/** job.error 可能是字符串，也可能是 {code,message}；统一取可读文案。 */
export function jobErrorText(job) {
  const e = job?.error
  if (e == null) return ''
  if (typeof e === 'string') return e
  if (isObj(e)) {
    const message = str(e.message)
    if (message) return message
    try {
      return JSON.stringify(e)
    } catch {
      return String(e)
    }
  }
  return String(e)
}

/**
 * 把 /job 的返回映射成 gen 节点的 node.update patch。
 * 返回 { status, done, ok, patch }：
 *   done=false → 还在跑，只更新 job 进度（本地刷新即可）
 *   done=true  → 出结果（ok=true 写 image；ok=false 写 error 文案，可重试）
 */
export function jobToNodePatch(job, nodeId = '') {
  const status = str(job?.status, 'unknown')
  const jobId = str(job?.jobId ?? job?.jid)
  const progress = Math.max(0, Math.min(100, Math.round(num(job?.progress, 0))))
  const channel = str(job?.channel)

  const jobRef = { jobId, status, progress }
  if (channel) jobRef.channel = channel

  const base = { status, nodeId }

  if (status === 'done') {
    const out = Array.isArray(job?.outputs) ? job.outputs[0] : null
    if (!isObj(out) || !str(out.url)) {
      const message = '任务已完成，但没有拿到产物'
      return {
        ...base,
        done: true,
        ok: false,
        patch: {
          job: { ...jobRef, status: 'error', progress: 100, error: message },
          ui: { error: message, updatedAt: Date.now() },
        },
      }
    }
    const image = {
      url: String(out.url),
      width: Math.round(num(out.width, 0)),
      height: Math.round(num(out.height, 0)),
    }
    const ui = { error: '', updatedAt: Date.now() }
    if (str(out.path)) ui.path = String(out.path)
    if (str(job?.modelUsed)) ui.modelUsed = String(job.modelUsed)
    if (str(job?.fallbackFrom)) ui.fallbackFrom = String(job.fallbackFrom)
    return {
      ...base,
      done: true,
      ok: true,
      image,
      patch: { job: { ...jobRef, progress: 100 }, image, ui },
    }
  }

  if (status === 'error') {
    const message = jobErrorText(job) || '生成失败'
    return {
      ...base,
      done: true,
      ok: false,
      patch: {
        job: { ...jobRef, status: 'error', error: message },
        ui: { error: message, updatedAt: Date.now() },
      },
    }
  }

  return { ...base, done: false, ok: false, patch: { job: jobRef } }
}

/* -------------------------------------------------- 库 / refs -------- */

/** 拼 /libs/{kind} 的查询串（分页用 offset=已加载条数）。 */
export function libsQuery({ kind = 'pose', q = '', group = '', limit = LIB_PAGE, offset = 0 } = {}) {
  const params = new URLSearchParams()
  if (str(q)) params.set('q', str(q))
  if (str(group)) params.set('group', str(group))
  params.set('limit', String(Math.max(1, Math.trunc(num(limit, LIB_PAGE)))))
  params.set('offset', String(Math.max(0, Math.trunc(num(offset, 0)))))
  return `/libs/${encodeURIComponent(str(kind, 'pose'))}?${params.toString()}`
}

/**
 * 往参考图列表里加一个（去重 + 上限 MAX_REFS）。
 * 返回 { refs, added, duplicate, full }。
 */
export function addRef(refs, url, max = MAX_REFS) {
  // 先清洗既有列表：去空白、去非字符串、去重复
  const list = []
  for (const item of Array.isArray(refs) ? refs : []) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (value && !list.includes(value)) list.push(value)
  }
  const value = String(url ?? '').trim()
  if (!value) return { refs: list, added: false, duplicate: false, full: false }
  if (list.includes(value)) return { refs: list, added: false, duplicate: true, full: false }
  const cap = Math.max(1, Math.trunc(num(max, MAX_REFS)))
  if (list.length >= cap) return { refs: list, added: false, duplicate: false, full: true }
  return { refs: [...list, value], added: true, duplicate: false, full: false }
}

/* -------------------------------------------------- 角色卡摘要 ------- */

/** 数据里有的槽位自带「服装：」这种前缀，摘要里再套一层标签就会变成「服装：服装：…」。 */
function stripLabelPrefix(text, labels) {
  let out = text
  for (const label of labels) {
    out = out.replace(new RegExp(`^\\s*${label}\\s*[:：]\\s*`), '')
  }
  return out
}

/**
 * 角色卡节点的三行摘要：脸 / 服装 / 风格（styleAnchors）。
 * 每行由 CSS 做 2 行截断；全文在右侧检查器。
 */
export function cardSummaryLines(card, max = 80) {
  const c = isObj(card) ? card : {}
  const anchors = Array.isArray(c.styleAnchors) ? c.styleAnchors.filter((x) => typeof x === 'string' && x.trim()) : []
  const style = anchors.length ? anchors.join(' / ') : str(c.style)
  return [
    { key: 'face', label: '脸', text: truncateText(stripLabelPrefix(str(c.face), ['脸', '面部', '长相']), max) },
    { key: 'outfit', label: '服装', text: truncateText(stripLabelPrefix(str(c.outfit), ['服装', '穿着', '服饰']), max) },
    { key: 'style', label: '风格', text: truncateText(style, max) },
  ]
}

/** 角色卡在节点/抽屉里显示的名字。 */
export function cardTitle(card, fallback = '角色卡') {
  const c = isObj(card) ? card : {}
  return str(c.name, str(fallback))
}

/* ==========================================================================
   §3 api() —— 同源请求 + 错误映射
   ========================================================================== */

export class ApiError extends Error {
  constructor(message, status = 0, code = '', extra = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    if (isObj(extra)) Object.assign(this, extra)
  }
}

/**
 * api('/projects', {method:'POST', body:{...}})
 * 成功返回解析后的 JSON；失败抛 ApiError。
 * 409 / {stale:true} → ApiError.code='STALE'，带 .stale 与 .rev。
 */
export async function api(path, options = {}) {
  const method = str(options.method, 'GET').toUpperCase()
  const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch : null)
  if (!fetchImpl) throw new ApiError('当前环境没有 fetch', 0, 'NO_FETCH')

  const init = { method }
  if (options.body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = JSON.stringify(options.body)
  }

  let res
  try {
    res = await fetchImpl(`${API_BASE}${path}`, init)
  } catch (error) {
    throw new ApiError(`网络请求失败：${String(error?.message ?? error)}`, 0, 'NETWORK')
  }

  let raw = ''
  try {
    raw = typeof res.text === 'function' ? await res.text() : ''
  } catch {
    raw = ''
  }
  let payload = null
  if (raw) {
    try {
      payload = JSON.parse(raw)
    } catch {
      payload = null
    }
  }

  const status = num(res.status, 0)
  const body = isObj(payload) ? payload : {}

  if (status === 409 || body.stale === true) {
    throw new ApiError(str(body.error, '画布已被其他地方更新'), 409, 'STALE', {
      stale: true,
      rev: num(body.rev, 0),
    })
  }

  if (!res.ok) {
    const message = str(body.error) || `请求失败（HTTP ${status || '?'}）`
    throw new ApiError(message, status, str(body.code), { payload: body })
  }

  if (body.ok === false) {
    throw new ApiError(str(body.error, '操作失败'), status, str(body.code), { payload: body, notWired: Boolean(body.notWired) })
  }

  return payload
}

/* ==========================================================================
   §4 浏览器侧
   ========================================================================== */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue
    if (k === 'class') node.className = String(v)
    else if (k === 'style' && isObj(v)) Object.assign(node.style, v)
    else if (k === 'text') node.textContent = String(v)
    else if (k === 'dataset' && isObj(v)) Object.assign(node.dataset, v)
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v)
    else node.setAttribute(k, v === true ? '' : String(v))
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue
    const isNode = typeof Node !== 'undefined' && child instanceof Node
    node.append(isNode ? child : document.createTextNode(String(child)))
  }
  return node
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null) continue
    node.setAttribute(k, String(v))
  }
  return node
}

/** 挂载整个应用。node 环境下调用会直接返回 null（不做任何 DOM 访问）。 */
export function mount() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null
  try {
    return boot()
  } catch (error) {
    renderFatal(error)
    return null
  }
}

function renderFatal(error) {
  if (typeof document === 'undefined') return
  const text = String(error?.stack || error?.message || error)
  const box = document.createElement('div')
  box.style.cssText =
    'position:fixed;inset:0;z-index:9999;background:#0d1015;color:#ffb8b2;padding:24px;overflow:auto;font:13px/1.6 ui-monospace,Consolas,monospace;white-space:pre-wrap'
  box.textContent = `生图画布启动失败\n\n${text}\n\n请刷新页面重试。`
  document.body.append(box)
}

function boot() {
  const $ = (id) => document.getElementById(id)

  const dom = {
    projectSelect: $('projectSelect'),
    btnNew: $('btnNew'),
    lightJimeng: $('lightJimeng'),
    lightYunfei: $('lightYunfei'),
    saveState: $('saveState'),
    btnDrawer: $('btnDrawer'),
    btnFit: $('btnFit'),
    btnZoomOut: $('btnZoomOut'),
    btnZoomIn: $('btnZoomIn'),
    zoomLabel: $('zoomLabel'),
    btnReset: $('btnReset'),
    btnInspector: $('btnInspector'),
    drawer: $('drawer'),
    drawerTabs: $('drawerTabs'),
    btnDrawerClose: $('btnDrawerClose'),
    drawerBody: $('drawerBody'),
    viewport: $('viewport'),
    world: $('world'),
    nodes: $('nodesLayer'),
    edgeLayer: $('edgeLayer'),
    marquee: $('marquee'),
    nodeMenu: $('nodeMenu'),
    toast: $('toast'),
    errorBar: $('errorBar'),
    errorText: $('errorText'),
    btnRetry: $('btnRetry'),
    btnErrorClose: $('btnErrorClose'),
    emptyState: $('emptyState'),
    inspector: $('inspector'),
    btnInspectorClose: $('btnInspectorClose'),
    inspectorBody: $('inspectorBody'),
  }

  /* ---------------------------------------------------- 状态 ---------- */

  const state = {
    projectId: '',
    projectName: '',
    rev: 0,
    canvas: cloneCanvas(null),
    selection: new Set(),
    selectedEdge: '',
    drawer: 'cards',
    inspectorOpen: true,
    inspectorLocked: false,
    pending: [],
    inFlight: false,
    flushTimer: 0,
    viewTimer: 0,
    metaTimer: 0,
    polls: new Map(),
    cardCache: new Map(),
    cardPending: new Set(),
    cards: [],
    cardsQ: '',
    cardsTag: '',
    skills: [],
    skillId: '',
    assets: [],
    assetsQ: '',
    libs: {},
    libKind: 'pose',
    measured: new Map(),
    nodeEls: new Map(),
    connect: null,
    retry: null,
    saveTimer: 0,
  }

  let resizeObserver = null
  let tempPath = null

  /* ---------------------------------------------------- 小工具 -------- */

  const getNode = (id) => state.canvas.nodes.find((n) => n.id === id) || null

  function nodeBox(node) {
    const size = nodeSize(node)
    const m = state.measured.get(node.id)
    return { x: num(node.x), y: num(node.y), w: size.w, h: num(m?.h, 0) > 0 ? m.h : size.h }
  }

  function viewportRect() {
    return dom.viewport.getBoundingClientRect()
  }

  function centerWorld() {
    return screenToWorld(state.canvas.view, dom.viewport.clientWidth / 2, dom.viewport.clientHeight / 2)
  }

  function toast(message, ms = 2600) {
    dom.toast.textContent = String(message || '')
    dom.toast.hidden = false
    clearTimeout(toast._timer)
    toast._timer = setTimeout(() => {
      dom.toast.hidden = true
    }, ms)
  }

  function showError(message, retry) {
    dom.errorText.textContent = String(message || '出错了')
    dom.errorBar.hidden = false
    state.retry = typeof retry === 'function' ? retry : null
    dom.btnRetry.hidden = !state.retry
  }

  function hideError() {
    dom.errorBar.hidden = true
    state.retry = null
  }

  function setSaveState(kind) {
    dom.saveState.dataset.state = kind
    dom.saveState.textContent = kind === 'saving' ? '保存中…' : kind === 'error' ? '保存失败' : '已保存'
  }

  /* ---------------------------------------------------- 视口 ---------- */

  function applyWorldTransform() {
    const view = state.canvas.view
    dom.world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`
    dom.viewport.style.backgroundSize = `${GRID_SIZE * view.k}px ${GRID_SIZE * view.k}px`
    dom.viewport.style.backgroundPosition = `${view.x}px ${view.y}px`
    dom.zoomLabel.textContent = `${Math.round(view.k * 100)}%`
  }

  function setView(next, save = true) {
    // 直接改 view（避免每帧深拷贝整份画布）；真正落盘走 view.set op
    const view = state.canvas.view
    view.x = num(next?.x, view.x)
    view.y = num(next?.y, view.y)
    view.k = clampZoom(next?.k ?? view.k)
    applyWorldTransform()
    if (save) scheduleViewSave()
  }

  function scheduleViewSave() {
    clearTimeout(state.viewTimer)
    state.viewTimer = setTimeout(() => {
      enqueue([{ op: 'view.set', view: state.canvas.view }], VIEW_DEBOUNCE_MS)
    }, VIEW_DEBOUNCE_MS)
  }

  function fitToView() {
    const nodes = state.canvas.nodes.map((n) => {
      const box = nodeBox(n)
      return { ...n, w: box.w, h: box.h }
    })
    setView(fitView(nodes, dom.viewport.clientWidth, dom.viewport.clientHeight, 90), true)
  }

  function zoomBy(factor) {
    const rect = viewportRect()
    setView(zoomAt(state.canvas.view, rect.width / 2, rect.height / 2, factor), true)
  }

  /* ---------------------------------------------------- 保存 ---------- */

  function applyLocal(ops) {
    state.canvas = applyOpsLocal(state.canvas, ops)
  }

  function enqueue(ops, delay = OPS_DEBOUNCE_MS) {
    const list = (Array.isArray(ops) ? ops : []).filter(Boolean)
    if (!list.length) return
    if (!state.projectId) return
    state.pending.push(...list)
    setSaveState('saving')
    clearTimeout(state.flushTimer)
    state.flushTimer = setTimeout(flushOps, Math.max(40, num(delay, OPS_DEBOUNCE_MS)))
  }

  /** 本地生效 + 立即入队（结构变更走这里）。 */
  function commit(ops, delay = OPS_DEBOUNCE_MS) {
    const list = (Array.isArray(ops) ? ops : []).filter(Boolean)
    if (!list.length) return
    applyLocal(list)
    renderNodes()
    renderEdges()
    renderInspector()
    enqueue(list, delay)
  }

  async function flushOps() {
    clearTimeout(state.flushTimer)
    if (!state.projectId) return
    if (state.inFlight) {
      state.flushTimer = setTimeout(flushOps, 260)
      return
    }
    if (!state.pending.length) {
      setSaveState('saved')
      return
    }

    const batch = state.pending
    state.pending = []
    state.inFlight = true
    setSaveState('saving')

    try {
      const res = await api(`/projects/${encodeURIComponent(state.projectId)}/ops`, {
        method: 'POST',
        body: { baseRev: state.rev, ops: batch },
      })
      state.rev = num(res?.rev, state.rev)
      const serverCanvas = isObj(res?.canvas) ? res.canvas : state.canvas
      state.canvas = state.pending.length ? applyOpsLocal(serverCanvas, state.pending) : cloneCanvas(serverCanvas)
      renderNodes()
      renderEdges()
      renderInspector()
      setSaveState(state.pending.length ? 'saving' : 'saved')
    } catch (error) {
      if (error?.stale) {
        state.pending = []
        toast('画布已被其他地方更新，已重新载入', 3600)
        await loadProject(state.projectId)
      } else {
        state.pending = [...batch, ...state.pending]
        setSaveState('error')
        showError(`保存失败：${error?.message || error}`, flushOps)
      }
    } finally {
      state.inFlight = false
      // 还有没发出去的（比如 stale 之后的本地改动）就再排一次
      if (state.pending.length) {
        clearTimeout(state.flushTimer)
        state.flushTimer = setTimeout(flushOps, 300)
      }
    }
  }

  /* ---------------------------------------------------- 渲染：节点 ---- */

  function nodeSignature(node) {
    try {
      return JSON.stringify({ ...node, job: node.job ? { ...node.job, progress: 0 } : null })
    } catch {
      return `${node.id}:${Math.random()}`
    }
  }

  function chips(tags, extraClass = '') {
    const wrap = el('div', { class: `chips ${extraClass}` })
    for (const tag of Array.isArray(tags) ? tags : []) {
      const t = str(tag)
      if (t) wrap.append(el('span', { class: 'chip chip-static', text: t }))
    }
    return wrap
  }

  function imgBox(image, extraClass = '') {
    const box = el('div', { class: `img-box ${extraClass}` })
    const img = el('img', { src: str(image?.url), alt: '', loading: 'lazy', draggable: 'false' })
    img.addEventListener('error', () => {
      box.classList.add('broken')
      box.append(el('span', { class: 'img-err', text: '图片加载失败（文件可能已被移动）' }))
    })
    box.append(img)
    return box
  }

  function nodeBody(node) {
    const body = el('div', { class: 'node-body' })

    if (node.type === 'prompt' || node.type === 'note') {
      const text = str(node.text)
      body.append(el('div', { class: 'node-text', text: text || '（空）双击节点在右侧检查器里编辑' }))
      return body
    }

    if (node.type === 'image') {
      if (node.image?.url) body.append(imgBox(node.image))
      else body.append(el('div', { class: 'node-hint', text: '（还没有图片）' }))
      const url = str(node.image?.url)
      if (url) body.append(el('div', { class: 'img-caption', text: url.replace('/imgcanvas/api/assets/file?path=', '') }))
      return body
    }

    if (node.type === 'card') {
      const card = node.cardId ? state.cardCache.get(node.cardId) : null
      body.append(el('div', { class: 'card-name', text: cardTitle(card, str(node.title, '角色卡')) }))
      if (card) {
        for (const line of cardSummaryLines(card)) {
          body.append(
            el(
              'div',
              { class: 'card-line' },
              el('b', { text: `${line.label}：` }),
              line.text || '—',
            ),
          )
        }
        const tags = Array.isArray(card.tags) ? card.tags : []
        if (tags.length) body.append(chips(tags))
      } else if (node.cardId) {
        body.append(el('div', { class: 'node-hint', text: '正在读取角色卡…' }))
      } else {
        body.append(el('div', { class: 'node-hint', text: '（没有绑定角色卡）' }))
      }

      const row = el('div', { class: 'gen-actions' })
      const expand = el('button', { class: 'btn btn-sm', text: '展开提示词' })
      expand.addEventListener('click', (e) => {
        e.stopPropagation()
        expandCardNode(node.id)
      })
      const gen = el('button', { class: 'btn btn-sm', text: '生成' })
      gen.addEventListener('click', (e) => {
        e.stopPropagation()
        genFromCardNode(node.id)
      })
      row.append(expand, gen)
      body.append(row)
      return body
    }

    // gen
    const params = isObj(node.params) ? node.params : {}
    const controls = el('div', { class: 'gen-controls' })

    const channel = el('select', { class: 'ctl', title: '通道' })
    for (const c of CHANNELS) channel.append(el('option', { value: c.value, text: c.label }))
    channel.value = str(params.channel, 'auto')
    channel.addEventListener('change', () => patchParams(node.id, { channel: channel.value }))
    channel.addEventListener('pointerdown', (e) => e.stopPropagation())

    const ratio = el('select', { class: 'ctl', title: '比例' })
    for (const r of RATIOS) ratio.append(el('option', { value: r, text: r }))
    ratio.value = str(params.ratio, '3:4')
    ratio.addEventListener('change', () => patchParams(node.id, { ratio: ratio.value }))
    ratio.addEventListener('pointerdown', (e) => e.stopPropagation())

    const count = el('select', { class: 'ctl', title: '张数' })
    for (const n of [1, 2, 3, 4]) count.append(el('option', { value: String(n), text: `${n} 张` }))
    count.value = String(Math.max(1, num(params.count, 1)))
    count.addEventListener('change', () => patchParams(node.id, { count: num(count.value, 1) }))
    count.addEventListener('pointerdown', (e) => e.stopPropagation())

    controls.append(channel, ratio, count)
    body.append(controls)

    const actions = el('div', { class: 'gen-actions' })
    const running = state.polls.has(node.id)
    const run = el('button', { class: `btn btn-sm ${running ? '' : 'btn-primary'}`, text: running ? '生成中…' : '生成' })
    run.disabled = running
    run.addEventListener('click', (e) => {
      e.stopPropagation()
      runGenNode(node.id)
    })
    actions.append(run)
    const refs = Array.isArray(params.refs) ? params.refs : []
    actions.append(el('span', { class: 'gen-refs', text: `参考图 ${refs.length}/${MAX_REFS}` }))
    body.append(actions)

    if (str(node.text)) body.append(el('div', { class: 'node-text gen-prompt', text: node.text }))
    else body.append(el('div', { class: 'node-hint', text: '提示词为空：在检查器里填写，或连一条提示词/角色卡节点' }))

    body.append(el('div', { class: 'gen-status', dataset: { role: 'gen-status' } }))
    if (node.image?.url) body.append(imgBox(node.image, 'gen-thumb'))
    return body
  }

  function buildNode(node) {
    const box = nodeBox(node)
    const root = el('div', {
      class: `node node-${node.type}`,
      dataset: { id: node.id },
      style: { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px` },
    })

    const head = el('div', { class: 'node-head' })
    head.append(el('span', { class: `node-type type-${node.type}`, text: NODE_TYPE_LABELS[node.type] || node.type }))
    head.append(el('div', { class: 'node-title', text: str(node.title, NODE_TYPE_LABELS[node.type] || '') }))
    root.append(head)
    root.append(nodeBody(node))

    for (const side of ['in', 'out']) {
      const names = (PORTS[node.type] || {})[side] || []
      names.forEach((port, i) => {
        const top = names.length === 1 ? 50 : ((i + 1) / (names.length + 1)) * 100
        root.append(
          el('span', {
            class: `port port-${side}`,
            dataset: { node: node.id, port, side },
            style: { top: `${top}%` },
            title: `${side === 'in' ? '入' : '出'}端口 · ${port}`,
          }),
        )
      })
    }

    return root
  }

  function renderNodes() {
    const seen = new Set()
    for (const node of state.canvas.nodes) {
      seen.add(node.id)
      const sig = nodeSignature(node)
      const existing = state.nodeEls.get(node.id)
      if (existing && existing.dataset.sig === sig) continue
      const fresh = buildNode(node)
      fresh.dataset.sig = sig
      if (existing) existing.replaceWith(fresh)
      else dom.nodes.append(fresh)
      state.nodeEls.set(node.id, fresh)
      if (resizeObserver) resizeObserver.observe(fresh)
    }
    for (const [id, nodeEl] of state.nodeEls) {
      if (seen.has(id)) continue
      if (resizeObserver) resizeObserver.unobserve(nodeEl)
      nodeEl.remove()
      state.nodeEls.delete(id)
      state.measured.delete(id)
    }
    applySelection()
    for (const node of state.canvas.nodes) {
      updateNodeLive(node)
      if (node.type === 'card' && node.cardId && !state.cardCache.has(node.cardId)) ensureCard(node.cardId)
    }
  }

  /** 只刷新节点里的「动态区」（进度 / 错误 / 结果），不重建 DOM。 */
  function updateNodeLive(node) {
    if (!node) return
    const nodeEl = state.nodeEls.get(node.id)
    if (!nodeEl) return
    const slot = nodeEl.querySelector('[data-role="gen-status"]')
    if (!slot) return
    slot.textContent = ''
    const job = isObj(node.job) ? node.job : {}
    const ui = isObj(node.ui) ? node.ui : {}
    const errorText = str(ui.error) || str(job.error)

    if (errorText) {
      slot.append(el('div', { class: 'gen-err', text: errorText }))
      return
    }
    if (job.status === 'queued' || job.status === 'running') {
      const pct = Math.max(0, Math.min(100, Math.round(num(job.progress, 0))))
      slot.append(
        el('div', { class: 'gen-line', text: `${job.status === 'queued' ? '排队中' : '生成中'} · ${pct}%` }),
        el('div', { class: 'bar' }, el('i', { style: { width: `${pct}%` } })),
      )
      if (str(job.jobId)) slot.append(el('div', { class: 'gen-meta', text: `任务 ${job.jobId}` }))
      return
    }
    if (job.status === 'done') {
      const parts = ['已完成']
      if (str(job.channel)) parts.push(`通道 ${job.channel}`)
      if (str(ui.modelUsed)) parts.push(`模型 ${ui.modelUsed}`)
      if (str(ui.fallbackFrom)) parts.push(`（${ui.fallbackFrom} 降级而来）`)
      slot.append(el('div', { class: 'gen-line ok', text: parts.join(' · ') }))
    }
  }

  /** 强制下次 renderNodes 重建这个节点（用于按钮态、进度等不体现在 sig 里的变化）。 */
  function invalidateNode(nodeId) {
    const nodeEl = state.nodeEls.get(nodeId)
    if (nodeEl) nodeEl.dataset.sig = ''
  }

  /** 角色卡数据到货后，把引用它的 card 节点标记为需要重建（sig 只看节点自身，不看缓存）。 */
  function invalidateCardNodes(cardId) {
    for (const node of state.canvas.nodes) {
      if (node.type !== 'card') continue
      if (cardId && node.cardId !== cardId) continue
      invalidateNode(node.id)
    }
  }

  function applySelection() {
    for (const [id, nodeEl] of state.nodeEls) nodeEl.classList.toggle('sel', state.selection.has(id))
  }

  /* ---------------------------------------------------- 渲染：连线 ---- */

  function renderEdges() {
    dom.edgeLayer.textContent = ''
    for (const edge of state.canvas.edges) {
      const fromNode = getNode(str(edge?.from?.node))
      const toNode = getNode(str(edge?.to?.node))
      if (!fromNode || !toNode) continue
      const p1 = portPos({ ...fromNode, ...nodeBox(fromNode) }, str(edge.from.port, 'any'), 'out')
      const p2 = portPos({ ...toNode, ...nodeBox(toNode) }, str(edge.to.port, 'any'), 'in')

      const path = svgEl('path', {
        d: edgePath(p1, p2),
        class: `edge${state.selectedEdge === edge.id ? ' sel' : ''}`,
      })
      path.addEventListener('pointerdown', (event) => {
        event.stopPropagation()
        state.selectedEdge = edge.id
        state.selection.clear()
        applySelection()
        renderEdges()
        renderInspector()
      })
      dom.edgeLayer.append(path)

      const dot = svgEl('circle', {
        cx: (p1.x + p2.x) / 2,
        cy: (p1.y + p2.y) / 2,
        r: 7,
        class: 'edge-dot',
      })
      dot.addEventListener('pointerdown', (event) => {
        event.stopPropagation()
        removeEdge(edge.id)
      })
      dom.edgeLayer.append(dot)
    }

    if (tempPath) {
      if (state.connect) dom.edgeLayer.append(tempPath)
      else tempPath.remove()
    }
  }

  /* ---------------------------------------------------- 抽屉 ---------- */

  function setDrawer(tab) {
    state.drawer = tab
    dom.drawer.classList.toggle('collapsed', !tab)
    for (const btn of dom.drawerTabs.querySelectorAll('.tab')) {
      btn.classList.toggle('active', btn.dataset.tab === tab)
    }
    if (tab) renderDrawer()
  }

  function renderDrawer() {
    dom.drawerBody.textContent = ''
    if (!state.drawer) return
    try {
      if (state.drawer === 'cards') renderCardsDrawer()
      else if (state.drawer === 'skills') renderSkillsDrawer()
      else if (state.drawer === 'assets') renderAssetsDrawer()
      else if (state.drawer === 'libs') renderLibsDrawer()
    } catch (error) {
      dom.drawerBody.append(el('div', { class: 'muted', text: `抽屉渲染失败：${error?.message || error}` }))
    }
  }

  function searchBar(placeholder, value, onInput) {
    const wrap = el('div', { class: 'drawer-search' })
    const input = el('input', { type: 'search', placeholder, value: str(value) })
    input.addEventListener('input', () => onInput(input.value))
    wrap.append(input)
    return wrap
  }

  function renderCardsDrawer() {
    const body = dom.drawerBody
    body.append(searchBar('搜索角色卡（名字 / 标签 / 内容）', state.cardsQ, (v) => {
      state.cardsQ = v
      loadCards()
    }))

    const tags = new Set()
    for (const card of state.cards) for (const tag of Array.isArray(card.tags) ? card.tags : []) tags.add(String(tag))
    if (tags.size) {
      const chipsWrap = el('div', { class: 'chips' })
      const all = el('button', { class: `chip${state.cardsTag ? '' : ' active'}`, text: '全部' })
      all.addEventListener('click', () => {
        state.cardsTag = ''
        renderDrawer()
      })
      chipsWrap.append(all)
      for (const tag of [...tags].slice(0, 28)) {
        const btn = el('button', { class: `chip${state.cardsTag === tag ? ' active' : ''}`, text: tag })
        btn.addEventListener('click', () => {
          state.cardsTag = state.cardsTag === tag ? '' : tag
          renderDrawer()
        })
        chipsWrap.append(btn)
      }
      body.append(chipsWrap)
    }

    if (!state.cards.length) {
      body.append(el('div', { class: 'muted', text: '还没有角色卡（或正在加载…）' }))
      return
    }

    for (const card of state.cards) {
      const row = el('div', { class: 'list-row' })
      row.append(el('div', { class: 'row-name', text: cardTitle(card, '（未命名角色卡）') }))
      for (const line of cardSummaryLines(card, 90)) {
        row.append(
          el('div', { class: 'row-line' }, el('b', { text: `${line.label}：` }), line.text || '—'),
        )
      }
      const tags2 = Array.isArray(card.tags) ? card.tags : []
      if (tags2.length) row.append(chips(tags2))

      const actions = el('div', { class: 'row-actions' })
      const insert = el('button', { class: 'btn btn-sm', text: '插入画布' })
      insert.addEventListener('click', () => insertCardNode(card))
      const fill = el('button', { class: 'btn btn-sm', text: '填入选中生成节点' })
      fill.addEventListener('click', () => fillSelectedGenNode(card))
      actions.append(insert, fill)
      row.append(actions)
      body.append(row)
    }
  }

  function renderSkillsDrawer() {
    const body = dom.drawerBody
    if (state.skillId) {
      const skill = state.skills.find((s) => s.id === state.skillId)
      if (!skill) {
        state.skillId = ''
      } else {
        const detail = el('div', { class: 'skill-detail' })
        const back = el('button', { class: 'btn btn-sm', text: '← 返回列表' })
        back.addEventListener('click', () => {
          state.skillId = ''
          renderDrawer()
        })
        detail.append(back)
        detail.append(el('h3', { text: str(skill.name, skill.id) }))
        if (str(skill.summary)) detail.append(el('p', { class: 'muted', text: skill.summary }))

        if (str(skill.systemPrompt)) {
          detail.append(el('h4', { text: 'systemPrompt' }))
          detail.append(el('p', { text: skill.systemPrompt }))
        }
        if (Array.isArray(skill.steps) && skill.steps.length) {
          detail.append(el('h4', { text: '步骤' }))
          const ol = el('ol')
          for (const step of skill.steps) ol.append(el('li', { text: String(step) }))
          detail.append(ol)
        }
        if (Array.isArray(skill.rules) && skill.rules.length) {
          detail.append(el('h4', { text: '铁律' }))
          const ul = el('ul')
          for (const rule of skill.rules) ul.append(el('li', { text: String(rule) }))
          detail.append(ul)
        }
        if (Array.isArray(skill.refs) && skill.refs.length) {
          detail.append(el('h4', { text: '参考文件' }))
          const ul = el('ul', { class: 'ref-list' })
          for (const ref of skill.refs) ul.append(el('li', { text: String(ref) }))
          detail.append(ul)
        }
        if (str(skill.exportedPath)) {
          detail.append(el('h4', { text: '已导出到' }))
          detail.append(el('p', { class: 'insp-meta', text: skill.exportedPath }))
        }

        const actions = el('div', { class: 'row-actions' })
        const exportBtn = el('button', { class: 'btn btn-sm btn-primary', text: '导出 SKILL.md' })
        exportBtn.addEventListener('click', () => exportSkill(skill.id, exportBtn))
        actions.append(exportBtn)
        detail.append(actions)

        body.append(detail)
        return
      }
    }

    if (!state.skills.length) {
      body.append(el('div', { class: 'muted', text: '还没有技能（或正在加载…）' }))
      return
    }
    for (const skill of state.skills) {
      const row = el('div', { class: 'list-row', style: { cursor: 'pointer' } })
      row.append(el('div', { class: 'row-name', text: str(skill.name, skill.id) }))
      row.append(el('div', { class: 'row-line', text: str(skill.summary, '（没有摘要）') }))
      const meta = []
      if (Array.isArray(skill.steps)) meta.push(`${skill.steps.length} 步`)
      if (Array.isArray(skill.rules)) meta.push(`${skill.rules.length} 条铁律`)
      if (str(skill.source)) meta.push(skill.source)
      if (meta.length) row.append(el('div', { class: 'insp-meta', text: meta.join(' · ') }))
      row.addEventListener('click', () => {
        state.skillId = skill.id
        renderDrawer()
      })
      body.append(row)
    }
  }

  function renderAssetsDrawer() {
    const body = dom.drawerBody
    body.append(
      searchBar('搜索素材文件', state.assetsQ, (v) => {
        state.assetsQ = v
        loadAssets()
      }),
    )
    if (!state.assets.length) {
      body.append(el('div', { class: 'muted', text: '还没有素材（或正在加载…）' }))
      return
    }
    const grid = el('div', { class: 'lib-grid' })
    for (const asset of state.assets) {
      const cell = el('button', { class: 'lib-cell', title: asset.name })
      const img = el('img', { src: str(asset.url), alt: '', loading: 'lazy' })
      img.addEventListener('error', () => img.remove())
      cell.append(img, el('span', { text: str(asset.name) }))
      cell.addEventListener('click', (event) => {
        const rect = viewportRect()
        showMenu(event.clientX - rect.left, event.clientY - rect.top, [
          { label: '插入为图片节点', onClick: () => insertImageNode(asset) },
          { label: '设为选中生成节点的参考图', onClick: () => setRefOnSelectedGen(asset.url) },
        ])
      })
      grid.append(cell)
    }
    body.append(grid)
  }

  function libState(kind) {
    if (!state.libs[kind]) state.libs[kind] = { items: [], total: 0, groups: [], q: '', group: '', loading: false }
    return state.libs[kind]
  }

  function renderLibsDrawer() {
    const body = dom.drawerBody
    const kinds = el('div', { class: 'lib-kinds' })
    for (const kind of LIB_KINDS) {
      const btn = el('button', { class: `tab${state.libKind === kind.value ? ' active' : ''}`, text: kind.label })
      btn.addEventListener('click', () => {
        state.libKind = kind.value
        loadLibs(kind.value, { reset: true })
        renderDrawer()
      })
      kinds.append(btn)
    }
    body.append(kinds)

    const lib = libState(state.libKind)

    if (lib.groups.length) {
      const wrap = el('div', { class: 'chips lib-groups' })
      const all = el('button', { class: `chip${lib.group ? '' : ' active'}`, text: `全部 ${lib.total}` })
      all.addEventListener('click', () => {
        lib.group = ''
        loadLibs(state.libKind, { reset: true })
      })
      wrap.append(all)
      for (const group of lib.groups) {
        const btn = el('button', {
          class: `chip${lib.group === group.name ? ' active' : ''}`,
          text: `${group.name} ${group.count}`,
        })
        btn.addEventListener('click', () => {
          lib.group = lib.group === group.name ? '' : group.name
          loadLibs(state.libKind, { reset: true })
        })
        wrap.append(btn)
      }
      body.append(wrap)
    }

    if (!lib.items.length) {
      body.append(el('div', { class: lib.loading ? 'spinner-line' : 'muted', text: lib.loading ? '正在读取库…' : '没有条目' }))
      return
    }

    const grid = el('div', { class: 'lib-grid' })
    for (const item of lib.items) {
      const cell = el('button', { class: 'lib-cell', title: str(item.name, item.id) })
      // 用 thumb，不用 img（pose 原图本机缺失）
      const img = el('img', { src: str(item.thumb), alt: '', loading: 'lazy' })
      img.addEventListener('error', () => img.remove())
      cell.append(img, el('span', { text: str(item.name, item.id) }))
      cell.addEventListener('click', (event) => {
        const rect = viewportRect()
        showMenu(event.clientX - rect.left, event.clientY - rect.top, [
          { label: '插入为图片节点', onClick: () => insertLibImageNode(item) },
          { label: '设为选中生成节点的参考图', onClick: () => setRefOnSelectedGen(str(item.img)) },
        ])
      })
      grid.append(cell)
    }
    body.append(grid)

    if (lib.items.length < lib.total) {
      const more = el('button', {
        class: 'btn more-btn',
        text: lib.loading ? '加载中…' : `加载更多（已 ${lib.items.length} / ${lib.total}）`,
      })
      more.disabled = Boolean(lib.loading)
      more.addEventListener('click', () => loadLibs(state.libKind, { reset: false }))
      body.append(more)
    } else {
      body.append(el('div', { class: 'muted', text: `共 ${lib.total} 条，已全部载入` }))
    }
  }

  /* ---------------------------------------------------- 数据加载 ------ */

  async function refreshHealth() {
    try {
      const health = await api('/health')
      const jimeng = health?.channels?.jimeng || {}
      const yunfei = health?.channels?.yunfei || {}
      const jimengState = jimeng.reachable ? (jimeng.freeGate ? 'ok' : 'warn') : 'bad'
      dom.lightJimeng.dataset.state = jimengState
      dom.lightJimeng.title = `即梦：${str(jimeng.detail, '未知')}｜余额 ${jimeng.balance ?? '?'}｜0 积分闸门 ${jimeng.freeGate ? '已开' : '未开'}`
      const yunfeiState = yunfei.configured ? (yunfei.ok ? 'ok' : 'warn') : 'bad'
      dom.lightYunfei.dataset.state = yunfeiState
      dom.lightYunfei.title = `yunfei：${str(yunfei.detail, yunfei.configured ? '已配置' : '未配置')}`
    } catch (error) {
      dom.lightJimeng.dataset.state = 'bad'
      dom.lightYunfei.dataset.state = 'bad'
      dom.lightJimeng.title = `读取通道状态失败：${error?.message || error}`
    }
  }

  async function refreshProjects() {
    try {
      const res = await api('/projects')
      const items = Array.isArray(res?.items) ? res.items : []
      dom.projectSelect.textContent = ''
      if (!items.length) {
        dom.projectSelect.append(el('option', { value: '', text: '（还没有画布）' }))
        return items
      }
      for (const project of items) {
        dom.projectSelect.append(el('option', { value: project.id, text: str(project.name, project.id) }))
      }
      if (state.projectId) dom.projectSelect.value = state.projectId
      return items
    } catch (error) {
      showError(`读取画布列表失败：${error?.message || error}`, refreshProjects)
      return []
    }
  }

  async function loadProject(id) {
    if (!id) return false
    try {
      const res = await api(`/projects/${encodeURIComponent(id)}`)
      const project = isObj(res?.project) ? res.project : null
      if (!project) throw new Error('返回里没有 project')
      state.projectId = str(project.id, id)
      state.projectName = str(project.name, '未命名画布')
      state.rev = num(project.rev, 0)
      state.canvas = cloneCanvas(project.canvas)
      state.selection.clear()
      state.selectedEdge = ''
      state.pending = []
      state.measured.clear()
      dom.emptyState.hidden = true
      dom.projectSelect.value = state.projectId
      renderNodes()
      renderEdges()
      renderInspector()
      applyWorldTransform()
      setSaveState('saved')
      resumePolls()
      return true
    } catch (error) {
      showError(`载入画布失败：${error?.message || error}`, () => loadProject(id))
      return false
    }
  }

  async function createProject() {
    try {
      const res = await api('/projects', { method: 'POST', body: { name: '未命名画布' } })
      const project = isObj(res?.project) ? res.project : null
      if (!project) throw new Error('返回里没有 project')
      await refreshProjects()
      await loadProject(project.id)
      toast('已新建画布')
    } catch (error) {
      showError(`新建画布失败：${error?.message || error}`, createProject)
    }
  }

  async function loadCards() {
    try {
      const params = new URLSearchParams()
      if (str(state.cardsQ)) params.set('q', state.cardsQ)
      if (str(state.cardsTag)) params.set('tag', state.cardsTag)
      const query = params.toString()
      const res = await api(`/cards${query ? `?${query}` : ''}`)
      state.cards = Array.isArray(res?.items) ? res.items : []
      for (const card of state.cards) if (card?.id) state.cardCache.set(card.id, card)
      if (state.drawer === 'cards') renderDrawer()
      invalidateCardNodes()
      renderNodes()
    } catch (error) {
      showError(`读取角色卡失败：${error?.message || error}`, loadCards)
    }
  }

  async function loadSkills() {
    try {
      const res = await api('/skills')
      state.skills = Array.isArray(res?.items) ? res.items : []
      if (state.drawer === 'skills') renderDrawer()
    } catch (error) {
      showError(`读取技能失败：${error?.message || error}`, loadSkills)
    }
  }

  async function loadAssets() {
    try {
      const params = new URLSearchParams()
      if (str(state.assetsQ)) params.set('q', state.assetsQ)
      const query = params.toString()
      const res = await api(`/assets${query ? `?${query}` : ''}`)
      state.assets = Array.isArray(res?.items) ? res.items : []
      if (state.drawer === 'assets') renderDrawer()
    } catch (error) {
      showError(`读取素材失败：${error?.message || error}`, loadAssets)
    }
  }

  async function loadLibs(kind, { reset = false } = {}) {
    const lib = libState(kind)
    if (lib.loading) return
    lib.loading = true
    try {
      const offset = reset ? 0 : lib.items.length
      const res = await api(libsQuery({ kind, q: lib.q, group: lib.group, limit: LIB_PAGE, offset }))
      const items = Array.isArray(res?.items) ? res.items : []
      lib.total = num(res?.total, items.length)
      lib.groups = Array.isArray(res?.groups) ? res.groups : []
      lib.items = reset ? items : [...lib.items, ...items]
    } catch (error) {
      showError(`读取库失败：${error?.message || error}`, () => loadLibs(kind, { reset }))
    } finally {
      lib.loading = false
      if (state.drawer === 'libs' && state.libKind === kind) renderDrawer()
    }
  }

  async function ensureCard(cardId) {
    if (!cardId || state.cardCache.has(cardId) || state.cardPending.has(cardId)) return
    state.cardPending.add(cardId)
    try {
      const res = await api(`/cards/${encodeURIComponent(cardId)}`)
      if (isObj(res?.card)) {
        state.cardCache.set(cardId, res.card)
        invalidateCardNodes(cardId)
        renderNodes()
        renderInspector()
      }
    } catch {
      /* 卡片读不到就在节点上显示占位，不打扰用户 */
    } finally {
      state.cardPending.delete(cardId)
    }
  }

  /* ---------------------------------------------------- 检查器 -------- */

  function renderInspector() {
    if (state.inspectorLocked) return
    dom.inspectorBody.textContent = ''

    if (state.selectedEdge) {
      const edge = state.canvas.edges.find((e) => e.id === state.selectedEdge)
      if (edge) {
        const fromNode = getNode(str(edge.from?.node))
        const toNode = getNode(str(edge.to?.node))
        dom.inspectorBody.append(el('div', { class: 'insp-label', text: '连线' }))
        dom.inspectorBody.append(
          el('div', {
            class: 'insp-text',
            text: `${str(fromNode?.title, edge.from?.node)} · ${edge.from?.port}\n→ ${str(toNode?.title, edge.to?.node)} · ${edge.to?.port}\n\nid: ${edge.id}`,
          }),
        )
        const actions = el('div', { class: 'insp-actions' })
        const del = el('button', { class: 'btn btn-sm btn-danger', text: '删除连线' })
        del.addEventListener('click', () => removeEdge(edge.id))
        actions.append(del)
        dom.inspectorBody.append(actions)
        return
      }
      state.selectedEdge = ''
    }

    const ids = [...state.selection]
    if (!ids.length) {
      dom.inspectorBody.append(
        el('div', { class: 'insp-empty', text: '选中一个节点，这里显示它的完整内容（可滚动 / 可选中 / 可复制）。' }),
      )
      return
    }
    if (ids.length > 1) {
      dom.inspectorBody.append(el('div', { class: 'insp-label', text: `已选中 ${ids.length} 个节点` }))
      const list = el('div', { class: 'multi-list' })
      for (const id of ids) {
        const node = getNode(id)
        if (!node) continue
        const row = el('button', { class: 'multi-item' })
        row.append(el('span', { class: `node-type type-${node.type}`, text: NODE_TYPE_LABELS[node.type] || node.type }))
        row.append(el('span', { text: str(node.title, node.id) }))
        row.addEventListener('click', () => {
          state.selection.clear()
          state.selection.add(id)
          applySelection()
          renderInspector()
        })
        list.append(row)
      }
      dom.inspectorBody.append(list)
      const actions = el('div', { class: 'insp-actions' })
      const del = el('button', { class: 'btn btn-sm btn-danger', text: `删除这 ${ids.length} 个节点` })
      del.addEventListener('click', deleteSelection)
      actions.append(del)
      dom.inspectorBody.append(actions)
      return
    }

    renderNodeInspector(getNode(ids[0]))
  }

  function field(label, content, count) {
    const wrap = el('div', { class: 'insp-field' })
    const head = el('div', { class: 'insp-label' })
    head.append(el('span', { text: label }))
    if (count != null) head.append(el('span', { class: 'count', text: String(count) }))
    wrap.append(head, content)
    return wrap
  }

  function renderNodeInspector(node) {
    if (!node) return
    const body = dom.inspectorBody

    // 标题（可改）
    const head = el('div', { class: 'insp-node-head' })
    head.append(el('span', { class: `node-type type-${node.type}`, text: NODE_TYPE_LABELS[node.type] || node.type }))
    const titleInput = el('input', { class: 'insp-title-input', value: str(node.title) })
    titleInput.addEventListener('focus', () => {
      state.inspectorLocked = true
    })
    titleInput.addEventListener('blur', () => {
      state.inspectorLocked = false
      const next = titleInput.value.trim()
      if (next && next !== node.title) commit([{ op: 'node.update', id: node.id, patch: { title: next } }], 300)
    })
    head.append(titleInput)
    body.append(head)

    body.append(el('div', { class: 'insp-meta', text: `id ${node.id} · 位置 ${Math.round(num(node.x))}, ${Math.round(num(node.y))}` }))

    if (node.type === 'card') renderCardInspector(node, body)
    else if (node.type === 'image') renderImageInspector(node, body)
    else renderTextInspector(node, body)

    if (node.type === 'gen') renderGenInspector(node, body)
  }

  function renderTextInspector(node, body) {
    const textarea = el('textarea', { class: 'insp-text', spellcheck: 'false' })
    textarea.value = str(node.text)
    const count = el('span', { class: 'count', text: `${str(node.text).length} 字` })
    textarea.addEventListener('focus', () => {
      state.inspectorLocked = true
    })
    textarea.addEventListener('input', () => {
      count.textContent = `${textarea.value.length} 字`
    })
    textarea.addEventListener('blur', () => {
      state.inspectorLocked = false
    })

    const wrap = el('div', { class: 'insp-field' })
    const head = el('div', { class: 'insp-label' })
    head.append(el('span', { text: '正文（可编辑）' }), count)
    wrap.append(head, textarea)

    const actions = el('div', { class: 'insp-actions' })
    const save = el('button', { class: 'btn btn-sm btn-primary', text: '保存正文' })
    save.addEventListener('click', () => {
      state.inspectorLocked = false
      commit([{ op: 'node.update', id: node.id, patch: { text: textarea.value } }], 60)
      toast('已保存')
    })
    const copy = el('button', { class: 'btn btn-sm', text: '复制' })
    copy.addEventListener('click', () => copyText(textarea.value))
    actions.append(save, copy)
    wrap.append(actions)
    body.append(wrap)
  }

  function renderImageInspector(node, body) {
    if (node.image?.url) body.append(imgBox(node.image))
    body.append(
      field(
        '图片地址',
        el('div', { class: 'insp-text', text: str(node.image?.url, '（无）') }),
      ),
    )
    const actions = el('div', { class: 'insp-actions' })
    const ref = el('button', { class: 'btn btn-sm', text: '设为选中生成节点的参考图' })
    ref.addEventListener('click', () => setRefOnSelectedGen(str(node.image?.url)))
    const copy = el('button', { class: 'btn btn-sm', text: '复制地址' })
    copy.addEventListener('click', () => copyText(str(node.image?.url)))
    actions.append(ref, copy)
    body.append(actions)
  }

  function renderCardInspector(node, body) {
    const card = node.cardId ? state.cardCache.get(node.cardId) : null
    if (!card) {
      body.append(el('div', { class: 'muted', text: node.cardId ? '正在读取角色卡…' : '这个节点没有绑定角色卡' }))
      if (node.cardId) ensureCard(node.cardId)
    } else {
      body.append(el('div', { class: 'card-name', text: cardTitle(card, '角色卡') }))
      const tags = Array.isArray(card.tags) ? card.tags : []
      if (tags.length) body.append(chips(tags))

      for (const slot of CARD_SLOTS) {
        const value = str(card[slot])
        const block = el('div', { class: 'slot-block' })
        block.append(el('div', { class: 'slot-name', text: `${SLOT_LABELS[slot] || slot} · ${slot}` }))
        block.append(el('div', { class: 'slot-text', text: value || '（空）' }))
        body.append(block)
      }
      if (Array.isArray(card.styleAnchors) && card.styleAnchors.length) {
        body.append(field('风格锚点', chips(card.styleAnchors)))
      }
      if (Array.isArray(card.negative) && card.negative.length) {
        body.append(field('排除项', chips(card.negative)))
      }
      const meta = []
      if (str(card.template)) meta.push(`模板 ${card.template}`)
      if (str(card.source)) meta.push(`来源 ${card.source}`)
      if (Array.isArray(card.refs) && card.refs.length) meta.push(`引用 ${card.refs.length} 条`)
      if (meta.length) body.append(el('div', { class: 'insp-meta', text: meta.join(' · ') }))
      if (Array.isArray(card.refs) && card.refs.length) {
        body.append(
          field(
            'refs',
            el('div', {
              class: 'insp-text',
              text: card.refs
                .map((r) => (isObj(r) ? `${str(r.kind, '?')}:${str(r.id, '?')}` : String(r)))
                .join('\n'),
            }),
          ),
        )
      }
      if (str(card.promptText)) {
        const prompt = el('div', { class: 'insp-text', text: card.promptText })
        const wrap = field('完整提示词', prompt, `${card.promptText.length} 字`)
        const actions = el('div', { class: 'insp-actions' })
        const copy = el('button', { class: 'btn btn-sm', text: '复制' })
        copy.addEventListener('click', () => copyText(str(card.promptText)))
        actions.append(copy)
        wrap.append(actions)
        body.append(wrap)
      }
    }

    if (str(node.text)) {
      body.append(field('节点上的提示词快照', el('div', { class: 'insp-text', text: node.text }), `${node.text.length} 字`))
    }

    const actions = el('div', { class: 'insp-actions' })
    const expand = el('button', { class: 'btn btn-sm btn-primary', text: '展开提示词' })
    expand.addEventListener('click', () => expandCardNode(node.id))
    const gen = el('button', { class: 'btn btn-sm', text: '生成' })
    gen.addEventListener('click', () => genFromCardNode(node.id))
    actions.append(expand, gen)
    body.append(actions)
  }

  function renderGenInspector(node, body) {
    const params = isObj(node.params) ? node.params : {}
    const refs = Array.isArray(params.refs) ? params.refs : []

    const info = [
      `通道 ${str(params.channel, 'auto')}`,
      `比例 ${str(params.ratio, '3:4')}`,
      `张数 ${num(params.count, 1)}`,
    ]
    body.append(field('参数', el('div', { class: 'insp-meta', text: info.join(' · ') })))

    if (refs.length) {
      const list = el('div', { class: 'insp-text', text: refs.join('\n') })
      const wrap = field('参考图（服务端会翻成本机路径）', list, `${refs.length}/${MAX_REFS}`)
      const actions = el('div', { class: 'insp-actions' })
      const clear = el('button', { class: 'btn btn-sm btn-danger', text: '清空参考图' })
      clear.addEventListener('click', () => {
        commit([{ op: 'node.update', id: node.id, patch: { params: { refs: [] } } }], 80)
        toast('已清空参考图')
      })
      actions.append(clear)
      wrap.append(actions)
      body.append(wrap)
    }

    const job = isObj(node.job) ? node.job : {}
    if (job.jobId || job.status) {
      const lines = []
      if (job.jobId) lines.push(`任务 ${job.jobId}`)
      if (job.status) lines.push(`状态 ${job.status}`)
      if (job.progress != null) lines.push(`进度 ${Math.round(num(job.progress))}%`)
      if (str(job.channel)) lines.push(`实际通道 ${job.channel}`)
      if (str(node.ui?.modelUsed)) lines.push(`模型 ${node.ui.modelUsed}`)
      if (str(node.ui?.fallbackFrom)) lines.push(`降级来源 ${node.ui.fallbackFrom}`)
      if (str(node.ui?.error)) lines.push(`错误 ${node.ui.error}`)
      body.append(field('任务', el('div', { class: 'insp-text', text: lines.join('\n') })))
    }

    const actions = el('div', { class: 'insp-actions' })
    const run = el('button', { class: 'btn btn-sm btn-primary', text: state.polls.has(node.id) ? '生成中…' : '生成' })
    run.disabled = state.polls.has(node.id)
    run.addEventListener('click', () => runGenNode(node.id))
    actions.append(run)
    if (str(node.ui?.error)) {
      const retry = el('button', { class: 'btn btn-sm', text: '重试' })
      retry.addEventListener('click', () => runGenNode(node.id))
      actions.append(retry)
    }
    body.append(actions)
  }

  async function copyText(text) {
    const value = String(text || '')
    if (!value) {
      toast('没有可复制的内容')
      return
    }
    try {
      await navigator.clipboard.writeText(value)
      toast('已复制')
    } catch {
      // 回退：临时 textarea
      try {
        const ta = el('textarea', { style: { position: 'fixed', opacity: '0' } })
        ta.value = value
        document.body.append(ta)
        ta.select()
        document.execCommand('copy')
        ta.remove()
        toast('已复制')
      } catch {
        toast('复制失败，请手动选择文本')
      }
    }
  }

  /* ---------------------------------------------------- 节点操作 ------ */

  function patchParams(id, patch) {
    const node = getNode(id)
    if (!node) return
    const op = { op: 'node.update', id, patch: { params: patch } }
    applyLocal([op])
    enqueue([op], 120)
    // 控件自身已经反映新值，只同步检查器，不重建节点（避免打断 select 焦点）
    renderInspector()
  }

  function addNode(type, worldPoint) {
    const def = NODE_DEFAULTS[type] || NODE_DEFAULTS.note
    const node = {
      id: makeId('n'),
      type,
      title: def.title,
      x: Math.round(worldPoint.x - def.w / 2),
      y: Math.round(worldPoint.y - 40),
      w: def.w,
      h: def.h,
      text: '',
      ui: {},
    }
    if (type === 'gen') node.params = { channel: 'auto', ratio: '3:4', count: 1, refs: [] }
    commit([{ op: 'node.add', node }], 80)
    selectNode(node.id, false)
    return node
  }

  function insertImageNode(asset) {
    const at = centerWorld()
    const node = {
      id: makeId('n'),
      type: 'image',
      title: str(asset?.name, '图片'),
      x: Math.round(at.x - 150),
      y: Math.round(at.y - 130),
      w: 300,
      h: 260,
      text: '',
      image: { url: str(asset?.url), width: 0, height: 0 },
      ui: { source: str(asset?.source) },
    }
    commit([{ op: 'node.add', node }], 80)
    selectNode(node.id, false)
    toast('已插入图片节点')
  }

  function insertLibImageNode(item) {
    const at = centerWorld()
    const node = {
      id: makeId('n'),
      type: 'image',
      title: str(item?.name, str(item?.id, '库图片')),
      x: Math.round(at.x - 150),
      y: Math.round(at.y - 130),
      w: 300,
      h: 300,
      text: '',
      image: { url: str(item?.img), width: num(item?.extra?.w, 0), height: num(item?.extra?.h, 0) },
      ui: { libKind: str(item?.key).split('/')[0], libId: str(item?.id) },
    }
    commit([{ op: 'node.add', node }], 80)
    selectNode(node.id, false)
    toast('已插入库图片节点')
  }

  function insertCardNode(card) {
    const at = centerWorld()
    state.cardCache.set(card.id, card)
    const node = {
      id: makeId('n'),
      type: 'card',
      title: cardTitle(card, '角色卡'),
      x: Math.round(at.x - 160),
      y: Math.round(at.y - 120),
      w: 320,
      h: 240,
      text: str(card.promptText),
      cardId: str(card.id),
      ui: { tags: Array.isArray(card.tags) ? card.tags : [] },
    }
    commit([{ op: 'node.add', node }], 80)
    selectNode(node.id, false)
    toast('已插入角色卡节点')
  }

  function selectedGenNode() {
    for (const id of state.selection) {
      const node = getNode(id)
      if (node?.type === 'gen') return node
    }
    return null
  }

  function fillSelectedGenNode(card) {
    const gen = selectedGenNode()
    if (!gen) {
      toast('先选中一个生成节点，再点「填入」')
      return
    }
    commit(
      [
        {
          op: 'node.update',
          id: gen.id,
          patch: {
            text: str(card.promptText),
            cardId: str(card.id),
            ui: { tags: Array.isArray(card.tags) ? card.tags : [] },
          },
        },
      ],
      80,
    )
    toast('已填入选中生成节点')
  }

  function setRefOnSelectedGen(url) {
    const gen = selectedGenNode()
    if (!gen) {
      toast('先选中一个生成节点，再设为参考图')
      return
    }
    const params = isObj(gen.params) ? gen.params : {}
    const result = addRef(params.refs, url)
    if (result.duplicate) {
      toast('这张已经在参考图里了')
      return
    }
    if (result.full) {
      toast(`参考图最多 ${MAX_REFS} 张，先清掉一些`)
      return
    }
    commit([{ op: 'node.update', id: gen.id, patch: { params: { refs: result.refs } } }], 80)
    toast(`已加入参考图（${result.refs.length}/${MAX_REFS}）`)
  }

  function removeEdge(edgeId) {
    commit([{ op: 'edge.remove', id: edgeId }], 80)
    if (state.selectedEdge === edgeId) state.selectedEdge = ''
    renderEdges()
    renderInspector()
  }

  function deleteSelection() {
    const ops = []
    if (state.selectedEdge) {
      ops.push({ op: 'edge.remove', id: state.selectedEdge })
      state.selectedEdge = ''
    }
    for (const id of state.selection) ops.push({ op: 'node.remove', id })
    if (!ops.length) return
    state.selection.clear()
    commit(ops, 80)
    renderInspector()
  }

  function selectNode(id, additive = false) {
    if (additive) {
      if (state.selection.has(id)) state.selection.delete(id)
      else state.selection.add(id)
    } else {
      state.selection.clear()
      state.selection.add(id)
    }
    state.selectedEdge = ''
    applySelection()
    renderInspector()
  }

  function clearSelection() {
    state.selection.clear()
    state.selectedEdge = ''
    applySelection()
    renderInspector()
  }

  /* ---------------------------------------------------- 角色卡动作 ---- */

  async function expandCardNode(nodeId) {
    const node = getNode(nodeId)
    if (!node?.cardId) {
      toast('这个节点没有绑定角色卡')
      return
    }
    try {
      let card = state.cardCache.get(node.cardId)
      if (!card) {
        const res = await api(`/cards/${encodeURIComponent(node.cardId)}`)
        card = isObj(res?.card) ? res.card : null
        if (card) state.cardCache.set(node.cardId, card)
      }
      if (!card) throw new Error('读不到角色卡')
      let text = str(card.promptText)
      if (!text) {
        const composed = await api('/cards/compose', {
          method: 'POST',
          body: { cardId: card.id, template: str(card.template, 'A') },
        })
        text = str(composed?.text)
      }
      if (!text) throw new Error('角色卡没有提示词，也拼不出来')
      commit(
        [
          {
            op: 'node.update',
            id: nodeId,
            patch: { text, ui: { expanded: true, tags: Array.isArray(card.tags) ? card.tags : [] } },
          },
        ],
        80,
      )
      toast(`已展开「${cardTitle(card)}」的提示词`)
    } catch (error) {
      showError(`展开提示词失败：${error?.message || error}`, () => expandCardNode(nodeId))
    }
  }

  async function genFromCardNode(nodeId) {
    const node = getNode(nodeId)
    if (!node) return
    const gen = {
      id: makeId('n'),
      type: 'gen',
      title: `生成 · ${str(node.title, '角色卡')}`,
      x: Math.round(node.x + nodeBox(node).w + 60),
      y: Math.round(node.y),
      w: NODE_DEFAULTS.gen.w,
      h: NODE_DEFAULTS.gen.h,
      text: str(node.text),
      cardId: str(node.cardId),
      params: { channel: 'auto', ratio: '3:4', count: 1, refs: [] },
      ui: {},
    }
    if (!gen.text && node.cardId) {
      try {
        const res = await api(`/cards/${encodeURIComponent(node.cardId)}`)
        const card = isObj(res?.card) ? res.card : null
        if (card) {
          state.cardCache.set(card.id, card)
          gen.text = str(card.promptText)
        }
      } catch {
        /* 忽略 */
      }
    }
    commit(
      [
        { op: 'node.add', node: gen },
        { op: 'edge.add', edge: { id: makeId('e'), from: { node: nodeId, port: 'text' }, to: { node: gen.id, port: 'text' } } },
      ],
      80,
    )
    selectNode(gen.id, false)
    if (!gen.text) toast('生成节点已创建；提示词为空，先展开角色卡或手动填写')
    else toast('生成节点已创建')
  }

  /* ---------------------------------------------------- 出图 ---------- */

  function incomingText(nodeId) {
    const parts = []
    for (const edge of state.canvas.edges) {
      if (str(edge?.to?.node) !== nodeId) continue
      const src = getNode(str(edge?.from?.node))
      const text = str(src?.text).trim()
      if (text) parts.push(text)
    }
    return parts.join('\n\n')
  }

  function setLocalPatch(nodeId, patch) {
    applyLocal([{ op: 'node.update', id: nodeId, patch }])
    renderNodes()
    renderInspector()
  }

  async function runGenNode(nodeId) {
    const node = getNode(nodeId)
    if (!node) return
    if (state.polls.has(nodeId)) {
      toast('这个节点正在生成中')
      return
    }
    const params = isObj(node.params) ? node.params : {}
    const prompt = str(node.text).trim() || incomingText(nodeId)
    if (!prompt) {
      toast('提示词为空：先在检查器里填写，或连一条提示词 / 角色卡节点')
      return
    }

    setLocalPatch(nodeId, { job: { status: 'queued', progress: 0 }, ui: { error: '' } })

    try {
      const res = await api('/gen', {
        method: 'POST',
        body: {
          projectId: state.projectId,
          nodeId,
          prompt,
          channel: str(params.channel, 'auto'),
          ratio: str(params.ratio, '3:4'),
          count: Math.max(1, Math.min(4, num(params.count, 1))),
          refs: Array.isArray(params.refs) ? params.refs : [],
        },
      })
      const jobId = str(res?.jobId)
      if (!jobId) throw new Error(str(res?.error, '提交后没有拿到 jobId'))
      const channel = str(res?.channel)
      const patch = { job: { jobId, status: 'queued', progress: 0 }, ui: { error: '' } }
      if (channel) patch.job.channel = channel
      setLocalPatch(nodeId, patch)
      enqueue([{ op: 'node.update', id: nodeId, patch }], 60)
      if (res?.refsResolved) {
        const s = res.refsResolved
        toast(`已提交（参考图解析 ${num(s.resolved, 0)}/${num(s.total, 0)}）`)
      } else {
        toast(`已提交到通道 ${channel || str(params.channel, 'auto')}`)
      }
      pollJob(nodeId, jobId)
    } catch (error) {
      const message = String(error?.message || error)
      const patch = { job: { status: 'error', error: message }, ui: { error: message } }
      setLocalPatch(nodeId, patch)
      enqueue([{ op: 'node.update', id: nodeId, patch }], 60)
      toast(`提交失败：${message}`, 3600)
    }
  }

  function pollJob(nodeId, jobId) {
    const record = { jobId, count: 0, timer: 0 }
    state.polls.set(nodeId, record)
    invalidateNode(nodeId)
    renderNodes()

    const tick = async () => {
      record.count += 1
      try {
        const job = await api(`/job?jid=${encodeURIComponent(jobId)}`)
        const mapped = jobToNodePatch(job, nodeId)
        if (!mapped.done) {
          setLocalPatch(nodeId, { job: { ...(mapped.patch.job || {}) } })
          if (record.count > JOB_POLL_MAX) throw new Error('轮询超时（任务状态长时间没有变化）')
          record.timer = setTimeout(tick, JOB_POLL_MS)
          return
        }
        state.polls.delete(nodeId)
        invalidateNode(nodeId)
        setLocalPatch(nodeId, mapped.patch)
        enqueue([{ op: 'node.update', id: nodeId, patch: mapped.patch }], 60)
        renderNodes()
        if (mapped.ok) toast('出图完成')
        else toast(`生成失败：${str(mapped.patch?.ui?.error, '未知错误')}`, 4200)
      } catch (error) {
        state.polls.delete(nodeId)
        invalidateNode(nodeId)
        const message = String(error?.message || error)
        const patch = { job: { jobId, status: 'error', error: message }, ui: { error: message } }
        setLocalPatch(nodeId, patch)
        enqueue([{ op: 'node.update', id: nodeId, patch }], 60)
        renderNodes()
      }
    }
    record.timer = setTimeout(tick, JOB_POLL_MS)
  }

  function resumePolls() {
    for (const node of state.canvas.nodes) {
      const status = str(node?.job?.status)
      const jobId = str(node?.job?.jobId)
      if ((status === 'queued' || status === 'running') && jobId && !state.polls.has(node.id)) {
        pollJob(node.id, jobId)
      }
    }
  }

  /* ---------------------------------------------------- 菜单 ---------- */

  function showMenu(screenX, screenY, items) {
    dom.nodeMenu.textContent = ''
    dom.nodeMenu.hidden = false
    dom.nodeMenu.style.left = `${Math.max(4, screenX)}px`
    dom.nodeMenu.style.top = `${Math.max(4, screenY)}px`
    for (const item of items) {
      if (item === '-') {
        dom.nodeMenu.append(el('div', { class: 'menu-sep' }))
        continue
      }
      const btn = el('button', { class: 'menu-item', text: item.label })
      btn.addEventListener('click', () => {
        hideMenu()
        try {
          item.onClick()
        } catch (error) {
          showError(String(error?.message || error))
        }
      })
      dom.nodeMenu.append(btn)
    }
  }

  function hideMenu() {
    dom.nodeMenu.hidden = true
    dom.nodeMenu.textContent = ''
  }

  /* ---------------------------------------------------- 交互 ---------- */

  function startPan(event) {
    const start = { mx: event.clientX, my: event.clientY, vx: state.canvas.view.x, vy: state.canvas.view.y }
    dom.viewport.classList.add('panning')
    const move = (ev) => {
      setView(
        { x: start.vx + (ev.clientX - start.mx), y: start.vy + (ev.clientY - start.my), k: state.canvas.view.k },
        false,
      )
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      dom.viewport.classList.remove('panning')
      scheduleViewSave()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  function startMarquee(event) {
    const rect = viewportRect()
    const start = { x: event.clientX - rect.left, y: event.clientY - rect.top }
    dom.marquee.hidden = false
    const move = (ev) => {
      const cur = { x: ev.clientX - rect.left, y: ev.clientY - rect.top }
      const left = Math.min(start.x, cur.x)
      const top = Math.min(start.y, cur.y)
      const w = Math.abs(cur.x - start.x)
      const h = Math.abs(cur.y - start.y)
      Object.assign(dom.marquee.style, { left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px` })
    }
    const up = (ev) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      dom.marquee.hidden = true
      const cur = { x: ev.clientX - rect.left, y: ev.clientY - rect.top }
      const a = screenToWorld(state.canvas.view, Math.min(start.x, cur.x), Math.min(start.y, cur.y))
      const b = screenToWorld(state.canvas.view, Math.max(start.x, cur.x), Math.max(start.y, cur.y))
      if (b.x - a.x < 4 && b.y - a.y < 4) return
      state.selection.clear()
      for (const node of state.canvas.nodes) {
        const box = nodeBox(node)
        const hit = box.x < b.x && box.x + box.w > a.x && box.y < b.y && box.y + box.h > a.y
        if (hit) state.selection.add(node.id)
      }
      applySelection()
      renderInspector()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  function startNodeDrag(event, nodeId) {
    const targetIds =
      state.selection.has(nodeId) && state.selection.size > 1 ? [...state.selection] : [nodeId]
    const origin = new Map()
    for (const id of targetIds) {
      const node = getNode(id)
      if (node) origin.set(id, { x: num(node.x), y: num(node.y) })
    }
    const start = { mx: event.clientX, my: event.clientY }
    const k = state.canvas.view.k || 1
    let moved = false

    const move = (ev) => {
      const dx = (ev.clientX - start.mx) / k
      const dy = (ev.clientY - start.my) / k
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) moved = true
      for (const [id, base] of origin) {
        const node = getNode(id)
        if (!node) continue
        node.x = Math.round(base.x + dx)
        node.y = Math.round(base.y + dy)
        const nodeEl = state.nodeEls.get(id)
        if (nodeEl) {
          nodeEl.style.left = `${node.x}px`
          nodeEl.style.top = `${node.y}px`
        }
      }
      renderEdges()
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (!moved) return
      const ops = []
      for (const id of origin.keys()) {
        const node = getNode(id)
        if (node) ops.push({ op: 'node.move', id, x: num(node.x), y: num(node.y) })
      }
      enqueue(ops, 200)
      renderInspector()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  function startConnect(event, portEl) {
    const fromNodeId = str(portEl.dataset.node)
    const fromPort = str(portEl.dataset.port, 'any')
    const fromSide = str(portEl.dataset.side, 'out')
    const fromNode = getNode(fromNodeId)
    if (!fromNode) return
    const anchor = portPos({ ...fromNode, ...nodeBox(fromNode) }, fromPort, fromSide)

    state.connect = { fromNodeId, fromPort, fromSide, to: anchor }
    dom.viewport.classList.add('connecting')
    if (!tempPath) tempPath = svgEl('path', { class: 'edge-temp' })
    renderEdges()

    const move = (ev) => {
      const rect = viewportRect()
      const world = screenToWorld(state.canvas.view, ev.clientX - rect.left, ev.clientY - rect.top)
      state.connect.to = world
      if (tempPath) {
        const a = fromSide === 'out' ? anchor : world
        const b = fromSide === 'out' ? world : anchor
        tempPath.setAttribute('d', edgePath(a, b))
      }
      renderEdges()
    }
    const up = (ev) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      dom.viewport.classList.remove('connecting')
      const connect = state.connect
      state.connect = null
      if (tempPath) tempPath.remove()
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)
      const targetPort = hit && hit.closest ? hit.closest('.port') : null
      if (!targetPort || !connect) {
        renderEdges()
        return
      }
      const toNodeId = str(targetPort.dataset.node)
      const toPort = str(targetPort.dataset.port, 'any')
      const toSide = str(targetPort.dataset.side, 'in')
      if (toNodeId === fromNodeId || toSide === fromSide) {
        renderEdges()
        return
      }
      const source = fromSide === 'out' ? { node: fromNodeId, port: fromPort } : { node: toNodeId, port: toPort }
      const target = fromSide === 'out' ? { node: toNodeId, port: toPort } : { node: fromNodeId, port: fromPort }
      const edge = { id: makeId('e'), from: source, to: target }
      commit([{ op: 'edge.add', edge }], 80)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  function onViewportPointerDown(event) {
    if (event.button === 2) return
    const target = event.target
    if (target.closest('.empty-state') || target.closest('.node-menu') || target.closest('.error-bar')) return
    if (target.closest('.node') || target.closest('.port')) return
    if (target.closest('.edge')) return
    hideMenu()
    if (event.shiftKey) {
      startMarquee(event)
      return
    }
    clearSelection()
    startPan(event)
  }

  function onWheel(event) {
    event.preventDefault()
    const rect = viewportRect()
    const sx = event.clientX - rect.left
    const sy = event.clientY - rect.top
    const unit = event.deltaMode === 1 ? 0.05 : 0.0016
    const factor = Math.exp(-event.deltaY * unit)
    setView(zoomAt(state.canvas.view, sx, sy, factor), true)
  }

  function onNodesPointerDown(event) {
    const portEl = event.target.closest('.port')
    if (portEl) {
      event.preventDefault()
      event.stopPropagation()
      startConnect(event, portEl)
      return
    }
    const nodeEl = event.target.closest('.node')
    if (!nodeEl) return
    const id = str(nodeEl.dataset.id)
    if (!id) return
    event.stopPropagation()
    if (event.button !== 0) return
    if (event.target.closest('.node-head')) {
      selectNode(id, event.shiftKey)
      startNodeDrag(event, id)
      return
    }
    selectNode(id, event.shiftKey)
  }

  function onNodesDblClick(event) {
    const nodeEl = event.target.closest('.node')
    if (!nodeEl) return
    event.stopPropagation()
    const id = str(nodeEl.dataset.id)
    if (!id) return
    selectNode(id, false)
    if (!state.inspectorOpen) toggleInspector()
  }

  function onKeyDown(event) {
    const tag = String(event.target?.tagName || '').toLowerCase()
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || event.target?.isContentEditable

    if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 's') {
      event.preventDefault()
      flushOps()
      toast('已保存')
      return
    }
    if (typing) {
      if (event.key === 'Escape') event.target.blur()
      return
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      deleteSelection()
      return
    }
    if (event.key === 'Escape') {
      hideMenu()
      hideError()
      if (!dom.drawer.classList.contains('collapsed')) setDrawer('')
      else if (state.inspectorOpen) toggleInspector()
      else clearSelection()
      return
    }
    if (event.key === '0') {
      setView({ x: 0, y: 0, k: 1 }, true)
      return
    }
    if (event.key === 'f' || event.key === 'F') {
      fitToView()
      return
    }
    if (event.key === 'b' || event.key === 'B') {
      setDrawer(state.drawer ? '' : 'cards')
      return
    }
    if (event.key === 'i' || event.key === 'I') {
      toggleInspector()
    }
  }

  function toggleInspector() {
    state.inspectorOpen = !state.inspectorOpen
    dom.inspector.classList.toggle('collapsed', !state.inspectorOpen)
    if (state.inspectorOpen) renderInspector()
  }

  /* ---------------------------------------------------- 定时任务 ------ */

  async function checkMeta() {
    if (!state.projectId || state.inFlight || state.pending.length) return
    try {
      const meta = await api(`/projects/${encodeURIComponent(state.projectId)}/meta`)
      if (shouldReload(state.rev, meta?.rev, state.pending.length)) {
        toast('已被其他地方更新，已重新载入', 3600)
        await loadProject(state.projectId)
      }
    } catch {
      /* 轮询失败静默，避免刷屏 */
    }
  }

  /* ---------------------------------------------------- 空态 ---------- */

  function showEmptyState() {
    dom.emptyState.textContent = ''
    const card = el('div', { class: 'empty-card' })
    card.append(el('h2', { text: '还没有画布' }))
    card.append(el('p', { text: '新建一块画布开始：双击空白建节点，从左侧抽屉插入角色卡 / 库图片，用生成节点出图。' }))
    const btn = el('button', { class: 'btn btn-primary', text: '新建画布' })
    btn.addEventListener('click', createProject)
    card.append(btn)
    dom.emptyState.append(card)
    dom.emptyState.hidden = false
  }

  /* ---------------------------------------------------- 事件绑定 ------ */

  function wire() {
    dom.btnNew.addEventListener('click', createProject)
    dom.projectSelect.addEventListener('change', () => {
      const id = dom.projectSelect.value
      if (id && id !== state.projectId) {
        flushOps()
        loadProject(id)
      }
    })

    dom.btnFit.addEventListener('click', fitToView)
    dom.btnZoomIn.addEventListener('click', () => zoomBy(1.2))
    dom.btnZoomOut.addEventListener('click', () => zoomBy(1 / 1.2))
    dom.btnReset.addEventListener('click', () => setView({ x: 0, y: 0, k: 1 }, true))
    dom.btnInspector.addEventListener('click', toggleInspector)
    dom.btnInspectorClose.addEventListener('click', () => {
      if (state.inspectorOpen) toggleInspector()
    })

    dom.btnDrawer.addEventListener('click', () => setDrawer(state.drawer ? '' : 'cards'))
    dom.btnDrawerClose.addEventListener('click', () => setDrawer(''))
    for (const btn of dom.drawerTabs.querySelectorAll('.tab')) {
      btn.addEventListener('click', () => {
        const tab = str(btn.dataset.tab)
        if (state.drawer === tab) return
        setDrawer(tab)
        if (tab === 'cards' && !state.cards.length) loadCards()
        if (tab === 'skills' && !state.skills.length) loadSkills()
        if (tab === 'assets' && !state.assets.length) loadAssets()
        if (tab === 'libs' && !libState(state.libKind).items.length) loadLibs(state.libKind, { reset: true })
      })
    }

    dom.btnRetry.addEventListener('click', () => {
      const retry = state.retry
      hideError()
      if (retry) {
        try {
          retry()
        } catch (error) {
          showError(String(error?.message || error))
        }
      }
    })
    dom.btnErrorClose.addEventListener('click', hideError)

    dom.viewport.addEventListener('pointerdown', onViewportPointerDown)
    dom.viewport.addEventListener('wheel', onWheel, { passive: false })
    dom.viewport.addEventListener('dblclick', (event) => {
      const target = event.target
      if (target.closest('.node') || target.closest('.empty-state') || target.closest('.node-menu')) return
      const rect = viewportRect()
      const world = screenToWorld(state.canvas.view, event.clientX - rect.left, event.clientY - rect.top)
      const items = NODE_TYPES.map((type) => ({
        label: NODE_TYPE_LABELS[type],
        onClick: () => addNode(type, world),
      }))
      showMenu(event.clientX - rect.left, event.clientY - rect.top, items)
    })

    dom.nodes.addEventListener('pointerdown', onNodesPointerDown)
    dom.nodes.addEventListener('dblclick', onNodesDblClick)

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', () => {
      renderEdges()
    })
    window.addEventListener('error', (event) => {
      if (event?.error) showError(`脚本错误：${event.error.message || event.error}`)
    })
    window.addEventListener('unhandledrejection', (event) => {
      const reason = event?.reason
      showError(`未处理的异常：${reason?.message || reason}`)
    })

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver((entries) => {
        let changed = false
        for (const entry of entries) {
          const id = str(entry.target?.dataset?.id)
          if (!id) continue
          const h = entry.target.offsetHeight
          const prev = state.measured.get(id)
          if (!prev || Math.abs(prev.h - h) > 0.5) {
            state.measured.set(id, { h })
            changed = true
          }
        }
        if (changed) {
          cancelAnimationFrame(resizeObserver._raf || 0)
          resizeObserver._raf = requestAnimationFrame(() => renderEdges())
        }
      })
    }
  }

  /* ---------------------------------------------------- 启动 ---------- */

async function init() {
    wire()
    applyWorldTransform()
    setDrawer('cards')
    renderInspector()

    const projects = await refreshProjects()
    void refreshHealth()

    const wanted = projects.length ? str(projects[0].id) : ''
    if (wanted) {
      const ok = await loadProject(wanted)
      if (!ok) showEmptyState()
    } else {
      showEmptyState()
    }

    loadCards()
    loadSkills()
    loadAssets()

    clearInterval(state.metaTimer)
    state.metaTimer = setInterval(checkMeta, META_POLL_MS)

    return {
      state,
      dom,
      reload: () => loadProject(state.projectId),
    }
  }

  return init()
}
