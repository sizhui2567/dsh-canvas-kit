/**
 * 生图画布（dsh-imgcanvas）— Host 插件。
 *
 * 职责只有两件：
 *  1. 把本地核心服务挂到 DSH 自己的 web server 上（`/imgcanvas/api` 前缀），
 *     右侧栏面板同源 fetch，不需要额外端口、不需要 CORS。
 *  2. 把画布 / 角色卡 / 技能 / 生图能力注册成 12 个 agent 工具。
 *
 * 核心服务零依赖（server/ 下只用 node: 内置模块），本文件也不 import 任何第三方包。
 */

import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createImgCanvas } from './server/service.mjs'

export const inject = ['tools', 'webServer']

const API_PREFIX = '/imgcanvas/api'
const APP_PREFIX = '/imgcanvas/app'
const NODE_PREFIX = '/imgcanvas/node'
const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'app')
const VERSION = '0.1.0'

const APP_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
}

/**
 * 静态托管 `<插件目录>/app/`：
 *   /imgcanvas/app   → 主界面（aigc 那套「资产画布 + 底部生成条」，app/legacy.html）
 *   /imgcanvas/node  → 备用的节点画布（app/index.html）
 * 用户可以在浏览器标签里打开，占满整个窗口（右栏面板只是入口之一）。
 */
function serveApp(req, res, prefix, entry) {
  let pathname = prefix
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname
  } catch {
    /* 保底用前缀本身 */
  }
  let rel = pathname.slice(prefix.length) || '/'
  try {
    rel = decodeURIComponent(rel)
  } catch {
    /* 非法编码按原样处理，下面会被路径校验挡掉 */
  }
  if (!rel || rel === '/') rel = entry
  if (!rel.startsWith('/')) rel = '/' + rel

  const file = path.resolve(APP_DIR, '.' + rel)
  const rootWithSep = APP_DIR.endsWith(path.sep) ? APP_DIR : APP_DIR + path.sep
  if (file !== APP_DIR && !file.startsWith(rootWithSep)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'forbidden' }))
    return
  }

  fs.stat(file, (error, stat) => {
    if (error || !stat.isFile()) {
      // 主界面还没生成时，退回节点画布；两个都没有才报错
      if (rel === entry) {
        const fallback = entry === '/legacy.html' ? '/index.html' : ''
        if (fallback) {
          const fbFile = path.resolve(APP_DIR, '.' + fallback)
          if (fs.existsSync(fbFile)) {
            res.writeHead(302, { Location: prefix + fallback })
            res.end()
            return
          }
        }
      }
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(
        '<!doctype html><meta charset="utf-8"><title>生图画布</title>' +
          '<body style="font:14px/1.7 system-ui;padding:40px;background:#14151a;color:#d6d8e0">' +
          '<h2>画布页面还没就绪</h2>' +
          '<p>找不到 <code>' +
          rel +
          '</code>（app 目录：<code>' +
          APP_DIR +
          '</code>）。如果你刚装好插件，重启 DSH 后再试。</p>' +
          '<p>接口健康检查：<a style="color:#7c9cff" href="' +
          API_PREFIX +
          '/health">' +
          API_PREFIX +
          '/health</a></p></body>',
      )
      return
    }
    const type = APP_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': stat.size,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = fs.createReadStream(file)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  })
}

/** 工具返回值的统一呈现方式：JSON 文本，方便模型直接读。 */
function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

const OBJECT_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: renderJson,
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    signal?.addEventListener?.('abort', done, { once: true })
  })
}

async function projectItems(svc) {
  const body = await svc.api.listProjects()
  return Array.isArray(body) ? body : body?.items ?? []
}

async function resolveProjectId(svc, id) {
  if (id) return id
  const items = await projectItems(svc)
  if (!items.length) throw new Error('还没有任何画布项目，先调用 imgcanvas_projects 建一个')
  return items[0].id
}

/** 生图通道由 server/gen 提供；缺失时服务其余部分照常可用。 */
async function loadGen({ dataDir, config, logger }) {
  try {
    const mod = await import('./server/gen/index.mjs')
    const factory = mod?.createGen ?? mod?.default?.createGen
    if (typeof factory !== 'function') return undefined
    return factory({
      dataDir,
      config,
      log: (...args) => logger?.info?.(...args),
    })
  } catch (error) {
    logger?.warn?.(`生图通道未装载：${error?.message ?? error}`)
    return undefined
  }
}

