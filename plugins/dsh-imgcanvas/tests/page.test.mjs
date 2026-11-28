/**
 * dsh-imgcanvas · 全屏网页版画布 纯函数测试（不需要浏览器、不需要服务端）
 * ---------------------------------------------------------------------------
 * 只测 app/app.js 里 export 出来的纯函数 + api() 的错误映射。
 * 关键约束：app.js 顶层不得访问 document / window —— 否则 node 里 import 就会炸。
 *
 * 运行：node dsh-imgcanvas/tests/page.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const APP_DIR = path.resolve(import.meta.dirname, '../app')
const appSrc = fs.readFileSync(path.join(APP_DIR, 'app.js'), 'utf8')

const mod = await import('../app/app.js')
const {
  API_BASE,
  ZOOM_MIN,
  ZOOM_MAX,
  MAX_REFS,
  LIB_PAGE,
  ApiError,
  api,
  screenToWorld,
  worldToScreen,
  zoomAt,
  clampZoom,
  fitView,
  nodeSize,
  portPos,
  edgePath,
  cloneCanvas,
  edgeSignature,
  applyOpsLocal,
  shouldReload,
  jobErrorText,
  jobToNodePatch,
  libsQuery,
  addRef,
  truncateText,
  cardSummaryLines,
  cardTitle,
  mount,
} = mod

/* ==========================================================================
   0. 模块形状 / 顶层不得碰 DOM
   ========================================================================== */

test('模块可被 node import，且顶层没有 document / window 访问', () => {
  assert.equal(typeof mount, 'function')
  assert.equal(API_BASE, '/imgcanvas/api')

  // 顶层语句不缩进；有任何一行以 document./window. 开头就说明在模块顶层碰了 DOM
  const offenders = appSrc
    .split('\n')
    .map((line, i) => ({ line, no: i + 1 }))
    .filter((x) => /^\s{0,0}(document|window)\s*\./.test(x.line))
  assert.deepEqual(offenders.map((o) => o.no), [], '顶层不得出现 document./window.')

  // 也不许有顶层 addEventListener
  assert.ok(!/^(window|document)\.addEventListener/m.test(appSrc), '顶层不得绑定事件')
})

test('mount() 在没有 DOM 的环境里安全返回 null', () => {
  assert.equal(mount(), null)
})

/* ==========================================================================
   1. 视口变换
   ========================================================================== */

test('screenToWorld / worldToScreen 互为逆变换', () => {
  const view = { x: 120, y: -40, k: 1.75 }
  const world = screenToWorld(view, 300, 200)
  const back = worldToScreen(view, world.x, world.y)
  assert.ok(Math.abs(back.x - 300) < 1e-9)
  assert.ok(Math.abs(back.y - 200) < 1e-9)

  // 世界原点落在 view 的平移量上
  assert.deepEqual(screenToWorld({ x: 50, y: 60, k: 1 }, 50, 60), { x: 0, y: 0 })
  assert.deepEqual(worldToScreen({ x: 50, y: 60, k: 1 }, 0, 0), { x: 50, y: 60 })
})

test('zoomAt：缩放时锚点下的世界坐标不动', () => {
  const view = { x: 30, y: 70, k: 1 }
  const before = screenToWorld(view, 400, 260)
  const next = zoomAt(view, 400, 260, 2.5)
  const after = screenToWorld(next, 400, 260)
  assert.ok(Math.abs(next.k - 2.5) < 1e-12)
  assert.ok(Math.abs(before.x - after.x) < 1e-9, 'x 锚定')
  assert.ok(Math.abs(before.y - after.y) < 1e-9, 'y 锚定')
})

test('zoomAt / clampZoom 夹在 0.15–4', () => {
  assert.equal(ZOOM_MIN, 0.15)
  assert.equal(ZOOM_MAX, 4)
  assert.equal(zoomAt({ x: 0, y: 0, k: 3 }, 10, 10, 10).k, ZOOM_MAX)
  assert.equal(zoomAt({ x: 0, y: 0, k: 0.2 }, 10, 10, 0.01).k, ZOOM_MIN)
  assert.equal(clampZoom(0), 1, '非法值回 1')
  assert.equal(clampZoom('x'), 1)
  assert.equal(clampZoom(2), 2)

  // 夹取后锚点依然成立
  const clamped = zoomAt({ x: 0, y: 0, k: 3.9 }, 100, 100, 4)
  assert.equal(clamped.k, ZOOM_MAX)
  const anchor = screenToWorld({ x: 0, y: 0, k: 3.9 }, 100, 100)
  const after = screenToWorld(clamped, 100, 100)
  assert.ok(Math.abs(anchor.x - after.x) < 1e-9)
})

