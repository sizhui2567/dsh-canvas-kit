#!/usr/bin/env node
/**
 * 生图画布 · 本地开发 / 独立运行服务器（不进插件运行时）
 *
 * 同时托管四组路由，和 DSH 宿主里的口径完全一致：
 *   /imgcanvas/app          → app/legacy.html（主界面：aigc 那套「资产画布 + 底部生成条」）
 *   /imgcanvas/node         → app/index.html（备用节点画布）
 *   /imgcanvas/api/legacy/* → server/legacy.mjs（旧画布兼容层：load/save/meta/keys/libs/models）
 *   /imgcanvas/api/*        → server/service.mjs（插件主接口 + 生图双通道）
 *
 * 用法：
 *   node tools/serve-app.mjs [--port 8790] [--data <数据目录>]
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createImgCanvas } from '../server/service.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const APP_DIR = path.join(ROOT, 'app')

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : dflt
}

const PORT = Number(arg('port', 8790))
const DATA_DIR = path.resolve(arg('data', path.join(os.homedir(), '.dsh-imgcanvas')))

const API_PREFIX = '/imgcanvas/api'
const LEGACY_PREFIX = `${API_PREFIX}/legacy`
const APP_PREFIX = '/imgcanvas/app'
const NODE_PREFIX = '/imgcanvas/node'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
}

/* ------------------------------------------------------------ 生图通道 */

let gen
try {
  const mod = await import('../server/gen/index.mjs')
  const factory = mod?.createGen ?? mod?.default?.createGen
  if (typeof factory === 'function') {
    gen = factory({ dataDir: DATA_DIR, config: { version: 'dev' }, log: (...a) => console.log('[gen]', ...a) })
    console.log('生图通道：已装载')
  }
} catch (error) {
  console.log('生图通道：未装载 —', error?.message ?? error)
}

const svc = createImgCanvas({ dataDir: DATA_DIR, config: { version: 'dev' }, gen })

/* --------------------------------------------------------- 旧画布兼容层 */

let legacy = null
try {
  const mod = await import('../server/legacy.mjs')
  const factory = mod?.createLegacy ?? mod?.default?.createLegacy
  if (typeof factory === 'function') {
    legacy = factory({ dataDir: DATA_DIR, config: { version: 'dev' }, log: (...a) => console.log('[legacy]', ...a) })
    console.log('旧画布兼容层：已装载')
  }
} catch (error) {
  console.log('旧画布兼容层：未装载 —', error?.message ?? error)
}

/* ------------------------------------------------------------- 静态页面 */

function serveStatic(req, res, prefix, entry) {
  let rel = '/'
  try {
    rel = new URL(req.url || '/', 'http://localhost').pathname.slice(prefix.length)
  } catch {
    /* ignore */
  }
  try {
    rel = decodeURIComponent(rel)
  } catch {
    /* ignore */
  }
  if (!rel || rel === '/') rel = entry
  if (!rel.startsWith('/')) rel = '/' + rel

  const file = path.resolve(APP_DIR, '.' + rel)
  if (file !== APP_DIR && !file.startsWith(APP_DIR + path.sep)) {
    res.writeHead(403).end('forbidden')
    return
  }
  fs.stat(file, (error, stat) => {
    if (error || !stat.isFile()) {
      if (rel === entry) {
        const fb = entry === '/legacy.html' ? '/index.html' : ''
        if (fb && fs.existsSync(path.resolve(APP_DIR, '.' + fb))) {
          res.writeHead(302, { Location: prefix + fb }).end()
          return
        }
      }
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><meta charset="utf-8"><body style="font:14px/1.7 system-ui;padding:40px;background:#14151a;color:#d6d8e0">
        <h2>页面还不存在</h2><p>找不到 <code>${rel}</code>（app 目录：<code>${APP_DIR}</code>）</p>
        <p>主界面：<a style="color:#7c9cff" href="${APP_PREFIX}">${APP_PREFIX}</a> ·
           节点画布：<a style="color:#7c9cff" href="${NODE_PREFIX}">${NODE_PREFIX}</a> ·
           接口：<a style="color:#7c9cff" href="${API_PREFIX}/health">${API_PREFIX}/health</a></p></body>`)
      return
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    fs.createReadStream(file).pipe(res)
  })
}

/* ---------------------------------------------------------------- 服务 */

const server = http.createServer((req, res) => {
  const url = req.url || '/'
  const pathname = url.split('?')[0]

  if (pathname.startsWith(LEGACY_PREFIX)) {
    if (!legacy) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'legacy channel not wired' }))
      return
    }
    Promise.resolve(legacy.handle(req, res)).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    })
    return
  }

  if (pathname.startsWith(API_PREFIX)) {
    Promise.resolve(svc.handle(req, res)).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    })
    return
  }

  if (pathname.startsWith(NODE_PREFIX)) return serveStatic(req, res, NODE_PREFIX, '/index.html')
  if (pathname.startsWith(APP_PREFIX)) return serveStatic(req, res, APP_PREFIX, '/legacy.html')

  res.writeHead(302, { Location: APP_PREFIX })
  res.end()
})

server.listen(PORT, '127.0.0.1', () => {
  console.log('')
  console.log(`数据目录：${DATA_DIR}`)
  console.log(`主界面　：http://127.0.0.1:${PORT}${APP_PREFIX}`)
  console.log(`节点画布：http://127.0.0.1:${PORT}${NODE_PREFIX}`)
  console.log(`接口健康：http://127.0.0.1:${PORT}${API_PREFIX}/health`)
  console.log(`旧画布存：http://127.0.0.1:${PORT}${LEGACY_PREFIX}/meta`)
})
