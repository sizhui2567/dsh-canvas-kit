#!/usr/bin/env node
/**
 * 图片外置迁移：把 workspace.json 里每张卡的 `dataUrl`（base64）抽成独立文件，
 * 原地替换成 `/imgcanvas/api/legacy/card-asset/<文件>` 引用。
 *
 * 目标：256MB 的存档 → 几 MB，保存/打开/快照都变快。
 *
 * 用法：
 *   node tools/migrate-images.mjs                         # 干跑（默认）：只统计，不动任何文件
 *   node tools/migrate-images.mjs --apply                 # 执行迁移（自动整份备份 + 逐张校验）
 *   node tools/migrate-images.mjs --verify                # 校验：不再有内联图 + 引用文件齐全 + 哈希一致
 *   node tools/migrate-images.mjs --rollback              # 回滚到最近一次备份
 *   node tools/migrate-images.mjs --file <路径> --data <数据目录>
 *
 * 设计要点：
 * - **内容寻址**：文件名 = `card-<sha256 前 12 位>.<ext>`，同一张图只存一份，重跑幂等。
 * - **不 JSON.parse 整份**：直接在原始文本上用正则做定点替换，避免 256MB 解析成对象（省内存，也不会破坏其它字段）。
 * - **先备份再动**：`workspace.json.backup-<时间戳>`；校验不通过自动回滚。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`)
  if (i < 0) return dflt
  const v = process.argv[i + 1]
  return v && !v.startsWith('--') ? v : true
}

const DATA_DIR = path.resolve(String(arg('data', path.join(os.homedir(), '.dsh-imgcanvas'))))
const LEGACY_DIR = path.join(DATA_DIR, 'legacy')
const FILE = path.resolve(String(arg('file', path.join(LEGACY_DIR, 'workspace.json'))))
const ASSET_DIR = path.join(LEGACY_DIR, 'assets')
const MANIFEST = path.join(ASSET_DIR, 'manifest.json')
const URL_PREFIX = '/imgcanvas/api/legacy/card-asset/'

const APPLY = process.argv.includes('--apply')
const VERIFY = process.argv.includes('--verify')
const ROLLBACK = process.argv.includes('--rollback')

const DATA_URL_RE = /"dataUrl"\s*:\s*"data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)"/g

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function extOf(mime) {
  const m = String(mime).toLowerCase()
  if (m.includes('jpeg') || m === 'jpg') return 'jpg'
  if (m.includes('webp')) return 'webp'
  if (m.includes('gif')) return 'gif'
  if (m.includes('svg')) return 'svg'
  return 'png'
}

function human(n) {
  if (n > 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB'
  if (n > 1024) return (n / 1024).toFixed(1) + ' KB'
  return n + ' B'
}

function latestBackup() {
  if (!fs.existsSync(LEGACY_DIR)) return null
  const items = fs
    .readdirSync(LEGACY_DIR)
    .filter((n) => /^workspace\.json\.backup-\d{8}-\d{6}$/.test(n))
    .sort()
  return items.length ? path.join(LEGACY_DIR, items[items.length - 1]) : null
}

/* ------------------------------------------------------------------ rollback */

function rollback() {
  const bak = latestBackup()
  if (!bak) {
    console.error('没有找到备份（workspace.json.backup-YYYYMMDD-HHMMSS）')
    process.exit(1)
  }
  const before = fs.statSync(FILE).size
  fs.copyFileSync(bak, FILE)
  console.log(`已回滚：${path.basename(bak)} → workspace.json`)
  console.log(`大小：${human(before)} → ${human(fs.statSync(FILE).size)}`)
  const assets = fs.existsSync(ASSET_DIR) ? fs.readdirSync(ASSET_DIR).filter((n) => n !== 'manifest.json').length : 0
  if (assets) console.log(`提示：${ASSET_DIR} 里还有 ${assets} 个外置图片文件（可保留，不影响回滚后的页面；要彻底还原可手动删除）`)
}

/* -------------------------------------------------------------------- verify */