test('fitView 把节点框进视口并居中', () => {
  const nodes = [
    { id: 'a', type: 'prompt', x: 0, y: 0, w: 320, h: 200 },
    { id: 'b', type: 'prompt', x: 800, y: 400, w: 320, h: 200 },
  ]
  const view = fitView(nodes, 1000, 700, 50)
  // 内容包围盒 (0,0)-(1120,600)，可用区 900x600
  assert.ok(view.k > 0 && view.k <= 2)
  const tl = worldToScreen(view, 0, 0)
  const br = worldToScreen(view, 1120, 600)
  assert.ok(tl.x >= 49 && tl.y >= 49, '左边距至少 padding')
  assert.ok(br.x <= 951 && br.y <= 651, '右边距至少 padding')
  // 水平居中
  assert.ok(Math.abs((tl.x + br.x) / 2 - 500) < 1e-6)

  // 空画布不炸
  assert.deepEqual(fitView([], 800, 600), { x: 400, y: 300, k: 1 })
})

/* ==========================================================================
   2. 节点尺寸与端口坐标
   ========================================================================== */

test('nodeSize 用节点自己的 w/h，缺省回落到类型默认值', () => {
  assert.deepEqual(nodeSize({ type: 'prompt' }), { w: 320, h: 190 })
  assert.deepEqual(nodeSize({ type: 'gen', w: 400, h: 500 }), { w: 400, h: 500 })
  assert.deepEqual(nodeSize({ type: 'unknown-type' }), nodeSize({ type: 'note' }))
  assert.deepEqual(nodeSize(null), nodeSize({ type: 'note' }))
})

test('portPos：单端口居中，多端口按 (i+1)/(n+1) 均分', () => {
  const prompt = { type: 'prompt', x: 100, y: 50, w: 320, h: 180 }
  assert.deepEqual(portPos(prompt, 'text', 'out'), { x: 420, y: 140 })
  assert.deepEqual(portPos(prompt, 'any', 'in'), { x: 100, y: 140 })

  const gen = { type: 'gen', x: 0, y: 0, w: 340, h: 300 }
  assert.deepEqual(portPos(gen, 'text', 'in'), { x: 0, y: 100 })
  assert.deepEqual(portPos(gen, 'image', 'in'), { x: 0, y: 200 })
  assert.deepEqual(portPos(gen, 'image', 'out'), { x: 340, y: 150 })

  // 没有端口的类型也给个稳定值（不抛）
  assert.deepEqual(portPos({ type: 'note', x: 0, y: 0, w: 260, h: 150 }, 'any', 'in'), { x: 0, y: 75 })
})

test('edgePath 生成从左到右的三次贝塞尔', () => {
  const d = edgePath({ x: 0, y: 10 }, { x: 200, y: 90 })
  assert.match(d, /^M 0 10 C /)
  assert.ok(d.endsWith('200 90'))
})

/* ==========================================================================
   3. applyOpsLocal
   ========================================================================== */

function baseCanvas() {
  return {
    version: 1,
    view: { x: 0, y: 0, k: 1 },
    nodes: [
      { id: 'n_a', type: 'prompt', title: 'A', x: 0, y: 0, w: 320, h: 190, text: 'hi' },
      { id: 'n_b', type: 'gen', title: 'B', x: 400, y: 0, w: 340, h: 300, text: '', params: { channel: 'auto' } },
    ],
    edges: [{ id: 'e_1', from: { node: 'n_a', port: 'text' }, to: { node: 'n_b', port: 'text' } }],
    groups: [{ id: 'g_1', title: '组 1', color: 'blue', nodeIds: ['n_a', 'n_b'] }],
  }
}

