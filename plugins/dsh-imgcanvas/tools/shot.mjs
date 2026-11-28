#!/usr/bin/env node
/**
 * 生图画布 · 截图工具（Lead 自用）
 *
 * 用 headless Chrome 的 CDP 给一个 URL 截图，方便在没有人眼的情况下验收 UI。
 *
 * 用法：
 *   node tools/shot.mjs --url http://127.0.0.1:8790/imgcanvas/app --out shot.png [--w 1600] [--h 1000] [--wait 2500]
 *   node tools/shot.mjs --url ... --out shot.png --script "document.body.innerText.slice(0,200)"
 *
 * 前置：headless Chrome 已在 9445（或 --port 指定）上带 --remote-debugging-port 跑着。
 */

import fs from 'node:fs'

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : dflt
}

const PORT = Number(arg('port', 9445))
const URL_ = arg('url', 'about:blank')
const OUT = arg('out', 'shot.png')
const W = Number(arg('w', 1600))
const H = Number(arg('h', 1000))
const WAIT = Number(arg('wait', 2500))
const SCRIPT = arg('script', '')

const BASE = `http://127.0.0.1:${PORT}`

async function main() {
  // 新建一个标签页
  const created = await fetch(`${BASE}/json/new?${encodeURIComponent(URL_)}`, { method: 'PUT' })
  if (!created.ok) throw new Error(`创建标签页失败：${created.status}`)
  const target = await created.json()
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  let idc = 0
  const pending = new Map()
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error('ws error')), { once: true })
  })
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(JSON.stringify(msg.error)))
      else resolve(msg.result)
    }
  })
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++idc
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false })
  await new Promise((r) => setTimeout(r, WAIT))

  if (SCRIPT) {
    const r = await send('Runtime.evaluate', { expression: SCRIPT, returnByValue: true, awaitPromise: true })
    console.log('SCRIPT:', typeof r.result?.value === 'string' ? r.result.value : JSON.stringify(r.result?.value, null, 1))
  }

  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'))
  const title = await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true })
  console.log(`saved ${OUT} (${fs.statSync(OUT).size} bytes) title="${title.result?.value ?? ''}" url=${URL_}`)

  // 关掉这个标签页
  try {
    await fetch(`${BASE}/json/close/${target.id}`)
  } catch {
    /* ignore */
  }
  ws.close()
}

main().catch((error) => {
  console.error('截图失败：', error?.message ?? error)
  process.exitCode = 1
})
