/**
 * tests/server.test.mjs — 服务端质量闸（零第三方依赖，node:test）。
 *
 *   node dsh-imgcanvas/tests/server.test.mjs
 *
 * 全部跑在 os.tmpdir() 下的临时数据目录里，跑完清理；不碰网络（HTTP 用例只连 127.0.0.1 回环）。
 * 覆盖：项目 CRUD / rev 冲突 / 每个 op 语义 / 角色卡 / 技能导出 / compose / 库索引与降级 /
 *      素材与路径穿越 / HTTP 路由 / gen 未注入 / 沉淀未装载 / 密钥不落存档 / 原子写盘。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { createImgCanvas } from '../server/service.mjs'
import { safeResolve, stripBom } from '../server/store.mjs'

/* ------------------------------------------------------------------ 夹具 */

const tmpDirs = []
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d5f2a90000000049454e44ae426082',
  'hex',
)

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响结论 */
    }
  }
})

function mkTmp(prefix = 'imgcanvas-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}

function writeJson(file, value) {
  return writeFile(file, JSON.stringify(value, null, 2))
}

const POSE_ITEMS = [
  {
    id: 'P0001_front',
    体系: '全身单人',
    姿势编号: 'P0001',
    分类: '站姿',
    姿势名称: 'S形站姿・胯部侧顶',
    角度: '正面',
    缩略图: 'thumbs/P0001_front.jpg',
    原图: 'img/P0001_front.png',
    检索: 'p0001 s形站姿 胯部侧顶 正面 站姿',
  },
  {
    id: 'P0002_side',
    体系: '全身单人',
    姿势编号: 'P0002',
    分类: '坐姿',
    姿势名称: '坐地抱膝',
    角度: '侧面',
    缩略图: 'thumbs/P0002_side.jpg',
    原图: 'img/P0002_side.png',
    检索: 'p0002 坐地抱膝 侧面 坐姿',
  },
]

const COSTUME_ITEMS = [
  {
    id: 'COST-0001',
    分类: '春季',
    原始分类: '春',
    英文关键词: 'ivory frill knit denim mini skirt',
    中文标签: ['象牙白', '荷叶边', '针织', '牛仔', '迷你', '半身裙'],
    单品: ['半身裙', '外套', '短袜', '运动鞋'],
    颜色: ['象牙白', '白色'],
    细节: ['荷叶边', '针织', '牛仔', '迷你'],
    标题: '象牙白荷叶边针织牛仔迷你半身裙 · 外套 · 短袜 · 白色运动鞋',
    缩略图: 'thumbs/COST-0001.webp',
    图片: 'img/COST-0001.webp',
    检索: 'cost-0001 象牙白 荷叶边 半身裙',
  },
  // 故意缺 单品 / 颜色 / 细节 —— 解析必须容忍字段缺失
  { id: 'COST-0002', 分类: '夏季', 标题: '黑色吊带连衣裙', 缩略图: 'thumbs/COST-0002.webp', 图片: 'img/COST-0002.webp', 检索: 'cost-0002 黑色 吊带' },
]

const FACE_INDEX = {
  source: 'fixture',
  license: 'CC0',
  total: 1,
  items: [{ id: 'f001', sec: 'face', hair: '短发', style: 'くびれショート', w: 1122, h: 1402, thumb: 'f001.webp', full: 'f001.png', hot: 1 }],
}

const DEPTH_ITEMS = [
  {
    id: 'D0001_front',
    体系: '单人上半身',
    姿势编号: 'D0001',
    分类: '可爱系',
    姿势名称: '胸前双手比心',
    角度: '正面',
    缩略图: 'thumbs/D0001_front.webp',
    原图: 'img/D0001_front.png',
    检索: 'd0001 胸前双手比心 正面',
  },
]

/** 造一套「外部库 + 提示词库」夹具，返回 config（libRoots / promptLib）。 */
function makeFixtures(root) {
  const libs = path.join(root, 'libs')

  const poseBase = path.join(libs, 'pose')
  writeJson(path.join(poseBase, 'data', 'pose-zh.json'), POSE_ITEMS)
  writeFile(path.join(poseBase, 'thumbs', 'P0001_front.jpg'), PNG)
  writeFile(path.join(poseBase, 'img', 'P0001_front.png'), PNG)

  const costumeBase = path.join(libs, 'costume')
  writeJson(path.join(costumeBase, 'data', 'costumes-zh.json'), COSTUME_ITEMS)
  writeFile(path.join(costumeBase, 'thumbs', 'COST-0001.webp'), PNG)
  writeFile(path.join(costumeBase, 'img', 'COST-0001.webp'), PNG)

  const faceBase = path.join(libs, 'face')
  writeJson(path.join(faceBase, 'data', 'faces.json'), FACE_INDEX)
  writeFile(path.join(faceBase, 'thumbs', 'f001.webp'), PNG)
  writeFile(path.join(faceBase, 'cache', 'f001.png'), PNG)

  const depthBase = path.join(libs, 'depth')
  writeJson(path.join(depthBase, 'data', 'depth-zh.json'), DEPTH_ITEMS)
  writeFile(path.join(depthBase, 'thumbs', 'D0001_front.webp'), PNG)
  writeFile(path.join(depthBase, 'img', 'D0001_front.png'), PNG)

  const promptLib = path.join(root, 'prompt_lib')
  writeFile(path.join(promptLib, '20-pose-library.md'), '# 姿态库（本地）\n\n## 条数\n\n## 位置\n')
  writeFile(path.join(promptLib, '26-canvas-compose-spec.md'), '# 拼提示词公式\n\n## 生成顺序\n\n## 输出模板\n')
  writeFile(path.join(promptLib, '41-学习笔记-不良.md'), '# 学习笔记\n\n- 抓手一\n- 抓手二\n- 抓手三\n')

  return {
    libRoots: {
      pose: { index: path.join(poseBase, 'data', 'pose-zh.json'), base: poseBase },
      costume: { index: path.join(costumeBase, 'data', 'costumes-zh.json'), base: costumeBase },
      face: { index: path.join(faceBase, 'data', 'faces.json'), base: faceBase },
      depth: { index: path.join(depthBase, 'data', 'depth-zh.json'), base: depthBase },
    },
    promptLib,
    poseBase,
    costumeBase,
    faceBase,
    depthBase,
  }
}

function makeEnv() {
  const root = mkTmp()
  const fixtures = makeFixtures(root)
  const dataDir = path.join(root, 'data')
  // distillModule:false → 沉淀管线明确不装，用例才能确定性地测「未装载」分支（真管线归 distill-dev 测）
  const config = { version: '0.1.0-test', libRoots: fixtures.libRoots, promptLib: fixtures.promptLib, distillModule: false, seedDir: false }
  return { root, dataDir, config, fixtures }
}

const env = makeEnv()
const svc = createImgCanvas({ dataDir: env.dataDir, config: env.config })

/* -------------------------------------------------------------- HTTP 夹具 */

const server = http.createServer((req, res) => {
  Promise.resolve(svc.handle(req, res)).catch((error) => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const PORT = server.address().port
const BASE = `http://127.0.0.1:${PORT}/imgcanvas/api`

after(() => {
  try {
    server.closeAllConnections?.()
    server.close()
  } catch {
    /* 已关闭 */
  }
})

async function jget(pathname) {
  const response = await fetch(BASE + pathname)
  return { status: response.status, body: await response.json() }
}

async function jpost(pathname, body) {
  const response = await fetch(BASE + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  return { status: response.status, body: await response.json() }
}

function readStream(res) {
  return new Promise((resolve, reject) => {
    const chunks = []
    res.body.on('data', (chunk) => chunks.push(chunk))
    res.body.on('end', () => resolve(Buffer.concat(chunks)))
    res.body.on('error', reject)
  })
}

/* ============================================================ 1. 项目 CRUD */

test('项目 CRUD：建 / 列 / 读 / 元信息 / 删', async () => {
  const project = await svc.api.createProject({ name: '测试画布' })
  assert.match(project.id, /^p_\d{8}_\d{4}_[0-9a-f]{4}$/)
  assert.equal(project.name, '测试画布')
  assert.equal(project.rev, 1)
  assert.equal(project.canvas.version, 1)
  assert.deepEqual(project.canvas.nodes, [])
  assert.deepEqual(project.canvas.view, { x: 0, y: 0, k: 1 })

  const listed = await svc.api.listProjects()
  assert.ok(Array.isArray(listed.items))
  const found = listed.items.find((item) => item.id === project.id)
  assert.ok(found, '新建的画布应出现在列表里')
  assert.equal(found.rev, 1)
  assert.equal(found.cover, '')

  const got = await svc.api.getProject(project.id)
  // api.getProject 回的是项目本体（Host 插件 index.js 直接读 project.canvas）
  assert.equal(got.id, project.id)
  assert.ok(got.canvas && Array.isArray(got.canvas.nodes))
  assert.equal(got.project, undefined, 'api 层不再包一层 {project}')

  const meta = await svc.api.getProjectMeta(project.id)
  assert.equal(meta.rev, 1)
  assert.ok(meta.updatedAt > 0)

  const removed = await svc.api.deleteProject(project.id)
  assert.equal(removed.ok, true)
  await assert.rejects(() => svc.api.getProject(project.id), /画布不存在/)
})

/* ========================================================== 2. rev 乐观锁 */

test('rev 乐观锁：baseRev 落后 → stale，不带 baseRev → 直接应用', async () => {
  const project = await svc.api.createProject({ name: 'rev 测试' })

  const first = await svc.api.applyOps(project.id, {
    baseRev: 1,
    ops: [{ op: 'node.add', node: { type: 'prompt', text: 'a' } }],
  })
  assert.equal(first.ok, true)
  assert.equal(first.rev, 2)
  assert.equal(first.canvas.nodes.length, 1)

  const stale = await svc.api.applyOps(project.id, {
    baseRev: 1,
    ops: [{ op: 'node.add', node: { type: 'note' } }],
  })
  assert.equal(stale.ok, false)
  assert.equal(stale.stale, true)
  assert.equal(stale.rev, 2)
  assert.equal((await svc.api.getProject(project.id)).canvas.nodes.length, 1, 'stale 时画布不变')

  const noBase = await svc.api.applyOps(project.id, { ops: [{ op: 'node.add', node: { type: 'note' } }] })
  assert.equal(noBase.ok, true)
  assert.equal(noBase.rev, 3)
})

/* ============================================================ 3. op 语义 */

test('op：node.add 缺省 id / 坐标 / 尺寸，非法 type 整体拒绝', async () => {
  const project = await svc.api.createProject({ name: 'op 测试' })
  const result = await svc.api.applyOps(project.id, {
    ops: [{ op: 'node.add', node: { type: 'prompt', text: '你好' } }],
  })
  const node = result.canvas.nodes[0]
  assert.match(node.id, /^n_[0-9a-f]{8}$/)
  assert.equal(node.x, 0)
  assert.equal(node.y, 0)
  assert.equal(node.w, 320)
  assert.equal(node.text, '你好')

  const before = await svc.api.getProject(project.id)
  await assert.rejects(
    () => svc.api.applyOps(project.id, { ops: [{ op: 'node.add', node: { type: 'unknown' } }] }),
    /op 非法|type 非法/,
  )
  const afterBad = await svc.api.getProject(project.id)
  assert.equal(afterBad.rev, before.rev, '非法 op 不该推进 rev')
  assert.equal(afterBad.canvas.nodes.length, before.canvas.nodes.length)

  await assert.rejects(() => svc.api.applyOps(project.id, { ops: [{ op: '不存在的op' }] }), /未知 op/)
})

test('op：事务性 —— 一批里有一个非法，整批不落盘', async () => {
  const project = await svc.api.createProject({ name: '事务测试' })
  const before = await svc.api.getProject(project.id)

  await assert.rejects(
    () =>
      svc.api.applyOps(project.id, {
        ops: [
          { op: 'node.add', node: { type: 'prompt', text: '先加一个' } },
          { op: 'node.move', id: 'n_not_exist', x: 1, y: 2 },
        ],
      }),
    /第 2 个 op 非法/,
  )

  const afterFail = await svc.api.getProject(project.id)
  assert.equal(afterFail.rev, before.rev)
  assert.deepEqual(afterFail.canvas.nodes, before.canvas.nodes, '前一个合法 op 也不能生效')
})

test('op：node.update / node.move / view.set', async () => {
  const project = await svc.api.createProject({ name: 'update 测试' })
  const added = await svc.api.applyOps(project.id, {
    ops: [{ op: 'node.add', node: { type: 'gen', text: 'x', ui: { a: 1 }, params: { ratio: '3:4' } } }],
  })
  const id = added.canvas.nodes[0].id

  const updated = await svc.api.applyOps(project.id, {
    ops: [
      { op: 'node.update', id, patch: { text: '改过了', ui: { b: 2 } } },
      { op: 'node.move', id, x: 12, y: -34 },
      { op: 'view.set', view: { x: 5, y: 6, k: 2 } },
    ],
  })
  const node = updated.canvas.nodes[0]
  assert.equal(node.text, '改过了')
  assert.deepEqual(node.ui, { a: 1, b: 2 }, 'ui 做一层合并')
  assert.equal(node.params.ratio, '3:4')
  assert.equal(node.x, 12)
  assert.equal(node.y, -34)
  assert.deepEqual(updated.canvas.view, { x: 5, y: 6, k: 2 })

  await assert.rejects(() => svc.api.applyOps(project.id, { ops: [{ op: 'view.set', view: { k: 0 } }] }), /view.k/)
})

test('op：edge.add 幂等，缺节点报错', async () => {
  const project = await svc.api.createProject({ name: 'edge 测试' })
  const added = await svc.api.applyOps(project.id, {
    ops: [
      { op: 'node.add', node: { id: 'n_a', type: 'prompt' } },
      { op: 'node.add', node: { id: 'n_b', type: 'gen' } },
    ],
  })
  assert.equal(added.canvas.nodes.length, 2)

  const once = await svc.api.applyOps(project.id, {
    ops: [{ op: 'edge.add', edge: { from: { node: 'n_a', port: 'text' }, to: { node: 'n_b', port: 'text' } } }],
  })
  assert.equal(once.canvas.edges.length, 1)
  const edgeId = once.canvas.edges[0].id
  assert.match(edgeId, /^e_[0-9a-f]{8}$/)

  const twice = await svc.api.applyOps(project.id, {
    ops: [{ op: 'edge.add', edge: { from: { node: 'n_a', port: 'text' }, to: { node: 'n_b', port: 'text' } } }],
  })
  assert.equal(twice.canvas.edges.length, 1, '同方向重复连线不新增')
  assert.equal(twice.canvas.edges[0].id, edgeId)

  await assert.rejects(
    () =>
      svc.api.applyOps(project.id, {
        ops: [{ op: 'edge.add', edge: { from: { node: 'n_a', port: 'text' }, to: { node: 'n_ghost', port: 'text' } } }],
      }),
    /不存在/,
  )
})

test('op：node.remove 级联删边 + 清理分组引用', async () => {
  const project = await svc.api.createProject({ name: '级联测试' })
  await svc.api.applyOps(project.id, {
    ops: [
      { op: 'node.add', node: { id: 'n_1', type: 'prompt' } },
      { op: 'node.add', node: { id: 'n_2', type: 'gen' } },
      { op: 'node.add', node: { id: 'n_3', type: 'image' } },
      { op: 'edge.add', edge: { from: { node: 'n_1', port: 'text' }, to: { node: 'n_2', port: 'text' } } },
      { op: 'edge.add', edge: { from: { node: 'n_2', port: 'image' }, to: { node: 'n_3', port: 'image' } } },
      { op: 'group.add', group: { id: 'g_1', title: '组 1', color: 'blue', nodeIds: ['n_1', 'n_2', 'n_3'] } },
    ],
  })

  const removed = await svc.api.applyOps(project.id, { ops: [{ op: 'node.remove', id: 'n_2' }] })
  assert.equal(removed.canvas.nodes.length, 2)
  assert.equal(removed.canvas.edges.length, 0, '入边出边一起删')
  const group = removed.canvas.groups.find((g) => g.id === 'g_1')
  assert.deepEqual(group.nodeIds, ['n_1', 'n_3'])

  // 删不存在的节点：幂等，不报错
  const again = await svc.api.applyOps(project.id, { ops: [{ op: 'node.remove', id: 'n_ghost' }] })
  assert.equal(again.ok, true)
})

test('op：group.add / group.update / group.remove', async () => {
  const project = await svc.api.createProject({ name: '分组测试' })
  await svc.api.applyOps(project.id, { ops: [{ op: 'node.add', node: { id: 'n_x', type: 'note' } }] })

  const added = await svc.api.applyOps(project.id, {
    ops: [{ op: 'group.add', group: { id: 'g_9', title: '组 9', color: 'purple', nodeIds: ['n_x', 'n_ghost'] } }],
  })
  const group = added.canvas.groups[0]
  assert.equal(group.color, 'purple')
  assert.deepEqual(group.nodeIds, ['n_x'], '不存在的节点从分组里剔掉')

  const updated = await svc.api.applyOps(project.id, { ops: [{ op: 'group.update', id: 'g_9', patch: { title: '改名了' } }] })
  assert.equal(updated.canvas.groups[0].title, '改名了')

  const removed = await svc.api.applyOps(project.id, { ops: [{ op: 'group.remove', id: 'g_9' }] })
  assert.equal(removed.canvas.groups.length, 0)
})

test('op：原子写盘 —— 项目目录里不留 .tmp 残渣', async () => {
  const project = await svc.api.createProject({ name: '原子写盘' })
  for (let i = 0; i < 5; i += 1) {
    await svc.api.applyOps(project.id, { ops: [{ op: 'node.add', node: { type: 'note', text: `#${i}` } }] })
  }
  const leftovers = fs.readdirSync(path.join(env.dataDir, 'projects')).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
  const saved = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'projects', `${project.id}.json`), 'utf8'))
  assert.equal(saved.rev, 6)
  assert.equal(saved.canvas.nodes.length, 5)
})

/* ============================================================ 4. 角色卡 */

test('角色卡：save / get / list / dup / remove', async () => {
  const saved = await svc.api.cardOp({
    action: 'save',
    card: {
      name: '兔耳扑克牌少女',
      tags: ['COS', '9:16', '手机抓拍'],
      face: '冷白皮、鹅蛋脸、单眼皮、眼尾微挑',
      hair: '黑色长发及腰、齐刘海',
      makeup: '伪素颜、水光唇',
      outfit: '黑白女仆装、蕾丝袖口、兔耳发箍',
      pose: '半身、手抬至脸侧、头微低',
      scene: '卧室、窗边、午后',
      light: '直闪、硬阴影、过曝脸颊',
      camera: '手机广角、平视略高、失焦背景',
      styleAnchors: ['CCD 直闪', 'Y2K 拼贴', '第三个会被截掉'],
      negative: ['手指畸形', '塑料皮肤'],
      source: 'aigc',
    },
  })
  assert.equal(saved.ok, true)
  const card = saved.items.find((item) => item.name === '兔耳扑克牌少女')
  assert.match(card.id, /^c_[0-9a-f]{6}$/)
  assert.deepEqual(card.styleAnchors, ['CCD 直闪', 'Y2K 拼贴'], 'styleAnchors 硬约束 ≤2')
  assert.equal(card.template, 'A')

  const got = await svc.api.getCard(card.id)
  assert.equal(got.name, '兔耳扑克牌少女')
  assert.ok(got.createdAt > 0)

  const byQuery = await svc.api.listCards({ q: '女仆' })
  assert.ok(byQuery.items.some((item) => item.id === card.id))
  const byTag = await svc.api.listCards({ tag: 'COS' })
  assert.ok(byTag.items.some((item) => item.id === card.id))
  const bySource = await svc.api.listCards({ source: 'aigc' })
  assert.ok(bySource.items.some((item) => item.id === card.id))
  const none = await svc.api.listCards({ q: '根本不存在的关键词zzz' })
  assert.equal(none.items.length, 0)

  const duped = await svc.api.cardOp({ action: 'dup', card: { id: card.id } })
  assert.equal(duped.ok, true)
  const copy = duped.items.find((item) => item.name.includes('副本'))
  assert.ok(copy && copy.id !== card.id)

  const removed = await svc.api.cardOp({ action: 'remove', card: { id: copy.id } })
  assert.equal(removed.ok, true)
  assert.ok(!removed.items.some((item) => item.id === copy.id))
})

/* ======================================================= 5. 技能 + 导出 */

test('技能：CRUD + 导出 SKILL.md（frontmatter / 四段正文）', async () => {
  const saved = await svc.api.skillOp({
    action: 'save',
    skill: {
      name: '造梦师',
      summary: '把一句画面感的话编译成可拍的提示词',
      systemPrompt: '你是造梦师，负责把模糊的画面写成一条能出图的提示词。',
      steps: ['先定画幅与拍法', '再锁长相', '最后补光位与瑕疵'],
      rules: ['长相锁句必须排最前', '深度图必须显式声明是深度图'],
      refs: ['26-canvas-compose-spec.md', '27-配方式拼装模板.md'],
      source: 'prompt_lib',
    },
  })
  assert.equal(saved.ok, true)
  const skill = saved.items.find((item) => item.name === '造梦师')
  assert.match(skill.id, /^s_[0-9a-f]{6}$/)

  const exportDir = path.join(env.root, 'skills-out')
  const exported = await svc.api.exportSkill(skill.id, { dir: exportDir })
  assert.equal(exported.ok, true)
  assert.equal(exported.path, path.join(exportDir, skill.id, 'SKILL.md'))
  const md = fs.readFileSync(exported.path, 'utf8')
  assert.ok(md.startsWith('---\nname: '), 'YAML frontmatter 开头')
  assert.match(md, /\ndescription: /)
  for (const section of ['## 触发词', '## 步骤', '## 铁律', '## 参考文件']) {
    assert.ok(md.includes(section), `SKILL.md 缺 ${section}`)
  }
  assert.ok(md.includes('26-canvas-compose-spec.md'))

  const reloaded = await svc.api.listSkills()
  const withPath = reloaded.items.find((item) => item.id === skill.id)
  assert.equal(withPath.exportedPath, exported.path)

  // 目录不可写（拿一个文件当目录）→ 回 {ok:false,error}，不抛
  const blocked = path.join(env.root, 'not-a-dir')
  writeFile(blocked, 'x')
  const failed = await svc.api.exportSkill(skill.id, { dir: blocked })
  assert.equal(failed.ok, false)
  assert.ok(typeof failed.error === 'string' && failed.error.length > 0)

  const removed = await svc.api.skillOp({ action: 'remove', skill: { id: skill.id } })
  assert.equal(removed.ok, true)
})

/* ============================================================== 6. compose */

test('compose：六段顺序 + 参考图锁定句 + parts 形状', async () => {
  const saved = await svc.api.cardOp({
    action: 'save',
    card: {
      name: '兔耳扑克牌少女',
      tags: ['COS', '9:16'],
      face: '冷白皮、鹅蛋脸',
      hair: '黑色长发及腰、齐刘海',
      makeup: '伪素颜、水光唇',
      outfit: '黑白女仆装',
      pose: '半身、手抬至脸侧',
      scene: '卧室、窗边、午后',
      light: '直闪、硬阴影',
      camera: '手机广角、平视略高',
      styleAnchors: ['CCD 直闪', 'Y2K 拼贴'],
      negative: ['手指畸形', '塑料皮肤'],
      template: 'A',
    },
  })
  const cardId = saved.items.find((item) => item.name === '兔耳扑克牌少女').id

  const composed = await svc.api.compose({
    cardId,
    poseId: 'P0001_front',
    costumeId: 'COST-0001',
    faceId: 'f001',
    depthId: 'D0001_front',
  })

  assert.equal(typeof composed.text, 'string')
  assert.ok(Array.isArray(composed.parts) && composed.parts.length > 0)
  for (const part of composed.parts) {
    assert.equal(typeof part.slot, 'string')
    assert.ok(part.slot.length > 0)
    assert.equal(typeof part.value, 'string')
    assert.ok(part.value.length > 0)
  }
  assert.equal(composed.text, composed.parts.map((part) => part.value).join('\n'), 'text 必须等于 parts 拼接')

  assert.ok(composed.text.includes('人物长相与五官保持参考图 1 一致'), '长相锁句在最前')
  assert.ok(composed.text.includes('人物保持参考图 2 的姿势'), '姿势锁句')
  assert.ok(composed.text.includes('穿着参考图 3 的服装'), '服装锁句')
  assert.ok(composed.text.includes('参考图 4 是深度图'), '深度图必须显式声明')
  assert.ok(composed.text.includes('按它的身体朝向、四肢位置与前后遮挡关系摆放人物'))
  assert.ok(composed.text.includes('单品 半身裙'), '服装细节三组词分开写')

  const order = ['长相', '姿势', '服装', '深度图', '风格锚点', '负面'].map((token) => composed.text.indexOf(token))
  for (const idx of order) assert.ok(idx >= 0, `缺段落：${order}`)
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(order[i - 1] < order[i], `段落顺序不对：${order.join(',')}`)
  }

  // 只给卡片、不给库条目 → 也能拼，且用卡片原文
  const plain = await svc.api.compose({ cardId })
  assert.ok(plain.text.includes('长相与五官：冷白皮、鹅蛋脸'))
  assert.ok(plain.text.includes('姿势与动作：半身、手抬至脸侧'))
  assert.ok(!plain.text.includes('参考图'))

  // 模板 B / C 各自骨架
  const b = await svc.api.compose({ cardId, template: 'B' })
  assert.ok(b.text.includes('【任务与范式】'))
  assert.ok(b.text.includes('【负面提示词】'))
  const c = await svc.api.compose({ cardId, template: 'C' })
  assert.ok(c.text.includes('二次元转译到真人的精致感'))

  // fields 覆盖卡片字段
  const overridden = await svc.api.compose({ cardId, fields: { outfit: '红色旗袍', ratio: '1:1' } })
  assert.ok(overridden.text.includes('红色旗袍'))
  assert.ok(overridden.text.includes('1:1'))

  await svc.api.cardOp({ action: 'remove', card: { id: cardId } })
})

/* ================================================================ 7. libs */

test('libs：四库解析（真实字段名）+ 分组 + 检索 + 缺字段容忍', async () => {
  const pose = await svc.api.libs('pose')
  assert.equal(pose.kind, 'pose')
  assert.equal(pose.total, 2)
  assert.equal(pose.items.length, 2)
  const item = pose.items.find((entry) => entry.id === 'P0001_front')
  assert.equal(item.key, 'pose/P0001_front')
  assert.equal(item.name, 'S形站姿・胯部侧顶')
  assert.equal(item.group, '站姿')
  assert.equal(item.thumb, '/imgcanvas/api/libs/pose/thumb?id=P0001_front')
  assert.equal(item.img, '/imgcanvas/api/libs/pose/img?id=P0001_front')
  assert.equal(item.extra.角度, '正面')
  assert.ok(pose.groups.some((group) => group.name === '站姿' && group.count === 1))

  const filtered = await svc.api.libs('pose', { q: '站姿' })
  assert.equal(filtered.total, 1)
  assert.equal(filtered.items[0].id, 'P0001_front')
  assert.equal(filtered.groups.length, 2, 'groups 统计全库，不受 q 影响')

  const byGroup = await svc.api.libs('pose', { group: '坐姿' })
  assert.equal(byGroup.total, 1)
  assert.equal(byGroup.items[0].id, 'P0002_side')

  const paged = await svc.api.libs('pose', { limit: 1, offset: 1 })
  assert.equal(paged.total, 2)
  assert.equal(paged.items.length, 1)

  const costume = await svc.api.libs('costume')
  assert.equal(costume.total, 2)
  const withDetails = costume.items.find((entry) => entry.id === 'COST-0001')
  assert.deepEqual(withDetails.extra.单品, ['半身裙', '外套', '短袜', '运动鞋'])
  const withoutDetails = costume.items.find((entry) => entry.id === 'COST-0002')
  assert.deepEqual(withoutDetails.extra.单品, [], '缺字段不能炸')

  const face = await svc.api.libs('face')
  assert.equal(face.total, 1)
  assert.equal(face.items[0].group, '脸部特写')
  assert.equal(face.items[0].extra.hair, '短发')

  const depth = await svc.api.libs('depth')
  assert.equal(depth.total, 1)

  await assert.rejects(() => svc.api.libs('nope'), /未知库类型/)
})

test('libs：索引缓存按 mtime 失效', async () => {
  const root = mkTmp('imgcanvas-cache-')
  const fixtures = makeFixtures(root)
  const dataDir = path.join(root, 'data')
  const local = createImgCanvas({ dataDir, config: { libRoots: fixtures.libRoots, promptLib: fixtures.promptLib, seedDir: false } })

  assert.equal((await local.api.libs('pose')).total, 2)
  const cacheFile = path.join(dataDir, 'cache', 'libs-pose.json')
  assert.ok(fs.existsSync(cacheFile), '索引应缓存到 cache/libs-pose.json')
  const firstCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  assert.equal(firstCache.items.length, 2)

  // 往索引里加一条并把 mtime 推后 → 缓存必须失效
  const indexFile = path.join(fixtures.poseBase, 'data', 'pose-zh.json')
  writeJson(indexFile, [
    ...POSE_ITEMS,
    {
      id: 'P0003_front',
      体系: '全身单人',
      分类: '站姿',
      姿势名称: '单手叉腰',
      角度: '正面',
      缩略图: 'thumbs/P0003_front.jpg',
      原图: 'img/P0003_front.png',
      检索: 'p0003 单手叉腰',
    },
  ])
  const future = new Date(Date.now() + 60000)
  fs.utimesSync(indexFile, future, future)

  assert.equal((await local.api.libs('pose')).total, 3, 'mtime 变了要重建索引')
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).items.length, 3)
})