test('applyOpsLocal：node.add / update / move', () => {
  const canvas = baseCanvas()
  const next = applyOpsLocal(canvas, [
    { op: 'node.add', node: { id: 'n_c', type: 'note', x: 10, y: 20 } },
    { op: 'node.update', id: 'n_a', patch: { title: 'A2', params: { ratio: '3:4' } } },
    { op: 'node.move', id: 'n_b', x: 900, y: 700 },
  ])
  assert.equal(next.nodes.length, 3)
  const c = next.nodes.find((n) => n.id === 'n_c')
  assert.equal(c.type, 'note')
  assert.equal(c.title, '便签', '缺省标题按类型补')
  assert.equal(c.w, 260, '缺省宽度按类型补')

  const a = next.nodes.find((n) => n.id === 'n_a')
  assert.equal(a.title, 'A2')
  assert.deepEqual(a.params, { ratio: '3:4' }, '对象键做一层合并')

  const b = next.nodes.find((n) => n.id === 'n_b')
  assert.equal(b.x, 900)
  assert.equal(b.y, 700)
  assert.deepEqual(b.params, { channel: 'auto' }, '没被别的节点合并串味')

  // 入参不变
  assert.equal(canvas.nodes.length, 2)
  assert.equal(canvas.nodes[0].title, 'A')
})

test('applyOpsLocal：node.remove 级联删连线、清分组引用', () => {
  const canvas = baseCanvas()
  const next = applyOpsLocal(canvas, [{ op: 'node.remove', id: 'n_a' }])
  assert.equal(next.nodes.length, 1)
  assert.deepEqual(next.edges, [], '相关连线一起删掉')
  assert.deepEqual(next.groups[0].nodeIds, ['n_b'], '分组里的引用一起清掉')

  // 删不存在的 id 是幂等 no-op
  const again = applyOpsLocal(next, [{ op: 'node.remove', id: 'n_zzz' }])
  assert.equal(again.nodes.length, 1)
})

test('applyOpsLocal：edge.add 幂等，非法端点忽略', () => {
  const canvas = baseCanvas()
  const edge = { id: 'e_new', from: { node: 'n_a', port: 'text' }, to: { node: 'n_b', port: 'text' } }
  const once = applyOpsLocal(canvas, [{ op: 'edge.add', edge }])
  assert.equal(once.edges.length, 1, '同方向已存在 → 不重复添加')

  const twice = applyOpsLocal(canvas, [{ op: 'edge.add', edge }, { op: 'edge.add', edge }])
  assert.equal(twice.edges.length, 1)

  // 反向是另一条
  const reverse = applyOpsLocal(canvas, [
    { op: 'edge.add', edge: { id: 'e_rev', from: { node: 'n_b', port: 'image' }, to: { node: 'n_a', port: 'any' } } },
  ])
  assert.equal(reverse.edges.length, 2)

  // 端点不存在 → 忽略
  const bad = applyOpsLocal(canvas, [
    { op: 'edge.add', edge: { id: 'e_x', from: { node: 'n_a', port: 'text' }, to: { node: 'n_none', port: 'any' } } },
  ])
  assert.equal(bad.edges.length, 1)

  // edge.remove 幂等
  const removed = applyOpsLocal(canvas, [{ op: 'edge.remove', id: 'e_1' }, { op: 'edge.remove', id: 'e_1' }])
  assert.deepEqual(removed.edges, [])
})

test('applyOpsLocal：view.set 夹取 k，group.* 生效', () => {
  const canvas = baseCanvas()
  const next = applyOpsLocal(canvas, [
    { op: 'view.set', view: { x: 12, y: 34, k: 99 } },
    { op: 'group.add', group: { id: 'g_2', title: '组 2', nodeIds: ['n_a', 'n_missing'] } },
    { op: 'group.update', id: 'g_1', patch: { title: '改过' } },
  ])
  assert.equal(next.view.x, 12)
  assert.equal(next.view.k, ZOOM_MAX)
  assert.deepEqual(next.groups.find((g) => g.id === 'g_2').nodeIds, ['n_a'], '只保留存在的节点')
  assert.equal(next.groups.find((g) => g.id === 'g_1').title, '改过')

  const after = applyOpsLocal(next, [{ op: 'group.remove', id: 'g_2' }])
  assert.equal(after.groups.length, 1)
})

test('edgeSignature 对同方向一致、反向不同', () => {
  const a = { from: { node: 'n1', port: 'text' }, to: { node: 'n2', port: 'text' } }
  const b = { from: { node: 'n1', port: 'text' }, to: { node: 'n2', port: 'text' } }
  const c = { from: { node: 'n2', port: 'text' }, to: { node: 'n1', port: 'text' } }
  assert.equal(edgeSignature(a), edgeSignature(b))
  assert.notEqual(edgeSignature(a), edgeSignature(c))
})