export function apply(ctx, config = {}) {
  const dataDir = path.resolve(
    config.dataDir || process.env.IMGCANVAS_DATA || path.join(os.homedir(), '.dsh-imgcanvas'),
  )
  const pluginConfig = { version: VERSION, ...config }

  const boot = async () => {
    const gen = await loadGen({ dataDir, config: pluginConfig, logger: ctx.logger })
    return createImgCanvas({ dataDir, config: pluginConfig, gen })
  }
  const ready = boot()
  const getSvc = () => ready

  /* ---------------------------------------------------------------- 路由 */

  // 旧画布兼容层必须先于通用 /imgcanvas/api 匹配，否则 /imgcanvas/api/legacy/* 会被吞掉。
  // 这里在通用 handler 里显式分流，不依赖 webServer 的前缀匹配顺序。
  const isLegacyPath = (url) => {
    try {
      return new URL(url || '/', 'http://localhost').pathname.startsWith(`${API_PREFIX}/legacy`)
    } catch {
      return String(url || '').startsWith(`${API_PREFIX}/legacy`)
    }
  }

  const routeHandler = (req, res) => {
    if (isLegacyPath(req.url)) {
      handleLegacy(req, res)
      return
    }
    ready
      .then((svc) => svc.handle(req, res))
      .catch((error) => {
        if (res.headersSent) {
          res.destroy()
          return
        }
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
      })
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: routeHandler,
    })
    return typeof dispose === 'function' ? dispose : undefined
  }, 'imgcanvas:api')

  // 全屏网页版画布（浏览器标签打开，占满窗口）
  //   /imgcanvas/app  → 主界面（aigc「资产画布 + 底部生成条」）
  //   /imgcanvas/node → 备用节点画布
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: APP_PREFIX,
      handler: (req, res) => serveApp(req, res, APP_PREFIX, '/legacy.html'),
    })
    return typeof dispose === 'function' ? dispose : undefined
  }, 'imgcanvas:app')

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: NODE_PREFIX,
      handler: (req, res) => serveApp(req, res, NODE_PREFIX, '/index.html'),
    })
    return typeof dispose === 'function' ? dispose : undefined
  }, 'imgcanvas:node')

  /* ------------------------------------------------- 旧画布兼容层（aigc） */

  // aigc 那套画布的接口：/imgcanvas/api/legacy/{load,save,meta,keys,libs/*,…}
  // 模块缺失时回 503，其余功能照常。
  let legacyPromise = null
  const getLegacy = () => {
    if (!legacyPromise) {
      legacyPromise = import('./server/legacy.mjs')
        .then((mod) => {
          const factory = mod?.createLegacy ?? mod?.default?.createLegacy
          if (typeof factory !== 'function') return null
          return factory({
            dataDir,
            config: pluginConfig,
            log: (...args) => ctx.logger?.info?.(...args),
          })
        })
        .catch((error) => {
          ctx.logger?.warn?.(`旧画布兼容层未装载：${error?.message ?? error}`)
          return null
        })
    }
    return legacyPromise
  }

  const handleLegacy = (req, res) => {
    getLegacy()
      .then((legacy) => {
        if (!legacy) {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'legacy channel not wired' }))
          return
        }
        return legacy.handle(req, res)
      })
      .catch((error) => {
        if (res.headersSent) {
          res.destroy()
          return
        }
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
      })
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: `${API_PREFIX}/legacy`,
      handler: handleLegacy,
    })
    return typeof dispose === 'function' ? dispose : undefined
  }, 'imgcanvas:legacy')

  /* ---------------------------------------------------------------- 工具 */

  const tools = []

  tools.push({
    name: 'imgcanvas_status',
    description:
      '生图画布状态：核心服务是否就绪、数据目录、两条生图通道（即梦网页端 0 积分 / yunfei 中转）是否可用、画布/角色卡/技能/素材数量。动手前先看它。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: OBJECT_OUTPUT,
    execute: async () => (await getSvc()).api.health(),
  })

  tools.push({
    name: 'imgcanvas_projects',
    description: '画布项目管理：action=list 列出所有画布（最近更新在前），action=create 新建空画布并返回新项目。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create'], description: 'list 或 create' },
        name: { type: 'string', description: 'create 时的画布名，可省略' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args) => {
      const svc = await getSvc()
      if (args.action === 'create') return svc.api.createProject({ name: args.name })
      return svc.api.listProjects()
    },
  })

  tools.push({
    name: 'imgcanvas_canvas',
    description:
      '读取画布：返回项目元信息（rev）与节点/连线/分组。projectId 省略时用最近更新的画布；includeNodes=false 时只回计数与节点类型清单，适合先看一眼再决定怎么改。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '画布项目 id（可省略）' },
        includeNodes: { type: 'boolean', description: '是否带完整节点数据，默认 true' },
      },
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args) => {
      const svc = await getSvc()
      const projectId = await resolveProjectId(svc, args.projectId)
      const project = await svc.api.getProject(projectId)
      if (args.includeNodes === false) {
        const { nodes = [], edges = [], groups = [] } = project.canvas ?? {}
        return {
          projectId: project.id,
          name: project.name,
          rev: project.rev,
          counts: { nodes: nodes.length, edges: edges.length, groups: groups.length },
          nodeTypes: nodes.map((n) => ({ id: n.id, type: n.type, title: n.title })),
        }
      }
      return project
    },
  })

  tools.push({
    name: 'imgcanvas_canvas_op',
    description:
      '修改画布的唯一入口（rev 锁自动处理）。ops 支持：node.add（node 至少含 type，type ∈ prompt|image|card|gen|note，可选 id/title/x/y/text/cardId/image/params）、node.update（id + patch）、node.move（id,x,y）、node.remove（id，级联删连线）、edge.add（edge.from={node,port}, edge.to={node,port}）、edge.remove（id）、group.add/update/remove、view.set。一次可传多个 op，同一事务生效。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '画布项目 id（可省略=最近项目）' },
        ops: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'op 列表，见工具描述' },
      },
      required: ['ops'],
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args) => {
      const svc = await getSvc()
      const projectId = await resolveProjectId(svc, args.projectId)
      const ops = args.ops ?? []
      let last = null
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const meta = await svc.api.getProjectMeta(projectId)
        last = await svc.api.applyOps(projectId, { baseRev: meta.rev, ops })
        // 人正在面板里改同一份画布时，拿最新 rev 再试一次；仍冲突就把结果原样交给模型。
        if (!last?.stale) return last
      }
      return last
    },
  })

  tools.push({
    name: 'imgcanvas_cards',
    description:
      '角色卡库：action=list 按关键词/标签列出（q、tag），action=get 取一张完整卡片，action=save 新增或覆盖一张（card 里至少要 name，建议填 face/hair/outfit/pose/scene/light/camera/styleAnchors/negative/promptText），action=remove 删除。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'save', 'remove'], description: '操作' },
        q: { type: 'string', description: 'list 时的关键词' },
        tag: { type: 'string', description: 'list 时的标签过滤' },
        id: { type: 'string', description: 'get / remove 时的卡片 id' },
        card: { type: 'object', additionalProperties: true, description: 'save 时的卡片对象' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args) => {
      const svc = await getSvc()
      if (args.action === 'get') {
        if (!args.id) throw new Error('get 需要 id')
        return svc.api.getCard(args.id)
      }
      if (args.action === 'save') {
        if (!args.card) throw new Error('save 需要 card')
        return svc.api.cardOp({ action: 'save', card: args.card })
      }
      if (args.action === 'remove') {
        if (!args.id) throw new Error('remove 需要 id')
        return svc.api.cardOp({ action: 'remove', card: { id: args.id } })
      }
      return svc.api.listCards({ q: args.q, tag: args.tag })
    },
  })

  tools.push({
    name: 'imgcanvas_compose',
    description:
      '拼提示词：把角色卡字段（或临时 fields）按「长相 → 姿势 → 服装 → 构图/深度 → 风格锚点 → 负面」的顺序拼成完整提示词，可叠加姿势库/服装库/脸库条目 id 与模板 A/B/C。返回 {text, parts}。',
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '基于哪张角色卡' },
        fields: { type: 'object', additionalProperties: true, description: '临时覆盖/补充的字段' },
        template: { type: 'string', enum: ['A', 'B', 'C'], description: 'A 手机抓拍 / B 影棚画报 / C 二次元转译' },
        poseId: { type: 'string', description: '姿势库条目 id' },
        costumeId: { type: 'string', description: '服装库条目 id' },
        faceId: { type: 'string', description: '脸库条目 id' },
      },
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args) => (await getSvc()).api.compose(args),
  })

  tools.push({
    name: 'imgcanvas_skills',
    description:
      '技能库：action=list 列出，action=get 取详情，action=save 保存（skill 至少含 name，建议填 summary/systemPrompt/steps/rules/refs），action=remove 删除，action=export 把技能导出成 DSH 的 SKILL.md（默认写到 ~/.agents/skills/<id>/SKILL.md）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'save', 'remove', 'export'], description: '操作' },
        id: { type: 'string', description: '技能 id' },
        skill: { type: 'object', additionalProperties: true, description: 'save 时的技能对象' },
        dir: { type: 'string', description: 'export 的目标目录（可省略）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args) => {
      const svc = await getSvc()
      if (args.action === 'get') {
        if (!args.id) throw new Error('get 需要 id')
        const body = await svc.api.listSkills()
        const items = Array.isArray(body) ? body : body?.items ?? []
        const found = items.find((s) => s.id === args.id)
        if (!found) throw new Error(`找不到技能 ${args.id}`)
        return { skill: found }
      }
      if (args.action === 'save') {
        if (!args.skill) throw new Error('save 需要 skill')
        return svc.api.skillOp({ action: 'save', skill: args.skill })
      }
      if (args.action === 'remove') {
        if (!args.id) throw new Error('remove 需要 id')
        return svc.api.skillOp({ action: 'remove', skill: { id: args.id } })
      }
      if (args.action === 'export') {
        if (!args.id) throw new Error('export 需要 id')
        return svc.api.exportSkill(args.id, { dir: args.dir })
      }
      return svc.api.listSkills()
    },
  })

  tools.push({
    name: 'imgcanvas_libs',
    description:
      '素材库检索：kind=pose（姿势 1439 条）/ costume（服装 1407 套）/ face（脸与造型 1499 张）/ depth（深度图）。返回条目带 thumb/img 的可用 url，可直接作为参考图或填进角色卡 refs。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['pose', 'costume', 'face', 'depth'], description: '库类型' },
        q: { type: 'string', description: '关键词' },
        group: { type: 'string', description: '分组过滤' },
        limit: { type: 'number', description: '返回条数，默认 24' },
        offset: { type: 'number', description: '偏移，默认 0' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args) =>
      (await getSvc()).api.libs(args.kind, {
        q: args.q,
        group: args.group,
        limit: args.limit ?? 24,
        offset: args.offset ?? 0,
      }),
  })

  tools.push({
    name: 'imgcanvas_gen',
    description:
      '出图：把 prompt 提交给生图通道（channel=auto 先即梦网页端 0 积分后 yunfei 中转，也可指定 jimeng / yunfei）。给了 nodeId 就把结果写回该 gen 节点的 image 并更新画布。waitMs>0 时轮询到结束并直接返回产物 url（建议 180000）；否则返回 jobId 再用 imgcanvas_job 查。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '画布项目 id（可省略=最近项目）' },
        nodeId: { type: 'string', description: '要回写结果的 gen 节点 id（可省略）' },
        prompt: { type: 'string', description: '提示词正文' },
        channel: { type: 'string', enum: ['auto', 'jimeng', 'yunfei'], description: '通道，默认 auto' },
        ratio: { type: 'string', description: '画幅，如 3:4 / 9:16 / 1:1，默认取设置' },
        model: { type: 'string', description: 'yunfei 通道的模型名（可省略）' },
        count: { type: 'number', description: '张数，默认 1' },
        refs: { type: 'array', items: { type: 'string' }, description: '参考图路径或 url 列表' },
        output_format: { type: 'string', enum: ['svg', 'gif'], description: 'SVG 仅文生图；GIF 可带参考。两者仅走支持该格式的 yunfei 模型，省略则生成普通静态图' },
        frame_count: { type: 'integer', minimum: 2, maximum: 16, description: 'GIF 帧数（可省略）' },
        frame_duration_ms: { type: 'integer', minimum: 20, maximum: 2000, description: 'GIF 每帧毫秒数（可省略）' },
        waitMs: { type: 'number', description: '等待毫秒数，默认 0（不等待）' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => {
      const svc = await getSvc()
      const projectId = args.projectId ? args.projectId : undefined
      const submitted = await svc.api.gen({
        projectId,
        nodeId: args.nodeId,
        prompt: args.prompt,
        channel: args.channel,
        ratio: args.ratio,
        model: args.model,
        count: args.count,
        refs: args.refs,
        output_format: args.output_format,
        frame_count: args.frame_count,
        frame_duration_ms: args.frame_duration_ms,
      })
      if (submitted?.ok === false) return submitted
      const waitMs = Math.max(0, Math.min(Number(args.waitMs) || 0, 600000))
      if (!waitMs) return { ...submitted, projectId, nodeId: args.nodeId }

      const deadline = Date.now() + waitMs
      let last = { status: 'queued', progress: null, outputs: [] }
      while (Date.now() < deadline) {
        if (exec?.signal?.aborted) return { ...submitted, aborted: true, last }
        last = await svc.api.job(submitted.jobId)
        if (last.status === 'done' || last.status === 'error') break
        await sleep(2000, exec?.signal)
      }

      // 有节点就把第一张产物写回节点，画布上直接能看到。
      const first = last?.outputs?.[0]
      if (args.nodeId && first) {
        try {
          const targetProject = await resolveProjectId(svc, projectId)
          const meta = await svc.api.getProjectMeta(targetProject)
          await svc.api.applyOps(targetProject, {
            baseRev: meta.rev,
            ops: [{ op: 'node.update', id: args.nodeId, patch: { image: first, job: { jobId: submitted.jobId, status: last.status } } }],
          })
        } catch (error) {
          last = { ...last, writeBackError: String(error?.message ?? error) }
        }
      }
      return { ...submitted, projectId, nodeId: args.nodeId, ...last }
    },
  })

  tools.push({
    name: 'imgcanvas_job',
    description:
      '查询出图任务：status 为 queued/running/done/error/unknown，outputs 是产物（带可直接放进 img 的相对 url），channel 是实际走的通道（auto 降级时会变）。jid 省略时返回最近一次任务。',
    parameters: {
      type: 'object',
      properties: { jid: { type: 'string', description: '任务 id（可省略）' } },
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args) => (await getSvc()).api.job(args.jid),
  })

  tools.push({
    name: 'imgcanvas_assets',
    description: '素材库检索：按关键词（q）与来源（source=output|upload|lib）列素材，返回可直接使用的 url。',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '文件名关键词' },
        source: { type: 'string', enum: ['output', 'upload', 'lib'], description: '来源筛选' },
        projectId: { type: 'string', description: '限定某个画布的产物' },
      },
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args) =>
      (await getSvc()).api.listAssets({ q: args.q, source: args.source, projectId: args.projectId }),
  })

  tools.push({
    name: 'imgcanvas_distill',
    description:
      '资料沉淀：action=scan 扫描来源（source=aigc 旧画布存档 / prompt_lib 提示词库 / loop 迭代日志 / all）并返回候选角色卡与技能（不写盘）；action=apply 把候选落库（可传 cards / skills 覆盖候选，overwrite 决定是否覆盖同名）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'apply'], description: '操作' },
        source: { type: 'string', enum: ['aigc', 'prompt_lib', 'loop', 'all'], description: 'scan 的来源，默认 all' },
        cards: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'apply 时的卡片列表' },
        skills: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'apply 时的技能列表' },
        overwrite: { type: 'boolean', description: 'apply 时是否覆盖同名' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    execute: async (args) => {
      const svc = await getSvc()
      if (args.action === 'apply') {
        return svc.api.distillApply({
          cards: args.cards,
          skills: args.skills,
          overwrite: Boolean(args.overwrite),
        })
      }
      return svc.api.distillScan({ source: args.source ?? 'all' })
    },
  })

  for (const tool of tools) {
    ctx.effect(() => {
      const dispose = ctx.tools.register(tool)
      return typeof dispose === 'function' ? dispose : undefined
    }, `imgcanvas:tool:${tool.name}`)
  }

  ctx.logger?.info?.(`生图画布已就绪：${dataDir}`)
}

export default { apply, inject }