test('libs：库文件不存在 → 空列表 + note，不抛错', async () => {
  const root = mkTmp('imgcanvas-missing-')
  const dataDir = path.join(root, 'data')
  const ghost = path.join(root, 'ghost')
  const local = createImgCanvas({
    dataDir,
    config: {
      libRoots: {
        pose: { index: path.join(ghost, 'pose.json'), base: ghost },
        costume: { index: path.join(ghost, 'costumes.json'), base: ghost },
        face: { index: path.join(ghost, 'faces.json'), base: ghost },
        depth: { index: path.join(ghost, 'depth.json'), base: ghost },
      },
      promptLib: path.join(ghost, 'prompt_lib'),
      seedDir: false,
    },
  })

  for (const kind of ['pose', 'costume', 'face', 'depth']) {
    const result = await local.api.libs(kind)
    assert.equal(result.kind, kind)
    assert.equal(result.total, 0)
    assert.deepEqual(result.items, [])
    assert.deepEqual(result.groups, [])
    assert.ok(typeof result.note === 'string' && result.note.includes('不存在'))
  }

  const missingFile = await local.api.libFile('pose', 'thumb', 'whatever')
  assert.equal(missingFile.status, 404)

  // 提示词库目录不存在也不能崩
  const prompts = await local.api.prompts()
  assert.deepEqual(prompts.files, [])
  assert.ok(typeof prompts.note === 'string')
})

