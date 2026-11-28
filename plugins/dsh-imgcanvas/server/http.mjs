/**
 * http.mjs — node:http 风格路由分发（零依赖）。
 *
 * Host 插件把 `/imgcanvas/api` 前缀交给 service.handle；standalone.mjs 也是同一套。
 * 内部按 `req.method + pathname` 分发到 service.api.*（CONTRACT §3 的表）。
 * JSON 进 JSON 出；图片走流；请求体上限 32MB（图片走 /assets/upload 的 base64）。
 */

import { ApiError } from './store.mjs'

const MAX_BODY = 32 * 1024 * 1024
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body ?? null), 'utf8')
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.length),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function isFileResponse(value) {
  return Boolean(value && typeof value === 'object' && typeof value.status === 'number' && value.headers && 'body' in value)
}

/** 二进制响应：body 可能是 Readable（大图不整份读内存），也可能是 Buffer。 */
function sendFile(res, file) {
  res.writeHead(file.status, { ...CORS_HEADERS, ...(file.headers || {}) })
  const body = file.body
  if (body && typeof body.pipe === 'function') {
    body.on('error', () => {
      try {
        res.destroy()
      } catch {
        /* 连接已断 */
      }
    })
    body.pipe(res)
    return
  }
  res.end(body)
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new ApiError(`请求体超过 ${Math.round(limit / 1024 / 1024)}MB`, 413))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function readJsonBody(req) {
  const text = (await readBody(req)).trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    throw new ApiError('请求体不是合法 JSON', 400)
  }
}

/**
 * @param {{api:object, version?:string, notWiredStatus?:number, prefix?:string}} options
 */
