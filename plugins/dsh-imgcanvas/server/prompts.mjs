/**
 * prompts.mjs — 提示词库索引 + 配方式拼装（compose）。
 *
 * 两件事：
 *  1. 扫 `prompt_lib/*.md`，出「文件清单」（文件名 / 一级标题 / 类别 kind / 条目数估算），
 *     外加用户自存的 presets（<dataDir>/presets.json）。
 *  2. compose：按 CONTRACT §2.4 的卡片字段拼提示词，顺序
 *     「长相 → 姿势 → 服装 → 深度/构图 → 风格锚点 → 负面」。
 *     骨架照 prompt_lib/27-配方式拼装模板.md（六段骨架 + A/B/C 三套模板）与
 *     26-canvas-compose-spec.md（参考图锁定句：一条指令只锁一件事）。
 *
 * 铁律（来自 26/27 两份文档）：
 *  - 长相锁句排最前（换脸信息越靠前模型越当回事）。
 *  - 深度图必须显式声明「这是深度图」并说明按什么读（身体朝向 / 四肢位置 / 前后遮挡）。
 *  - 服装要「单品 / 颜色 / 细节」三组词分开写，别揉成一串形容词。
 */

import fs from 'node:fs'
import path from 'node:path'

import { bareRefId } from './cards.mjs'
import { ensureDir, numOr, readJson, strOr, stripBom, toStringArray, uid, writeJsonAtomic } from './store.mjs'

/* ------------------------------------------------------------ 文件清单 */

/** 文件名前缀 → 类别。数字段来自 prompt_lib 的既有编号体系。 */
export function kindOfFile(file) {
  const name = String(file || '').toLowerCase()
  if (name.startsWith('_')) return 'meta'
  const m = /^(\d{2})-/.exec(name)
  const n = m ? m[1] : ''
  if (n === '00') return 'meta'
  if (['01', '02', '03', '04', '05', '10', '11'].includes(n)) return 'promptset'
  if (['20', '21', '22'].includes(n)) return 'lib'
  if (['23', '25'].includes(n)) return 'skill'
  if (['24', '28', '46', '47'].includes(n)) return 'prompts'
  if (['26', '27', '40', '44', '45'].includes(n)) return 'spec'
  if (n >= '30' && n <= '39') return 'prompts'
  if (['41', '42', '43', '48'].includes(n)) return 'notes'
  return 'other'
}

/**
 * 条目数估算：数 `##` / `###` 里多的那个（很多文件只有一层 `##` 下面挂 `###`），
 * 都没有再退化成数列表项。
 */