test('libs：缩略图 / 原图走流返回，缺图回 404 JSON', async () => {
  const thumb = await svc.api.libFile('pose', 'thumb', 'P0001_front')
  assert.equal(thumb.status, 200)
  assert.equal(thumb.headers['Content-Type'], 'image/jpeg')
  assert.equal(typeof thumb.body.pipe, 'function', '大图必须回流，不整份读内存')
  const bytes = await readStream({ body: thumb.body })
  assert.deepEqual(bytes, PNG)

  const img = await svc.api.libFile('pose', 'img', 'P0001_front')
  assert.equal(img.status, 200)
  assert.equal(img.headers['Content-Type'], 'image/png')
  img.body.destroy()

  const noFile = await svc.api.libFile('pose', 'thumb', 'P0002_side')
  assert.equal(noFile.status, 404)
  assert.ok(Buffer.isBuffer(noFile.body))

  const noItem = await svc.api.libFile('pose', 'thumb', 'nope')
  assert.equal(noItem.status, 404)
})

/* ============================================================= 8. 素材 */

test('素材：上传 / 列表 / 读取 / 改名 / 删除', async () => {
  const project = await svc.api.createProject({ name: '素材测试' })
  const uploaded = await svc.api.assetOp({
    op: 'upload',
    projectId: project.id,
    name: 'out.png',
    data: `data:image/png;base64,${PNG.toString('base64')}`,
  })
  assert.equal(uploaded.ok, true)
  assert.equal(uploaded.items.length, 1)
  const asset = uploaded.items[0]
  assert.ok(asset.key.startsWith(`${project.id}/`), '产物按项目分目录')
  assert.equal(asset.source, 'upload')
  assert.ok(asset.url.startsWith('/imgcanvas/api/assets/file?path='))
  assert.equal(asset.size, PNG.length)

  const listed = await svc.api.listAssets({ projectId: project.id })
  assert.equal(listed.items.length, 1)
  assert.ok(listed.root.endsWith('assets'))
  const byQuery = await svc.api.listAssets({ q: 'out.png' })
  assert.equal(byQuery.items.length, 1)
  const bySource = await svc.api.listAssets({ source: 'output' })
  assert.equal(bySource.items.length, 0)

  const served = await svc.api.assetFile(asset.key)
  assert.equal(served.status, 200)
  assert.equal(served.headers['Content-Type'], 'image/png')
  assert.equal(typeof served.body.pipe, 'function')
  const bytes = await readStream({ body: served.body })
  assert.deepEqual(bytes, PNG)

  const renamed = await svc.api.assetOp({ op: 'rename', path: asset.key, name: 'renamed.png' })
  assert.equal(renamed.ok, true)
  const renamedItem = renamed.items.find((entry) => entry.name === 'renamed.png')
  assert.ok(renamedItem)

  const deleted = await svc.api.assetOp({ op: 'delete', path: renamedItem.key })
  assert.equal(deleted.ok, true)
  assert.equal((await svc.api.listAssets({ projectId: project.id })).items.length, 0)
})

