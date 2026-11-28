/**
 * cards.mjs — 角色卡库（CONTRACT §2.4）。
 *
 * 两类卡：
 *  - kind:'character' —— 「角色设定卡」：一个确定的角色 + 一套专属服装。
 *    identity / outfit（结构化：head/top/bottom/shoes/accessories）/ palette / signature
 *    是主角，场景 / 姿势 / 光线 / 镜头只是这次生成临时给的配角。
 *  - 旧「画面配方卡」：长相 / 发型 / 妆容 / 服装 / 姿势 / 场景 / 光线 / 机位 +
 *    风格锚点（≤2，硬约束）+ 负面词 + 参考图引用 + 拼好的提示词快照。
 *
 * 存档：<dataDir>/cards/<id>.json，一卡一文件，原子写盘。
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  ApiError,
  ensureDir,
  listJsonFiles,
  nowMs,
  readJson,
  stripSecrets,
  strOr,
  toStringArray,
  uid,
  writeJsonAtomic,
} from './store.mjs'

/** 契约里定义的卡片字段（其余字段原样保留，前端可能塞自己的东西）。 */
const STRING_FIELDS = ['name', 'face', 'hair', 'makeup', 'pose', 'scene', 'light', 'camera', 'promptText']
const CHARACTER_STRING_FIELDS = ['series', 'identity', 'signature']
const OUTFIT_SLOTS = ['head', 'top', 'bottom', 'shoes', 'accessories']
const ARRAY_FIELDS = ['tags', 'negative', 'palette']
const REF_KINDS = ['face', 'pose', 'costume', 'depth', 'asset']

/** 参考图 id 允许写成 `face/f0001` 或 `f0001`，统一成后一种再查库。 */
export function bareRefId(id) {
  const raw = strOr(id, '').trim()
  const idx = raw.indexOf('/')
  if (idx < 0) return raw
  const head = raw.slice(0, idx)
  return REF_KINDS.includes(head) ? raw.slice(idx + 1) : raw
}

function normalizeRefs(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((r) => r && typeof r === 'object' && REF_KINDS.includes(strOr(r.kind, '')))
    .map((r) => ({ kind: strOr(r.kind), id: bareRefId(r.id), ...(r.label ? { label: strOr(r.label) } : {}) }))
    .filter((r) => r.id)
}

/**
 * 归一化一张卡：补 id / 时间戳，styleAnchors 截到 2（契约里的硬约束），
 * 非法 template 落回 A。prev 用于保存时保留 createdAt。
 */
export function normalizeCard(input = {}, prev = null) {
  const raw = input && typeof input === 'object' ? input : {}
  const card = { ...(prev || {}) }

  for (const key of Object.keys(raw)) card[key] = raw[key]
  for (const key of STRING_FIELDS) card[key] = strOr(raw[key], prev ? strOr(prev[key], '') : '')

  card.kind = strOr(raw.kind, strOr(prev?.kind, '')) === 'character' ? 'character' : 'formula'
  const isChar = card.kind === 'character'

  if (isChar) {
    // 角色设定卡：服装是结构化的五段，不能 strOr 压成字符串
    for (const key of CHARACTER_STRING_FIELDS) card[key] = strOr(raw[key], prev ? strOr(prev[key], '') : '')
    const src = raw.outfit ?? prev?.outfit
    const outfit = src && typeof src === 'object' && !Array.isArray(src) ? src : {}
    card.outfit = {}
    for (const slot of OUTFIT_SLOTS) card.outfit[slot] = strOr(outfit[slot], '')
    // 兼容旧写法：outfit 是字符串时塞进 top，别丢内容
    if (typeof src === 'string' && src.trim() && !card.outfit.top) card.outfit.top = src.trim()
  } else {
    card.outfit = strOr(raw.outfit, prev ? strOr(prev.outfit, '') : '')
  }

  card.tags = toStringArray(raw.tags ?? prev?.tags)
  card.negative = toStringArray(raw.negative ?? prev?.negative)
  card.palette = toStringArray(raw.palette ?? prev?.palette)
  card.styleAnchors = toStringArray(raw.styleAnchors ?? prev?.styleAnchors).slice(0, 2)
  card.refs = normalizeRefs(raw.refs ?? prev?.refs)

  card.id = strOr(raw.id, '').trim() || strOr(prev?.id, '').trim() || uid('c', 6)
  card.name = strOr(card.name, '').trim() || '未命名角色'
  card.template = ['A', 'B', 'C'].includes(strOr(card.template, '')) ? strOr(card.template) : strOr(prev?.template, 'A') || 'A'
  card.source = strOr(raw.source, prev?.source || 'manual')
  card.uses = Number.isFinite(Number(raw.uses ?? prev?.uses)) ? Number(raw.uses ?? prev?.uses) : 0
  card.createdAt = Number.isFinite(Number(prev?.createdAt)) ? Number(prev.createdAt) : Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : nowMs()
  card.updatedAt = nowMs()
  return card
}