test('cloneCanvas 规整空画布', () => {
  const empty = cloneCanvas(null)
  assert.deepEqual(empty.view, { x: 0, y: 0, k: 1 })
  assert.deepEqual(empty.nodes, [])
  assert.deepEqual(empty.edges, [])
  assert.deepEqual(empty.groups, [])
})

/* ==========================================================================
   4. rev 合并
   ========================================================================== */

test('shouldReload：rev 不同才重载，本地有待发 op 时不重载', () => {
  assert.equal(shouldReload(5, 5), false)
  assert.equal(shouldReload(5, 6), true)
  assert.equal(shouldReload(6, 5), true)
  assert.equal(shouldReload(5, 6, 1), false, '本地还有没发出去的 op')
  assert.equal(shouldReload(5, 5, 3), false)
  assert.equal(shouldReload(undefined, 6), false)
  assert.equal(shouldReload(5, undefined), false)
  assert.equal(shouldReload('7', 7), false, '字符串 rev 也能比')
})

/* ==========================================================================
   5. jobToNodePatch
   ========================================================================== */

test('jobToNodePatch：done → 写回 image 并带 modelUsed / fallbackFrom', () => {
  const job = {
    jobId: 'j_1',
    status: 'done',
    progress: 100,
    channel: 'yunfei',
    modelUsed: 'gpt-image-2',
    fallbackFrom: 'jimeng',
    outputs: [{ url: '/imgcanvas/api/assets/file?path=p_1/j_1_1.png', width: 1024, height: 1365, path: 'p_1/j_1_1.png' }],
  }
  const result = jobToNodePatch(job, 'n_gen')
  assert.equal(result.done, true)
  assert.equal(result.ok, true)
  assert.equal(result.nodeId, 'n_gen')
  assert.equal(result.patch.image.url, job.outputs[0].url)
  assert.equal(result.patch.image.width, 1024)
  assert.equal(result.patch.image.height, 1365)
  assert.equal(result.patch.job.status, 'done')
  assert.equal(result.patch.job.progress, 100)
  assert.equal(result.patch.job.channel, 'yunfei')
  assert.equal(result.patch.ui.error, '')
  assert.equal(result.patch.ui.modelUsed, 'gpt-image-2')
  assert.equal(result.patch.ui.fallbackFrom, 'jimeng')
})

test('jobToNodePatch：error 文案（字符串 / 对象 / 缺省）', () => {
  const str1 = jobToNodePatch({ jobId: 'j_2', status: 'error', error: '即梦通道超时' })
  assert.equal(str1.done, true)
  assert.equal(str1.ok, false)
  assert.equal(str1.patch.ui.error, '即梦通道超时')
  assert.equal(str1.patch.job.status, 'error')

  const obj = jobToNodePatch({ jobId: 'j_3', status: 'error', error: { code: 'GATE_FAILED', message: '0 积分闸门未开' } })
  assert.equal(obj.patch.ui.error, '0 积分闸门未开', '别让前端看到 [object Object]')

  const none = jobToNodePatch({ status: 'error' })
  assert.equal(none.patch.ui.error, '生成失败')

  // done 但没产物 → 也算失败，要能重试
  const noOutput = jobToNodePatch({ jobId: 'j_4', status: 'done', outputs: [] })
  assert.equal(noOutput.done, true)
  assert.equal(noOutput.ok, false)
  assert.match(noOutput.patch.ui.error, /没有拿到产物/)
})

test('jobToNodePatch：queued / running 只更新进度，不算结束', () => {
  const running = jobToNodePatch({ jobId: 'j_5', status: 'running', progress: 42, channel: 'jimeng' })
  assert.equal(running.done, false)
  assert.equal(running.patch.job.status, 'running')
  assert.equal(running.patch.job.progress, 42)
  assert.equal(running.patch.image, undefined)

  const queued = jobToNodePatch({ jobId: 'j_6', status: 'queued' })
  assert.equal(queued.done, false)
  assert.equal(queued.patch.job.progress, 0)

  // unknown 不能当成功
  const unknown = jobToNodePatch({ status: 'unknown' })
  assert.equal(unknown.done, false)
  assert.equal(unknown.ok, false)
})