test('路径穿越：assetFile / assetOp / safeResolve 全部拒绝', async () => {
  for (const evil of ['../../secret.txt', '..\\..\\secret.txt', 'C:\\Windows\\win.ini', '/etc/passwd', 'a/../../b.png', '']) {
    await assert.rejects(() => svc.api.assetFile(evil), /路径非法|缺少路径参数/, `应拒绝：${evil}`)
  }
  assert.throws(() => safeResolve(env.dataDir, '../escape.png'), /路径非法/)
  assert.throws(() => safeResolve(env.dataDir, 'C:\\x.png'), /路径非法/)
  assert.throws(() => safeResolve(env.dataDir, '/root.png'), /路径非法/)

  await assert.rejects(() => svc.api.assetOp({ op: 'delete', path: '../outside.png' }), /路径非法/)
  await assert.rejects(() => svc.api.assetOp({ op: 'rename', path: '../outside.png', name: 'x.png' }), /路径非法/)

  // 正常相对路径要放行（但文件不存在 → 404）
  const missing = await svc.api.assetFile('p_x/a_1.png')
  assert.equal(missing.status, 404)
})

/* ============================================================ 9. 提示词库 */

test('prompts：文件清单（标题 / 类别 / 条目数）+ 预设增删', async () => {
  const listed = await svc.api.prompts()
  assert.equal(listed.files.length, 3)
  const byFile = Object.fromEntries(listed.files.map((entry) => [entry.file, entry]))
  assert.equal(byFile['20-pose-library.md'].kind, 'lib')
  assert.equal(byFile['20-pose-library.md'].title, '姿态库（本地）')
  assert.equal(byFile['20-pose-library.md'].count, 2)
  assert.equal(byFile['26-canvas-compose-spec.md'].kind, 'spec')
  assert.equal(byFile['41-学习笔记-不良.md'].kind, 'notes')
  assert.equal(byFile['41-学习笔记-不良.md'].count, 3, '没有小标题时退化成数列表项')

  const onlySpec = await svc.api.prompts({ kind: 'spec' })
  assert.equal(onlySpec.files.length, 1)
  const byQuery = await svc.api.prompts({ q: '笔记' })
  assert.equal(byQuery.files.length, 1)

  const savedPreset = await svc.api.promptOp({ op: 'save', preset: { name: '赛博女生', text: 'cyberpunk girl, neon' } })
  assert.equal(savedPreset.ok, true)
  assert.equal(savedPreset.presets.length, 1)
  assert.match(savedPreset.presets[0].id, /^pr_[0-9a-f]{4}$/)

  const removedPreset = await svc.api.promptOp({ op: 'remove', preset: { id: savedPreset.presets[0].id } })
  assert.equal(removedPreset.presets.length, 0)

  const missing = await svc.api.promptOp({ op: 'bogus', preset: {} })
  assert.equal(missing.ok, false)
})