function verify() {
  if (!fs.existsSync(FILE)) {
    console.error('找不到存档：', FILE)
    process.exit(1)
  }
  const text = fs.readFileSync(FILE, 'utf8')
  const stats = fs.statSync(FILE)
  const inlineLeft = (text.match(/"dataUrl"\s*:\s*"data:image\//g) || []).length
  const refs = [...text.matchAll(/"dataUrl"\s*:\s*"(\/imgcanvas\/api\/legacy\/card-asset\/[A-Za-z0-9._-]+)"/g)].map((m) => m[1])
  const uniq = [...new Set(refs)]
  const missing = []
  const bad = []
  for (const url of uniq) {
    const name = url.slice(URL_PREFIX.length)
    const f = path.join(ASSET_DIR, name)
    if (!fs.existsSync(f)) {
      missing.push(name)
      continue
    }
    const buf = fs.readFileSync(f)
    const h = sha256(buf)
    const want = (name.match(/^card-([0-9a-f]{12})\./) || [])[1]
    if (want && !h.startsWith(want)) bad.push(name)
  }
  let manifest = null
  try {
    manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'))
  } catch {
    /* 没有也行 */
  }
  const assetBytes = uniq.reduce((s, u) => {
    const f = path.join(ASSET_DIR, u.slice(URL_PREFIX.length))
    return s + (fs.existsSync(f) ? fs.statSync(f).size : 0)
  }, 0)

  console.log('=== 校验 ===')
  console.log(`存档大小        : ${human(stats.size)}`)
  console.log(`仍有内联 dataUrl : ${inlineLeft}  ${inlineLeft === 0 ? '✓' : '✗（应为 0）'}`)
  console.log(`URL 引用        : ${refs.length} 处 / ${uniq.length} 个唯一文件`)
  console.log(`外置图片总量     : ${human(assetBytes)}`)
  console.log(`缺失文件        : ${missing.length}${missing.length ? ' → ' + missing.slice(0, 5).join(', ') : ' ✓'}`)
  console.log(`哈希不匹配       : ${bad.length}${bad.length ? ' → ' + bad.slice(0, 5).join(', ') : ' ✓'}`)
  if (manifest) console.log(`清单            : ${manifest.files} 个文件 / 生成于 ${manifest.at}`)
  const ok = inlineLeft === 0 && missing.length === 0 && bad.length === 0 && uniq.length > 0
  console.log(ok ? '\n校验通过 ✓' : '\n校验未通过 ✗')
  process.exitCode = ok ? 0 : 1
}

/* --------------------------------------------------------------------- apply */

function apply() {
  if (!fs.existsSync(FILE)) {
    console.error('找不到存档：', FILE)
    process.exit(1)
  }
  const t0 = Date.now()
  const rawSize = fs.statSync(FILE).size
  console.log(`存档：${FILE}`)
  console.log(`大小：${human(rawSize)}（读入内存解析替换，不 JSON.parse）`)

  const text = fs.readFileSync(FILE, 'utf8')
  fs.mkdirSync(ASSET_DIR, { recursive: true })

  const matches = []
  let m
  DATA_URL_RE.lastIndex = 0
  while ((m = DATA_URL_RE.exec(text))) {
    matches.push({ start: m.index, end: m.index + m[0].length, mime: m[1], b64: m[2], raw: m[0] })
  }
  console.log(`内联图片：${matches.length} 张`)
  if (!matches.length) {
    console.log('没有需要迁移的内联图，退出。')
    return
  }

  // 1) 备份
  const bak = `${FILE}.backup-${stamp()}`
  fs.copyFileSync(FILE, bak)
  console.log(`已备份：${path.basename(bak)}（${human(rawSize)}）`)

  // 2) 写外置文件（内容寻址，天然去重）
  const written = new Map() // sha12+ext → {file, bytes}
  let totalBytes = 0
  const tmp = FILE + '.migrate.tmp'
  const out = fs.openSync(tmp, 'w')
  let cursor = 0
  let replaced = 0
  const failures = []

  const writeText = (s) => {
    if (s) fs.writeSync(out, Buffer.from(s, 'utf8'))
  }

  for (const it of matches) {
    // 上一段原样写
    writeText(text.slice(cursor, it.start))
    cursor = it.end

    let buf
    try {
      buf = Buffer.from(it.b64.replace(/\s+/g, ''), 'base64')
    } catch (error) {
      failures.push(`base64 解码失败: ${error.message}`)
      writeText(it.raw)
      continue
    }
    if (!buf.length) {
      failures.push('解码为空')
      writeText(it.raw)
      continue
    }
    const h = sha256(buf)
    const ext = extOf(it.mime)
    const name = `card-${h.slice(0, 12)}.${ext}`
    const target = path.join(ASSET_DIR, name)
    if (!written.has(name)) {
      fs.writeFileSync(target, buf)
      written.set(name, { file: name, bytes: buf.length, sha256: h })
      totalBytes += buf.length
    }
    writeText(it.raw.replace(it.raw, `"dataUrl":"${URL_PREFIX}${name}"`))
    replaced += 1
  }
  writeText(text.slice(cursor))
  fs.closeSync(out)

  // 3) 校验新文件：能 parse + 内联图清零 + 引用文件都在
  const newText = fs.readFileSync(tmp, 'utf8')
  let parsedOk = false
  try {
    JSON.parse(newText)
    parsedOk = true
  } catch (error) {
    failures.push('迁移后的 JSON 解析失败：' + error.message)
  }
  const inlineLeft = (newText.match(/"dataUrl"\s*:\s*"data:image\//g) || []).length
  const refs = [...newText.matchAll(/"dataUrl"\s*:\s*"(\/imgcanvas\/api\/legacy\/card-asset\/[A-Za-z0-9._-]+)"/g)].map((x) => x[1])
  const missing = [...new Set(refs)].filter((u) => !fs.existsSync(path.join(ASSET_DIR, u.slice(URL_PREFIX.length))))
  // 逐张哈希复核（抽样全部唯一文件，85 张也就 85 次读）
  const badHash = [...new Set(refs)].filter((u) => {
    const name = u.slice(URL_PREFIX.length)
    const f = path.join(ASSET_DIR, name)
    if (!fs.existsSync(f)) return false
    return !sha256(fs.readFileSync(f)).startsWith((name.match(/^card-([0-9a-f]{12})\./) || [])[1])
  })

  const ok = parsedOk && inlineLeft === 0 && missing.length === 0 && badHash.length === 0 && replaced === matches.length
  console.log('\n=== 迁移结果 ===')
  console.log(`替换            : ${replaced}/${matches.length}`)
  console.log(`唯一图片文件     : ${written.size} 个 / ${human(totalBytes)}`)
  console.log(`JSON 可解析      : ${parsedOk ? '✓' : '✗'}`)
  console.log(`内联图残留       : ${inlineLeft} ${inlineLeft === 0 ? '✓' : '✗'}`)
  console.log(`缺失引用         : ${missing.length} ${missing.length ? '✗ ' + missing.slice(0, 3).join(',') : '✓'}`)
  console.log(`哈希不一致       : ${badHash.length} ${badHash.length ? '✗ ' + badHash.slice(0, 3).join(',') : '✓'}`)
  console.log(`新存档大小       : ${human(Buffer.byteLength(newText))}（原 ${human(rawSize)}，省 ${((1 - Buffer.byteLength(newText) / rawSize) * 100).toFixed(1)}%）`)
  console.log(`耗时            : ${((Date.now() - t0) / 1000).toFixed(1)}s`)

  if (!ok) {
    console.log('\n校验未通过，**已回滚**（原存档未改动）')
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    if (failures.length) console.log('失败原因：', failures.slice(0, 5))
    process.exitCode = 1
    return
  }

  // 4) 落盘（原子）
  fs.renameSync(tmp, FILE)
  const manifest = {
    at: new Date().toISOString(),
    source: path.basename(FILE),
    backup: path.basename(bak),
    files: written.size,
    bytes: totalBytes,
    urlPrefix: URL_PREFIX,
    items: [...written.values()],
  }
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1), 'utf8')
  console.log('\n迁移完成 ✓  已写入 ' + FILE)
  console.log('清单：' + MANIFEST)
  console.log('\n下一步：重启 DSH（让服务端挂上 card-asset 路由），然后刷新页面。')
}

/* ---------------------------------------------------------------------- main */

const ACTION = ROLLBACK ? 'rollback' : VERIFY ? 'verify' : APPLY ? 'apply' : 'dry'

if (ACTION === 'rollback') rollback()
else if (ACTION === 'verify') verify()
else if (ACTION === 'apply') apply()
else {
  // 干跑
  if (!fs.existsSync(FILE)) {
    console.error('找不到存档：', FILE)
    process.exit(1)
  }
  const size = fs.statSync(FILE).size
  const text = fs.readFileSync(FILE, 'utf8')
  const count = (text.match(/"dataUrl"\s*:\s*"data:image\//g) || []).length
  const b64Bytes = [...text.matchAll(DATA_URL_RE)].reduce((s, m) => s + m[2].length, 0)
  console.log('=== 干跑（不会改任何文件）===')
  console.log(`存档            : ${FILE}`)
  console.log(`当前大小         : ${human(size)}`)
  console.log(`内联图片         : ${count} 张`)
  console.log(`内联 base64 总量 : ${human(b64Bytes)}（约占 ${((b64Bytes / size) * 100).toFixed(1)}%）`)
  console.log(`迁移后预计       : ${human(Math.max(0, size - b64Bytes))} 左右`)
  console.log(`外置目录         : ${ASSET_DIR}`)
  console.log('\n加 --apply 执行（会先整份备份），之后用 --verify 校验、--rollback 回滚。')
}