test('jobErrorText 兜底', () => {
  assert.equal(jobErrorText({ error: 'x' }), 'x')
  assert.equal(jobErrorText({ error: { message: 'y' } }), 'y')
  assert.equal(jobErrorText({ error: { code: 'Z' } }), '{"code":"Z"}')
  assert.equal(jobErrorText({}), '')
  assert.equal(jobErrorText(null), '')
})

/* ==========================================================================
   6. 库分页
   ========================================================================== */

test('libsQuery 拼装 limit/offset/q/group', () => {
  assert.equal(LIB_PAGE, 24)
  assert.equal(libsQuery({ kind: 'pose' }), '/libs/pose?limit=24&offset=0')
  assert.equal(libsQuery({ kind: 'face', limit: 24, offset: 48 }), '/libs/face?limit=24&offset=48')
  assert.equal(libsQuery({ kind: 'costume', q: '旗袍', limit: 12, offset: 0 }), `/libs/costume?q=${encodeURIComponent('旗袍')}&limit=12&offset=0`)
  assert.equal(libsQuery({ kind: 'depth', group: '站姿' }), `/libs/depth?group=${encodeURIComponent('站姿')}&limit=24&offset=0`)
  // 非法数值兜底
  assert.equal(libsQuery({ kind: 'pose', limit: 0, offset: -5 }), '/libs/pose?limit=1&offset=0')
  assert.equal(libsQuery(), '/libs/pose?limit=24&offset=0')
})

/* ==========================================================================
   7. refs 去重与上限
   ========================================================================== */

test('addRef：去重、上限 8、空值忽略', () => {
  assert.equal(MAX_REFS, 8)

  const first = addRef([], '/imgcanvas/api/libs/pose/img?id=a')
  assert.equal(first.added, true)
  assert.deepEqual(first.refs, ['/imgcanvas/api/libs/pose/img?id=a'])

  const dup = addRef(first.refs, '/imgcanvas/api/libs/pose/img?id=a')
  assert.equal(dup.added, false)
  assert.equal(dup.duplicate, true)
  assert.equal(dup.refs.length, 1)

  const blank = addRef(first.refs, '   ')
  assert.equal(blank.added, false)
  assert.equal(blank.refs.length, 1)

  let refs = []
  for (let i = 0; i < 10; i += 1) refs = addRef(refs, `/img/${i}`).refs
  assert.equal(refs.length, MAX_REFS, '最多 8 张')

  const full = addRef(refs, '/img/99')
  assert.equal(full.added, false)
  assert.equal(full.full, true)

  // 自定义上限
  const capped = addRef(['a'], 'b', 1)
  assert.equal(capped.full, true)
  assert.deepEqual(capped.refs, ['a'])

  // 脏数据先清掉
  const cleaned = addRef(['a', '', null, 'a'], 'c')
  assert.deepEqual(cleaned.refs, ['a', 'c'])
})

/* ==========================================================================
   8. 角色卡摘要
   ========================================================================== */

test('truncateText：压平换行、超长截断且不丢可读性', () => {
  assert.equal(truncateText('短文本', 20), '短文本')
  assert.equal(truncateText('a\n\nb   c', 20), 'a b c')
  const long = truncateText('冷白皮、鹅蛋脸、单眼皮、眼尾微挑，肤色白皙但透出自然血色', 10)
  assert.equal(long.length, 11, '10 个字 + 一个省略号')
  assert.ok(long.endsWith('…'))
  assert.ok(!long.includes('，…'), '不把标点留在省略号前面')
  assert.equal(truncateText(null, 10), '')
  assert.equal(truncateText(undefined, 10), '')
})