/* ============================================================ 10. 密钥 */

test('密钥只进 settings.json，不落画布 / 角色卡存档', async () => {
  const saved = await svc.api.settings({ yunfeiKey: 'sk-live-SECRET-123', channel: 'yunfei', ratio: '9:16' })
  assert.equal(saved.saved, true)
  assert.equal(saved.settings.yunfei.hasKey, true)
  assert.equal(saved.settings.yunfei.key, undefined, 'settings 响应不回密钥本体')
  assert.equal(saved.settings.channel, 'yunfei')
  assert.equal(saved.settings.ratio, '9:16')

  const settingsFile = path.join(env.dataDir, 'settings.json')
  assert.ok(fs.readFileSync(settingsFile, 'utf8').includes('sk-live-SECRET-123'), '密钥存在 settings.json')

  const project = await svc.api.createProject({ name: '密钥测试' })
  await svc.api.applyOps(project.id, {
    ops: [{ op: 'node.add', node: { type: 'gen', params: { ratio: '3:4', apiKey: 'sk-leak-1' }, ui: { token: 'sk-leak-2' } } }],
  })
  const projectText = fs.readFileSync(path.join(env.dataDir, 'projects', `${project.id}.json`), 'utf8')
  assert.ok(!projectText.includes('sk-live-SECRET-123'), '画布存档里不能有真密钥')
  assert.ok(!projectText.includes('sk-leak-1'))
  assert.ok(!projectText.includes('sk-leak-2'))

  const card = await svc.api.cardOp({ action: 'save', card: { name: '密钥卡', apiKey: 'sk-leak-3', face: 'x' } })
  const cardId = card.items.find((item) => item.name === '密钥卡').id
  const cardText = fs.readFileSync(path.join(env.dataDir, 'cards', `${cardId}.json`), 'utf8')
  assert.ok(!cardText.includes('sk-leak-3'))
  await svc.api.cardOp({ action: 'remove', card: { id: cardId } })

  // 复位，别影响别的用例
  await svc.api.settings({ channel: 'auto', ratio: '3:4' })
})

/* ============================================================ 11. HTTP */

test('HTTP：health / projects / ops 全链路', async () => {
  const health = await jget('/health')
  assert.equal(health.status, 200)
  assert.equal(health.body.ok, true)
  assert.equal(health.body.version, '0.1.0-test')
  assert.equal(health.body.dataDir, env.dataDir)
  assert.equal(health.body.channels.wired, false, '没注入 gen 时 wired=false')
  assert.equal(health.body.channels.jimeng.reachable, false)
  assert.ok(health.body.counts.projects >= 1)
  assert.equal(typeof health.body.counts.cards, 'number')

  const created = await jpost('/projects', { name: 'HTTP 画布' })
  assert.equal(created.status, 200)
  assert.ok(created.body.project.id)
  const projectId = created.body.project.id

  const fetched = await jget(`/projects/${projectId}`)
  assert.equal(fetched.status, 200)
  assert.equal(fetched.body.project.name, 'HTTP 画布')
  assert.ok(Array.isArray(fetched.body.project.canvas.nodes), 'HTTP 层包一层 {project}')

  const meta = await jget(`/projects/${projectId}/meta`)
  assert.equal(meta.body.rev, 1)

  const ops = await jpost(`/projects/${projectId}/ops`, {
    baseRev: 1,
    ops: [{ op: 'node.add', node: { type: 'prompt', text: 'HTTP 加的' } }],
  })
  assert.equal(ops.status, 200)
  assert.equal(ops.body.ok, true)
  assert.equal(ops.body.rev, 2)
  assert.equal(ops.body.canvas.nodes.length, 1)

  const stale = await jpost(`/projects/${projectId}/ops`, { baseRev: 1, ops: [{ op: 'node.add', node: { type: 'note' } }] })
  assert.equal(stale.status, 409, 'stale → 409')
  assert.equal(stale.body.stale, true)
  assert.equal(stale.body.rev, 2)

  const illegal = await jpost(`/projects/${projectId}/ops`, { baseRev: 2, ops: [{ op: 'node.add', node: { type: '???' } }] })
  assert.equal(illegal.status, 400)
  assert.equal(illegal.body.ok, false)
  assert.ok((illegal.body.error?.message || illegal.body.errorMessage || '').includes('op 非法'))

  const list = await jget('/projects')
  assert.ok(list.body.items.some((item) => item.id === projectId))

  const del = await fetch(`${BASE}/projects/${projectId}`, { method: 'DELETE' })
  assert.equal(del.status, 200)
  assert.equal((await del.json()).ok, true)
  assert.equal((await jget(`/projects/${projectId}`)).status, 404)
})

test('HTTP：cards / compose / skills / export', async () => {
  const saved = await jpost('/cards', { action: 'save', card: { name: 'HTTP 卡', face: '冷白皮', tags: ['COS'] } })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  const cardId = saved.body.items.find((item) => item.name === 'HTTP 卡').id

  const got = await jget(`/cards/${cardId}`)
  assert.equal(got.status, 200)
  assert.equal(got.body.card.name, 'HTTP 卡')

  const composed = await jpost('/cards/compose', { cardId, template: 'A' })
  assert.equal(composed.status, 200)
  assert.ok(composed.body.text.includes('冷白皮'))
  assert.ok(Array.isArray(composed.body.parts))

  const listed = await jget('/cards?q=HTTP')
  assert.ok(listed.body.items.some((item) => item.id === cardId))

  const skillSaved = await jpost('/skills', { action: 'save', skill: { name: 'HTTP 技能', summary: '一句话', steps: ['一步'] } })
  assert.equal(skillSaved.status, 200)
  const skillId = skillSaved.body.items.find((item) => item.name === 'HTTP 技能').id

  const exported = await jpost(`/skills/${skillId}/export`, { dir: path.join(env.root, 'http-skills') })
  assert.equal(exported.status, 200)
  assert.equal(exported.body.ok, true)
  assert.ok(fs.existsSync(exported.body.path))

  await jpost('/cards', { action: 'remove', card: { id: cardId } })
  await jpost('/skills', { action: 'remove', skill: { id: skillId } })
})

test('HTTP：libs / prompts / assets / 路径穿越', async () => {
  const pose = await jget('/libs/pose?limit=1')
  assert.equal(pose.status, 200)
  assert.equal(pose.body.kind, 'pose')
  assert.equal(pose.body.total, 2)
  assert.equal(pose.body.items.length, 1)

  const thumb = await fetch(`${BASE}/libs/pose/thumb?id=P0001_front`)
  assert.equal(thumb.status, 200)
  assert.equal(thumb.headers.get('content-type'), 'image/jpeg')
  assert.deepEqual(Buffer.from(await thumb.arrayBuffer()), PNG)

  const prompts = await jget('/prompts')
  assert.equal(prompts.status, 200)
  assert.equal(prompts.body.files.length, 3)

  const assets = await jget('/assets')
  assert.equal(assets.status, 200)
  assert.ok(Array.isArray(assets.body.items))

  const traversal = await jget('/assets/file?path=..%2F..%2Fpackage.json')
  assert.equal(traversal.status, 400)
  assert.equal(traversal.body.ok, false)
  assert.ok((traversal.body.error?.message || traversal.body.errorMessage || '').includes('路径非法'))

  const drive = await jget('/assets/file?path=C%3A%5CWindows%5Cwin.ini')
  assert.equal(drive.status, 400)

  const unknown = await jget('/nope')
  assert.equal(unknown.status, 404)
})

