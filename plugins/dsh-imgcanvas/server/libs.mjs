/**
 * libs.mjs — 姿势 / 服装 / 脸 / 深度 四个外部库的索引与检索（CONTRACT §2.6）。
 *
 * 事实来源是本机已有的库 JSON（字段名以真实文件为准，别猜；本机路径读 server/local-roots.json）：
 *  - pose    <costume>/repo/data/pose-zh.json   数组：{id,体系,姿势编号,分类,姿势名称,角度,缩略图,原图,检索}
 *  - costume <costume>/data/costumes-zh.json    数组：{id,分类,英文关键词,中文标签[],单品[],颜色[],细节[],标题,缩略图,图片,原图路径,检索}
 *  - face    <face>/data/faces.json             对象：{source,license,builtAt,total,items:[{id,sec,hair,style,w,h,thumb,full,hot}]}
 *  - depth   <depth>/data/depth-zh.json         数组：同 pose（多一个「原文」）
 *
 * 规矩：
 *  - 索引缓存到 <dataDir>/cache/libs-<kind>.json，按索引文件 mtime+size 失效。
 *  - 库文件不存在 / 解析失败 → 回空列表 + note，绝不抛（没装库也要能开画布）。
 *  - 图片一律走流（fileResponse），不整份读内存；路径穿越由 safeResolve 拦。
 */

import fs from 'node:fs'
import path from 'node:path'

import { ApiError, ensureDir, fileResponse, jsonError, mimeOf, numOr, readJson, strOr, stripBom, writeJsonAtomic } from './store.mjs'
import { joinLocal, localRoot } from './local-paths.mjs'

export const LIB_KINDS = ['pose', 'costume', 'face', 'depth']

/**
 * 默认库路径。`index` 是索引 JSON，`altIndex` 是同内容的备选位置（本机可能有两处深度图库），
 * `base` 是索引里相对路径（"thumbs/x.webp" / "img/x.png"）的根。
 *
 * 本机绝对路径不进仓库：根目录从 server/local-roots.json（gitignore 掉）取，
 * 没配就留空串，下面 loadIndex 会降级成「库不存在」而不是崩。
 */
const COSTUME_ROOT = localRoot('costume')
const FACE_ROOT = localRoot('face')
const DEPTH_ROOT = localRoot('depth')
const DEPTH_ALT_ROOT = localRoot('depthAlt')

export const DEFAULT_LIB_ROOTS = {
  pose: {
    index: joinLocal(COSTUME_ROOT, 'repo', 'data', 'pose-zh.json'),
    base: joinLocal(COSTUME_ROOT, 'repo'),
    thumbDir: joinLocal(COSTUME_ROOT, 'repo', 'thumbs'),
    imgDir: joinLocal(COSTUME_ROOT, 'repo', 'img'),
  },
  costume: {
    index: joinLocal(COSTUME_ROOT, 'data', 'costumes-zh.json'),
    base: joinLocal(COSTUME_ROOT),
    thumbDir: joinLocal(COSTUME_ROOT, 'thumbs'),
    imgDir: joinLocal(COSTUME_ROOT, 'img'),
  },
  face: {
    index: joinLocal(FACE_ROOT, 'data', 'faces.json'),
    base: joinLocal(FACE_ROOT),
    thumbDir: joinLocal(FACE_ROOT, 'thumbs'),
    imgDir: joinLocal(FACE_ROOT, 'cache'), // 原图缓存目录（faces.json 的 full 只有文件名）
  },
  depth: {
    index: joinLocal(DEPTH_ROOT, 'data', 'depth-zh.json'),
    base: joinLocal(DEPTH_ROOT),
    altIndex: [joinLocal(DEPTH_ALT_ROOT, 'data', 'depth-zh.json')].filter(Boolean),
    thumbDir: joinLocal(DEPTH_ROOT, 'thumbs'),
    imgDir: joinLocal(DEPTH_ROOT, 'img'),
  },
}

const FACE_SECTION_LABEL = { face: '脸部特写', style: '整体造型', full: '整体造型' }