test('cardSummaryLines：三行摘要 = 脸 / 服装 / 风格(styleAnchors)', () => {
  const card = {
    name: '兔耳扑克牌少女',
    face: '冷白皮、鹅蛋脸、单眼皮、眼尾微挑',
    outfit: '黑白女仆装、蕾丝袖口、兔耳发箍',
    styleAnchors: ['CCD 直闪', 'Y2K 拼贴'],
    tags: ['COS', '9:16'],
  }
  const lines = cardSummaryLines(card)
  assert.equal(lines.length, 3)
  assert.deepEqual(lines.map((l) => l.key), ['face', 'outfit', 'style'])
  assert.deepEqual(lines.map((l) => l.label), ['脸', '服装', '风格'])
  assert.equal(lines[0].text, card.face)
  assert.equal(lines[1].text, card.outfit)
  assert.equal(lines[2].text, 'CCD 直闪 / Y2K 拼贴')

  // 没有 styleAnchors 时回落到 style 字段
  const fallback = cardSummaryLines({ style: '胶片' })
  assert.equal(fallback[2].text, '胶片')
  assert.equal(fallback[0].text, '')

  // 摘要被截断（全文留给检查器）
  const short = cardSummaryLines({ face: 'x'.repeat(300) }, 20)
  assert.equal(short[0].text.length, 21)

  // 空卡不炸
  assert.equal(cardSummaryLines(null).length, 3)
  assert.equal(cardTitle(null), '角色卡')
  assert.equal(cardTitle({ name: '甲' }), '甲')
})

/* ==========================================================================
   9. api() 错误映射
   ========================================================================== */

function fakeFetch(status, payload, sink) {
  return async (url, init) => {
    if (sink) sink.push({ url, init })
    return {
      status,
      ok: status >= 200 && status < 300,
      text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload ?? null)),
    }
  }
}

test('api()：200 正常返回 JSON，请求走同源前缀', async () => {
  const sink = []
  const result = await api('/projects', { fetchImpl: fakeFetch(200, { items: [] }, sink) })
  assert.deepEqual(result, { items: [] })
  assert.equal(sink[0].url, '/imgcanvas/api/projects')
  assert.equal(sink[0].init.method, 'GET')
  assert.equal(sink[0].init.body, undefined)
})

test('api()：POST 带 JSON body', async () => {
  const sink = []
  await api('/gen', { method: 'POST', body: { prompt: 'x' }, fetchImpl: fakeFetch(200, { ok: true, jobId: 'j_1' }, sink) })
  assert.equal(sink[0].init.method, 'POST')
  assert.equal(sink[0].init.headers['Content-Type'], 'application/json')
  assert.equal(sink[0].init.body, JSON.stringify({ prompt: 'x' }))
})

test('api()：409 stale → ApiError.code=STALE，带 rev', async () => {
  let error = null
  try {
    await api('/projects/p_1/ops', {
      method: 'POST',
      body: { baseRev: 3, ops: [] },
      fetchImpl: fakeFetch(409, { ok: false, stale: true, rev: 7 }),
    })
  } catch (e) {
    error = e
  }
  assert.ok(error instanceof ApiError)
  assert.equal(error.stale, true)
  assert.equal(error.rev, 7)
  assert.equal(error.code, 'STALE')
  assert.equal(error.status, 409)
})

test('api()：HTTP 200 但 ok:false 也要抛（/gen 未接线那种）', async () => {
  let error = null
  try {
    await api('/gen', { method: 'POST', body: {}, fetchImpl: fakeFetch(200, { ok: false, error: 'generation channel not wired', notWired: true }) })
  } catch (e) {
    error = e
  }
  assert.ok(error instanceof ApiError)
  assert.equal(error.message, 'generation channel not wired')
  assert.equal(error.notWired, true)
})

test('api()：400 带服务端 error 文案；网络异常也归一成 ApiError', async () => {
  let bad = null
  try {
    await api('/projects/x/ops', { method: 'POST', body: {}, fetchImpl: fakeFetch(400, { ok: false, error: '第 1 个 op 非法（node.move）：需要有限数字 x / y' }) })
  } catch (e) {
    bad = e
  }
  assert.equal(bad.status, 400)
  assert.match(bad.message, /第 1 个 op 非法/)

  let net = null
  try {
    await api('/health', {
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED')
      },
    })
  } catch (e) {
    net = e
  }
  assert.ok(net instanceof ApiError)
  assert.equal(net.code, 'NETWORK')
  assert.match(net.message, /ECONNREFUSED/)
})

test('api()：非 JSON 响应不炸（给个可读错误）', async () => {
  let error = null
  try {
    await api('/health', { fetchImpl: fakeFetch(500, '<html>oops</html>') })
  } catch (e) {
    error = e
  }
  assert.ok(error instanceof ApiError)
  assert.match(error.message, /HTTP 500/)
})
