#!/usr/bin/env node
/**
 * standalone.mjs — 不依赖 DSH，直接把画布服务单独拉起来（契约 §0「独立形态」）。
 *
 *   node server/standalone.mjs --port 8789 --data ./data
 *
 * 所有 `/imgcanvas/api/*` 交给 service.handle；生图通道若存在（server/gen/index.mjs）
 * 就装上，不存在也照常启动（画布 / 角色卡 / 技能 / 库 / 提示词全部可用）。
 */

import http from 'node:http'
import path from 'node:path'
import process from 'node:process'

import { createImgCanvas } from './service.mjs'

const VERSION = '0.1.0'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      out[key] = next
      i += 1
    } else {
      out[key] = true
    }
  }
  return out
}

function printHelp() {
  process.stdout.write(
    [
      '生图画布 · 独立服务',
      '',
      '用法：node server/standalone.mjs [选项]',
      '',
      '  --port <n>     监听端口，默认 8789',
      '  --host <addr>  监听地址，默认 127.0.0.1',
      '  --data <dir>   数据目录，默认 ./data',
      '  --no-gen       不装载生图通道（只跑画布 / 角色卡 / 技能 / 库 / 提示词）',
      '  --help         显示这份帮助',
      '',
      `接口前缀：/imgcanvas/api（健康检查：/imgcanvas/api/health）`,
      '',
    ].join('\n'),
  )
}

/** 生图通道是可选件：模块不在、依赖没装好，都只记一行日志。 */
async function loadGen({ dataDir, config }) {
  try {
    const mod = await import('./gen/index.mjs')
    const factory = mod?.createGen ?? mod?.default?.createGen
    if (typeof factory !== 'function') return null
    return factory({ dataDir, config, log: (...args) => console.log('[gen]', ...args) })
  } catch (error) {
    console.log(`[imgcanvas] 生图通道未装载（${String(error?.message ?? error)}），其余功能照常可用`)
    return null
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    printHelp()
    return
  }

  const port = Number(args.port ?? process.env.IMGCANVAS_PORT ?? 8789)
  const host = String(args.host ?? process.env.IMGCANVAS_HOST ?? '127.0.0.1')
  const dataDir = path.resolve(String(args.data ?? process.env.IMGCANVAS_DATA ?? path.join(process.cwd(), 'data')))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(`端口非法：${args.port}`)
    process.exitCode = 1
    return
  }

  const config = { version: VERSION }
  const gen = args['no-gen'] ? null : await loadGen({ dataDir, config })
  const svc = createImgCanvas({ dataDir, config, gen })

  const server = http.createServer((req, res) => {
    Promise.resolve(svc.handle(req, res)).catch((error) => {
      if (res.headersSent) {
        try {
          res.destroy()
        } catch {
          /* 已断开 */
        }
        return
      }
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    })
  })

  server.on('error', (error) => {
    console.error(`[imgcanvas] 启动失败：${String(error?.message ?? error)}`)
    process.exitCode = 1
  })

  server.listen(port, host, () => {
    const base = `http://${host}:${port}`
    console.log('[imgcanvas] 生图画布已启动')
    console.log(`  接口：${base}/imgcanvas/api`)
    console.log(`  健康：${base}/imgcanvas/api/health`)
    console.log(`  数据：${dataDir}`)
    console.log(`  生图：${gen ? '已装载' : '未装载（/gen 会回 generation channel not wired）'}`)
  })

  const shutdown = (signal) => {
    console.log(`\n[imgcanvas] 收到 ${signal}，正在关闭…`)
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref?.()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((error) => {
  console.error(`[imgcanvas] 未捕获错误：${String(error?.stack ?? error)}`)
  process.exitCode = 1
})