function existsFile(file) {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

function unique(list) {
  return [...new Set(list.filter(Boolean))]
}

/** 索引里的相对路径可能带 "thumbs/xxx" 也可能只有文件名，统一成 '/' 分隔。 */
function normRel(value) {
  const rel = strOr(value, '').trim().replace(/\\/g, '/')
  if (!rel || rel.includes('..') || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return ''
  return rel
}

/* ------------------------------------------------------------ 归一化 */

function pickId(raw, fallback) {
  return strOr(raw.id, '').trim() || strOr(raw.姿势编号, '').trim() || String(fallback)
}

function normalizePoseLike(raw, index) {
  const id = pickId(raw, index)
  const extra = {
    体系: strOr(raw.体系, ''),
    分类: strOr(raw.分类, ''),
    角度: strOr(raw.角度, ''),
    姿势编号: strOr(raw.姿势编号, ''),
  }
  if (raw.原文) extra.原文 = strOr(raw.原文)
  const name = strOr(raw.姿势名称, '').trim() || strOr(raw.标题, '').trim() || id
  return {
    id,
    name,
    group: strOr(raw.分类, '').trim() || strOr(raw.体系, '').trim() || '未分类',
    extra,
    thumbRel: normRel(raw.缩略图 ?? raw.thumb),
    imgRel: normRel(raw.原图 ?? raw.图片 ?? raw.img),
    search: [id, name, raw.检索, raw.体系, raw.分类, raw.角度, raw.原文, raw.姿势编号]
      .filter(Boolean)
      .join(' ')
      .toLowerCase(),
  }
}

function normalizeCostume(raw, index) {
  const id = pickId(raw, index)
  const tags = Array.isArray(raw.中文标签) ? raw.中文标签.map((t) => String(t)) : []
  const extra = {
    分类: strOr(raw.分类, ''),
    原始分类: strOr(raw.原始分类, ''),
    单品: Array.isArray(raw.单品) ? raw.单品.map((t) => String(t)) : [],
    颜色: Array.isArray(raw.颜色) ? raw.颜色.map((t) => String(t)) : [],
    细节: Array.isArray(raw.细节) ? raw.细节.map((t) => String(t)) : [],
    英文关键词: strOr(raw.英文关键词, ''),
    中文标签: tags,
  }
  const name = strOr(raw.标题, '').trim() || id
  return {
    id,
    name,
    group: strOr(raw.分类, '').trim() || '未分类',
    extra,
    thumbRel: normRel(raw.缩略图 ?? raw.thumb),
    imgRel: normRel(raw.图片 ?? raw.原图路径 ?? raw.img),
    search: [id, name, raw.检索, raw.英文关键词, tags.join(' '), extra.单品.join(' '), extra.颜色.join(' '), extra.细节.join(' ')]
      .filter(Boolean)
      .join(' ')
      .toLowerCase(),
  }
}

function normalizeFace(raw, index) {
  const id = pickId(raw, index)
  const hair = strOr(raw.hair, '').trim()
  const style = strOr(raw.style, '').trim()
  const sec = strOr(raw.sec, '').trim()
  const name = [hair, style].filter(Boolean).join(' · ') || id
  return {
    id,
    name,
    group: FACE_SECTION_LABEL[sec] || sec || '未分类',
    extra: { hair, style, sec, w: numOr(raw.w, 0), h: numOr(raw.h, 0), hot: numOr(raw.hot, 0) },
    thumbRel: normRel(raw.thumb ?? raw.缩略图),
    imgRel: normRel(raw.full ?? raw.原图 ?? raw.img),
    search: [id, hair, style, sec, name].filter(Boolean).join(' ').toLowerCase(),
  }
}

function normalizeItems(kind, raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : []
  const mapper = kind === 'costume' ? normalizeCostume : kind === 'face' ? normalizeFace : normalizePoseLike
  const items = []
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i]
    if (!entry || typeof entry !== 'object') continue
    const item = mapper(entry, i)
    if (!item.id) continue
    item.key = `${kind}/${item.id}`
    items.push(item)
  }
  return items
}

/* ---------------------------------------------------------------- 工厂 */

/**
 * @param {{dataDir:string, getSettings?:() => any}} options
 *   getSettings 每次查询时现取，POST /settings 改了 libRoots 立刻生效。
 */