test('HTTP：gen 未注入 → 200 + generation channel not wired（其余照常）', async () => {
  const submitted = await jpost('/gen', { prompt: '一只猫', ratio: '3:4' })
  assert.equal(submitted.status, 200, '未接线不是 500，前端要能显示错误条')
  assert.equal(submitted.body.ok, false)
  assert.equal(submitted.body.error, 'generation channel not wired')

  const job = await jget('/job')
  assert.equal(job.status, 200)
  assert.equal(job.body.status, 'unknown')
  assert.deepEqual(job.body.outputs, [])

  const cancelled = await jpost('/cancel', { jid: 'j_none' })
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.body.ok, false)

  // 生图没接线，但画布 / 角色卡 / 技能 / 库都还能用
  assert.equal((await jget('/health')).body.ok, true)
  assert.equal((await jget('/cards')).status, 200)
  assert.equal((await jget('/skills')).status, 200)
  assert.equal((await jget('/libs/pose')).status, 200)
})

test('HTTP：distill 未装载 → 明确错误对象，不抛', async () => {
  const scan = await jpost('/distill/scan', { source: 'all' })
  assert.equal(scan.status, 200)
  assert.equal(scan.body.ok, false)
  assert.equal(scan.body.error, 'distill module missing')
  assert.deepEqual(scan.body.candidates, { cards: [], skills: [] })
  assert.ok(Array.isArray(scan.body.notes))

  const apply = await jpost('/distill/apply', { cards: [], skills: [] })
  assert.equal(apply.body.ok, false)
  assert.equal(apply.body.error, 'distill module missing')
})

test('distill 模块若存在，导出形状必须和 service 的调用一致', async () => {
  let mod = null
  try {
    mod = await import('../tools/distill.mjs')
  } catch {
    mod = null
  }
  if (!mod) return // 还没交付就跳过（接口对齐由 distill-dev 的测试兜底）
  assert.equal(typeof mod.scanSources, 'function', '需要 export async function scanSources({roots})')
  assert.equal(typeof mod.applyTo, 'function', '需要 export async function applyTo(dataDir, {cards,skills,overwrite})')
})

/* ======================================================= 12. gen 注入后 */

test('gen 注入：submit / job / cancel / health 全部走注入对象', async () => {
  const root = mkTmp('imgcanvas-gen-')
  const calls = { submit: 0, cancel: 0 }
  const gen = {
    async submit(payload) {
      calls.submit += 1
      return { jobId: 'j_stub_1', channel: payload.channel || 'jimeng' }
    },
    async job(jid) {
      return { status: 'running', progress: 42, channel: 'jimeng', outputs: [], jid }
    },
    async cancel(jid) {
      calls.cancel += 1
      return { ok: true, jid }
    },
    async health() {
      return { jimeng: { reachable: true, freeGate: true, balance: 0, detail: '' }, yunfei: { configured: false, ok: false } }
    },
  }
  const local = createImgCanvas({ dataDir: path.join(root, 'data'), config: { version: '0.1.0-gen', seedDir: false }, gen })

  const submitted = await local.api.gen({ prompt: '一只猫' })
  assert.equal(submitted.jobId, 'j_stub_1')
  assert.equal(submitted.channel, 'jimeng')
  assert.equal(calls.submit, 1)

  const running = await local.api.job('j_stub_1')
  assert.equal(running.status, 'running')
  assert.equal(running.progress, 42)
  assert.equal(running.channel, 'jimeng')

  const latest = await local.api.job() // 不给 jid → 用最近一次
  assert.equal(latest.status, 'running')

  const cancelled = await local.api.cancel('j_stub_1')
  assert.equal(cancelled.ok, true)
  assert.equal(calls.cancel, 1)

  const health = await local.api.health()
  assert.equal(health.channels.wired, true)
  assert.equal(health.channels.jimeng.reachable, true)
  assert.equal(health.channels.jimeng.freeGate, true)

  // submit 抛错也不能把服务弄崩
  const broken = createImgCanvas({
    dataDir: path.join(root, 'data2'),
    config: { seedDir: false },
    gen: {
      async submit() {
        throw new Error('通道挂了')
      },
    },
  })
  const failed = await broken.api.gen({ prompt: 'x' })
  assert.equal(failed.ok, false)
  assert.ok(failed.error.includes('通道挂了'))

  // 通道把 error 给成对象时，前端不能看到 [object Object]
  const erroring = createImgCanvas({
    dataDir: path.join(root, 'data3'),
    config: { seedDir: false },
    gen: {
      async job() {
        return { status: 'error', progress: 5, channel: 'yunfei', outputs: [], error: { code: 'no_key', message: 'yunfei 未配置 API Key' } }
      },
    },
  })
  const badJob = await erroring.api.job('j_x')
  assert.equal(badJob.status, 'error')
  assert.equal(badJob.error, 'yunfei 未配置 API Key')
})

test('/job 字段透传：nodeId / modelUsed / fallbackFrom / outputs.bytes 一个都不能丢', async () => {
  const root = mkTmp('imgcanvas-job-')
  const fullJob = {
    jobId: 'j_full_1',
    status: 'done',
    progress: 100,
    channel: 'yunfei',
    requestedChannel: 'auto',
    fallbackFrom: 'jimeng',
    model: 'gpt-image-2',
    modelUsed: 'gpt-image-2',
    modelRequested: 'nano-banana',
    size: '1024x1365',
    ratio: '3:4',
    count: 2,
    refs: ['p_abc/a_1.png', 'p_abc/a_2.png'],
    cancelled: false,
    createdAt: 1763000000000,
    startedAt: 1763000001000,
    finishedAt: 1763000017000,
    nodeId: 'n_abc12345',
    projectId: 'p_20261113_2300_ab12',
    attempts: [
      { channel: 'jimeng', ok: false, code: 'gate_failed', message: '闸门未开（switchOn=null price=3/张）', stack: 'at jimeng.mjs:1' },
      { channel: 'yunfei', ok: true, code: '' },
    ],
    outputs: [
      {
        url: '/imgcanvas/api/assets/file?path=p_abc/j_full_1_0.png',
        width: 1024,
        height: 1365,
        path: 'p_abc/j_full_1_0.png',
        bytes: 1720000,
      },
    ],
  }

  const local = createImgCanvas({
    dataDir: path.join(root, 'data'),
    config: { seedDir: false },
    gen: {
      async submit() {
        return { jobId: 'j_sub_9', channel: 'yunfei' }
      },
      async job(jid) {
        return { ...fullJob, jobId: jid || 'j_latest' }
      },
    },
  })

  const job = await local.api.job('j_full_1')
  assert.equal(job.jobId, 'j_full_1')
  assert.equal(job.nodeId, 'n_abc12345', 'smoke-live 断言 nodeId 必须能拿到')
  assert.equal(job.projectId, 'p_20261113_2300_ab12')
  assert.equal(job.status, 'done')
  assert.equal(job.channel, 'yunfei')
  assert.equal(job.requestedChannel, 'auto')
  assert.equal(job.fallbackFrom, 'jimeng')
  assert.equal(job.model, 'gpt-image-2')
  assert.equal(job.modelUsed, 'gpt-image-2')
  assert.equal(job.modelRequested, 'nano-banana')
  assert.equal(job.size, '1024x1365')
  assert.equal(job.ratio, '3:4')
  assert.equal(job.count, 2)
  assert.deepEqual(job.refs, ['p_abc/a_1.png', 'p_abc/a_2.png'])
  assert.equal(job.cancelled, false, 'false 也要带（别当没值丢掉）')
  assert.equal(job.createdAt, 1763000000000)
  assert.equal(job.startedAt, 1763000001000)
  assert.equal(job.finishedAt, 1763000017000)

  assert.equal(job.outputs.length, 1)
  assert.equal(job.outputs[0].bytes, 1720000, 'outputs 要带文件大小')
  assert.equal(job.outputs[0].width, 1024)
  assert.equal(job.outputs[0].path, 'p_abc/j_full_1_0.png')

  // attempts 只留摘要，不许把 message / stack 整段塞进响应
  assert.deepEqual(job.attempts, [
    { channel: 'jimeng', ok: false, code: 'gate_failed' },
    { channel: 'yunfei', ok: true },
  ])
  assert.ok(!JSON.stringify(job).includes('闸门未开'), 'attempts 不能带 message')
  assert.ok(!JSON.stringify(job).includes('at jimeng.mjs'), 'attempts 不能带 stack')

  // 缺的字段不能凭空造：只有 status 的 job，不该多出 nodeId / modelUsed / fallbackFrom
  const bare = createImgCanvas({
    dataDir: path.join(root, 'data2'),
    config: { seedDir: false },
    gen: {
      async job() {
        return { status: 'queued' }
      },
    },
  })
  const minimal = await bare.api.job('j_bare')
  assert.equal(minimal.status, 'queued')
  for (const key of ['nodeId', 'projectId', 'modelUsed', 'fallbackFrom', 'ratio', 'count', 'attempts', 'cancelled', 'bytes']) {
    assert.ok(!(key in minimal), `没给就不该出现 ${key}`)
  }
  assert.deepEqual(minimal.outputs, [])

  // 省略 jid → 最近一次（语义保留：用 service 记的 lastJid）
  const submitted = await local.api.gen({ prompt: '先提交一次' })
  assert.equal(submitted.jobId, 'j_sub_9')
  const latest = await local.api.job()
  assert.equal(latest.jobId, 'j_sub_9', '不给 jid 要查最近一次提交的那个')
})

