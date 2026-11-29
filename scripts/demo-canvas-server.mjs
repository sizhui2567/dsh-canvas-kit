#!/usr/bin/env node
/**
 * demo-canvas-server.mjs — 只给 README 截图用的假画布服务。
 *
 * 起一个只含 3 张示意图卡的画布（图片是 Pillow 现画的色块，不含任何真实数据），
 * 然后照着 DSH 的方式把 app/legacy.html 挂到 /imgcanvas/app，接口交给 server/legacy.mjs。
 *
 *   node scripts/demo-canvas-server.mjs --port 8790 --data <tmp>
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { createLegacy } from '../plugins/dsh-imgcanvas/server/legacy.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..', 'plugins', 'dsh-imgcanvas')

const args = process.argv.slice(2)
const get = (k, d) => {
  const i = args.indexOf('--' + k)
  return i >= 0 && args[i + 1] ? args[i + 1] : d
}
const port = Number(get('port', '8790'))
const dataDir = get('data', path.join(process.env.TEMP || '/tmp', 'canvas-demo-data'))

fs.mkdirSync(path.join(dataDir, 'legacy', 'assets'), { recursive: true })

/* ---- 造 3 张示意卡（和 cards/*.png 配套，色块而已） ---- */
const SPECS = [
  { file: 'card1.png', w: 680, h: 900, prompt: '示意卡 A：手机前置自拍，便利店冷光，成年女性，白色卫衣，真实颗粒感', model: 'gpt-image-2' },
  { file: 'card2.png', w: 680, h: 900, prompt: '示意卡 B：影棚画报，灰色无缝背景，缎面吊带裙，柔光箱侧逆光，85mm', model: 'gpt-image-2' },
  { file: 'card3.png', w: 680, h: 900, prompt: '示意卡 C：二次元插画，雨天街角，透明伞，霓虹倒影，赛璐璐上色', model: 'jimeng-free' },
]

const cards = SPECS.map((s, i) => {
  const src = path.join(process.env.TEMP || '/tmp', 'demo-cards', s.file)
  const buf = fs.readFileSync(src)
  const sha = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)
  const name = `card-${sha}.png`
  fs.writeFileSync(path.join(dataDir, 'legacy', 'assets', name), buf)
  return {
    id: i + 1,
    x: i * 420,
    y: 0,
    w: 340,
    h: 450,
    dataUrl: `/imgcanvas/api/legacy/card-asset/${name}`,
    prompt: s.prompt,
    rawPrompt: '',
    skillName: '示例技能',
    origin: 'drop',
    createdAt: new Date().toISOString(),
    model: s.model,
    imageId: `img_demo${i + 1}`,
    chatUpdatedAt: new Date().toISOString(),
  }
})

const doc = {
  app: 'infinite-canvas',
  version: 2,
  exportedAt: new Date().toISOString(),
  canvases: [{ id: 'demo', name: '画布 1', cam: { x: 60, y: 60, scale: 0.72 }, sets: [], cards }],
  activeId: 'demo',
  skills: [],
  activeSkillId: '',
  deletedBuiltin: [],
  refs: {},
}
fs.writeFileSync(path.join(dataDir, 'legacy', 'workspace.json'), JSON.stringify(doc), 'utf8')

/* ---- 起服务：页面给文件，接口给 legacy ---- */
const legacy = createLegacy({ dataDir, config: {}, log: () => {} })

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/imgcanvas/app' || url.pathname === '/imgcanvas/app/') {
    const html = fs.readFileSync(path.join(PLUGIN, 'app', 'legacy.html'))
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(html)
    return
  }
  // 页面里可能引用的静态资源（legacy.html 基本是自包含，兜个底）
  if (url.pathname.startsWith('/imgcanvas/app/')) {
    const rel = url.pathname.slice('/imgcanvas/app/'.length)
    const file = path.join(PLUGIN, 'app', rel)
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' })
      fs.createReadStream(file).pipe(res)
      return
    }
  }
  if (url.pathname === '/imgcanvas/api/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: true, version: '0.1.0', counts: { projects: 1, cards: 3, skills: 0, assets: 3 }, channels: {} }))
    return
  }
  if (url.pathname.startsWith('/imgcanvas/api/legacy')) {
    await legacy.handle(req, res)
    return
  }
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ ok: false, error: 'not found' }))
})

server.listen(port, '127.0.0.1', () => {
  console.log(`demo canvas → http://127.0.0.1:${port}/imgcanvas/app?theme=paper  (data: ${dataDir})`)
})