export function countEntries(text) {
  const h2 = (text.match(/^##\s+\S/gm) || []).length
  const h3 = (text.match(/^###\s+\S/gm) || []).length
  const headings = Math.max(h2, h3)
  if (headings) return headings
  return (text.match(/^\s*[-*]\s+\S/gm) || []).length
}

export function firstHeading(text, fallback) {
  const m = /^#\s+(.+)$/m.exec(text)
  return m ? m[1].trim() : String(fallback || '')
}

/** 标签里常写画幅（"9:16"），compose 用它兜底。 */
function ratioFromTags(tags) {
  for (const tag of tags || []) {
    const m = /(\d+)\s*[:：]\s*(\d+)/.exec(String(tag))
    if (m) return `${m[1]}:${m[2]}`
  }
  return ''
}

/* ---------------------------------------------------------------- 工厂 */

/**
 * @param {{dataDir:string, getSettings?:()=>any, libs?:any, cards?:any, store?:any}} options
 */
export function createPrompts({ dataDir, getSettings, libs, cards, store }) {
  const cacheDir = ensureDir(path.join(path.resolve(dataDir), 'cache'))
  const cacheFile = path.join(cacheDir, 'prompts.json')

  const settingsNow = () => {
    try {
      const s = getSettings?.()
      return s && typeof s === 'object' ? s : {}
    } catch {
      return {}
    }
  }

  const promptLibDir = () => strOr(settingsNow().promptLib, '').trim() || '<workspace>/prompt_lib'

  /* ------------------------------------------------------------ presets */

  function presets() {
    return store ? store.presets() : []
  }

  /** POST /prompts：{op:"save"|"remove", preset} */
  function presetOp(payload = {}) {
    const op = strOr(payload.op, '')
    const input = payload.preset && typeof payload.preset === 'object' ? payload.preset : {}
    const items = presets()

    if (op === 'save') {
      const name = strOr(input.name, '').trim()
      const text = strOr(input.text, '').trim()
      if (!name) return { ok: false, error: 'save 需要 preset.name' }
      const id = strOr(input.id, '').trim()
      const idx = id ? items.findIndex((p) => p && p.id === id) : -1
      if (idx >= 0) {
        items[idx] = { ...items[idx], ...input, id, name, text, createdAt: numOr(items[idx].createdAt, Date.now()) }
      } else {
        items.unshift({ ...input, id: id || uid('pr', 4), name, text, createdAt: Date.now() })
      }
      return { ok: true, presets: store.savePresets(items) }
    }

    if (op === 'remove') {
      const id = strOr(input.id, strOr(payload.id, '')).trim()
      if (!id) return { ok: false, error: 'remove 需要 preset.id' }
      return { ok: true, presets: store.savePresets(items.filter((p) => !(p && p.id === id))) }
    }

    return { ok: false, error: `未知 op：${op || '(空)'}（应为 save|remove）` }
  }

  /* -------------------------------------------------------------- 索引 */

  /**
   * GET /prompts?q=&kind= → {files:[{file,title,kind,count}], presets:[...]}
   * 索引按「目录 + 每个文件的 mtime/size」缓存到 <dataDir>/cache/prompts.json。
   */
  function index(query = {}) {
    const dir = promptLibDir()
    const q = typeof query === 'string' ? { q: query } : query && typeof query === 'object' ? query : {}
    const keyword = strOr(q.q, '').trim().toLowerCase()
    const wantKind = strOr(q.kind, '').trim()

    let files = []
    let note = ''

    let names = []
    try {
      names = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
        .map((e) => e.name)
        .sort()
    } catch {
      names = []
      note = `提示词库目录不存在：${dir}`
    }

    const signature = `${dir}|${names
      .map((name) => {
        try {
          const st = fs.statSync(path.join(dir, name))
          return `${name}:${st.mtimeMs}:${st.size}`
        } catch {
          return `${name}:?`
        }
      })
      .join('|')}`

    const cached = readJson(cacheFile, null)
    if (cached && cached.signature === signature && Array.isArray(cached.files)) {
      files = cached.files
    } else if (names.length) {
      files = []
      for (const name of names) {
        let text = ''
        try {
          // 剥 BOM，否则 `^# 标题` 匹配不到，一级标题会退化成文件名
          text = stripBom(fs.readFileSync(path.join(dir, name), 'utf8'))
        } catch {
          continue
        }
        files.push({
          file: name,
          title: firstHeading(text, name.replace(/\.md$/i, '')),
          kind: kindOfFile(name),
          count: countEntries(text),
        })
      }
      try {
        writeJsonAtomic(cacheFile, { signature, builtAt: Date.now(), files })
      } catch {
        /* 缓存写不进去不影响查询 */
      }
    }

    let out = files
    if (wantKind) out = out.filter((f) => f.kind === wantKind)
    if (keyword) out = out.filter((f) => `${f.file} ${f.title} ${f.kind}`.toLowerCase().includes(keyword))

    const body = { files: out, presets: presets() }
    if (note) body.note = note
    return body
  }

  /* ------------------------------------------------------------- compose */

  /**
   * POST /cards/compose → {text, parts:[{slot, value}]}
   *
   * parts 是给前端高亮用的：text 就是 parts 按顺序用换行拼起来的，
   * 所以「看到的文本」和「高亮的分段」永远一致。
   */
  function compose(payload = {}) {
    const p = payload && typeof payload === 'object' ? payload : {}
    let base = {}
    if (p.cardId) base = cards.get(p.cardId) // 不存在会抛 404
    const override = p.fields && typeof p.fields === 'object' ? p.fields : {}
    const f = { ...base, ...override }

    const tags = toStringArray(f.tags)
    const ratio = strOr(f.ratio, '').trim() || ratioFromTags(tags) || '3:4'
    const styleAnchors = toStringArray(f.styleAnchors).slice(0, 2) // ≤2 硬约束
    const negative = toStringArray(f.negative)
    const template = (strOr(p.template, '').trim() || strOr(f.template, 'A').trim() || 'A').toUpperCase()

    /* 参考图编号：顺序固定 脸 → 姿势 → 服装 → 深度，编号必须和前端参考图栏对得上。 */
    const refPlan = []
    const addRef = (kind, id) => {
      const bare = bareRefId(id)
      if (!bare) return
      if (refPlan.some((r) => r.kind === kind && r.id === bare)) return
      const item = libs ? libs.find(kind, bare) : null
      refPlan.push({ kind, id: bare, item, n: refPlan.length + 1 })
    }
    addRef('face', p.faceId || f.faceId)
    addRef('pose', p.poseId || f.poseId)
    addRef('costume', p.costumeId || f.costumeId)
    addRef('depth', p.depthId || f.depthId)
    for (const ref of Array.isArray(f.refs) ? f.refs : []) {
      if (ref && typeof ref === 'object') addRef(strOr(ref.kind, ''), ref.id)
    }

    const refOf = (kind) => refPlan.find((r) => r.kind === kind)
    const libName = (rec) => strOr(rec?.item?.name, '').trim() || rec.id
    const poseLabel = (rec) => {
      const extra = rec?.item?.extra || {}
      const bits = [extra.体系, extra.角度].filter(Boolean)
      return bits.length ? `${libName(rec)}（${bits.join('・')}）` : libName(rec)
    }

    /* --- 六段骨架的句子 --- */

    const faceSentence = () => {
      const rec = refOf('face')
      if (rec) return `人物长相与五官保持参考图 ${rec.n} 一致（${libName(rec)}）`
      const face = strOr(f.face, '').trim()
      return face ? `长相与五官：${face}` : ''
    }
    const hairLine = () => {
      const hair = strOr(f.hair, '').trim()
      return hair ? `发型：${hair}` : ''
    }
    const makeupLine = () => {
      const makeup = strOr(f.makeup, '').trim()
      return makeup ? `妆容：${makeup}` : ''
    }
    const poseSentence = () => {
      const rec = refOf('pose')
      if (rec) return `人物保持参考图 ${rec.n} 的姿势：${poseLabel(rec)}`
      const pose = strOr(f.pose, '').trim()
      return pose ? `姿势与动作：${pose}` : ''
    }
    const outfitSentence = () => {
      const rec = refOf('costume')
      if (rec) return `穿着参考图 ${rec.n} 的服装：${libName(rec)}`
      const outfit = strOr(f.outfit, '').trim()
      return outfit ? `服装：${outfit}` : ''
    }
    const outfitDetail = () => {
      const rec = refOf('costume')
      const extra = rec?.item?.extra || {}
      const bits = []
      if (Array.isArray(extra.单品) && extra.单品.length) bits.push(`单品 ${extra.单品.join('／')}`)
      if (Array.isArray(extra.颜色) && extra.颜色.length) bits.push(`颜色 ${extra.颜色.join('／')}`)
      if (Array.isArray(extra.细节) && extra.细节.length) bits.push(`细节 ${extra.细节.join('／')}`)
      return bits.length ? `服装细节：${bits.join('；')}` : ''
    }
    const depthSentence = () => {
      const rec = refOf('depth')
      if (!rec) return ''
      // 深度图锁定句：显式声明「这是深度图」+ 按什么读它（26 号文档的硬要求）
      const extra = rec?.item?.extra || {}
      const bits = [extra.体系, extra.角度].filter(Boolean)
      const label = bits.length ? `${libName(rec)}｜${bits.join('・')}` : libName(rec)
      return `参考图 ${rec.n} 是深度图：按它的身体朝向、四肢位置与前后遮挡关系摆放人物（${label}）`
    }
    const sceneLine = () => {
      const scene = strOr(f.scene, '').trim()
      return scene ? `场景：${scene}` : ''
    }
    const lightLine = () => {
      const light = strOr(f.light, '').trim()
      return light ? `光线：${light}` : ''
    }
    const cameraLine = () => {
      const camera = strOr(f.camera, '').trim()
      return camera ? `机位与构图：${camera}` : ''
    }
    const flawsLine = () => {
      const flaws = strOr(f.flaws, '').trim()
      return flaws ? `瑕疵（主动埋）：${flaws}` : ''
    }
    const styleLine = () => (styleAnchors.length ? `风格锚点：${styleAnchors.join('、')}` : '')
    const negativeLine = () => (negative.length ? `负面：${negative.join('、')}` : '')

    /* --- 角色设定卡专用骨架：身份 + 专属服装锁死在最前 --- */
    /* 与旧「画面配方卡」相反：这里角色和衣服是主角，场景/姿势/光线/机位是这次临时给的配角。
       选了「雷电将军」再补「在咖啡厅自拍」，出来必须还是那套和服，不能换成便服。 */
    if (strOr(f.kind, '') === 'character') {
      const cparts = []
      const cpush = (slot, value) => {
        const text = strOr(value, '').trim()
        if (text) cparts.push({ slot, value: text })
      }
      const name = strOr(f.name, '').trim() || '角色'
      const series = strOr(f.series, '').trim()
      const identity = strOr(f.identity, '').trim()
      const signature = strOr(f.signature, '').trim()
      const outfit = f.outfit && typeof f.outfit === 'object' && !Array.isArray(f.outfit) ? f.outfit : {}
      const SLOT_LABEL = { head: '头饰', top: '上装', bottom: '下装', shoes: '鞋袜', accessories: '配饰' }

      // ① 身份：锁死，排最前
      cpush('identity', series ? `角色：${name}（${series}）` : `角色：${name}`)
      if (identity) cpush('identity', `身份设定：${identity}`)

      // ② 专属服装：逐件写，绝不省略、绝不换款
      const outfitLines = ['head', 'top', 'bottom', 'shoes', 'accessories']
        .map((slot) => ({ slot, text: strOr(outfit[slot], '').trim() }))
        .filter((x) => x.text)
        .map((x) => `${SLOT_LABEL[x.slot]}：${x.text}`)
      if (outfitLines.length) cpush('outfit', `【专属服装｜必须严格还原，不得替换为现代便服】\n${outfitLines.join(';\n')}`)

      // ③ 配色 + 标志物
      if (Array.isArray(f.palette) && f.palette.length) cpush('palette', `专属配色：${f.palette.join('、')}`)
      if (signature) cpush('signature', `标志性元素：${signature}`)

      // ④ 长相 / 发型 / 妆容
      cpush('face', faceSentence())
      cpush('hair', hairLine())
      cpush('makeup', makeupLine())

      // ⑤ 负面：把「换衣服」明确列为禁止项
      const allNegative = [...negative]
      const BAN = ['更换服装', '现代便服', '运动鞋', '牛仔裤', '日常 T 恤']
      BAN.forEach((b) => { if (!allNegative.includes(b)) allNegative.push(b) })
      cpush('negative', `负面：${allNegative.join('、')}`)

      // ⑥ 这次生成才给的配角：场景 / 姿势 / 光线 / 机位
      cpush('pose', poseSentence())
      cpush('scene', sceneLine())
      cpush('light', lightLine())
      cpush('camera', cameraLine())
      cpush('depth', depthSentence())
      if (styleAnchors.length) cpush('style', `风格锚点：${styleAnchors.join('、')}`)
      // 画幅从模板继承，但角色卡默认竖版人像
      cpush('frame', `竖版 ${ratio}，cosplay 角色摄影，人物与专属服装清晰可辨`)

      const ctext = cparts.map((p) => p.value).join('\n')
      return {
        text: ctext, parts: cparts, template: 'CHARACTER', ratio,
        refs: refPlan.map((r) => ({ kind: r.kind, id: r.id, n: r.n, name: r.item?.name || '' })),
      }
    }

    const parts = []
    const push = (slot, value) => {
      const text = strOr(value, '').trim()
      if (text) parts.push({ slot, value: text })
    }

    if (template === 'B') {
      /* 模板 B：影棚商业画报，固定五段式小标题（27 §1 模板 B）。空段落直接不写，别留空标题。 */
      const camera = strOr(f.camera, '').trim()
      const crop = strOr(f.crop, '').trim()
      const scene = strOr(f.scene, '').trim()
      const light = strOr(f.light, '').trim()
      push('frame', `【任务与范式】竖版 ${ratio} 商业人像画报`)
      const framing = [camera, crop ? `裁切边界：${crop}` : ''].filter(Boolean)
      if (framing.length) push('camera', `【构图与机位】${framing.join('；')}`)
      if (scene) push('scene', `【场景空间与道具】${scene}`)
      const subject = [faceSentence(), hairLine(), makeupLine(), outfitSentence(), outfitDetail(), poseSentence()].filter(Boolean)
      if (subject.length) push('subject', `【主体造型与互动】${subject.join('；')}`)
      push('depth', depthSentence())
      if (light) push('light', `【色彩光影】${light}`)
      if (styleAnchors.length) push('style', `【质感风格】${styleAnchors.join('、')}`)
      push('flaws', flawsLine())
      if (negative.length) push('negative', `【负面提示词】${negative.join('、')}`)
    } else if (template === 'C') {
      /* 模板 C：二次元角色转译真人（27 §1 模板 C）。 */
      const character = strOr(f.character, '').trim() || strOr(f.name, '').trim() || '角色'
      push('frame', `「${character}」角色转译真人，${ratio} 竖版摄影`)
      const looks = [strOr(f.hair, '').trim(), strOr(f.makeup, '').trim(), ...styleAnchors].filter(Boolean)
      push('look', looks.length ? `辨识点：${looks.join('、')}` : '')
      push('pose', poseSentence())
      push('outfit', outfitSentence())
      push('outfit', outfitDetail())
      push('depth', depthSentence())
      push('camera', cameraLine())
      push('scene', sceneLine())
      push('light', lightLine())
      push('anchor', '整体妆面呈现二次元转译到真人的精致感，但依然真实自然')
      push('style', styleLine())
      push('negative', negativeLine())
    } else {
      /* 模板 A：手机抓拍写实（默认；27 §1 模板 A）。 */
      push('frame', `竖版 ${ratio}，一张朋友抓拍的手机照片`)
      push('look', faceSentence())
      push('hair', hairLine())
      push('makeup', makeupLine())
      push('pose', poseSentence())
      push('outfit', outfitSentence())
      push('outfit', outfitDetail())
      push('depth', depthSentence())
      push('camera', cameraLine())
      push('scene', sceneLine())
      push('light', lightLine())
      push('flaws', flawsLine())
      push('style', styleLine())
      push('negative', negativeLine())
    }

    const text = parts.map((part) => part.value).join('\n')
    return { text, parts, template, ratio, refs: refPlan.map((r) => ({ kind: r.kind, id: r.id, n: r.n, name: r.item?.name || '' })) }
  }

  return { promptLibDir, index, presets, presetOp, compose }
}