/* ============================================ 13. 库 URL → 本机绝对路径 */

/** 库参考图夹具：BOTH（图全）/ THUMBONLY（只有缩略图）/ NEITHER（都没有）/ 中文ID（只有缩略图）。 */
function makeLibRefFixture() {
  const root = mkTmp('imgcanvas-libref-')
  const libBase = path.join(root, 'libs', 'pose')
  const indexFile = path.join(libBase, 'data', 'pose-zh.json')
  writeJson(indexFile, [
    { id: 'BOTH', 分类: '站姿', 姿势名称: '双手叉腰', 角度: '正面', 缩略图: 'thumbs/BOTH.jpg', 原图: 'img/BOTH.png' },
    { id: 'THUMBONLY', 分类: '站姿', 姿势名称: '单手扶墙', 角度: '侧面', 缩略图: 'thumbs/THUMBONLY.jpg', 原图: 'img/THUMBONLY.png' },
    { id: 'NEITHER', 分类: '坐姿', 姿势名称: '盘腿坐', 角度: '正面', 缩略图: 'thumbs/NEITHER.jpg', 原图: 'img/NEITHER.png' },
    { id: '中文ID', 分类: '站姿', 姿势名称: '抬手遮阳', 角度: '正面', 缩略图: 'thumbs/中文ID.jpg', 原图: 'img/中文ID.png' },
  ])
  writeFile(path.join(libBase, 'img', 'BOTH.png'), PNG)
  writeFile(path.join(libBase, 'thumbs', 'BOTH.jpg'), PNG)
  writeFile(path.join(libBase, 'thumbs', 'THUMBONLY.jpg'), PNG) // 故意不给 img
  writeFile(path.join(libBase, 'thumbs', '中文ID.jpg'), PNG)
  // NEITHER 两个文件都不给
  return { root, libBase, indexFile }
}

test('gen 前把库图片 URL 翻成本机绝对路径（img 缺失回落 thumb，全缺保留原值）', async () => {
  const { root, libBase, indexFile } = makeLibRefFixture()

  const captured = {}
  const logs = []
  const local = createImgCanvas({
    dataDir: path.join(root, 'data'),
    config: { seedDir: false, libRoots: { pose: { index: indexFile, base: libBase } } },
    log: (line) => logs.push(line),
    gen: {
      async submit(payload) {
        captured.payload = payload
        return { jobId: 'j_lib_1', channel: 'jimeng' }
      },
    },
  })

  const refs = [
    '/imgcanvas/api/libs/pose/img?id=BOTH',
    '/imgcanvas/api/libs/pose/img?id=THUMBONLY',
    '/imgcanvas/api/libs/pose/img?id=NEITHER',
    `/imgcanvas/api/libs/pose/thumb?id=${encodeURIComponent('中文ID')}`,
    'http://127.0.0.1:59991/imgcanvas/api/libs/pose/img?id=BOTH',
    '/some/other/path.png',
    'p_abc/a_1.png',
  ]
  const result = await local.api.gen({ prompt: '一只猫', refs })

  const sent = captured.payload.refs
  assert.equal(sent.length, refs.length, 'refs 数量不变')
  assert.equal(sent[0], path.join(libBase, 'img', 'BOTH.png'), 'img 存在 → 绝对路径')
  assert.ok(path.isAbsolute(sent[0]) && fs.existsSync(sent[0]))
  assert.equal(sent[1], path.join(libBase, 'thumbs', 'THUMBONLY.jpg'), 'img 缺失 → 回落 thumb')
  assert.equal(sent[2], '/imgcanvas/api/libs/pose/img?id=NEITHER', '两者都缺 → 原值透传，不静默删')
  assert.equal(sent[3], path.join(libBase, 'thumbs', '中文ID.jpg'), 'URL 编码的 id 要能解')
  assert.equal(sent[4], path.join(libBase, 'img', 'BOTH.png'), '带 origin 的 URL 也认')
  assert.equal(sent[5], '/some/other/path.png', '非库 URL 原样透传')
  assert.equal(sent[6], 'p_abc/a_1.png', 'assets 相对路径原样透传，不预拼')

  assert.deepEqual(result.refsResolved, {
    total: 5,
    resolved: 4,
    usedThumb: 1,
    unresolved: ['/imgcanvas/api/libs/pose/img?id=NEITHER'],
  })
  assert.equal(result.jobId, 'j_lib_1')
  assert.equal(logs.length, 1)
  assert.ok(logs[0].includes('库图片解析 4/5'), `日志内容：${logs[0]}`)
  assert.ok(logs[0].includes('1 个回落到缩略图'), `日志内容：${logs[0]}`)
  assert.ok(logs[0].includes('1 个未解析保留原值'), `日志内容：${logs[0]}`)
})

test('库 refs：face 缩略图能翻；没有 refs 时不加字段也不改 payload', async () => {
  const env2 = makeEnv()
  const captured = {}
  const logs = []
  const local = createImgCanvas({
    dataDir: env2.dataDir,
    config: { ...env2.config, seedDir: false },
    log: (line) => logs.push(line),
    gen: {
      async submit(payload) {
        captured.payload = payload
        return { jobId: 'j_face_1', channel: 'jimeng' }
      },
    },
  })

  const first = await local.api.gen({ prompt: 'x', refs: ['/imgcanvas/api/libs/face/thumb?id=f001'] })
  assert.equal(captured.payload.refs[0], path.join(env2.fixtures.faceBase, 'thumbs', 'f001.webp'))
  assert.ok(path.isAbsolute(captured.payload.refs[0]) && fs.existsSync(captured.payload.refs[0]))
  assert.deepEqual(first.refsResolved, { total: 1, resolved: 1, usedThumb: 0, unresolved: [] })
  assert.ok(logs[0].includes('库图片解析 1/1'))

  // 没有 refs：payload 不动，响应也不多字段，不打日志
  const second = await local.api.gen({ prompt: 'y' })
  assert.equal('refs' in captured.payload, false)
  assert.equal('refsResolved' in second, false)
  assert.equal(logs.length, 1)

  // 非库 refs 三种合法形态都原样透传
  const absPath = path.join(env2.fixtures.poseBase, 'img', 'P0001_front.png')
  const third = await local.api.gen({ prompt: 'z', refs: [absPath, 'p_x/a_1.png', '/imgcanvas/api/assets/file?path=p_x%2Fa_1.png'] })
  assert.deepEqual(captured.payload.refs, [absPath, 'p_x/a_1.png', '/imgcanvas/api/assets/file?path=p_x%2Fa_1.png'])
  assert.equal('refsResolved' in third, false)
})

test('库 URL 解析边界：缺 id / 未知 kind / 非字符串 / 多余参数', async () => {
  const { root, libBase, indexFile } = makeLibRefFixture()
  const captured = {}
  const local = createImgCanvas({
    dataDir: path.join(root, 'data'),
    config: { seedDir: false, libRoots: { pose: { index: indexFile, base: libBase } } },
    gen: {
      async submit(payload) {
        captured.payload = payload
        return { jobId: 'j_edge_1', channel: 'jimeng' }
      },
    },
  })

  const refs = [
    '/imgcanvas/api/libs/pose/img?id=', // 缺 id
    '/imgcanvas/api/libs/pose/thumb', // 没有 ?id=
    '/imgcanvas/api/libs/video/img?id=x', // 未知 kind
    null, // 非字符串
    42,
    { url: '/imgcanvas/api/libs/pose/img?id=BOTH' },
    '/imgcanvas/api/libs/pose/img?id=BOTH&extra=1', // 多余参数不该影响解析
  ]
  const result = await local.api.gen({ prompt: '边界', refs })

  assert.deepEqual(captured.payload.refs.slice(0, 6), refs.slice(0, 6), '认不出的形态一律原样透传')
  assert.equal(captured.payload.refs[6], path.join(libBase, 'img', 'BOTH.png'), '多余的 query 参数不影响解析')
  assert.deepEqual(result.refsResolved, { total: 1, resolved: 1, usedThumb: 0, unresolved: [] })
})

/* ========================================================== 14. 种子拷贝 */