export function createLibs({ dataDir, getSettings }) {
  const cacheDir = ensureDir(path.join(path.resolve(dataDir), 'cache'))
  const mem = new Map() // kind → {sig, items}

  const settingsNow = () => {
    try {
      const s = getSettings?.()
      return s && typeof s === 'object' ? s : {}
    } catch {
      return {}
    }
  }

  function resolveRoots(kind) {
    if (!LIB_KINDS.includes(kind)) throw new ApiError(`未知库类型：${kind}（应为 ${LIB_KINDS.join('|')}）`, 400)
    const def = DEFAULT_LIB_ROOTS[kind]
    const over = (settingsNow().libRoots || {})[kind] || {}

    let index = strOr(over.index, '').trim()
    if (!index) {
      const candidates = [def.index, ...(def.altIndex || [])]
      index = candidates.find((p) => existsFile(p)) || def.index
    }
    const base = strOr(over.base, '').trim() || (index !== def.index ? path.dirname(path.dirname(index)) : def.base)
    const thumbDir = strOr(over.thumbDir ?? over.thumb, '').trim() || (index !== def.index ? path.join(base, 'thumbs') : def.thumbDir)
    const imgDir =
      strOr(over.imgDir ?? over.img, '').trim() ||
      (index !== def.index ? path.join(base, kind === 'face' ? 'cache' : 'img') : def.imgDir)
    return { kind, index, base, thumbDir, imgDir }
  }

  /** 读索引（带 mtime 失效的两级缓存：内存 + <dataDir>/cache/libs-<kind>.json）。 */
  function loadIndex(kind) {
    const roots = resolveRoots(kind)
    let stat
    try {
      stat = fs.statSync(roots.index)
    } catch {
      mem.delete(kind)
      return { items: [], note: `库索引不存在：${roots.index}`, roots }
    }
    const sig = `${roots.index}|${stat.mtimeMs}|${stat.size}`
    const cachedMem = mem.get(kind)
    if (cachedMem && cachedMem.sig === sig) return { items: cachedMem.items, note: '', roots }

    const cacheFile = path.join(cacheDir, `libs-${kind}.json`)
    const disk = readJson(cacheFile, null)
    if (disk && disk.sig === sig && Array.isArray(disk.items)) {
      mem.set(kind, { sig, items: disk.items })
      return { items: disk.items, note: '', roots }
    }

    let raw
    try {
      // 库索引可能是 PowerShell / 记事本导出的，先剥 BOM 再 parse
      raw = JSON.parse(stripBom(fs.readFileSync(roots.index, 'utf8')))
    } catch (error) {
      mem.delete(kind)
      return { items: [], note: `库索引解析失败：${roots.index} — ${String(error?.message ?? error)}`, roots }
    }

    const items = normalizeItems(kind, raw)
    mem.set(kind, { sig, items })
    try {
      writeJsonAtomic(cacheFile, { sig, indexPath: roots.index, mtimeMs: stat.mtimeMs, size: stat.size, builtAt: Date.now(), items })
    } catch {
      /* 缓存写不进去不影响查询 */
    }
    return { items, note: '', roots }
  }

  function publicItem(kind, item) {
    const q = (which) => encodeURIComponent(item.id)
    const out = {
      key: item.key || `${kind}/${item.id}`,
      id: item.id,
      name: item.name,
      group: item.group,
      thumb: `/imgcanvas/api/libs/${kind}/thumb?id=${q()}`,
      img: `/imgcanvas/api/libs/${kind}/img?id=${q()}`,
    }
    if (item.extra && Object.keys(item.extra).length) out.extra = item.extra
    return out
  }

  /**
   * GET /libs/{kind}?q=&group=&limit=&offset=
   * groups 统计的是**全库**（不受 q 影响），前端筛选条才稳定。
   */
  function list(kind, query = {}) {
    const { items, note } = loadIndex(kind)
    const q = typeof query === 'string' ? { q: query } : query && typeof query === 'object' ? query : {}
    const keyword = strOr(q.q, '').trim().toLowerCase()
    const group = strOr(q.group, '').trim()

    let filtered = items
    if (group) filtered = filtered.filter((item) => item.group === group)
    if (keyword) {
      const tokens = keyword.split(/\s+/).filter(Boolean)
      filtered = filtered.filter((item) => tokens.every((t) => item.search.includes(t)))
    }

    const counts = new Map()
    for (const item of items) counts.set(item.group, (counts.get(item.group) || 0) + 1)
    const groups = [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)

    const limit = Math.min(Math.max(numOr(q.limit, 24), 1), 500)
    const offset = Math.max(numOr(q.offset, 0), 0)
    const page = filtered.slice(offset, offset + limit).map((item) => publicItem(kind, item))

    const out = { kind, total: filtered.length, groups, items: page }
    if (note) out.note = note
    return out
  }

  /** 按 id 查一条（compose 用），找不到回 null，不抛。 */
  function find(kind, id) {
    if (!LIB_KINDS.includes(kind)) return null
    const want = strOr(id, '').trim().replace(new RegExp(`^${kind}/`), '')
    if (!want) return null
    const { items } = loadIndex(kind)
    const hit = items.find((item) => item.id === want || item.key === want)
    return hit ? publicItem(kind, hit) : null
  }

  /** 内部记录（带真实相对路径），给 file() 用。 */
  function findInternal(kind, id) {
    const want = strOr(id, '').trim().replace(new RegExp(`^${kind}/`), '')
    if (!want) return null
    const { items } = loadIndex(kind)
    return items.find((item) => item.id === want || item.key === want) || null
  }

  function candidatePaths(roots, which, rel) {
    const relNorm = normRel(rel)
    if (!relNorm) return []
    const baseName = path.basename(relNorm)
    const dirs = which === 'thumb' ? [roots.base, roots.thumbDir, roots.imgDir] : [roots.base, roots.imgDir, roots.thumbDir]
    const candidates = []
    for (const dir of dirs) {
      if (!dir) continue
      candidates.push(path.join(dir, relNorm), path.join(dir, baseName))
    }
    return unique(candidates)
  }

  /**
   * 把库条目解析成**本机绝对文件路径**（找不到回 null，不抛、不回响应对象）。
   *
   * 这是「找路径」的唯一实现：`GET /libs/{kind}/{thumb|img}` 和 gen 的参考图翻译
   * （库 URL → 绝对路径）都走它，别复制第二份。
   */
  function resolveFilePath(kind, which, id) {
    if (!LIB_KINDS.includes(kind)) return null
    const mode = which === 'img' ? 'img' : 'thumb'
    const rec = findInternal(kind, id)
    if (!rec) return null
    const rel = mode === 'thumb' ? rec.thumbRel : rec.imgRel
    if (!rel) return null
    const roots = resolveRoots(kind)
    for (const candidate of candidatePaths(roots, mode, rel)) {
      if (existsFile(candidate)) return candidate
    }
    return null
  }

  /** GET /libs/{kind}/{thumb|img}?id= → 图片字节流。 */
  function file(kind, which, id) {
    if (!LIB_KINDS.includes(kind)) return jsonError(400, `未知库类型：${kind}`)
    const mode = which === 'img' ? 'img' : 'thumb'
    const roots = resolveRoots(kind)
    const rec = findInternal(kind, id)
    if (!rec) return jsonError(404, `库条目不存在：${kind}/${strOr(id, '')}`)
    const rel = mode === 'thumb' ? rec.thumbRel : rec.imgRel
    if (!rel) return jsonError(404, `该条目没有${mode === 'thumb' ? '缩略图' : '原图'}字段`)

    const abs = resolveFilePath(kind, mode, id)
    if (!abs) return jsonError(404, `图片文件不存在：${rel}（库根目录：${roots.base}）`)
    try {
      return fileResponse(abs, { cache: 'public, max-age=3600' })
    } catch (error) {
      return jsonError(500, `读取图片失败：${String(error?.message ?? error)}`)
    }
  }

  /** 供 /health 用：每个库的条数与可用性。 */
  function summary() {
    const out = {}
    for (const kind of LIB_KINDS) {
      const { items, note } = loadIndex(kind)
      out[kind] = { total: items.length, ...(note ? { note } : {}) }
    }
    return out
  }

  return { kinds: LIB_KINDS, resolveRoots, loadIndex, list, find, resolveFilePath, file, summary, mimeOf }
}