/** 一张卡可被检索的全部文本。 */
function outfitText(outfit) {
  if (!outfit) return ''
  if (typeof outfit === 'string') return outfit
  if (typeof outfit === 'object') return OUTFIT_SLOTS.map((k) => strOr(outfit[k], '')).join(' ')
  return ''
}
function cardSearchText(card) {
  return [
    card.id,
    card.name,
    card.kind === 'character' ? card.series : '',
    card.kind === 'character' ? card.identity : '',
    card.kind === 'character' ? card.signature : '',
    card.face,
    card.hair,
    card.makeup,
    outfitText(card.outfit),
    card.pose,
    card.scene,
    card.light,
    card.camera,
    card.promptText,
    ...(card.tags || []),
    ...(card.styleAnchors || []),
  ]
    .join(' ')
    .toLowerCase()
}

/**
 * @param {{dataDir:string}} options
 */
export function createCards({ dataDir }) {
  const dir = ensureDir(path.join(path.resolve(dataDir), 'cards'))

  const fileOf = (id) => {
    const safe = String(id || '').replace(/[^a-zA-Z0-9._-]/g, '')
    if (!safe) throw new ApiError('角色卡 id 非法', 400)
    return path.join(dir, `${safe}.json`)
  }

  function all() {
    const items = []
    for (const name of listJsonFiles(dir)) {
      const card = readJson(path.join(dir, name), null)
      if (card && typeof card === 'object') items.push({ ...card, id: strOr(card.id, name.replace(/\.json$/i, '')) })
    }
    items.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
    return items
  }

  /** GET /cards?q=&tag=&template=&source=&kind=&series= —— 也兼容直接传关键词字符串。 */
  function list(query = {}) {
    const q = typeof query === 'string' ? { q: query } : query && typeof query === 'object' ? query : {}
    const keyword = strOr(q.q, '').trim().toLowerCase()
    const tag = strOr(q.tag, '').trim()
    const template = strOr(q.template, '').trim().toUpperCase()
    const source = strOr(q.source, '').trim()
    const kind = strOr(q.kind, '').trim()
    const series = strOr(q.series, '').trim()
    const items = all().filter((card) => {
      if (source && strOr(card.source) !== source) return false
      if (tag && !(card.tags || []).includes(tag)) return false
      if (template && strOr(card.template) !== template) return false
      if (kind && strOr(card.kind, 'formula') !== kind) return false
      if (series && strOr(card.series) !== series) return false
      if (keyword && !cardSearchText(card).includes(keyword)) return false
      return true
    })
    return { items }
  }

  function get(id) {
    const card = readJson(fileOf(id), null)
    if (!card) throw new ApiError(`角色卡不存在：${id}`, 404)
    return { ...card, id: strOr(card.id, String(id)) }
  }

  function save(input) {
    const raw = input && typeof input === 'object' ? input : {}
    const prev = raw.id ? readJson(fileOf(raw.id), null) : null
    const card = normalizeCard(raw, prev)
    writeJsonAtomic(fileOf(card.id), stripSecrets(card))
    return card
  }

  function remove(id) {
    const file = fileOf(id)
    if (!fs.existsSync(file)) return { ok: false, error: `角色卡不存在：${id}` }
    fs.unlinkSync(file)
    return { ok: true }
  }

  /** 复制一张卡：新 id、名字加「副本」，其余照抄。 */
  function dup(id) {
    const source = get(id)
    const copy = normalizeCard(
      {
        ...source,
        id: '',
        name: `${strOr(source.name, '未命名角色')} 副本`,
        createdAt: nowMs(),
        updatedAt: nowMs(),
        uses: 0,
      },
      null,
    )
    writeJsonAtomic(fileOf(copy.id), stripSecrets(copy))
    return copy
  }

  /** POST /cards：{action:"save"|"remove"|"dup", card} */
  function op(payload = {}) {
    const action = strOr(payload.action, '')
    const card = payload.card && typeof payload.card === 'object' ? payload.card : {}
    if (action === 'save') {
      if (!card.name && !card.id) return { ok: false, error: 'save 需要 card.name 或 card.id' }
      const saved = save(card)
      return { ok: true, card: saved, items: all() }
    }
    if (action === 'remove') {
      const id = strOr(card.id, strOr(payload.id, ''))
      if (!id) return { ok: false, error: 'remove 需要 card.id' }
      const result = remove(id)
      if (!result.ok) return result
      return { ok: true, items: all() }
    }
    if (action === 'dup') {
      const id = strOr(card.id, strOr(payload.id, ''))
      if (!id) return { ok: false, error: 'dup 需要 card.id' }
      const copy = dup(id)
      return { ok: true, card: copy, items: all() }
    }
    return { ok: false, error: `未知 action：${action || '(空)'}（应为 save|remove|dup）` }
  }

  return { dir, all, list, get, save, remove, dup, op }
}