export function createRouter({ api, version = '0.1.0', notWiredStatus = 200, prefix = '/imgcanvas/api' }) {
  /** 结果对象 → HTTP 状态码。契约里只有三种非 200：stale→409、非法→400、未接线→200（可配）。 */
  function statusOf(result) {
    if (result && typeof result === 'object') {
      if (result.stale) return 409
      if (result.notWired) return Number(notWiredStatus) || 200
      if (result.ok === false) return 400
    }
    return 200
  }

  async function dispatch(req, res, seg, query) {
    const method = (req.method || 'GET').toUpperCase()
    const [a, b, c] = seg
    const isGet = method === 'GET' || method === 'HEAD'

    /* 根路径：给 standalone 调试用的一行自我介绍 */
    if (seg.length === 0 && isGet) return { body: { ok: true, version, api: prefix } }

    if (a === 'health' && seg.length === 1 && isGet) return { body: await api.health() }

    if (a === 'settings' && seg.length === 1) {
      if (isGet) return { body: await api.settings() }
      if (method === 'POST') return { body: await api.settings(await readJsonBody(req)) }
    }

    if (a === 'projects') {
      if (seg.length === 1) {
        if (isGet) return { body: await api.listProjects() }
        if (method === 'POST') return { body: { project: await api.createProject(await readJsonBody(req)) } }
      }
      if (seg.length === 2) {
        if (isGet) return { body: { project: await api.getProject(b) } }
        if (method === 'DELETE') return { body: await api.deleteProject(b) }
      }
      if (seg.length === 3 && c === 'meta' && isGet) return { body: await api.getProjectMeta(b) }
      if (seg.length === 3 && c === 'ops' && method === 'POST') {
        const payload = await readJsonBody(req)
        return { body: await api.applyOps(b, payload) }
      }
    }

    if (a === 'cards') {
      if (seg.length === 2 && b === 'compose' && method === 'POST') return { body: await api.compose(await readJsonBody(req)) }
      if (seg.length === 1) {
        if (isGet) return { body: { ok: true, items: (await api.listCards(query)).items || [] } }
        if (method === 'POST') {
          const payload = await readJsonBody(req)
          // 新形态：{card:{...}} 直接走 save；旧形态 {action:...} 仍兼容
          if (payload && payload.card && !payload.action) {
            const result = await api.cardOp({ action: 'save', card: payload.card })
            if (!result.ok) throw new ApiError(result.error || '保存失败', 400)
            return { body: { ok: true, card: result.card } }
          }
          return { body: await api.cardOp(payload) }
        }
      }
      if (seg.length === 2) {
        if (isGet) return { body: { ok: true, card: await api.getCard(b) } }
        if (method === 'POST' && b && c === undefined) {
          // 兼容 /cards/<id>/remove 之外的写法：POST /cards/<id> 视为 save
          const payload = await readJsonBody(req)
          const card = payload && payload.card ? { ...payload.card, id: b } : { id: b, ...payload }
          const result = await api.cardOp({ action: 'save', card })
          if (!result.ok) throw new ApiError(result.error || '保存失败', 400)
          return { body: { ok: true, card: result.card } }
        }
      }
      if (seg.length === 3 && c === 'remove' && method === 'POST') {
        const result = await api.cardOp({ action: 'remove', card: { id: b } })
        if (!result.ok) throw new ApiError(result.error || `角色卡不存在：${b}`, 404)
        return { body: { ok: true } }
      }
    }

    if (a === 'skills') {
      if (seg.length === 1) {
        if (isGet) return { body: { ok: true, items: (await api.listSkills()).items || [] } }
        if (method === 'POST') {
          const payload = await readJsonBody(req)
          if (payload && payload.skill && !payload.action) {
            const result = await api.skillOp({ action: 'save', skill: payload.skill })
            if (!result.ok) throw new ApiError(result.error || '保存失败', 400)
            return { body: { ok: true, skill: result.skill } }
          }
          return { body: await api.skillOp(payload) }
        }
      }
      if (seg.length === 2) {
        if (isGet) {
          // svc.api 没暴露 getSkill，用 listSkills 过滤（service 层统一）
          const list = await api.listSkills()
          const skill = (list.items || []).find((s) => s.id === b)
          if (!skill) throw new ApiError(`技能不存在：${b}`, 404)
          return { body: { ok: true, skill } }
        }
        if (method === 'POST' && c === undefined) {
          const payload = await readJsonBody(req)
          const skill = payload && payload.skill ? { ...payload.skill, id: b } : { id: b, ...payload }
          const result = await api.skillOp({ action: 'save', skill })
          if (!result.ok) throw new ApiError(result.error || '保存失败', 400)
          return { body: { ok: true, skill: result.skill } }
        }
      }
      if (seg.length === 3 && c === 'remove' && method === 'POST') {
        const result = await api.skillOp({ action: 'remove', skill: { id: b } })
        if (!result.ok) throw new ApiError(result.error || `技能不存在：${b}`, 404)
        return { body: { ok: true } }
      }
      if (seg.length === 3 && c === 'export' && method === 'POST') {
        const payload = await readJsonBody(req)
        return { body: await api.exportSkill(b, payload) }
      }
    }

    if (a === 'libs' && seg.length >= 2) {
      const kind = b
      if (seg.length === 2 && isGet) return { body: await api.libs(kind, query) }
      if (seg.length === 3 && (c === 'thumb' || c === 'img') && isGet) {
        return { file: await api.libFile(kind, c, query.id) }
      }
    }

    if (a === 'prompts' && seg.length === 1) {
      if (isGet) return { body: await api.prompts(query) }
      if (method === 'POST') return { body: await api.promptOp(await readJsonBody(req)) }
    }

    if (a === 'gen' && seg.length === 1 && method === 'POST') return { body: await api.gen(await readJsonBody(req)) }
    if (a === 'job' && seg.length === 1 && isGet) return { body: await api.job(query.jid) }
    if (a === 'cancel' && seg.length === 1 && method === 'POST') {
      const payload = await readJsonBody(req)
      return { body: await api.cancel(payload.jid ?? query.jid) }
    }

    if (a === 'assets') {
      if (seg.length === 2 && b === 'file' && isGet) return { file: await api.assetFile(query.path) }
      if (seg.length === 1) {
        if (isGet) return { body: await api.listAssets(query) }
        if (method === 'POST') return { body: await api.assetOp(await readJsonBody(req)) }
      }
    }

    if (a === 'distill' && seg.length === 2 && method === 'POST') {
      const payload = await readJsonBody(req)
      if (b === 'scan') return { body: await api.distillScan(payload) }
      if (b === 'apply') return { body: await api.distillApply(payload) }
    }

    // 系统剪贴板兜底：DSH 右栏 iframe 里浏览器写不进时，服务端写真位图 / 文字
    if (a === 'clipboard' && seg.length === 2 && b === 'set' && method === 'POST') {
      const payload = await readJsonBody(req)
      return { body: await api.clipboardSet(payload) }
    }

    const error = new ApiError(`未知接口：${method} ${seg.join('/') || '/'}`, 404)
    throw error
  }

  async function handle(req, res) {
    let url
    try {
      url = new URL(req.url || '/', 'http://imgcanvas.local')
    } catch {
      sendJson(res, 400, { ok: false, error: '请求 URL 非法' })
      return
    }

    const method = (req.method || 'GET').toUpperCase()
    if (method === 'OPTIONS') {
      res.writeHead(204, { ...CORS_HEADERS, 'Content-Length': '0' })
      res.end()
      return
    }

    let pathname
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      sendJson(res, 400, { ok: false, error: '路径编码非法' })
      return
    }
    if (prefix && (pathname === prefix || pathname.startsWith(`${prefix}/`))) {
      pathname = pathname.slice(prefix.length) || '/'
    }
    const seg = pathname.split('/').filter(Boolean)
    const query = {}
    for (const [key, value] of url.searchParams.entries()) query[key] = value

    try {
      const result = await dispatch(req, res, seg, query)
      if (!result) {
        sendJson(res, 404, { ok: false, error: `未知接口：${method} ${seg.join('/') || '/'}` })
        return
      }
      if (result.file) {
        sendFile(res, result.file)
        return
      }
      sendJson(res, statusOf(result.body), result.body)
    } catch (error) {
      if (res.headersSent) {
        try {
          res.destroy()
        } catch {
          /* 已断开 */
        }
        return
      }
      if (error instanceof ApiError) {
        const code = error.status === 404 ? 'NOT_FOUND' : error.status === 400 ? 'BAD_REQUEST' : 'ERROR'
        // 同时给对象形态（{code,message}）和顶层 errorMessage（向后兼容老前端的字符串用法）
        sendJson(res, error.status, {
          ok: false,
          error: { code, message: error.message },
          errorMessage: error.message,
          ...(error.extra || {}),
        })
        return
      }
      sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: String(error?.message ?? error) } })
    }
  }

  return { handle }
}

export default createRouter