test('首次启动：cards/skills 都空时从 seed/ 拷种子，只做一次', async () => {
  const root = mkTmp('imgcanvas-seed-')
  const seedDir = path.join(root, 'seed')
  writeJson(path.join(seedDir, 'cards', 'c_seed1.json'), { id: 'c_seed1', name: '种子卡', face: '冷白皮' })
  writeJson(path.join(seedDir, 'skills', 's_seed1.json'), { id: 's_seed1', name: '种子技能', summary: '一句话' })

  const dataDir = path.join(root, 'data')
  const first = createImgCanvas({ dataDir, config: { seedDir } })
  assert.equal((await first.api.listCards()).items.length, 1, '种子卡应被拷进数据目录')
  assert.equal((await first.api.listSkills()).items.length, 1, '种子技能应被拷进数据目录')
  assert.equal((await first.api.listCards()).items[0].name, '种子卡')
  assert.ok(fs.existsSync(path.join(dataDir, '.seeded')), '要写 .seeded 标记')

  // 第二次启动：不重复拷、也不覆盖用户后来的改动
  await first.api.cardOp({ action: 'save', card: { name: '用户自己的卡' } })
  const second = createImgCanvas({ dataDir, config: { seedDir } })
  assert.equal((await second.api.listCards()).items.length, 2, '只拷一次，不重复')

  // 已有数据时不种子
  const otherRoot = mkTmp('imgcanvas-seed2-')
  const otherData = path.join(otherRoot, 'data')
  writeJson(path.join(otherData, 'cards', 'c_existing.json'), { id: 'c_existing', name: '已有卡' })
  const third = createImgCanvas({ dataDir: otherData, config: { seedDir } })
  assert.equal((await third.api.listCards()).items.length, 1)
  assert.equal((await third.api.listSkills()).items.length, 0, '有数据就不种子')

  // seed 目录不存在 / 明确关闭：安静跳过
  const bare = createImgCanvas({ dataDir: path.join(root, 'data-bare'), config: { seedDir: path.join(root, 'no-such-seed') } })
  assert.deepEqual((await bare.api.listCards()).items, [])
  const off = createImgCanvas({ dataDir: path.join(root, 'data-off'), config: { seedDir: false } })
  assert.deepEqual((await off.api.listCards()).items, [])
})

/* ============================================================== 14. BOM */

test('BOM：settings.json / 画布存档 / 库索引 / 提示词 md 带 BOM 都要能读', async () => {
  const root = mkTmp('imgcanvas-bom-')
  const dataDir = path.join(root, 'data')
  const local = createImgCanvas({ dataDir, config: { seedDir: false, distillModule: false } })

  // 1) settings.json 带 BOM —— 模拟 PowerShell `Set-Content -Encoding UTF8`（ef bb bf）
  const settingsFile = path.join(dataDir, 'settings.json')
  writeFile(
    settingsFile,
    `\uFEFF${JSON.stringify(
      {
        channel: 'yunfei',
        ratio: '9:16',
        jimeng: { cdpPort: 9444, genUrl: 'https://example.invalid/gen?x=1' },
        yunfei: { baseUrl: 'https://img.yunfei.best', key: 'sk-bom-test', model: 'gpt-image-2' },
      },
      null,
      2,
    )}`,
  )
  assert.equal(fs.readFileSync(settingsFile)[0], 0xef, '文件确实带 BOM')

  const settings = await local.api.settings()
  assert.equal(settings.channel, 'yunfei', 'BOM 不能让 settings 静默回默认值')
  assert.equal(settings.ratio, '9:16')
  assert.equal(settings.yunfei.hasKey, true, '写了 key 就必须读到')
  assert.equal(settings.yunfei.baseUrl, 'https://img.yunfei.best')
  assert.equal(settings.jimeng.cdpPort, 9444)
  assert.equal(settings.jimeng.genUrl, 'https://example.invalid/gen?x=1')

  // 2) 画布存档带 BOM
  const project = await local.api.createProject({ name: 'BOM 画布' })
  const projectFile = path.join(dataDir, 'projects', `${project.id}.json`)
  const projectRaw = fs.readFileSync(projectFile, 'utf8')
  writeFile(projectFile, `\uFEFF${projectRaw}`)
  const got = await local.api.getProject(project.id)
  assert.equal(got.name, 'BOM 画布')
  assert.equal(got.rev, 1)

  // 3) 库索引带 BOM
  const libBase = path.join(root, 'bomlib')
  const libIndex = path.join(libBase, 'data', 'pose-zh.json')
  writeFile(
    libIndex,
    `\uFEFF${JSON.stringify([{ id: 'B1', 分类: '站姿', 姿势名称: '单手叉腰', 角度: '正面', 缩略图: 'thumbs/B1.jpg' }])}`,
  )
  await local.api.settings({ libRoots: { pose: { index: libIndex, base: libBase } } })
  const poseLib = await local.api.libs('pose')
  assert.equal(poseLib.total, 1, '带 BOM 的库索引也要能解析')
  assert.equal(poseLib.items[0].name, '单手叉腰')

  // 4) 提示词 md 带 BOM：一级标题不能退化成文件名
  const mdDir = path.join(root, 'bomlib_md')
  writeFile(path.join(mdDir, '26-canvas-compose-spec.md'), '\uFEFF# 拼提示词公式\n\n## 生成顺序\n')
  await local.api.settings({ promptLib: mdDir })
  const promptIndex = await local.api.prompts()
  assert.equal(promptIndex.files[0].title, '拼提示词公式')
  assert.equal(promptIndex.files[0].kind, 'spec')

  // 5) 工具本身
  assert.equal(stripBom('\uFEFF{"a":1}'), '{"a":1}')
  assert.equal(stripBom('{"a":1}'), '{"a":1}')
  assert.equal(stripBom(''), '')
})

test('默认即梦地址是生成页（不是首页），其余默认值不变', async () => {
  const root = mkTmp('imgcanvas-defaults-')
  const local = createImgCanvas({ dataDir: path.join(root, 'data'), config: { seedDir: false } })
  const settings = await local.api.settings()
  assert.ok(settings.jimeng.genUrl.includes('/ai-tool/generate'), `默认 genUrl 应是生成页，实际：${settings.jimeng.genUrl}`)
  assert.ok(settings.jimeng.genUrl.includes('type=image'))
  assert.equal(settings.jimeng.cdpPort, 9333)
  assert.equal(settings.yunfei.model, 'gpt-image-2')
  assert.equal(settings.yunfei.hasKey, false)
  assert.equal(settings.channel, 'auto')
  assert.equal(settings.ratio, '3:4')
})

/* ====================================================== 15. standalone 契约 */

test('service 暴露的形状：handle 函数 + api 方法齐全', async () => {
  assert.equal(typeof svc.handle, 'function')
  const expected = [
    'health',
    'settings',
    'listProjects',
    'createProject',
    'getProject',
    'getProjectMeta',
    'deleteProject',
    'applyOps',
    'listCards',
    'getCard',
    'cardOp',
    'compose',
    'listSkills',
    'skillOp',
    'exportSkill',
    'libs',
    'libFile',
    'prompts',
    'promptOp',
    'gen',
    'job',
    'cancel',
    'listAssets',
    'assetOp',
    'assetFile',
    'distillScan',
    'distillApply',
    'clipboardSet',
  ]
  for (const name of expected) assert.equal(typeof svc.api[name], 'function', `api.${name} 缺失`)
})

test('clipboardSet：路径校验挡住穿越、dataURL 校验挡住非法数据，不写系统剪贴板也能测', async () => {
  const bad1 = await svc.api.clipboardSet({ kind: 'image', path: '../cards/x.json' })
  assert.equal(bad1.ok, false, '目录穿越应被拒')
  assert.match(bad1.error, /路径|素材/)

  const bad2 = await svc.api.clipboardSet({ kind: 'image', dataUrl: 'javascript:alert(1)' })
  assert.equal(bad2.ok, false, '非法 dataURL 应被拒')

  const bad3 = await svc.api.clipboardSet({ kind: 'image' })
  assert.equal(bad3.ok, false, '既没路径也没 dataURL 应被拒')

  const text = await svc.api.clipboardSet({ kind: 'text', text: '' })
  assert.equal(text.ok, false, '空文字应被拒')
})

test('角色设定卡：outfit 结构化保留、按系列检索、compose 身份+服装锁死在最前', async () => {
  const card = {
    name: '测试角色', kind: 'character', series: '测试系列', identity: '测试身份',
    outfit: { head: '头饰A', top: '上装B', bottom: '下装C', shoes: '鞋D', accessories: '' },
    palette: ['红 #FF0000'], signature: '标志物', face: '脸E', hair: '发F',
    negative: ['现代便服'], tags: ['cos'],
  }
  const saved = await svc.api.cardOp({ action: 'save', card })
  const id = saved?.card?.id || saved?.id
  assert.ok(id, '保存应返回 id')

  const got = await svc.api.getCard(id)
  assert.equal(got.kind, 'character')
  assert.equal(got.series, '测试系列')
  assert.equal(got.outfit.top, '上装B', '结构化服装不能被压成字符串')
  assert.equal(got.outfit.bottom, '下装C')
  assert.equal(got.signature, '标志物')

  const bySeries = await svc.api.listCards({ series: '测试系列' })
  assert.ok(bySeries.items.some((x) => x.id === id), 'series 筛选能命中')

  const composed = await svc.api.compose({ cardId: id, fields: { scene: '在咖啡厅自拍' } })
  assert.equal(composed.template, 'CHARACTER', '角色卡走专用骨架')
  assert.match(composed.text.split('\n')[0], /角色：测试角色/, '身份排第一句')
  assert.match(composed.text, /上装B/, '专属服装进提示词')
  assert.match(composed.text, /不得替换为现代便服/, '明确锁死服装')
  assert.ok(composed.text.indexOf('上装B') < composed.text.indexOf('在咖啡厅自拍'),
    '服装必须排在场景前面')
  assert.ok(composed.text.indexOf('在咖啡厅自拍') > 0, '这次临时给的场景也带上了')
})
