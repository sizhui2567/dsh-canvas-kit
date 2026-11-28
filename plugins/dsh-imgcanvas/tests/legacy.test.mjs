/**
 * tests/legacy.test.mjs — aigc 兼容后端 + 页面补丁的回归测试。
 *
 *   node tests/legacy.test.mjs          （或 node --test tests/legacy.test.mjs）
 *
 * 全部用临时数据目录，不碰 ~/.dsh-imgcanvas。
 * 素材库四项默认指向本机真实目录（<libs>/costume|faces|aigc\pose-depth-gallery）；
 * 索引缺失时后端必须降级成空列表而不是抛错 —— 这条单独用假 libRoots 验。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createLegacy } from '../server/legacy.mjs'
import { buildLegacyHtml } from '../tools/legacy-patch.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
const API = '/imgcanvas/api/legacy'

/* ------------------------------------------------------------ 小工具 */

const TMP_DIRS = []

function tmpDir(tag = 'legacy') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `imgcanvas-${tag}-`))
  TMP_DIRS.push(dir)
  return dir
}

// 跑完把临时数据目录收拾干净（含 242MB 级的测试存档和版本快照）
after(() => {
  for (const dir of TMP_DIRS.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* Windows 上偶尔被占用，留着也不影响下一个用例 */
    }
  }
})

/** 起一个真 http 服务，把请求交给 legacy.handle（等价 Host 插件的挂载方式）。 */
async function serve(legacy) {
  const server = http.createServer((req, res) => legacy.handle(req, res))
  server.requestTimeout = 0
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  return {
    base,
    url: (p = '') => base + API + p,
    async get(p) {
      const res = await fetch(base + API + p)
      return { status: res.status, headers: res.headers, json: await res.json().catch(() => null), text: null }
    },
    async post(p, body, raw = false) {
      const res = await fetch(base + API + p, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: raw ? body : JSON.stringify(body),
      })
      const text = await res.text()
      let json = null
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
      return { status: res.status, json, text }
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 临时改环境变量（createLegacy 在构造时读 env）。 */
async function withEnv(patch, fn) {
  const saved = {}
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = String(v)
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

/** 一份「像真的」工程：中文提示词 + base64 图片 + 技能。 */
function makeDoc({ cards = 1, pad = 0, tag = 'A' } = {}) {
  const list = []
  for (let i = 0; i < cards; i++) {
    list.push({
      id: 'k_' + i,
      x: 10 * i,
      y: 20 * i,
      prompt: `赛博少女 · ${tag} · 第 ${i + 1} 张`,
      dataUrl: 'data:image/png;base64,' + PNG,
      pad: pad ? 'A'.repeat(pad) : undefined,
    })
  }
  return {
    canvases: [{ id: 'cv_' + tag, name: '画布 ' + tag, cards: list, cam: { x: 0, y: 0, k: 1 } }],
    skills: [{ id: 'sk_1', name: '通用扩写', systemPrompt: '你是提示词工程师。' }],
    activeSkillId: 'sk_1',
  }
}

/* ------------------------------------------------- /meta /save /load */

test('createLegacy 暴露 handle；空数据目录下 /meta 返回 ok:true + exists:false', async () => {
  const dataDir = tmpDir('meta')
  const legacy = createLegacy({ dataDir })
  assert.equal(typeof legacy.handle, 'function')
  // 数据目录必须自己建出 legacy/ 子目录（不写到 dataDir 根下）
  assert.ok(fs.existsSync(path.join(dataDir, 'legacy')))

  const s = await serve(legacy)
  try {
    const meta = await s.get('/meta')
    assert.equal(meta.status, 200)
    assert.equal(meta.json.ok, true)
    assert.equal(meta.json.exists, false)
    assert.equal(meta.json.rev, null)
    assert.equal(meta.json.file, 'legacy/workspace.json')
    assert.deepEqual(meta.json.versions, [])
    assert.equal(meta.json.cards, 0)
  } finally {
    await s.close()
  }
})

test('/save 后 /load 原样读回（含中文与 base64，流式包装不破 JSON）', async () => {
  const dataDir = tmpDir('save')
  const legacy = createLegacy({ dataDir })
  const s = await serve(legacy)
  try {
    const doc = makeDoc({ cards: 2, pad: 2 * 1024 * 1024 })
    const saved = await s.post('/save?snapshot=none', doc)
    assert.equal(saved.status, 200)
    assert.equal(saved.json.ok, true)
    assert.equal(saved.json.cards, 2)
    assert.equal(saved.json.canvases, 1)
    assert.equal(saved.json.skills, 1)
    assert.ok(saved.json.rev, 'save 要回 rev')
    assert.equal(saved.json.snapshot, null)
    assert.equal(saved.json.snapshotSkipped, '本次不建快照')

    // 落盘位置：<dataDir>/legacy/workspace.json（不是 dataDir 根）
    const file = path.join(dataDir, 'legacy', 'workspace.json')
    assert.ok(fs.existsSync(file))
    assert.ok(fs.statSync(file).size > 2 * 1024 * 1024)

    const load = await s.get('/load')
    assert.equal(load.status, 200)
    assert.equal(load.json.ok, true)
    assert.equal(load.json.version, null)
    assert.equal(load.json.rev, saved.json.rev)
    assert.deepEqual(load.json.data, doc, '读回来的工程必须和存进去的一模一样')

    const meta = await s.get('/meta')
    assert.equal(meta.json.exists, true)
    assert.equal(meta.json.cards, 2)
    assert.equal(meta.json.rev, saved.json.rev)
    assert.ok(meta.json.savedAt)
  } finally {
    await s.close()
  }
})

test('空画布不许覆盖整份存档（knownCards 保护），allowEmpty=1 才放行并抄一份备份', async () => {
  const dataDir = tmpDir('guard')
  const legacy = createLegacy({ dataDir })
  const s = await serve(legacy)
  try {
    const first = await s.post('/save?snapshot=none', makeDoc({ cards: 3, tag: 'X' }))
    assert.equal(first.status, 200)
    assert.equal(first.json.cards, 3)

    const empty = { canvases: [{ id: 'cv_empty', cards: [] }], skills: [], activeSkillId: '' }
    const refused = await s.post('/save?snapshot=none', empty)
    assert.equal(refused.status, 409)
    assert.equal(refused.json.refused, true)
    assert.equal(refused.json.guardCards, 3)

    const still = await s.get('/load')
    assert.equal(still.json.data.canvases[0].cards.length, 3, '被拒绝的保存不能动存档')

    const forced = await s.post('/save?snapshot=force&allowEmpty=1', empty)
    assert.equal(forced.status, 200)
    assert.equal(forced.json.ok, true)
    assert.ok(forced.json.rescued, '清空前必须抄一份旧存档进版本目录')
    assert.match(forced.json.rescued, /^workspace-\d{8}-\d{6}(-\d+)?\.json$/)

    const after = await s.get('/load')
    assert.equal(after.json.data.canvases[0].cards.length, 0)

    // 版本目录里确实有那份救援快照，且能读回来
    const meta = await s.get('/meta')
    const files = meta.json.versions.map((v) => v.file)
    assert.ok(files.includes(forced.json.rescued))
    const back = await s.get('/load?v=' + encodeURIComponent(forced.json.rescued))
    assert.equal(back.json.ok, true)
    assert.equal(back.json.version, forced.json.rescued)
    assert.equal(back.json.rev, null, '读历史版本时 rev 为 null（aigc 口径）')
    assert.equal(back.json.data.canvases[0].cards.length, 3)
  } finally {
    await s.close()
  }
})

test('版本快照按 aigc 命名生成并按 MAX_VERSIONS 裁剪', async () => {
  await withEnv({ LEGACY_MAX_VERSIONS: 3 }, async () => {
    const dataDir = tmpDir('ver')
    const legacy = createLegacy({ dataDir })
    const s = await serve(legacy)
    try {
      for (let i = 1; i <= 6; i++) {
        const r = await s.post('/save?snapshot=force', makeDoc({ cards: i, tag: 'V' + i }))
        assert.equal(r.status, 200)
        assert.ok(r.json.snapshot && r.json.snapshot.file)
        assert.match(r.json.snapshot.file, /^workspace-\d{8}-\d{6}(-\d+)?\.json$/)
      }
      const meta = await s.get('/meta')
      assert.equal(meta.json.versions.length, 3, 'prune 之后只剩 3 份')
      assert.equal(meta.json.maxVersions, 3)
      assert.ok(meta.json.versionsBytes > 0)
      const onDisk = fs.readdirSync(path.join(dataDir, 'legacy', 'versions')).filter((n) => n.endsWith('.json'))
      assert.equal(onDisk.length, 3)

      // 版本名不合法 → 400（挡路径穿越）
      const bad = await s.get('/load?v=' + encodeURIComponent('../workspace.json'))
      assert.equal(bad.status, 400)
      assert.equal(bad.json.ok, false)

      // prune 接口可以只留 1 份
      const pruned = await s.post('/versions/prune', { keep: 1 })
      assert.equal(pruned.json.ok, true)
      assert.equal(pruned.json.versions, 1)
      assert.equal(pruned.json.removed, 2)
    } finally {
      await s.close()
    }
  })
})

/* ------------------------------------------------------------ /keys */

test('/keys GET/POST 往返 + /keys/text 明文 + 内容没变不重写', async () => {
  const dataDir = tmpDir('keys')
  const legacy = createLegacy({ dataDir })
  const s = await serve(legacy)
  try {
    const empty = await s.get('/keys')
    assert.equal(empty.json.ok, true)
    assert.equal(empty.json.exists, false)

    const payload = {
      groups: [
        { group: '01', label: '主号', key: 'sk-test-primary' },
        { group: '4', label: '', key: 'sk-test-backup' },
      ],
      llm: { base: 'https://api.deepseek.com/v1', model: 'deepseek-flash', key: 'sk-test-llm' },
    }
    const post = await s.post('/keys', payload)
    assert.equal(post.status, 200)
    assert.equal(post.json.ok, true)
    assert.equal(post.json.groups, 2)
    assert.equal(post.json.file, 'legacy/密钥备份.txt')

    const got = await s.get('/keys')
    assert.equal(got.json.exists, true)
    assert.equal(got.json.groups.length, 2)
    assert.equal(got.json.groups[0].key, 'sk-test-primary')
    assert.equal(got.json.groups[0].label, '主号')
    assert.equal(got.json.llm.model, 'deepseek-flash')
    assert.equal(got.json.history, 0)

    const txtRes = await fetch(s.url('/keys/text'))
    assert.equal(txtRes.status, 200)
    const txt = await txtRes.text()
    assert.match(txt, /API 密钥备份/)
    assert.match(txt, /sk-test-primary/)
    assert.match(txt, /sk-test-llm/)
    assert.ok(fs.existsSync(path.join(dataDir, 'legacy', 'keys-backup.json')))
    assert.ok(fs.existsSync(path.join(dataDir, 'legacy', '密钥备份.txt')))

    // 一模一样再存一次 → unchanged（不刷时间戳、不堆历史）
    const again = await s.post('/keys', payload)
    assert.equal(again.json.unchanged, true)

    // 改了内容 → 上一版进历史（最多 10 版）
    const changed = await s.post('/keys', { ...payload, groups: [{ group: '01', key: 'sk-test-v2' }] })
    assert.equal(changed.json.history, 1)

    // 没有任何密钥 → 400
    const bad = await s.post('/keys', { groups: [], llm: {} })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.ok, false)
  } finally {
    await s.close()
  }
})

/* ------------------------------------------------------ 素材库 /libs */

test('/libs/{pose,costume,face,depth} 保持 aigc 原始返回形状', async () => {
  const dataDir = tmpDir('libs')
  const legacy = createLegacy({ dataDir })
  const s = await serve(legacy)
  try {
    for (const kind of ['pose', 'costume', 'face', 'depth']) {
      const r = await s.get('/libs/' + kind)
      assert.equal(r.status, 200, kind + ' 必须 200')
      const j = r.json
      assert.equal(j.ok, true, kind + ' 要有 ok:true')
      assert.ok(Array.isArray(j.items), kind + ' 要有 items 数组')
      assert.equal(typeof j.total, 'number', kind + ' 要有 total')
      assert.ok('facets' in j, kind + ' 要有 facets')
      if (!j.degraded) {
        assert.ok(j.items.length > 0, kind + ' 索引在本机存在时不该是空的')
        assert.equal(j.items.length, j.total)
      }
    }

    // 逐字段形状：页面靠这些字段名检索 / 拼图
    const pose = (await s.get('/libs/pose')).json
    assert.deepEqual(Object.keys(pose.items[0]).sort(), ['angle', 'cat', 'id', 'name', 'sys', 'thumb'])
    const costume = (await s.get('/libs/costume')).json
    assert.deepEqual(
      Object.keys(costume.items[0]).sort(),
      ['cat', 'colors', 'details', 'id', 'img', 'items', 'kw', 'thumb', 'title'],
    )
    const depth = (await s.get('/libs/depth')).json
    assert.deepEqual(Object.keys(depth.items[0]).sort(), ['angle', 'cat', 'id', 'img', 'name', 'no', 'orig', 'sys', 'thumb'])
    const face = (await s.get('/libs/face')).json
    assert.ok(face.cache && typeof face.cache.count === 'number' && typeof face.cache.mb === 'number')
  } finally {
    await s.close()
  }
})

test('库索引缺失时降级成空列表而不是抛错', async () => {
  const dataDir = tmpDir('libs-missing')
  const nope = path.join(dataDir, 'no-such-lib')
  const legacy = createLegacy({ dataDir, libRoots: { costume: nope, face: nope, depth: nope } })
  const s = await serve(legacy)
  try {
    for (const kind of ['pose', 'costume', 'face', 'depth']) {
      const r = await s.get('/libs/' + kind)
      assert.equal(r.status, 200)
      assert.equal(r.json.ok, true, kind + ' 缺索引也要 ok:true（页面按 items 渲染）')
      assert.deepEqual(r.json.items, [])
      assert.equal(r.json.total, 0)
      assert.equal(r.json.degraded, true)
      assert.ok(r.json.warning)
    }
  } finally {
    await s.close()
  }
})

/* ---------------------------------------------- 安全：穿越 / 超大 body */

test('素材库路径穿越被拒绝，且读不到别的文件', async () => {
  const dataDir = tmpDir('trav')
  const legacy = createLegacy({ dataDir })
  const s = await serve(legacy)
  try {
    // 先放一份密钥备份，确认穿越拿不到它
    await s.post('/keys', { groups: [{ group: '01', key: 'sk-secret-should-not-leak' }] })

    // 编码过的 ../ ：URL 规范化不会吃掉它，交给后端显式拒绝
    const enc = await fetch(s.url('/assets/pose/%2e%2e%2f%2e%2e%2fkeys-backup.json'))
    assert.equal(enc.status, 403, '带 ../ 的素材路径必须 403')
    const body = await enc.text()
    assert.ok(!body.includes('sk-secret-should-not-leak'))

    // 裸 ../ 会被 URL 规范化成一层目录（这里落到不存在的文件上 → 404，反正读不到东西）
    const plain = await fetch(s.url('/assets/pose/../../../keys-backup.json'))
    assert.ok([403, 404].includes(plain.status))
    assert.ok(!(await plain.text()).includes('sk-secret-should-not-leak'))

    // 面部库原图 id 非法 → 400
    const badId = await fetch(s.url('/assets/face-full/..%2f..%2fetc%2fpasswd'))
    assert.ok([400, 403].includes(badId.status))
  } finally {
    await s.close()
  }
})

test('超过 body 上限的保存被 413 拒绝', async () => {
  await withEnv({ LEGACY_MAX_BODY_MB: 0.02 }, async () => {
    const dataDir = tmpDir('big')
    const legacy = createLegacy({ dataDir })
    const s = await serve(legacy)
    try {
      const big = JSON.stringify(makeDoc({ cards: 1, pad: 200 * 1024 })) // ≈200KB > 20KB 上限
      const r = await s.post('/save?snapshot=none', big, true)
      assert.equal(r.status, 413)
      assert.equal(r.json.ok, false)
      assert.match(r.json.error, /上限/)
      assert.ok(!fs.existsSync(path.join(dataDir, 'legacy', 'workspace.json')), '被拒的保存不能落盘')
    } finally {
      await s.close()
    }
  })
})

test('baseRev 乐观锁：版本对不上回 409 conflict', async () => {
  const dataDir = tmpDir('rev')
  const legacy = createLegacy({ dataDir })
  const s = await serve(legacy)
  try {
    const first = await s.post('/save?snapshot=none', makeDoc({ cards: 2, tag: 'R1' }))
    assert.equal(first.status, 200)
    // 拿一个假的旧 rev 去写
    const stale = await fetch(s.url('/save?snapshot=none&baseRev=1-1'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeDoc({ cards: 5, tag: 'R2' })),
    })
    assert.equal(stale.status, 409)
    const sj = await stale.json()
    assert.equal(sj.conflict, true)
    assert.equal(sj.rev, first.json.rev)
    const still = await s.get('/load')
    assert.equal(still.json.data.canvases[0].cards.length, 2)
  } finally {
    await s.close()
  }
})

/* ------------------------------------------------ /models（页面刷新模型） */

test('/models 拉上游成功：精简形状 + 永远带即梦，且 10 分钟内走缓存', async () => {
  const dataDir = tmpDir('models')
  // 迁移后的 keys-backup.json：第一个非空 key 就是上游要用的
  fs.mkdirSync(path.join(dataDir, 'legacy'), { recursive: true })
  fs.writeFileSync(
    path.join(dataDir, 'legacy', 'keys-backup.json'),
    JSON.stringify({ updatedAt: '2026-01-01 00:00:00', groups: [{ group: '01', label: '', key: 'sk-upstream-test' }], llm: {}, history: [] }),
    'utf8',
  )

  let hits = 0
  let seenAuth = ''
  const stub = http.createServer((req, res) => {
    hits++
    seenAuth = String(req.headers.authorization || '')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    // 故意塞一堆计费/限额字段：后端不许透传
    res.end(
      JSON.stringify({
        object: 'list',
        data: [
          { id: 'gpt-image-2', object: 'model', owned_by: 'x', billing: { price: 0.04 }, limits: { rpm: 10 } },
          { id: 'nano-banana-pro-image', object: 'model' },
          { id: 'Some-Video-Model', object: 'model' },
        ],
      }),
    )
  })
  await new Promise((r) => stub.listen(0, '127.0.0.1', r))
  const stubPort = stub.address().port

  try {
    await withEnv({ LEGACY_MODELS_ENDPOINT: `http://127.0.0.1:${stubPort}/v1/models` }, async () => {
      const legacy = createLegacy({ dataDir })
      const s = await serve(legacy)
      try {
        const r = await s.get('/models')
        assert.equal(r.status, 200)
        assert.equal(r.json.ok, true)
        assert.equal(r.json.source, 'live')
        assert.equal(seenAuth, 'Bearer sk-upstream-test')
        assert.equal(hits, 1)

        const items = r.json.items
        assert.ok(Array.isArray(items))
        const ids = items.map((m) => m.id)
        assert.ok(ids.includes('gpt-image-2'))
        assert.ok(ids.includes('nano-banana-pro-image'))
        assert.ok(ids.includes('jimeng-free'), '永远带上即梦 0 积分')
        const jimeng = items.find((m) => m.id === 'jimeng-free')
        assert.equal(jimeng.type, 'jimeng')
        assert.match(jimeng.label, /即梦/)

        // 每一项只有 4 个键（不透传计费字段）
        for (const it of items) assert.deepEqual(Object.keys(it).sort(), ['id', 'label', 'note', 'type'])
        assert.ok(!JSON.stringify(r.json).includes('billing'))

        // 第二次：内存缓存，不再打上游
        const r2 = await s.get('/models')
        assert.equal(r2.json.source, 'live')
        assert.equal(hits, 1, '10 分钟缓存内不该再请求上游')
      } finally {
        await s.close()
      }
    })
  } finally {
    await new Promise((r) => stub.close(r))
  }
})

test('/models 拉不到时回 fallback 老三样 + 即梦 + 一句 warning', async () => {
  const dataDir = tmpDir('models-fb')
  try {
    // 指向一个必然连不上的端口
    await withEnv({ LEGACY_MODELS_ENDPOINT: 'http://127.0.0.1:1/v1/models', LEGACY_MODELS_TIMEOUT_MS: 1500 }, async () => {
      const legacy = createLegacy({ dataDir })
      const s = await serve(legacy)
      try {
        const r = await s.get('/models')
        assert.equal(r.status, 200)
        assert.equal(r.json.ok, true)
        assert.equal(r.json.source, 'fallback')
        assert.ok(r.json.warning)
        const ids = r.json.items.map((m) => m.id)
        for (const id of ['gpt-image-2', 'gemini-3-pro-image-preview', 'gemini-3.1-flash-image-preview', 'jimeng-free']) {
          assert.ok(ids.includes(id), '兜底列表要有 ' + id)
        }
        // 没配密钥也一样是 fallback，不是 500
        assert.ok(!JSON.stringify(r.json).includes('ECONNREFUSED'), '不要把上游报错原文发给页面')
      } finally {
        await s.close()
      }
    })
  } finally {
    /* 清理 */
  }
})

/* -------------------------------------------------------- 页面补丁产物 */

test('app/legacy.html 存在、前缀与文案对、没有写死 gpt-image-2、脚本语法可解析', () => {
  const htmlPath = path.join(PLUGIN_DIR, 'app', 'legacy.html')
  assert.ok(fs.existsSync(htmlPath), '先跑 node tools/legacy-patch.mjs')
  const html = fs.readFileSync(htmlPath, 'utf8')

  assert.ok(html.includes('/imgcanvas/api/legacy/'), '接口前缀要改成插件路径')
  assert.ok(html.includes("'/imgcanvas/api/legacy/assets/"), '素材库图片也要走插件路径')
  assert.ok(!/model: 'gpt-image-2'/.test(html), '不许再写死 gpt-image-2')
  assert.ok(!/fd\.append\('model', 'gpt-image-2'\)/.test(html), 'multipart 那处也不许写死')
  assert.ok(html.includes('jimeng-free'), '要有即梦 0 积分模型')
  assert.ok(html.includes('async function callJimeng'), '要有 callJimeng 实现')
  assert.ok(html.includes("'/imgcanvas/api/gen'"), 'callJimeng 要调插件 /gen')
  assert.ok(html.includes("'/imgcanvas/api/job?jid='"), 'callJimeng 要轮询插件 /job')
  assert.ok(html.includes("'/imgcanvas/api/assets'"), '参考图要先把 dataURL 传到素材库')
  assert.ok(html.includes("'/imgcanvas/api/legacy/models'"), '刷新模型要问 legacy/models')
  assert.equal((html.match(/<title>生图画布 · AI 图像工作台<\/title>/g) || []).length, 1)
  assert.ok(html.includes('<span>生图画布</span>'), '顶部 logo 文案要换')
  assert.ok(html.includes("return 'http://127.0.0.1:3210'") === false, 'SERVER_BASE 不许再指 3210')
  assert.ok(!html.includes('/imgcanvas/api/legacy/imgcanvas/api/legacy/'), '前缀不许叠两层')

  // 每个内联 <script> 块都交给 V8 解析：语法错会在这里炸（不执行）
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  assert.ok(scripts.length >= 2, '页面里要有主脚本 + emb-boot 脚本')
  scripts.forEach((code, i) => {
    assert.doesNotThrow(() => new vm.Script(code, { filename: `legacy.html#script-${i}` }), `第 ${i + 1} 个内联脚本必须语法正确`)
  })
})

test('窄栏紧凑模式（embed）：类名定义、?embed=1 判定、队列胶囊、尺寸同步都在，且全屏零污染', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // 1) 样式块存在，且规则全部挂在 body.embed 下
  const css = /<style id="emb-css">([\s\S]*?)<\/style>/.exec(html)
  assert.ok(css, '要有 <style id="emb-css">')
  const cssBody = css[1]
  assert.ok(cssBody.includes('body.embed .topbar'), '顶栏紧凑规则')
  assert.ok(cssBody.includes('body.embed .canvasbar'), '第二条工具栏单行滚动')
  assert.ok(cssBody.includes('body.embed .bottombar'), '底部生成条紧凑')
  assert.ok(cssBody.includes('body.embed .canvas'), '画布只占两栏之间')
  assert.ok(cssBody.includes('min(92vw, 420px)'), '抽屉宽度收进 420px')
  assert.ok(cssBody.includes('resize: vertical'), '队列浮层可拖高')
  assert.ok(/body\.embed #embQueuePill/.test(cssBody), '队列胶囊样式')
  assert.ok(cssBody.includes('body.embed #embDock'), '右下角 dock（胶囊 + 最近）')
  assert.ok(cssBody.includes('body.embed #embRecent'), '「最近」按钮样式')
  // `body.embed` 只许出现在我们新加的两份样式里（原始 aigc 样式表里一条都不许有，
  // 否则全屏模式会跟着变）
  const origCss = /<style>([\s\S]*?)<\/style>/.exec(html)
  assert.ok(origCss, '要有原始 aigc 的 <style>')
  assert.ok(!origCss[1].includes('body.embed'), '原始样式表里不许出现 body.embed')
  const setCssBlock = /<style id="set-css">([\s\S]*?)<\/style>/.exec(html)
  assert.ok(setCssBlock, '要有 <style id="set-css">（图集）')
  for (const block of [cssBody, setCssBlock[1]]) {
    const embedRules = block.match(/body\.embed[^{]*\{/g) || []
    assert.ok(embedRules.every((r) => /^body\.embed/.test(r.trim())), 'body.embed 规则必须以 body.embed 开头')
  }

  // 2) 判定逻辑：?embed=1 或 innerWidth < 860，并监听 resize
  assert.ok(html.includes("qs.get('embed')"), '要读 URL 的 embed 参数')
  assert.ok(html.includes("flag === '1'"), '?embed=1')
  assert.ok(html.includes('var NARROW = 860;'), '窄栏阈值 860')
  assert.ok(html.includes('window.innerWidth < NARROW'), '窄窗口也进 embed')
  assert.ok(html.includes("body.classList.toggle('embed', on)"), '要挂/摘 embed 类')
  assert.ok(/addEventListener\('resize'/.test(html), '要监听 resize 切换')
  assert.ok(html.includes("body.classList.toggle('emb-q-open')"), '胶囊点击开合浮层')

  // 3) 队列面板默认收起：embed 下 #qPanel 默认 display:none，点开才显示
  assert.ok(cssBody.includes('body.embed #qPanel { display: none !important; }'), 'embed 下队列默认收起')
  assert.ok(cssBody.includes('body.embed.emb-q-open #qPanel'), '点开才显示')

  // 4) 尺寸同步
  assert.ok(html.includes("body.style.setProperty('--emb-top'"), '要把顶栏高度写进 --emb-top')
  assert.ok(html.includes("body.style.setProperty('--emb-bottom'"), '要把生成条高度写进 --emb-bottom')
  assert.ok(html.includes('ResizeObserver'), '生成条高度变化要跟着同步')

  // 5) 不要把原来的常驻 340px 侧栏带进窄栏
  assert.ok(!cssBody.includes('width: 340px'), '窄栏里不许有 340px 常驻侧栏')
})

test('embed 舒适缩放：只框最后 9 张、夹到 [0.55,1.2]、按画布记 localStorage、不写存档', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // 1) 不再用 fitView 全览，改成「最后 N 张 + 夹取」
  assert.ok(html.includes('function fitAdaptive'), '要有舒适缩放 fitAdaptive')
  assert.ok(!html.includes('function fitOnce'), 'fitOnce（全览适应）应当已被 fitAdaptive 取代')
  assert.ok(html.includes('var RECENT_N = 9;'), '只框最后 9 张')
  assert.ok(html.includes('var MIN_SCALE = 0.55;'), '缩放下限 0.55')
  assert.ok(html.includes('var MAX_SCALE = 1.2;'), '缩放上限 1.2')
  assert.ok(
    html.includes('Math.min(MAX_SCALE, Math.max(MIN_SCALE, s))'),
    'scale 必须夹到 [0.55, 1.2]',
  )
  assert.ok(html.includes('cards.slice(Math.max(0, cards.length - RECENT_N))'), '取数组尾部 N 张')
  // 视口中心对准包围盒中心
  assert.ok(html.includes('r.width / 2 - (box.x + box.w / 2) * s'), '水平对准包围盒中心')
  assert.ok(html.includes('r.height / 2 - (box.y + box.h / 2) * s'), '垂直对准包围盒中心')
  // 自动适应期间不调 fitView（全屏那个函数）
  const adaptive = /function fitAdaptive\(\)[\s\S]*?\n  \}/.exec(html)
  assert.ok(adaptive, 'fitAdaptive 函数体要在')
  assert.ok(!adaptive[0].includes('fitView('), 'fitAdaptive 里不许再调 fitView（那就又是 8% 全览）')

  // 2) 按画布 id 记 localStorage
  assert.ok(html.includes("var CAM_KEY = 'emb_cam_';"), 'localStorage key 前缀 emb_cam_')
  assert.ok(html.includes("function camKey() { return CAM_KEY + (activeCanvasId() || 'default'); }"), 'key = emb_cam_<canvasId>')
  assert.ok(html.includes('localStorage.setItem(camKey()'), '要写 emb_cam_<id>')
  assert.ok(html.includes('localStorage.getItem(camKey())'), '要读 emb_cam_<id>')
  assert.ok(html.includes('function entryApply'), '进 embed / 切画布要先恢复记录')
  assert.ok(html.includes('var saved = readCam();'), '有记录就恢复，不再重算')
  // 用户点「适应」照常全览并更新记录
  assert.ok(html.includes("fitBtn.addEventListener('click'"), '要挂 适应 按钮')
  assert.ok(html.includes('setTimeout(writeCam, 0);'), '点适应后把新视角记下来')

  // 3) 「最近」按钮：跳到最新一张、100%
  assert.ok(html.includes("recentBtn.id = 'embRecent'"), '要有「最近」按钮')
  assert.ok(html.includes('function jumpRecent'), '要有 jumpRecent')
  assert.ok(html.includes('var s = 1;                                   // 保 100%'), '最近按钮保 100% 缩放')
  assert.ok(html.includes("recentBtn.addEventListener('click', jumpRecent)"), '绑上点击')

  // 4) 自动视角不写存档：闸门（计数式）+ persist() 首行短路
  assert.ok(html.includes('window.__embSkipPersist'), '要有 __embSkipPersist 开关')
  assert.ok(html.includes('function guardOn()'), '闸门要能关')
  assert.ok(html.includes('function guardOff()'), '闸门要能开')
  assert.ok(html.includes('function quiet(fn) { guardOn(); try { return fn(); } finally { guardOff(); } }'), '自动适应用 quiet 包住')
  // 载入流程里 applyProjectData() 末尾也会 fitView+persist，所以进 embed 就要关闸
  assert.ok(html.includes('function holdWrites()'), '进 embed 先关闸')
  assert.ok(html.includes('function releaseWrites()'), '用户动手后放行')
  assert.ok(html.includes("['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach"), '用户一动手就放行（别长期堵住保存）')
  assert.ok(html.includes('setTimeout(releaseWrites, 30000)'), '30 秒兜底放行')
  assert.match(
    html,
    /function persist\(\) \{\s*\n\s*if \(window\.__embSkipPersist\) return;/,
    'persist() 第一行必须短路掉 embed 自动视角（否则一进页面就写盘）',
  )
})

/* ------------------------------------------------ LLM 代理（文本模型） */

/** 一个假的 OpenAI 兼容上游：按请求里的 model 字段切换行为。 */
async function startLlmStub() {
  const state = {
    lastBody: null,
    hits: 0,
    auth: '',
    failModels: false,
    hang: false,
    forceStatus: 0, // 强制 chat/completions 回某个 HTTP 状态（401 / 500 …）
    modelsHits: 0,
    chatHits: 0,
    authLog: [],
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      state.hits++
      state.auth = String(req.headers.authorization || '')
      state.authLog.push(state.auth)
      if (url.pathname.endsWith('/models')) {
        state.modelsHits++
        if (state.failModels || state.hang) {
          res.writeHead(503, { 'Content-Type': 'application/json' })
          return res.end(JSON.stringify({ error: { message: 'stub models down' } }))
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-a', display_name: 'Stub A' }, { id: 'stub-b' }] }))
      }
      state.chatHits++
      if (state.hang) return // 永不返回，用来测超时
      let body = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        body = {}
      }
      state.lastBody = body
      const model = String(body.model || '')
      if (state.forceStatus) {
        res.writeHead(state.forceStatus, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: state.forceStatus === 401 ? 'invalid api key' : 'stub exploded' } }))
      }
      if (model === 'fail-402') {
        res.writeHead(402, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'Insufficient Balance (request_id: abc123)' } }))
      }
      if (model === 'fail-image') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'this model does not support image input' } }))
      }
      if (model === 'echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ model: 'stub-echo', choices: [{ message: { content: JSON.stringify(body) } }] }))
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ model: model || 'stub-default', choices: [{ message: { content: '窗边的少女侧身坐着。' } }] }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { state, port: server.address().port, close: () => new Promise((r) => server.close(r)) }
}

test('LLM 代理：三级降级、多模态透传、402 → INSUFFICIENT_BALANCE、日志与响应都不带 key', async () => {
  const dataDir = tmpDir('llm')
  const gw = await startLlmStub() // 当 DSH 网关用
  const st = await startLlmStub() // 当「设置里配的 LLM」用
  const KEY = 'sk-test-gateway-secret-123'
  const logs = []
  const env = {
    LEGACY_LLM_GATEWAY: `http://127.0.0.1:${gw.port}/v1`,
    MAGPIE_GATEWAY_KEY: KEY,
    LEGACY_LLM_MODEL: 'stub-gateway-model',
    LEGACY_MODELS_CACHE_MS: 0,
  }
  try {
    await withEnv(env, async () => {
      const legacy = createLegacy({ dataDir, log: (m) => logs.push(String(m)) })
      const s = await serve(legacy)
      try {
        // ---- 1) 转发成功（只有网关这一级）
        const r1 = await s.post('/llm', { messages: [{ role: 'user', content: '用一句话描写窗边的少女' }], temperature: 0.7 })
        assert.equal(r1.status, 200)
        assert.equal(r1.json.ok, true)
        assert.equal(r1.json.text, '窗边的少女侧身坐着。')
        assert.equal(r1.json.upstream, 'dsh-gateway')
        assert.equal(r1.json.modelUsed, 'stub-gateway-model', '没指定 model 就用网关默认模型')
        assert.ok(r1.json.ms >= 0)
        assert.equal(gw.state.auth, 'Bearer ' + KEY, '服务端拿网关 key 去请求')
        assert.equal(gw.state.lastBody.temperature, 0.7, 'temperature 透传')

        // ---- 2) 多模态 content 原样透传（带图改词就是这种结构）
        const img = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='
        const multi = [
          { type: 'text', text: '按这张图改提示词' },
          { type: 'image_url', image_url: { url: img } },
        ]
        const r2 = await s.post('/llm', { messages: [{ role: 'user', content: multi }], model: 'echo', temperature: 0.3 })
        assert.equal(r2.json.ok, true)
        const echoed = JSON.parse(r2.json.text)
        assert.equal(JSON.stringify(echoed.messages[0].content), JSON.stringify(multi), '多模态数组必须原样透传')
        assert.equal(echoed.messages[0].content[1].image_url.url, img, '图 URL 不变')
        assert.equal(echoed.model, 'echo', '显式 model 优先')

        // ---- 3) 402 → INSUFFICIENT_BALANCE（人话 + 不说上游原文 + 不带 key）
        const r3 = await s.post('/llm', { messages: [{ role: 'user', content: 'hi' }], model: 'fail-402' })
        assert.equal(r3.status, 200)
        assert.equal(r3.json.ok, false)
        assert.equal(r3.json.error.code, 'INSUFFICIENT_BALANCE')
        assert.match(r3.json.error.message, /余额不足/)
        assert.match(r3.json.error.message, /DSH 网关/)
        assert.ok(Array.isArray(r3.json.error.attempts) && r3.json.error.attempts.length >= 1, '要能看出试了哪几级')
        assert.ok(!JSON.stringify(r3.json).includes(KEY), '响应里绝不能出现 key')
        assert.ok(!JSON.stringify(r3.json).includes('sk-test'), '响应里绝不能出现 key 片段')

        // ---- 4) 不支持看图 → VISION_UNSUPPORTED 且文案提示换模型
        const r4 = await s.post('/llm', { messages: [{ role: 'user', content: multi }], model: 'fail-image' })
        assert.equal(r4.json.ok, false)
        assert.equal(r4.json.error.code, 'VISION_UNSUPPORTED')
        assert.match(r4.json.error.message, /不支持看图|换一个支持视觉的模型/)

        // ---- 5) 空 messages → BAD_REQUEST
        const r5 = await s.post('/llm', { messages: [] })
        assert.equal(r5.json.ok, false)
        assert.equal(r5.json.error.code, 'BAD_REQUEST')

        // ---- 6) 日志里不许出现 key
        const logText = logs.join('\n')
        assert.ok(logs.length > 0, '应当有日志')
        assert.ok(!logText.includes(KEY), '日志里绝不能出现 key')
        assert.ok(logText.includes('legacy/llm'), '日志要能看出是 LLM 代理')

        // ---- 7) 优先级：设置里配了就先用它（tier 1 压过网关）
        fs.writeFileSync(
          path.join(dataDir, 'settings.json'),
          JSON.stringify({ llm: { baseUrl: `http://127.0.0.1:${st.port}/v1`, model: 'settings-model', key: 'sk-settings-own-key' } }),
          'utf8',
        )
        const r7 = await s.post('/llm', { messages: [{ role: 'user', content: 'hi' }] })
        assert.equal(r7.json.ok, true)
        assert.equal(r7.json.upstream, 'settings', 'settings 优先')
        assert.equal(r7.json.modelUsed, 'settings-model')
        assert.equal(st.state.auth, 'Bearer sk-settings-own-key')
        fs.unlinkSync(path.join(dataDir, 'settings.json'))

        // ---- 8) 没 settings 时：网关（tier 2）压过 keys-backup（tier 3）
        fs.writeFileSync(
          path.join(dataDir, 'legacy', 'keys-backup.json'),
          JSON.stringify({ updatedAt: 'x', groups: [{ group: '01', key: 'sk-img-key' }], llm: { base: `http://127.0.0.1:${st.port}/v1`, model: 'old-deepseek', key: 'sk-old-llm' }, history: [] }),
          'utf8',
        )
        const r8 = await s.post('/llm', { messages: [{ role: 'user', content: 'hi' }] })
        assert.equal(r8.json.upstream, 'dsh-gateway', '网关优先于旧配置')

        // ---- 9) /llm/models：正常拿到列表 + defaultId
        const m1 = await s.get('/llm/models')
        assert.equal(m1.json.ok, true)
        assert.equal(m1.json.upstream, 'dsh-gateway')
        assert.deepEqual(m1.json.items.map((x) => x.id), ['stub-a', 'stub-b'])
        assert.equal(m1.json.items[0].label, 'Stub A')
        assert.equal(m1.json.defaultId, 'stub-a', '配的默认模型不在列表里时，回落到列表第一项（保证可选）')

        // ---- 10) /llm/models 上游挂了 → 降级成一项 + warning，不抛
        gw.state.failModels = true
        st.state.failModels = true
        const m2 = await s.get('/llm/models')
        assert.equal(m2.status, 200)
        assert.equal(m2.json.ok, true)
        assert.equal(m2.json.items.length, 1)
        assert.equal(m2.json.items[0].id, 'stub-gateway-model')
        assert.equal(m2.json.upstream, 'fallback')
        assert.ok(m2.json.warning)
        gw.state.failModels = false
        st.state.failModels = false
      } finally {
        await s.close()
      }
    })
  } finally {
    await gw.close()
    await st.close()
  }
})

test('LLM 代理：上游永不返回时按超时失败（TIMEOUT），且不泄漏 key', async () => {
  const dataDir = tmpDir('llm-timeout')
  const hang = await startLlmStub()
  hang.state.hang = true
  const KEY = 'sk-hang-key-abcdef'
  try {
    await withEnv({ LEGACY_LLM_GATEWAY: `http://127.0.0.1:${hang.port}/v1`, MAGPIE_GATEWAY_KEY: KEY, LEGACY_LLM_TIMEOUT_MS: 250 }, async () => {
      const logs = []
      const legacy = createLegacy({ dataDir, log: (m) => logs.push(String(m)) })
      const s = await serve(legacy)
      try {
        const t0 = Date.now()
        const r = await s.post('/llm', { messages: [{ role: 'user', content: 'hi' }] })
        const dt = Date.now() - t0
        assert.equal(r.json.ok, false)
        assert.equal(r.json.error.code, 'TIMEOUT')
        assert.match(r.json.error.message, /超时/)
        assert.ok(dt < 5000, '不能真的等 60 秒（测试里把超时压到 250ms）')
        assert.ok(!JSON.stringify(r.json).includes(KEY))
        assert.ok(!logs.join('\n').includes(KEY))
      } finally {
        await s.close()
      }
    })
  } finally {
    await hang.close()
  }
})

test('文本模型通道模式：dsh 不降级 / custom 只用自定义 key / config 读写 / 改配置清缓存', async () => {
  const dataDir = tmpDir('llm-mode')
  const gw = await startLlmStub()
  const mine = await startLlmStub()
  const GW_KEY = 'sk-gateway-mode-key'
  const CUSTOM_KEY = 'sk-custom-mode-key-xyz'
  const CUSTOM_BASE = `http://127.0.0.1:${mine.port}/v1`
  const env = {
    LEGACY_LLM_GATEWAY: `http://127.0.0.1:${gw.port}/v1`,
    MAGPIE_GATEWAY_KEY: GW_KEY,
    LEGACY_LLM_MODEL: 'gw-default-model',
  }
  try {
    await withEnv(env, async () => {
      const s = await serve(createLegacy({ dataDir }))
      try {
        // ---- 1) 缺省 auto；配置里不回 key 明文
        const c0 = await s.get('/llm/config')
        assert.equal(c0.json.ok, true)
        assert.equal(c0.json.mode, 'auto')
        assert.equal(c0.json.hasKey, false)
        assert.equal(c0.json.upstreams.dsh.reachable, true, '网关探活要通')
        assert.equal(JSON.stringify(c0.json.upstreams.custom), JSON.stringify({ configured: false }))
        assert.ok(!JSON.stringify(c0.json).includes(GW_KEY), '配置接口不能出现 key')

        // ---- 2) 切 dsh：立即写盘、读得回
        const c1 = await s.post('/llm/config', { mode: 'dsh' })
        assert.equal(c1.status, 200)
        assert.equal(c1.json.mode, 'dsh')
        assert.equal(c1.json.hasKey, true)
        assert.equal(c1.json.baseUrl, `http://127.0.0.1:${gw.port}/v1`)
        assert.equal(c1.json.model, 'gw-default-model')
        const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))
        assert.equal(onDisk.llm.mode, 'dsh')
        assert.equal((await s.get('/llm/config')).json.mode, 'dsh')

        // ---- 3) dsh 不降级：网关 500 → 直接失败，只试了一条
        gw.state.forceStatus = 500
        const r1 = await s.post('/llm', { messages: [{ role: 'user', content: 'hi' }] })
        assert.equal(r1.json.ok, false)
        assert.equal(r1.json.error.code, 'UPSTREAM_500')
        assert.equal(r1.json.error.attempts.length, 1, 'dsh 模式只该试一条通道')
        assert.equal(r1.json.error.attempts[0].upstream, 'dsh-gateway')
        assert.match(r1.json.error.message, /DSH/)
        gw.state.forceStatus = 0

        // ---- 4) custom：只用自定义 base/key，绝不碰网关
        const c2 = await s.post('/llm/config', { mode: 'custom', baseUrl: CUSTOM_BASE, key: CUSTOM_KEY, model: 'my-custom-model' })
        assert.equal(c2.json.mode, 'custom')
        assert.equal(c2.json.hasKey, true)
        assert.equal(c2.json.baseUrl, CUSTOM_BASE)
        const getC = await s.get('/llm/config')
        assert.ok(!JSON.stringify(getC.json).includes(CUSTOM_KEY), 'GET config 不能回 key 明文')
        const gwChats = gw.state.chatHits
        const r2 = await s.post('/llm', { messages: [{ role: 'user', content: 'hi' }] })
        assert.equal(r2.json.ok, true)
        assert.equal(r2.json.upstream, 'custom')
        assert.equal(r2.json.modelUsed, 'my-custom-model')
        assert.equal(mine.state.auth, 'Bearer ' + CUSTOM_KEY, '自定义通道要用它自己的 key')
        assert.equal(gw.state.chatHits, gwChats, 'custom 模式不许偷偷打网关')

        // ---- 5) custom 401 → AUTH，同样不降级
        mine.state.forceStatus = 401
        const r3 = await s.post('/llm', { messages: [{ role: 'user', content: 'hi' }] })
        assert.equal(r3.json.ok, false)
        assert.equal(r3.json.error.code, 'AUTH')
        assert.equal(r3.json.error.attempts.length, 1)
        assert.equal(r3.json.error.attempts[0].upstream, 'custom')
        assert.ok(!JSON.stringify(r3.json).includes(CUSTOM_KEY), '错误里不能带 key')
        mine.state.forceStatus = 0

        // ---- 6) 非法 mode → 400
        const bad = await s.post('/llm/config', { mode: 'nope' })
        assert.equal(bad.status, 400)
        assert.equal(bad.json.error.code, 'BAD_MODE')
        assert.equal((await s.get('/llm/config')).json.mode, 'custom', '非法值不能改坏已存的配置')

        // ---- 7) key 留空 = 不修改；模型改了会清缓存
        await s.post('/llm/config', { mode: 'dsh', model: 'model-one' })
        const before = gw.state.modelsHits
        const m1 = await s.get('/llm/models')
        assert.equal(m1.json.mode, 'dsh')
        assert.equal(m1.json.upstream, 'dsh-gateway')
        const afterFirst = gw.state.modelsHits
        assert.ok(afterFirst > before, '第一次要真的打上游')
        await s.get('/llm/models')
        assert.equal(gw.state.modelsHits, afterFirst, '同一 mode 下一次应该命中缓存')
        await s.post('/llm/config', { mode: 'dsh', model: 'model-two' }) // 同 mode，只换模型
        await s.get('/llm/models')
        assert.ok(gw.state.modelsHits > afterFirst, '改完配置必须清缓存，重新打上游')

        // ---- 8) custom 的 key 留空时不覆盖（仍然能调通）
        const c3 = await s.post('/llm/config', { mode: 'custom', baseUrl: CUSTOM_BASE, model: 'my-custom-model' })
        assert.equal(c3.json.hasKey, true, '没传 key 时保留原来那把')
        const r4 = await s.post('/llm', { messages: [{ role: 'user', content: 'hi' }] })
        assert.equal(r4.json.ok, true)
        assert.equal(mine.state.auth, 'Bearer ' + CUSTOM_KEY)

        // ---- 9) 回到 auto：还是三级（settings 优先于网关）
        await s.post('/llm/config', { mode: 'auto' })
        const r5 = await s.post('/llm', { messages: [{ role: 'user', content: 'hi' }] })
        assert.equal(r5.json.ok, true)
        assert.equal(r5.json.upstream, 'settings', 'auto 下 settings 仍第一级')
      } finally {
        await s.close()
      }
    })
  } finally {
    await gw.close()
    await mine.close()
  }
})

test('文本模型通道 UI：三个单选、/llm/config 读写、hasKey 占位、网关状态行、窄栏样式', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')
  // 三个 mode 单选
  assert.ok(html.includes('name="llmMode" value="auto" checked'), '自动（默认选中）')
  assert.ok(html.includes('name="llmMode" value="dsh"'), 'DSH 本地网关')
  assert.ok(html.includes('name="llmMode" value="custom"'), '自定义')
  assert.ok(html.includes('自动（推荐）') && html.includes('DSH 本地网关') && html.includes('自定义'))
  assert.ok(html.includes('127.0.0.1:3425'), '说明文案里写明网关地址')
  // 自定义字段与状态行
  assert.ok(html.includes('id="llmCustomRow"'), '地址/密钥要有独立容器（只在自定义时显示）')
  assert.ok(html.includes("row.style.display = mode === 'custom' ? 'flex' : 'none'"), '切模式要显示/隐藏自定义字段')
  assert.ok(html.includes('id="llmModeStatus"'), '要有一行状态')
  assert.ok(html.includes("'DSH 网关：' + (d.reachable ? '可达' : '不可达')"), '状态行文案')
  assert.ok(html.includes('确认 DSH 正在运行'), '不可达时给人话提示')
  // 读写配置
  assert.equal((html.match(/llmApi\('\/llm\/config'\)/g) || []).length, 2, 'GET/POST 各一处')
  assert.ok(html.includes("method: 'POST',"), '保存要 POST')
  assert.ok(html.includes('文本模型已切换'), '保存成功 toast')
  // key 占位（不回明文）
  assert.ok(html.includes("CONF.hasKey ? '已保存 ●●●●●●（留空 = 不修改）' : 'API Key'"), 'key 用占位符，留空表示不修改')
  assert.ok(html.includes("if (el('llmKeyInput')) el('llmKeyInput').value = ''"), '回填时不让 key 出现在输入框里')
  // 窄栏
  assert.ok(html.includes('body.embed .lm-opt'), 'embed 下单选要收紧')
  assert.ok(html.includes('<style id="llm-mode-css">'), '样式块在')
  assert.ok(html.includes('<script id="llm-mode">'), '脚本块在')
})

/* ---------------------------------------------------------------- 图集 */

/** 把 <script id="set-mod"> 丢进 vm 跑起来（DOM 全空桩），拿它的纯逻辑出口。 */
function loadSetModule() {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')
  const m = /<script id="set-mod">([\s\S]*?)<\/script>/.exec(html)
  assert.ok(m, '页面里要有 <script id="set-mod">')

  const calls = { persist: 0, commit: 0, toast: [] }
  const stubEl = () => ({
    tagName: 'div',
    style: {},
    dataset: {},
    textContent: '',
    className: '',
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild(c) { this.children.push(c); return c; },
    setAttribute() {},
    getAttribute() { return null; },
    addEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => null,
    removeChild() {},
    parentNode: null,
  })

  const sandbox = {
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    toast: (msg, err) => calls.toast.push([msg, !!err]),
    persist: () => { calls.persist++ },
    commitHistory: () => { calls.commit++ },
    renderCard: () => stubEl(),
    clearSelection: () => {},
    downloadCard: () => {},
    createCard: () => Promise.resolve(null),
    screenToWorld: (x, y) => ({ x, y }),
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    fetch: () => Promise.reject(new Error('offline')),
    FileReader: function () {},
    state: { activeId: 'c1', canvases: [{ id: 'c1', name: '画布 1', cards: [], sets: undefined }], cards: [] },
    // DOM 全空桩：body=null 时模块的 boot() 直接 return，一个元素都不建
    document: {
      body: null,
      activeElement: null,
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => stubEl(),
      addEventListener: () => {},
      elementFromPoint: () => null,
    },
  }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(m[1], sandbox, { filename: 'set-mod.js' })
  assert.ok(sandbox.__setApi, '模块要导出 window.__setApi（给测试用）')
  return { api: sandbox.__setApi, sandbox, calls }
}

test('图集：sets 初始化 / coverId 兜底 / 只剩 1 张自动解散 / 旧数据不带 sets 也不报错', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 静态：三处序列化 + 签名 + 撤销快照都带上 sets
  assert.ok(html.includes('sets: Array.isArray(c.sets) ? c.sets : [],   // [legacy-patch] 图集'), 'buildProjectData / persist 要带 sets')
  assert.equal(
    (html.match(/sets: Array\.isArray\(c\.sets\) \? c\.sets : \[\],/g) || []).length,
    3,
    'buildProjectData / persist / applyProjectData 三处都要带 sets',
  )
  assert.ok(html.includes('(c.sets || []).forEach(s => {'), 'projectSignature 要算 sets')
  assert.ok(/sets: JSON\.parse\(JSON\.stringify\(\(act && act\.sets\) \|\| \[\]\)\)/.test(html), 'snapshotCards 要带 sets')
  assert.ok(html.includes("if (JSON.stringify(a.sets || []) !== JSON.stringify(b.sets || [])) return false;"), 'sameSnapshot 要比 sets')
  assert.ok(html.includes('act.sets = JSON.parse(JSON.stringify(snap.sets || []));'), 'applySnapshot 要恢复 sets')
  assert.ok(html.includes('window.__setRender'), '要暴露重画钩子')
  assert.ok(html.includes(".card.set-hidden { display: none !important; }"), '组内卡片要从画布隐藏')

  // ---- 行为：真把模块跑起来
  const { api, sandbox, calls } = loadSetModule()

  // 1) sets 初始化：老存档没有 sets → 补成空数组，不抛
  const canvas = sandbox.state.canvases[0]
  assert.equal(canvas.sets, undefined, '起手是「老存档」形态')
  assert.equal(JSON.stringify(api.setsOf()), '[]', 'setsOf() 返回空数组')
  assert.equal(JSON.stringify(canvas.sets), '[]', '缺失的 sets 被补成 []')
  assert.equal(api.coverOf(null), null, 'coverOf(null) 不炸')
  assert.equal(api.shouldDissolve(null), false, 'shouldDissolve(null) 不炸')
  assert.equal(typeof api.signature(), 'string', 'signature() 在旧数据上也能算')

  // 2) 合成：3 张 → 一个组，封面 = 最后一张（最新），位置 = 包围盒中心
  const mkCard = (id, x, y, w, h) => ({ id, x, y, w, h, dataUrl: 'data:image/png;base64,AA' })
  sandbox.state.cards = [mkCard(1, 0, 0, 100, 100), mkCard(2, 200, 0, 100, 200), mkCard(3, 0, 300, 100, 100)]
  canvas.cards = sandbox.state.cards
  const s = api.createSetFromCards([1, 2, 3])
  assert.ok(s, '合成成功')
  assert.equal(JSON.stringify(s.cardIds), '[1,2,3]', 'cardIds 顺序 = 传进来的顺序')
  assert.equal(s.coverId, 3, '封面默认 = 最后一张')
  assert.equal(s.x, 150, 'x = 包围盒中心 (0..300 → 150)')
  assert.equal(s.y, 200, 'y = 包围盒中心 (0..400 → 200)')
  assert.match(s.id, /^set_/, 'id 形如 set_xxx')
  assert.ok(calls.persist >= 1 && calls.commit >= 1, '合成要走 persist + commitHistory（撤销通道）')
  assert.equal(api.setOfCard(2).id, s.id, 'setOfCard 找得到归属')

  // 3) coverId 兜底：封面那张没了 / 空 coverId → 取 cardIds 最后一张
  assert.equal(api.coverOf(s).id, 3, '正常情况用 coverId')
  s.coverId = '';
  assert.equal(api.coverOf(s).id, 3, 'coverId 为空 → 最后一张')
  s.coverId = 999;
  assert.equal(api.coverOf(s).id, 3, 'coverId 失效 → 最后一张')

  // 4) 设为封面
  api.setCover(s.id, 1);
  assert.equal(api.setById(s.id).coverId, 1, '设为封面生效')
  assert.equal(api.coverOf(s).id, 1, '封面跟着变')

  // 5) 移出一张：3 → 2，封面还在就不解散
  api.moveOutOfSet(s.id, 2);
  assert.equal(JSON.stringify(api.setById(s.id).cardIds), '[1,3]', '移出后成员少了')
  assert.equal(api.setOfCard(2), null, '移出的卡片不再属于任何组')

  // 6) 只剩 1 张 → 自动解散（组没了，卡片回到画布）
  api.moveOutOfSet(s.id, 3);
  assert.equal(api.setById(s.id), null, '只剩 1 张时自动解散')
  assert.equal(api.setsOf().length, 0, 'sets 清空')
  assert.equal(api.setOfCard(1), null, '卡片回到画布（不再被隐藏）')
  const back = sandbox.state.cards.find((c) => c.id === 1);
  assert.ok(back && typeof back.x === 'number' && typeof back.y === 'number', '解散后卡片有坐标（扇形摊开）')

  // 7) 解散：3 张的组解散后成员全回到画布、组没了
  const s2 = api.createSetFromCards([1, 2, 3]);
  assert.ok(s2);
  const before = sandbox.state.cards.map((c) => c.id + '@' + c.x + ',' + c.y).join(';');
  api.dissolveSet(s2.id);
  assert.equal(api.setsOf().length, 0, '解散后 sets 为空');
  const after = sandbox.state.cards.map((c) => c.id + '@' + c.x + ',' + c.y).join(';');
  assert.notEqual(before, after, '解散会把卡片位置摊开（不是原样叠着）');
  assert.equal(sandbox.state.cards.length, 3, '解散不删图');

  // 8) 删除图集（含图片）
  const s3 = api.createSetFromCards([1, 2]);
  api.deleteSetWithCards(s3.id);
  assert.equal(sandbox.state.cards.length, 1, '删图集连带删掉那 2 张');
  assert.equal(api.setsOf().length, 0, '组也没了');
})

test('文本模型改动：页面里不再直连 /chat/completions，全部走插件 LLM 代理', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // 1) 直连调用点清干净（注释里提到不算）
  const callSites = html.match(/(?:fetch\()?[^\\n]*['"]\s*\+\s*['"]\/chat\/completions['"]/g) || []
  assert.equal(callSites.length, 0, '不许再有 fetch(base + /chat/completions) 直连')
  assert.ok(!html.includes("base + '/chat/completions'"), '不许再有 base + /chat/completions')
  assert.ok(!html.includes("headers: { 'Authorization': 'Bearer ' + llmKeyFor()"), '改词不再带浏览器里的 key')
  // 只剩一句注释里提到上游名字
  const mentions = (html.match(/chat\/completions/g) || []).length
  assert.ok(mentions <= 1, 'chat/completions 只该作为注释出现（现在是 ' + mentions + ' 处）')

  // 2) 两个调用点都改成 llmProxy()
  assert.ok(html.includes("await llmProxy({ messages, model: request.model, temperature: 0.7, kind: 'revise', input: draft, instruction: instruction, signal: signal })"), 'revisePrompt 走代理（使用本轮模型快照并允许停止）')
  assert.ok(html.includes("await llmProxy({ messages, model: state.llmModel, temperature: temp, kind: 'expand', input: raw })"), 'expandPrompt 走代理（temperature 收紧到 0.5）')

  // 3) 代理客户端 + /llm/models
  assert.ok(html.includes('<script id="llm-boot">'), '要有 llm-boot 脚本')
  assert.ok(html.includes("'/imgcanvas/api/legacy' + p"), '代理路径拼在 /imgcanvas/api/legacy 下')
  assert.ok(html.includes("apiPath('/llm')"), 'llmProxy 调 /llm')
  assert.ok(html.includes("apiPath('/llm/models')"), '模型列表调 /llm/models')
  assert.ok(html.includes('window.llmProxy = llmProxy'), '导出 llmProxy 给页面用')
  assert.ok(html.includes('e.code = err.code || '), '错误码要带回来（余额不足/超时/不支持看图）')
  // 4) 默认模型：boot 时按 defaultId 选中（老配置里的失效模型名会被换掉）
  assert.ok(html.includes('if (defaultId && (!state.llmModel || stale))'), 'boot 时用 defaultId 选默认模型')
  assert.ok(html.includes('var stale = !!state.llmModel && ids.length > 0 && ids.indexOf(state.llmModel) < 0;'), '失效模型名要换成 defaultId')
  assert.ok(html.includes('window.__llmProxy.models.indexOf(model) < 0'), 'llmProxy 里再兜一层：不认识的模型名就别发给上游')
  // 5) 守卫放宽：不再要求浏览器填 LLM 密钥
  assert.ok(!html.includes("toast('请先在 API 设置里填密钥', true)"), '改词不再要求浏览器填密钥')
  assert.ok(html.includes('window.__llmProxy && window.__llmProxy.defaultId'), '模型留空就回落到服务端默认')
})

/* ------------------------------------------------- AI 扩写防翻车（P10） */

/** 把页面里那段「扩写守卫」（BAD_EXPAND … capExpand）抠出来，在 vm 里直接跑。 */
function loadExpandGuard() {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')
  const start = html.indexOf('const BAD_EXPAND')
  const end = html.indexOf('async function expandPrompt')
  assert.ok(start > 0 && end > start, '要能定位到扩写守卫那段')
  const src = html.slice(start, end)
  assert.ok(src.includes('function capExpand'), '这段里要有 capExpand')
  const sandbox = { window: {}, console }
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox, { filename: 'expand-guard.js' })
  return { sandbox, html }
}

test('AI 扩写防翻车：反问 / 改词腔 / 短问句 判为不可用，超长结果只留第一段', () => {
  const { sandbox, html } = loadExpandGuard()
  const usable = sandbox.expandUsable
  assert.equal(typeof usable, 'function', '要能拿到 expandUsable')
  const why = () => (sandbox.window.__expandCheck || {}).reason

  // 「喂窗边少女，模型回一句反问」——这正是要挡的
  const cases = [
    ['你是要哪一类照片？', false, 'asks-back'],
    ['想让我帮你扩写哪一类画面？', false, 'asks-back'],
    ['请告诉我具体想要的风格', false, 'asks-back'],
    ['你想要哪种“窗边少女”？- 一段画面描写 - 一个短篇故事', false, 'asks-back'],
    ['你想围绕《窗边少女》做什么？我可以帮你：1. 写一段故事 2. 写一首诗', false, 'asks-back'],
    ['当前提示词：窗边少女', false, 'revise-tone'],
    ['我已记住当前提示词，请说明要怎么改', false, 'revise-tone'],
    ['未收到图2，请补充参考图', false, 'asks-for-material'],
    // 前半段像模像样、结尾却反问一句（真机上最常出现的那种）
    ['午后斜阳穿过薄纱窗帘，少女坐在窗台边看书。你是想要**画面描述**还是**提示词**？', false, 'asks-back'],
    ['午后斜阳穿过薄纱窗帘，少女坐在窗台边看书。要哪种风格？', false, 'has-question'],
    ['好的呢？', false, 'has-question'],
    ['', false, 'empty'],
    ['午后，窗边少女半倚着窗框，白纱帘被风轻轻掀起。光落在她的侧脸和摊开的书页上。', true, ''],
    ['A young woman sits by the window, soft morning light, cinematic composition, shallow depth of field.', true, ''],
  ]
  for (const [text, expected, reason] of cases) {
    const label = JSON.stringify(String(text).slice(0, 28))
    assert.equal(usable(text), expected, '可用性判断错了：' + label)
    assert.equal(why(), reason, '原因标错了：' + label)
  }

  // 长度上限：>1200 且有分段 → 只留第一段
  const cap = sandbox.capExpand
  assert.equal(typeof cap, 'function', '要能拿到 capExpand')
  const p1 = 'a'.repeat(1300)
  const long = p1 + '\n\n' + 'b'.repeat(600)
  assert.equal(cap(long).length, 1300, '超过 1200 且有分段 → 截到第一段')
  assert.ok(!cap(long).includes('b'), '第二段要丢掉')
  assert.equal(cap('短的'), '短的', '短的原样返回')
  assert.equal(cap(p1).length, 1300, '没有分段就不动它')

  // 页面接线：回退要留痕、参数要降、硬约束要在
  assert.ok(html.includes("toast('扩写返回了反问，已用原提示词', true)"), '回退时要 toast 人话')
  assert.ok(html.includes('task.expandFallback = true'), '任务行要标 expandFallback')
  assert.ok(html.includes('task.expandFallbackReason = why'), '要记回退原因')
  assert.ok(html.includes('fallbackUsed: true'), 'window.__expandLast 要标 fallbackUsed')
  assert.ok(
    html.includes('const temp = Math.min(0.5, Number(sk.temperature == null ? 0.5 : sk.temperature) || 0.5);'),
    '扩写 temperature 上限 0.5',
  )
  assert.ok(html.includes("messages.push({ role: 'system', content: EXPAND_HARD_RULE });"), '硬约束 system 要贴上')
  assert.ok(html.includes("messages.push({ role: 'user', content: EXPAND_WRAP(raw) });"), '用户那句话要包一层明确指令（裸词必反问）')
  assert.ok(html.includes('把下面这段想法扩写成一段完整、可直接用于文生图的提示词'), '包装指令文案在')
  assert.ok(html.includes('只输出最终提示词正文，不要提问、不要解释'), '硬约束文案在')
  assert.ok(html.includes('return capExpand(stripFence(String(out).trim()));'), '返回前要过 capExpand')
  assert.ok(html.includes('temperature: 0.7, kind:'), '改词那条还是 0.7（没被顺手改掉）')
})


/* ---------------------------------------------- 生成队列（落盘 + 对账） */

test('生成队列：upsert/patch、对账三分支、browser 打断、prune', async () => {
  const dataDir = tmpDir('queue')
  const s = await serve(createLegacy({ dataDir }))
  const jobsDir = path.join(dataDir, 'jobs')
  try {
    // ---- 1) upsert：形状齐全
    const r1 = await s.post('/queue', {
      op: 'upsert',
      item: { id: 'q_a', status: 'running', rawPrompt: '窗边少女', prompt: '扩写后的词', kind: 'server', jobId: 'j_done', params: { model: 'gpt-image-2', size: 'auto', count: 1 }, createdAt: Date.now() },
    })
    assert.equal(r1.json.ok, true)
    const item = r1.json.items.find((x) => x.id === 'q_a')
    for (const k of ['id', 'status', 'rawPrompt', 'prompt', 'params', 'kind', 'jobId', 'recoverable', 'cardIds', 'imageUrls', 'error', 'createdAt', 'startedAt', 'finishedAt']) {
      assert.ok(Object.prototype.hasOwnProperty.call(item, k), '队列条目缺字段：' + k)
    }
    assert.equal(item.kind, 'server')

    // ---- 2) upsert 同 id 不重复
    const r2 = await s.post('/queue', { op: 'upsert', item: { id: 'q_a', status: 'running', rawPrompt: '窗边少女', kind: 'server', jobId: 'j_done', params: { model: 'gpt-image-2', size: 'auto', count: 1 } } })
    assert.equal(r2.json.items.filter((x) => x.id === 'q_a').length, 1)

    // ---- 3) patch 只合并给的字段
    const r3 = await s.post('/queue', { op: 'patch', item: { id: 'q_a', cardIds: ['12'], params: { quality: 'high' } } })
    const merged = r3.json.items.find((x) => x.id === 'q_a')
    assert.equal(JSON.stringify(merged.cardIds), JSON.stringify(['12']))
    assert.equal(merged.params.quality, 'high', 'params 是浅合并')
    assert.equal(merged.params.model, 'gpt-image-2', 'params 原有字段要留着')
    assert.equal(merged.rawPrompt, '窗边少女', '没传的字段不动')

    const r404 = await s.post('/queue', { op: 'patch', item: { id: 'q_nope', status: 'done' } })
    assert.equal(r404.status, 404)
    const rBad = await s.post('/queue', { op: 'nonsense', item: {} })
    assert.equal(rBad.status, 400)

    // ---- 4) 对账：造三个 job 文件（done / error / 不存在）
    fs.mkdirSync(jobsDir, { recursive: true })
    fs.writeFileSync(path.join(jobsDir, 'j_done.json'), JSON.stringify({ jobId: 'j_done', status: 'done', prompt: '任务文件里的词', outputs: [{ url: '/imgcanvas/api/assets/file?path=_adhoc/j_done_1.png' }], finishedAt: 1700000000000 }), 'utf8')
    fs.writeFileSync(path.join(jobsDir, 'j_err.json'), JSON.stringify({ jobId: 'j_err', status: 'error', error: { message: '上游炸了' }, finishedAt: 1700000000001 }), 'utf8')

    await s.post('/queue', { op: 'upsert', item: { id: 'q_err', status: 'running', rawPrompt: '失败那条', kind: 'server', jobId: 'j_err', createdAt: Date.now() } })
    const longAgo = Date.now() - 40 * 60 * 1000
    await s.post('/queue', { op: 'upsert', item: { id: 'q_missing', status: 'running', rawPrompt: '没有任务文件', kind: 'server', jobId: 'j_missing', createdAt: longAgo, startedAt: longAgo } })
    await s.post('/queue', { op: 'upsert', item: { id: 'q_browser', status: 'queued', rawPrompt: '浏览器直连那条', kind: 'browser', params: { model: 'nano-banana-pro', size: '1:1' }, createdAt: Date.now() } })

    const rq = await s.get('/queue')
    assert.equal(rq.json.ok, true)
    const byId = Object.fromEntries(rq.json.items.map((x) => [x.id, x]))
    // done：补 imageUrls + status + finishedAt
    assert.equal(byId.q_a.status, 'done')
    assert.equal(JSON.stringify(byId.q_a.imageUrls), JSON.stringify(['/imgcanvas/api/assets/file?path=_adhoc/j_done_1.png']))
    assert.equal(byId.q_a.finishedAt, 1700000000000)
    // error：记 message
    assert.equal(byId.q_err.status, 'error')
    assert.match(byId.q_err.error, /上游炸了/)
    // 不存在 + 超过 30 分钟 → interrupted
    assert.equal(byId.q_missing.status, 'interrupted')
    assert.match(byId.q_missing.error, /分钟/)
    // browser 一律打断，但参数保留供重试
    assert.equal(byId.q_browser.status, 'interrupted')
    assert.match(byId.q_browser.error, /浏览器直连/)
    assert.equal(byId.q_browser.params.model, 'nano-banana-pro', '参数要留着，重试还要用')
    assert.equal(byId.q_browser.rawPrompt, '浏览器直连那条')
    // 对账统计
    assert.ok(rq.json.reconciled.done >= 1)
    assert.ok(rq.json.reconciled.error >= 1)
    assert.ok(rq.json.reconciled.interrupted >= 2)

    // ---- 5) 对账结果落了盘（再读一次还是 done，不会回退成 running）
    const again = await s.get('/queue')
    assert.equal(again.json.items.find((x) => x.id === 'q_a').status, 'done')

    // ---- 6) prune：只留下最近 1 条已完成
    await s.post('/queue', { op: 'upsert', item: { id: 'q_live', status: 'queued', rawPrompt: '还在排队的', kind: 'server', jobId: 'j_live2', createdAt: Date.now() } })
    const pr = await s.post('/queue/prune', { keepFinished: 1 })
    assert.equal(pr.json.ok, true)
    assert.ok(pr.json.removed >= 1, '要有条目被清掉')
    assert.ok(pr.json.items.some((x) => x.id === 'q_live'), '没结束的必须保留')
    const finishedLeft = pr.json.items.filter((x) => x.status !== 'queued' && x.status !== 'running')
    assert.equal(finishedLeft.length, 1, '已完成只留最近的 1 条')
  } finally {
    await s.close()
  }
})

/* -------------------------------------------------- 改词记录（llm-log） */

test('改词记录：追加 / 分页 / 详情 / 标记回退 / 轮转 / 清空，且日志里没有 key', async () => {
  const dataDir = tmpDir('llmlog')
  const stub = await startLlmStub()
  const KEY = 'sk-llmlog-secret-key-9'
  const logFile = path.join(dataDir, 'legacy', 'llm-log.jsonl')
  try {
    await withEnv(
      { LEGACY_LLM_GATEWAY: `http://127.0.0.1:${stub.port}/v1`, MAGPIE_GATEWAY_KEY: KEY, LEGACY_LLM_MODEL: 'stub-gw-model' },
      async () => {
        const s = await serve(createLegacy({ dataDir }))
        try {
          // 成功一条（扩写）
          const ok = await s.post('/llm', { messages: [{ role: 'user', content: 'x' }], kind: 'expand', input: '窗边少女' })
          assert.equal(ok.json.ok, true)
          assert.ok(ok.json.logId, '成功也要回 logId')
          // 失败一条（改词 + 指令 + 额度不足）
          const bad = await s.post('/llm', { messages: [{ role: 'user', content: 'x' }], kind: 'revise', input: '一段草稿', instruction: '换成夜景', model: 'fail-402' })
          assert.equal(bad.json.ok, false)
          assert.ok(bad.json.logId, '失败也要留一条记录')

          // 列表：倒序 + input 只给前 80 字 + 失败标记
          const pg = await s.get('/llm/log?limit=1&offset=0')
          assert.equal(pg.json.ok, true)
          assert.equal(pg.json.total, 2)
          assert.equal(pg.json.items.length, 1)
          assert.equal(pg.json.items[0].kind, 'revise')
          assert.ok(pg.json.items[0].error)
          assert.equal(pg.json.items[0].inputPreview.length <= 80, true)
          assert.equal(pg.json.items[0].id, bad.json.logId)

          const pg2 = await s.get('/llm/log?limit=1&offset=1')
          assert.equal(pg2.json.items[0].kind, 'expand')

          // 详情：全文 + 原词 + 指令
          const one = await s.get('/llm/log/' + ok.json.logId)
          assert.equal(one.json.ok, true)
          assert.equal(one.json.item.input, '窗边少女')
          assert.equal(one.json.item.output, '窗边的少女侧身坐着。')
          assert.equal(one.json.item.instruction, null)
          assert.equal(one.json.item.model, 'stub-gw-model')
          assert.ok(one.json.item.ms >= 0)
          assert.equal(one.json.item.mode, 'auto')
          const two = await s.get('/llm/log/' + bad.json.logId)
          assert.equal(two.json.item.instruction, '换成夜景')
          assert.match(two.json.item.error, /余额不足/)

          // 标记「回退」：扩写被判不可用时由页面回填
          const mk = await s.post('/llm/log/' + ok.json.logId, { fallback: true, fallbackReason: 'asks-back' })
          assert.equal(mk.json.ok, true)
          const after = await s.get('/llm/log/' + ok.json.logId)
          assert.equal(after.json.item.fallback, true)
          assert.equal(after.json.item.fallbackReason, 'asks-back')

          // 日志文件里绝不能出现 key
          const raw = fs.readFileSync(logFile, 'utf8')
          assert.ok(raw.includes('窗边少女'))
          assert.ok(!raw.includes(KEY), 'llm-log 里不能有 key')

          // 轮转：撑到 > 2MB 再写一条 → 生成 llm-log.1.jsonl
          fs.appendFileSync(logFile, JSON.stringify({ id: 'l_filler', at: Date.now(), kind: 'expand', input: 'x', output: 'y'.repeat(1000) }) + '\n')
          fs.appendFileSync(logFile, 'z'.repeat(2 * 1024 * 1024) + '\n')
          assert.ok(fs.statSync(logFile).size > 2 * 1024 * 1024)
          await s.post('/llm', { messages: [{ role: 'user', content: 'x' }], kind: 'expand', input: '轮转之后' })
          assert.ok(fs.existsSync(path.join(dataDir, 'legacy', 'llm-log.1.jsonl')), '超过 2MB 要轮转成 .1.jsonl')
          assert.ok(fs.statSync(logFile).size < 100 * 1024, '轮转后新文件是新的')

          // 清空
          const clr = await s.post('/llm/log/clear', {})
          assert.equal(clr.json.ok, true)
          assert.equal((await s.get('/llm/log')).json.total, 0)
          assert.equal((await s.get('/llm/log/l_nope')).status, 404)
        } finally {
          await s.close()
        }
      },
    )
  } finally {
    await stub.close()
  }
})

test('队列与改词记录：页面接线（callGpt 不直连、队列三处、启动恢复、记录面板）', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')
  // 1) gpt 类不再直连 yunfei 生成接口
  assert.ok(!html.includes("'https://img.yunfei.best/v1/images/generations'"), '不再直连 yunfei 生成接口')
  assert.ok(!html.includes("'https://img.yunfei.best/v1/images/edits'"), '不再直连 yunfei 改图接口')
  assert.ok(!html.includes("'Authorization': 'Bearer ' + keyFor(A.group)"), '不再用浏览器里的 yunfei 密钥直连出图')
  assert.ok(html.includes('async function serverImage(prompt, task, channel)'), '统一走 serverImage')
  assert.ok(html.includes("return await serverImage(prompt, task, 'yunfei')"), 'callGpt → yunfei 通道')
  assert.ok(html.includes("return await serverImage(prompt, task, 'jimeng')"), 'callJimeng → jimeng 通道')
  assert.ok(html.includes("channel, model: A.model, ratio, count: 1, refs"), '提交时带 channel/model/ratio/refs')
  assert.ok(html.includes("'/imgcanvas/api/job?jid='"), '轮询服务端任务')
  // 2) 队列三处写入
  assert.ok(html.includes('window.queueUpsertItem(queueItemFor(task))'), '入队写一条')
  assert.ok(html.includes("queuePatchItem(task.qid, { status: 'running'"), '开始写一次')
  assert.ok(html.includes("status: 'done',\n      cardIds: [String(card.id)],"), '完成写一次（带 cardIds/imageUrls）')
  assert.ok(html.includes("status: task.__canceled ? 'canceled' : 'error'"), '失败也写一次')
  assert.ok(html.includes("queuePatchItem(task.qid, { kind: 'server', jobId: jobId"), '拿到任务号立刻写（断线靠它续接）')
  // 3) 启动恢复
  assert.ok(html.includes('<script id="queue-boot">'), '恢复脚本在')
  assert.ok(html.includes('async function restoreQueue'), '有 restoreQueue')
  assert.ok(html.includes("toast('已恢复 ' + recovered + ' 张之前完成的图')"), '补回画布后的提示')
  assert.ok(html.includes('function resumeQueueItem'), '还在跑的任务要接着轮询')
  assert.ok(html.includes("it.status === 'interrupted' || it.status === 'error'"), '断掉的挂进队列给重试')
  assert.ok(html.includes("QAPI('/queue/prune')"), '清空已完成顺手 prune')
  assert.ok(html.includes('window.queueFlushNow'), '关页面前把没发出去的写完')
  // 4) 改词记录面板
  assert.ok(html.includes('id="llmLogMask"') && html.includes('id="llmLogList"') && html.includes('id="llmLogOpen"'))
  assert.ok(html.includes("api('/llm/log?limit=100')"), '列表接口')
  assert.ok(html.includes("api('/llm/log/' + encodeURIComponent(id))"), '详情接口')
  assert.ok(html.includes("api('/llm/log/clear')"), '清空接口')
  assert.ok(html.includes('确认清空？'), '清空要二次确认')
  assert.ok(html.includes('塞回提示词框') && html.includes('用这次原词重跑') && html.includes('复制输出'))
  assert.ok(html.includes('<style id="llm-log-css">'), '样式块在')
  assert.ok(html.includes('body.embed .llmlog-list'), '窄栏单列样式在')
})


/* ------------------------------------------------ 卡片图片外置（B2） */

test('card-asset 路由：正常 200 + 缓存头 + Range 206，越界/子目录/别的扩展名全拒', async () => {
  const dataDir = tmpDir('cardasset')
  const assets = path.join(dataDir, 'legacy', 'assets')
  fs.mkdirSync(path.join(assets, 'sub'), { recursive: true })
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64',
  )
  fs.writeFileSync(path.join(assets, 'card-0123456789ab.png'), png)
  fs.writeFileSync(path.join(assets, 'card-badbadbadbad.exe'), Buffer.from('MZ'))
  fs.writeFileSync(path.join(assets, 'sub', 'card-0123456789ab.png'), png)
  const s = await serve(createLegacy({ dataDir }))
  try {
    // 正常
    const r1 = await fetch(s.url('/card-asset/card-0123456789ab.png'))
    assert.equal(r1.status, 200)
    assert.equal(r1.headers.get('content-type'), 'image/png')
    assert.match(r1.headers.get('cache-control') || '', /immutable/)
    assert.match(r1.headers.get('cache-control') || '', /max-age=31536000/)
    assert.equal(r1.headers.get('accept-ranges'), 'bytes')
    const buf = Buffer.from(await r1.arrayBuffer())
    assert.equal(buf.length, png.length)
    assert.equal(JSON.stringify(buf), JSON.stringify(png), '字节要一模一样')

    // Range
    const r2 = await fetch(s.url('/card-asset/card-0123456789ab.png'), { headers: { Range: 'bytes=0-3' } })
    assert.equal(r2.status, 206)
    assert.equal(r2.headers.get('content-range'), `bytes 0-3/${png.length}`)
    const head = Buffer.from(await r2.arrayBuffer())
    assert.equal(head.length, 4)
    assert.equal(JSON.stringify(head), JSON.stringify(png.subarray(0, 4)))

    const r3 = await fetch(s.url('/card-asset/card-0123456789ab.png'), { headers: { Range: `bytes=10-` } })
    assert.equal(r3.status, 206)
    assert.equal(r3.headers.get('content-range'), `bytes 10-${png.length - 1}/${png.length}`)

    const r4 = await fetch(s.url('/card-asset/card-0123456789ab.png'), { headers: { Range: 'bytes=9999-' } })
    assert.equal(r4.status, 416)

    // 各种不合法
    for (const bad of [
      '/card-asset/..%2F..%2Fsettings.json',
      '/card-asset/%2FC%3A%5CWindows%5Cwin.ini',
      '/card-asset/sub%2Fcard-0123456789ab.png',
      '/card-asset/card-badbadbadbad.exe',
      '/card-asset/card-0123.png',
      '/card-asset/whatever.png',
    ]) {
      const r = await fetch(s.url(bad))
      assert.ok(r.status === 400 || r.status === 404, bad + ' 应该被拒（实际 ' + r.status + '）')
      const j = await r.json()
      assert.equal(j.ok, false)
    }
    // 不存在
    const r5 = await fetch(s.url('/card-asset/card-ffffffffffff.png'))
    assert.equal(r5.status, 404)
    assert.equal((await r5.json()).ok, false)
  } finally {
    await s.close()
  }
})

test('cardSrc()/isCardUrl()：dataURL、站内路径、http、空值都对', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')
  const start = html.indexOf('const CARD_SRC_EMPTY')
  const end = html.indexOf('function createCard(')
  assert.ok(start > 0 && end > start, '要能定位到 cardSrc 那段')
  const src = html.slice(start, end)
  assert.ok(src.includes('function cardSrc') && src.includes('function isCardUrl'))
  const sandbox = { console, window: {} }
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox, { filename: 'card-src.js' })

  const { cardSrc, isCardUrl } = sandbox
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
  const assetUrl = '/imgcanvas/api/legacy/card-asset/card-0123456789ab.png'
  const remoteUrl = 'https://example.com/a.png'

  assert.equal(cardSrc({ dataUrl }), dataUrl, 'dataURL 原样')
  assert.equal(cardSrc({ dataUrl: assetUrl }), assetUrl, '站内路径原样')
  assert.equal(cardSrc({ dataUrl: remoteUrl }), remoteUrl, 'http 原样')
  assert.equal(cardSrc(assetUrl), assetUrl, '也能直接传字符串')
  assert.ok(cardSrc({}) .startsWith('data:image/'), '空值给透明占位（别让 img 报破图）')
  assert.ok(cardSrc(null).startsWith('data:image/'), 'null 也给占位')

  assert.equal(isCardUrl(assetUrl), true)
  assert.equal(isCardUrl(remoteUrl), true)
  assert.equal(isCardUrl(dataUrl), false)
  assert.equal(isCardUrl({ dataUrl: assetUrl }), true)
  assert.equal(isCardUrl(''), false)
})

test('图片外置：页面消费点全走 cardSrc，新图落卡存 URL 而不是 base64', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // 1) 单一是出口
  assert.ok(html.includes('function cardSrc(card)'), '有 cardSrc()')
  assert.ok(html.includes('function isCardUrl(v)'), '有 isCardUrl()')

  // 2) 各处消费点
  assert.ok(html.includes('img.src = cardSrc(card); img.draggable = false;'), '画布渲染走 cardSrc')
  assert.ok(html.includes('img.src = cardSrc(card);\n  });'), '导出画面 PNG 走 cardSrc')
  assert.ok(html.includes('img.src = cardSrc(cover);'), '图集堆叠封面走 cardSrc')
  const setvSrc = (html.match(/img\.src = cardSrc\(cd\);/g) || []).length
  assert.ok(setvSrc >= 3, '图集缩略图都走 cardSrc，实际 ' + setvSrc)
  assert.ok(html.includes('const src = cardSrc(card);\n  const name = '), '下载走 cardSrc')
  assert.ok(html.includes('const src = cardSrc(card);\n  try {\n    if (typeof ClipboardItem'), '复制图片走 cardSrc（且走 ClipboardItem 保留手势）')
  assert.ok(html.includes('const src = cardSrc(card);\n  const { mime, base64 } = splitDataUrl(src);'), '参考图走 cardSrc')
  assert.ok(html.includes('id="card-missing"') || html.includes("className = 'card-missing'"), '缺图有占位')

  // 3) 新图落卡存 URL（关键：不再把 3MB base64 塞进 JSON）
  assert.ok(html.includes('return out.url;'), '出图后直接返回服务端 URL')
  assert.ok(!html.includes('const blob = await imgRes.blob();\n      return await blobToDataUrl(blob);'), '不再「取字节 → 转 dataURL」')
  assert.ok(html.includes('// [legacy-patch] 直接把这个服务端 URL 当图片地址落卡'), '说明注释在')
  assert.ok(html.includes('var card = await createCard(url, false, it.prompt || it.rawPrompt'), '恢复的卡片也直接存 URL')

  // 4) 参考图：外置 URL 直接给 /gen
  assert.ok(html.includes('if (isCardUrl(ref.dataUrl)) { urls.push(ref.dataUrl); continue; }'), '外置参考图不再上传一遍')

  // 5) 工程文件
  assert.ok(html.includes('data.imagesExtern = !!extern;'), '导出工程标 imagesExtern')
  assert.ok(html.includes('张图缺失'), '导入缺图要提示')

  // 6) 两态兼容：旧 dataURL 卡片照常显示
  assert.ok(html.includes("if (/^data:/i.test(v)) return v;"), '旧 dataURL 仍然支持')
})

/* ---------------------------------------------- 保存与版本（B1） */

test('保存与版本：chip 三态、面板信息、版本查看/恢复/清理、失败原因', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // 文案
  assert.ok(html.includes('>保存</button>'), '「保存画面」改成「保存」')
  assert.ok(html.includes('id="saveText">未保存<'), 'chip 默认「未保存」')
  assert.ok(html.includes('<h3>保存与版本</h3>'), '面板标题')
  assert.ok(html.includes('<h4 class="sub">版本</h4>'), '版本区块')
  assert.ok(!html.includes('存档状态：点击打开存档面板'), '旧的「存档」文案清掉')
  assert.ok(html.includes('id="svSaveNow">立即保存<'), '立即保存')
  assert.ok(html.includes('id="svPrune"'), '清理旧版本按钮')
  assert.ok(html.includes('已保存 \' + fmtMB(r.bytes)'), '保存成功 toast 用「已保存」')

  // chip 三态 + tooltip
  assert.ok(html.includes("label = '保存中…'"), '保存中')
  assert.ok(html.includes("label = '已保存' + (extra ?"), '已保存 HH:MM')
  assert.ok(html.includes("label = '保存失败'"), '失败态')
  assert.ok(html.includes('chip.classList.toggle(\'saving\''), '保存中要有动画 class')
  assert.ok(html.includes('自动保存：改动后 4 秒'), 'tooltip 写清自动保存节奏')
  assert.ok(html.includes('每 5 分钟最多一份，保留 6 份'), 'tooltip 写清版本策略')

  // 面板信息区
  assert.ok(html.includes('id="svPath"'), '数据位置可看')
  assert.ok(html.includes('id="svCopyPath"'), '路径可复制')
  assert.ok(html.includes('id="svRetry"'), '失败可重试')
  assert.ok(html.includes("SAVE.lastMs ? (SAVE.lastMs / 1000).toFixed(1) + 's'"), '显示保存耗时')
  assert.ok(html.includes("'副本'") === false)
  assert.ok(html.includes('const verTxt = m.versions.length'), '版本数/占用')

  // 版本：查看 + 恢复
  assert.ok(html.includes("viewBtn.textContent = '查看'"), '每行有「查看」')
  assert.ok(html.includes("btn.textContent = '恢复'"), '每行有「恢复」')
  assert.ok(html.includes('async function previewVersion(v)'), '只读预览函数在')
  assert.ok(html.includes('async function verRestoreCurrent()'), '一键恢复为当前')
  assert.ok(html.includes('async function verExitPreview()'), '退出查看')
  assert.ok(html.includes('id="verView"'), '预览横幅在')
  assert.ok(html.includes("VER_VIEW = { file: v.file, at: v.at };"), '记下正在看的版本')
  assert.ok(html.includes('SAVE.blocked = true;          // 只读'), '预览时停掉自动保存')
  assert.ok(html.includes("toast('已恢复到 ' + when + ' 的版本')"), '恢复后 toast')

  // 清理旧版本 = keep 1
  assert.ok(html.includes('/versions/prune'), '调清理接口')
  assert.ok(html.includes('JSON.stringify({ keep: 1 })'), '只留最新 1 个')

  // 失败原因人话
  assert.ok(html.includes('磁盘空间不够'), '磁盘满')
  assert.ok(html.includes('连不上本机后端'), '网络')
  assert.ok(html.includes('409 冲突'), '冲突')
})


test('图集视图 v2：比例标签 / 排序 / 多选 / 工具条动作 / 封面与选中分开', () => {
  const { api } = loadSetModule()

  // ---- ratioLabel：给人看的比例，不出现 85:151 这种
  assert.equal(api.ratioLabel(340, 604), '4:7', '340×604 用 4:7')
  assert.equal(api.ratioLabel(1086, 1448), '3:4', '能整除的直接给 3:4')
  assert.equal(api.ratioLabel(340, 453), '3:4')
  assert.equal(api.ratioLabel(1024, 1024), '1:1')
  assert.equal(api.ratioLabel(1024, 1536), '2:3')
  assert.notEqual(api.ratioLabel(340, 604), '85:151', '约分后三位数的比例不许出现')
  assert.equal(api.ratioLabel(1000, 3141), '0.32', '凑不出简单比才给两位小数')
  assert.equal(api.ratioLabel(0, 0), '')
  assert.equal(api.ratioLabel('', null), '')
  // 任何输入下都不许吐三位数比例
  for (const pair of [[340, 604], [1086, 1448], [1600, 900], [512, 768], [1234, 567]]) {
    const s = api.ratioLabel(pair[0], pair[1])
    const m = /^(\d+):(\d+)$/.exec(s)
    if (m) assert.ok(m[1].length <= 2 && m[2].length <= 2, pair.join('×') + ' → ' + s + '（不该是三位数）')
  }

  // ---- 排序
  const ids = [3, 1, 5, 2]
  assert.deepEqual(api.sortIds(ids, 'order'), [3, 1, 5, 2], '加入顺序不动')
  assert.deepEqual(api.sortIds(ids, 'new'), [5, 3, 2, 1], '最新优先 = id 大的在前')
  assert.deepEqual(ids, [3, 1, 5, 2], '不要原地改数组')
  assert.deepEqual(api.sortIds([], 'new'), [])

  // ---- 多选集合增删
  const sel = []
  api.setvToggle(sel, 7)
  assert.deepEqual(sel, ['7'])
  api.setvToggle(sel, '9')
  assert.deepEqual(sel, ['7', '9'])
  api.setvToggle(sel, 7)
  assert.deepEqual(sel, ['9'], '再点一次就取消')
  api.setvToggle(sel, 9)
  assert.deepEqual(sel, [], '全取消')

  // ---- 静态：工具条图标 + 中文 title；封面/选中是两套徽标
  //      （v2 是 5 个，P17 扩到 7 个，这里只按形状断言）
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')
  for (const item of [
    ['◎', '设为封面', 'cover'],
    ['⊖', '移出图集', 'out'],
    ['⬇', '下载', 'dl'],
    ['⧉', '复制提示词', 'copy'],
    ['↗', '看大图', 'big'],
  ]) {
    assert.ok(
      html.includes("{ act: '" + item[2] + "', ic: '" + item[0] + "', tip: '" + item[1] + "'"),
      '工具条要有「' + item[1] + '」(' + item[0] + ')',
    )
  }
  assert.ok(html.includes("b.title = it.tip;"), '每个图标都要有 title')
  assert.ok(html.includes("mk('div', 'setv-badge-cover', '封面')"), '封面用右上角胶囊')
  assert.ok(html.includes("mk('div', 'setv-badge-sel', '✓')"), '选中用左上角对勾')
  assert.ok(html.includes('.setv-cell.is-cover { box-shadow: inset 0 0 0 2px var(--accent)'), '封面：内描边')
  assert.ok(html.includes('.setv-cell.is-sel { box-shadow: inset 0 0 0 2px #0ea5e9'), '选中：另一套描边')

  // ---- 面板自适应 + 网格 + 单图不满屏 + 懒加载
  assert.ok(html.includes('height: auto;\n  max-height: 86vh;'), '面板高度自适应')
  assert.ok(html.includes('grid-template-columns: repeat(auto-fill, minmax(180px, 1fr))'), '网格 180 起')
  assert.ok(html.includes('align-content: start'), '网格顶部对齐（不留空白）')
  assert.ok(html.includes("grid.classList.toggle('is-single', gridIds.length === 1)"), '单图别占满')
  assert.ok(html.includes("img.loading = 'lazy'"), '缩略图懒加载')
  assert.ok(html.includes("thumb.style.aspectRatio = String(Number(ar.toFixed(4)))"), '按图片自身比例')

  // ---- 键盘 / 大图翻页 / 空态 / 缺图
  assert.ok(html.includes('function setvKeydown(e)'), '有键盘处理')
  assert.ok(html.includes('lbShow(lbIdx - 1)'), '大图 ← 上一张')
  assert.ok(html.includes('lbShow(lbIdx + 1)'), '大图 → 下一张')
  assert.ok(html.includes("cnt.textContent = (lbIdx + 1) + ' / ' + list.length"), '大图显示 3 / 12')
  assert.ok(html.includes("mk('b', '', '图片缺失')"), '缺图占位')
  assert.ok(html.includes('这个图集空了'), '空态文案')
  assert.ok(html.includes("localStorage.setItem('ic_setv_sort', setvSort)"), '排序记在 localStorage')
  assert.ok(html.includes('setv-modelsel'), '模型筛选下拉')
  assert.ok(html.includes("sel.style.display = names.length > 1 ? '' : 'none'"), '只有一个模型时不显示筛选')
})


test('图集动作：refsAdd 去重/上限8、7 个动作、r/a 快捷键、AI 改写 revise/caption', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')
  const { api } = loadSetModule()

  // ---- refsAdd：纯函数，去重 + 上限 + 截断计数
  const A = { src: 'a.png', mime: 'image/png' }
  const B = { src: 'b.png', mime: 'image/jpeg' }
  let r = api.refsAdd([], [A, B], 8)
  assert.equal(r.added, 2)
  assert.equal(r.refs.length, 2)
  assert.equal(r.refs[0].dataUrl, 'a.png')
  assert.equal(r.refs[1].mime, 'image/jpeg')
  assert.equal(r.dupes, 0)
  assert.equal(r.truncated, 0)

  // 重复的不再进
  r = api.refsAdd(r.refs, [A, { src: 'a.png' }], 8)
  assert.equal(r.added, 0)
  assert.equal(r.dupes, 2)
  assert.equal(r.refs.length, 2, '重复不该变长')

  // 上限 8：9 张只进 8 张，第 9 张记 truncated
  const many = []
  for (let i = 0; i < 9; i++) many.push({ src: 'x' + i + '.png' })
  r = api.refsAdd([], many, 8)
  assert.equal(r.added, 8)
  assert.equal(r.refs.length, 8)
  assert.equal(r.truncated, 1, '超出的要计数，不能静默丢')
  assert.equal(api.refsAdd([], many).refs.length, 8, '默认上限也是 8')
  // 已经满了再塞
  r = api.refsAdd(r.refs, [{ src: 'z.png' }], 8)
  assert.equal(r.added, 0)
  assert.equal(r.truncated, 1)
  // 空值忽略
  assert.equal(api.refsAdd([], [{}, null, { src: '' }], 8).added, 0)

  // ---- 7 个动作齐全（前两个是有工作流价值的）
  const acts = ['ref', 'ai', 'cover', 'out', 'dl', 'copy', 'big']
  acts.forEach((a) => assert.ok(html.includes("act: '" + a + "'"), '缺动作 ' + a))
  assert.ok(html.includes("{ act: 'ref', ic: '⊕', tip: '用作参考图（图生图）'"), '⊕ 用作参考图')
  assert.ok(html.includes("{ act: 'ai', ic: '✨', tip: 'AI 改写 / 反推提示词'"), '✨ AI 改写')
  // 动作顺序：⊕ 和 ✨ 在最前面
  assert.ok(
    html.indexOf("act: 'ref'") < html.indexOf("act: 'cover'") &&
      html.indexOf("act: 'ai'") < html.indexOf("act: 'cover'"),
    '⊕/✨ 要排在设为封面之前',
  )

  // ---- 快捷键 r / a + 底部提示行
  assert.ok(html.includes("if (k === 'r' || k === 'R' || k === 'a' || k === 'A')"), '注册了 r / a')
  assert.ok(html.includes('setvAddRefs([target], setById(viewerSetId))'), 'r 走参考图')
  assert.ok(html.includes("button[data-act=\"ai\"]"), 'a 走 AI 改写（定位到那个按钮）')
  assert.ok(html.includes('R 用作参考图 · A AI 改写'), '底部提示行写了快捷键')
  // 在输入框里打字不抢键
  assert.ok(html.includes("tg.tagName === 'TEXTAREA'"), '打字时不拦键')

  // ---- AI 改写弹层：三个选择器 + kind + 走 /llm
  assert.ok(html.includes("mk('button', 'btn btn-primary btn-sm ai-go', '按指令改写')"), '按指令改写按钮')
  assert.ok(html.includes("mk('button', 'btn btn-ghost btn-sm ai-cap', '反推成提示词')"), '反推按钮')
  assert.ok(html.includes("mk('div', 'ai-tip', '想怎么改？（可留空）')"), '标题')
  assert.ok(html.includes("inp.className = 'ai-in'"), '输入框')
  assert.ok(html.includes("kind: 'revise'"), '按指令改写 → kind=revise')
  assert.ok(html.includes("kind: 'caption'"), '反推 → kind=caption')
  assert.ok(html.includes('window.llmProxy({'), '走页面统一的 /llm 代理')
  // 失败：错误显示在弹层里、不清输入
  assert.ok(html.includes('errEl.textContent = (e && e.message)'), '失败把服务端 message 显示出来')
  assert.ok(html.includes("busy(false);           // 输入框内容一律留着"), '失败不清输入')

  // ---- 底稿三级回退：card.prompt → 提示词框 → 提示用反推
  assert.ok(html.includes('function setvDraftFor(cd)'), '有底稿取值函数')
  assert.ok(html.includes("var own = String((cd && cd.prompt) || '').trim();"), '先看卡片自己的 prompt')
  assert.ok(html.includes("var el = doc.getElementById('prompt');"), '再退到提示词框')
  assert.ok(html.includes('这张图没有关联提示词，建议用「反推成提示词」'), '都没有就提示改用反推')

  // ---- 缩图后再发（最长边 1024 / jpeg 0.82）+ 带尺寸
  assert.ok(html.includes('function setvImgForLlm(cd)'), '有缩图函数')
  assert.ok(html.includes('var max = 1024;'), '最长边 1024')
  assert.ok(html.includes("cv.toDataURL('image/jpeg', 0.82)"), 'jpeg 0.82')
  assert.ok(html.includes('return src;   // 缩图失败'), '缩图失败用原图')
  assert.ok(html.includes("参考信息（别写进提示词）：图片尺寸 ' + w + '×' + h"), '文本里带尺寸和比例（并说明别抄进正文）')
  assert.ok(html.includes('[×x]') && html.includes('图片尺寸'), '输出里要是抄了尺寸，兜底抠掉')
  assert.ok(html.includes("content.push({ type: 'image_url', image_url: { url: imgDataUrl } })"), '多模态 image_url')

  // ---- 下载文件名 / 批量
  assert.ok(html.includes('function setvFileName(s, idx, cd)'), '有命名函数')
  assert.ok(html.includes("return base + '-' + no + '-' + p2(d.getHours()) + p2(d.getMinutes()) + '.png';"), '图集名-序号-HHMM.png')
  assert.ok(html.includes("if (no.length < 2) no = '0' + no;"), '序号补零')
  assert.ok(html.includes("mk('button', '', '批量加入参考图')"), '批量条有「批量加入参考图」')
  assert.ok(html.includes("setTimeout(function () { setvDownload(cd, sb, i); }, i * 300);"), '批量下载串行 300ms')
  assert.ok(html.includes("say('已下载 ' + list.length + ' 张')"), '批量下载完成提示')

  // ---- 改词记录里「反推」要有自己的标签（服务端 kind 只给 revise/expand，靠指令认）
  assert.ok(html.includes('function kindLabel(k, entry)'), 'kindLabel 收 entry')
  assert.ok(html.includes("if (/反推/.test(ins)) return '反推';"), '反推显示成「反推」而不是「扩写」')

  // ---- 大图查看器里也有这两个动作
  assert.ok(html.includes("bRef2.title = '用作参考图（r）'"), '大图里有 ⊕')
  assert.ok(html.includes("bAi2.title = 'AI 改写 / 反推提示词（a）'"), '大图里有 ✨')

  // ---- 窄栏：两行 4+3、不横向溢出
  assert.ok(html.includes('grid-template-columns: repeat(4, 30px)'), '桌面也是 4 列一行起')
  assert.ok(html.includes('body.embed .setv-tools,') && html.includes('grid-template-columns: repeat(4, 28px)'), '窄栏 4 列 → 两行')
  assert.ok(html.includes('.setv-cell:hover .setv-tools,') && html.includes('display: grid;'), 'hover 时也要保持 grid（老样式是 flex）')
})


test('图集：统一网格（封面等大、固定排第一）+ 工具条在图下方不遮挡', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')
  const { api } = loadSetModule()

  // ---- ① hero 撤掉了，回到统一网格
  assert.ok(!html.includes('.setv-hero'), 'hero 样式已移除')
  assert.ok(!html.includes('setvHero'), 'hero 容器已移除')
  assert.ok(!html.includes('function renderHero'), 'renderHero 已移除')
  assert.ok(!html.includes('其他图片 · '), '「其他图片」分区标题已移除')

  // 网格：封面排第一、其余按当前排序，全部进同一个网格
  assert.ok(
    html.includes('var restIds = ids.filter(function (id) { return !(cover && same(id, cover.id)); });'),
    '先取「除封面之外」的 id',
  )
  assert.ok(html.includes('var gridIds = (cover ? [cover.id] : []).concat(restIds);'), '封面固定排第一')
  assert.ok(html.includes('gridIds.forEach(function (id) {'), '网格按 gridIds 铺（含封面）')
  assert.ok(html.includes("grid.classList.toggle('is-single', gridIds.length === 1)"), '单图才收窄')
  assert.ok(html.includes('viewerOrder = gridIds.map(String);'), '大图顺序跟着网格顺序')

  // 封面＝角标 + 描边，没有任何尺寸差异
  const coverAt = html.lastIndexOf('.setv-cell.is-cover {')
  const coverRule = html.slice(coverAt, coverAt + 200)
  assert.ok(coverRule.includes('inset 0 0 0 2px var(--accent)'), '封面靠内描边')
  assert.ok(!/width:|height:/.test(coverRule), '封面规则里不该出现尺寸')
  assert.ok(html.includes("mk('div', 'setv-badge-cover', '封面')"), '封面右上角胶囊还在')

  // ---- ② 工具条：DOM 在 meta 之后、static、常驻不透明 .55
  const cellAt = html.indexOf('cell.appendChild(thumb);')
  const cellSeq = html.slice(cellAt, cellAt + 900)
  assert.ok(cellSeq.includes('cell.appendChild(meta)'), 'meta 在 thumb 之后')
  assert.ok(cellSeq.includes('cell.appendChild(tools)'), 'tools 也在 thumb 之后')
  assert.ok(
    cellSeq.indexOf('cell.appendChild(meta)') < cellSeq.indexOf('cell.appendChild(tools)'),
    '工具条要排在 meta 之后（图片下方，不盖图）',
  )
  const toolsAt = html.lastIndexOf('/* 工具条：static 一行')
  assert.ok(toolsAt > 0, '有覆盖老规则的工具条样式块')
  const toolsRule = html.slice(toolsAt, toolsAt + 600)
  assert.ok(toolsRule.includes('position: static'), '工具条是 static（不是浮层）')
  assert.ok(!toolsRule.includes('position: absolute'), '工具条不再是 absolute')
  assert.ok(toolsRule.includes('min-height: 60px'), '工具条常驻占位 60px')
  assert.ok(toolsRule.includes('flex-wrap: wrap'), '7 个图标自动折行（4+3）')
  assert.ok(toolsRule.includes('opacity: .55'), '默认半透明')
  assert.ok(html.includes('.setv-cell.is-sel .setv-tools'), '选中时也变实')
  assert.ok(html.includes('body.embed .setv-tools { min-height: 52px;'), '窄栏 52px')
  assert.ok(html.includes('body.embed .setv-tools button { min-width: 22px; height: 22px;'), '窄栏图标 22px')
  assert.ok(html.includes('min-width: 24px; height: 24px;'), '桌面图标 24px')

  // 换封面的顺序逻辑仍在（纯函数）
  assert.deepEqual(Array.from(api.reorderWithCover([1, 2, 3], 3)), [3, 1, 2])
})

test('画布组卡：跟单卡同尺寸、叠层 1/2/3 层、角标按屏幕像素', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')
  const { api } = loadSetModule()

  // ---- setCardSize：有 w/h 就用封面真实尺寸（= 单卡大小）
  let sz = api.setCardSize({}, { w: 340, h: 604 })
  assert.equal(sz.w, 340, '宽跟封面一致')
  assert.equal(sz.h, 604, '高跟封面一致')
  sz = api.setCardSize({}, { w: 340, h: 453 })
  assert.equal(sz.w, 340)
  assert.equal(sz.h, 453)
  // 四舍五入
  sz = api.setCardSize({}, { w: 340.6, h: 603.4 })
  assert.equal(sz.w, 341)
  assert.equal(sz.h, 603)

  // ---- 缺 w/h / 非法值 → 340×453 兜底，不再按 220 缩
  for (const bad of [null, undefined, {}, { w: 0, h: 0 }, { w: 'x', h: 'y' }, { w: -10, h: -10 }, { w: NaN, h: 500 }]) {
    const s = api.setCardSize({}, bad)
    assert.equal(s.w, 340, '兜底宽 340（' + JSON.stringify(bad) + '）')
    assert.equal(s.h, 453, '兜底高 453（' + JSON.stringify(bad) + '）')
  }
  // 不传 cover 时从组的封面兜底（沙箱里没有卡 → 走 340×453）
  const noCover = api.setCardSize({ cardIds: [] }, null)
  assert.equal(noCover.w, 340)
  assert.equal(noCover.h, 453)

  // ---- stackLayers：2→1、3–5→2、6+→3
  assert.equal(api.stackLayers(0), 0)
  assert.equal(api.stackLayers(1), 0)
  assert.equal(api.stackLayers(2), 1)
  assert.equal(api.stackLayers(3), 2)
  assert.equal(api.stackLayers(4), 2)
  assert.equal(api.stackLayers(5), 2)
  assert.equal(api.stackLayers(6), 3)
  assert.equal(api.stackLayers(12), 3)
  assert.equal(api.stackLayers(200), 3)

  // ---- 源码：尺寸规则、叠层步进、字号表达式、不吃点击
  assert.ok(html.includes('var SET_SIZE_FALLBACK = { w: 340, h: 453 };'), '兜底常量在')
  assert.ok(html.includes('var box = setCardSize(s, cover);'), 'buildSetCard 用 setCardSize')
  assert.ok(!html.includes('CARD_MAX / Math.max(w, h)'), '不再按「最大边 220」缩小')
  assert.ok(html.includes("var layers = stackLayers((s.cardIds || []).length);"), '层数走 stackLayers')
  assert.ok(html.includes("sh.style.transform = 'translate(' + (k * 8) + 'px,' + (k * 8) + 'px)';"), '叠层每层 +8px')
  // 上限 24（不是 18）：18 在 55% 缩放下只剩 9.9px 屏幕字，24 才能保证 11px+
  assert.ok(html.includes('font-size: clamp(11px, calc(12px / var(--setv-scale, 1)), 24px);'), '角标/组名字号 = clamp(12/缩放, 11, 24)')
  assert.ok(html.includes('body.embed .setcard .set-badge,'), '窄栏同一套字号规则')
  assert.ok(html.includes('function currentScale()'), '有缩放读取')
  assert.ok(html.includes("L.style.setProperty('--setv-scale', v);"), '写进 --setv-scale')
  assert.ok(html.includes('else refreshSetScale();'), '轮询里缩放变了只更新字号')
  // 老样式里也有一条 .setcard .set-shadow，取最后一条（setcard-size-css 里的那条）
  const sAt = html.lastIndexOf('.setcard .set-shadow {')
  const shadowRule = html.slice(sAt, html.indexOf('.setcard .set-face {', sAt))
  assert.ok(shadowRule.includes('pointer-events: none'), '叠层不吃点击（pointer-events:none）')
  assert.ok(shadowRule.includes('border: 2px solid #fff'), '叠层是白边')
  assert.ok(shadowRule.includes('border-radius: 10px'), '叠层圆角跟单卡一致')
  assert.ok(html.includes('.setcard .set-shadow {'), '叠层样式在')
  assert.ok(html.includes("el.appendChild(mk('div', 'set-badge', (s.cardIds || []).length + ' 张'));"), '角标还在')
})


test('素材库：头部一行（筛选▾ + 右上角 ×）、筛选抽屉默认折叠、摘要与按库记忆', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 结构：标题行里有筛选按钮和 ×（不再「关闭」独占一行）
  const headStart = html.indexOf('<div class="lib-head">')
  const row2Start = html.indexOf('<div class="lib-row2">')
  assert.ok(headStart > 0 && row2Start > headStart, '有 lib-head 与 lib-row2')
  const headHtml = html.slice(headStart, row2Start)
  assert.ok(headHtml.includes('id="libFilterBtn"'), '头部有「筛选」按钮')
  assert.ok(headHtml.includes('class="lib-x" id="libClose"'), '× 在头部右上角')
  assert.ok(!headHtml.includes('>关闭</button>'), '不再有「关闭」文字按钮')
  assert.ok(!headHtml.includes('id="libSearch"'), '搜索框挪到第二行')

  // ---- 第二行：搜索 + 库存 tabs
  const row2Html = html.slice(row2Start, html.indexOf('id="libFilters"'))
  assert.ok(row2Html.includes('id="libSearch"'), '第二行有搜索框')
  assert.ok(row2Html.includes('id="libKind"'), '第二行有 tabs')
  assert.ok(row2Html.includes('data-kind="pose"'), 'tabs 还在')
  assert.ok(!row2Html.includes('id="libFilterBtn"'), '筛选按钮不在第二行')

  // ---- 折叠：默认 display:none，展开是浮层（不吃结果区高度）
  const fAt = html.indexOf('.lib-modal .lib-filters {')   // 第一条是主规则，后面的是窄栏覆盖
  const fRule = html.slice(fAt, fAt + 600)
  assert.ok(fRule.includes('display: none'), '默认折叠')
  assert.ok(fRule.includes('position: absolute'), '展开后是浮层')
  assert.ok(/max-height: (?:38vh|min\(52vh, 460px\))/.test(fRule), '浮层有高度上限（换行后放宽到 52vh/460px）')
  assert.ok(fRule.includes('overflow: auto'), '浮层可滚')
  assert.ok(html.includes('.lib-modal .lib-filters.open { display: flex; }'), '展开态')
  assert.ok(html.includes('.lib-top { position: relative; flex: none; z-index: 6; }'), '浮层锚在顶部块上')
  // 分类有 27 个标签：必须允许自动换行，同时 chip 自身不折行（不竖排）
  assert.ok(/p21-css[\s\S]{0,900}\.lib-modal \.lib-filters \.lib-frow \{[\s\S]{0,200}flex-wrap: wrap/.test(html), '筛选行允许自动换行')

  // ---- 摘要 + 记忆 + 完成
  assert.ok(html.includes('function libFilterSummary()'), '有摘要函数')
  assert.ok(html.includes("sum.textContent = txt ? ('：' + txt) : '';"), '摘要形如「筛选：站姿 · 正面」')
  assert.ok(html.includes("localStorage.getItem('ic_libf_' + k)"), '按库读记忆')
  assert.ok(html.includes("localStorage.setItem('ic_libf_' + libState.kind"), '按库写记忆')
  assert.ok(html.includes("done.textContent = '完成'"), '抽屉里有「完成」')
  assert.ok(html.includes('libFilterFooter(host);'), '抽屉渲染时带上底部')
  assert.ok(html.includes("$('libFilterBtn').addEventListener('click'"), '筛选按钮接了事件')
  assert.ok(html.includes('libSetFilterOpen(false);'), '点外面 / Esc 会收起')
  // 选一项不收起（libRenderFilters 里只改 filter + 重渲染，不动 open 状态）
  assert.ok(!html.includes("f[key] = f[key] === v ? '' : v;\n        libSetFilterOpen"), '选筛选项不该自动收起')

  // ---- ④ 统一的 modal 标题 / 右上角关闭
  assert.ok(html.includes('.modal h3 { font-size: 15px; font-weight: 600; }'), '标题统一 15/600')
  assert.ok(html.includes('.lib-x {\n  position: absolute; top: 10px; right: 10px;') || html.includes('position: absolute; top: 10px; right: 10px;'), '× 绝对定位在右上角')
})

test('P34 喜欢的图 → 抽象成角色卡：只锁服装/头发/妆容，脸留空，原图当封面', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  assert.ok(html.includes('◆ 抽象成角色卡'), '入口文案是「抽象成角色卡」')
  assert.ok(html.includes('var CHAR_EXTRACT_PROMPT'), '有专用的角色设定提取 prompt')
  assert.ok(html.includes('绝对不要输出 face / 脸 / 五官 字段'), 'prompt 明确禁止锁脸')
  assert.ok(html.includes('不要写场景、光线、机位、姿势、氛围'), 'prompt 排除画面偶然因素')

  // 预填：五段服装 + 头发 + 妆容，脸空
  assert.ok(html.includes("AW.editing = { kind: 'character', thumb: x.thumb || '', outfit: of }"),
    '先用 character 骨架建字段网格（否则五段服装填不进去）')
  assert.ok(html.includes("['head', 'top', 'bottom', 'shoes', 'accessories'].forEach(function (s) { set('outfit_' + s, of[s]); })"),
    '五段服装全部预填')
  assert.ok(html.includes("set('hair', o.hair);") && html.includes("set('makeup', o.makeup);"),
    '头发 / 妆容来自抽取结果')
  assert.ok(html.includes("set('face', '')"), '脸刻意留空（用户明确要求不锁脸）')
  assert.ok(html.includes("set('scene', '')") && html.includes("set('light', '')"), '场景 / 光线不锁')

  // 原图上传 + thumb 落盘
  assert.ok(html.includes("jpost('/imgcanvas/api/assets', { op: 'upload', data: r.du"), '原图上传')
  assert.ok(html.includes('thumb: c.thumb || '), '保存时把封面带进卡')
  assert.ok(html.includes('已抽好服装 / 头发 / 妆容，脸留空'), '明确告知用户锁了什么')
})

test('P35 参考图资产化：加入即落盘 URL、存档/本地持久化、提交透传、改提示词不碰 refs', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // 资产化基础设施
  assert.ok(html.includes('async function assetizeRef(ref)'), '有单条 ref 资产化函数')
  assert.ok(html.includes("fetch('/imgcanvas/api/assets', {"), '加入时 POST 落盘成素材')
  assert.ok(html.includes("body: JSON.stringify({ op: 'upload', name: 'ref_'"), '上传包带 ref_ 文件名')
  assert.ok(html.includes('dataUrl: hit.url'), 'ref.dataUrl 升级成素材 URL')
  assert.ok(html.includes("base64: '', asset: true"), '资产化后 base64 清空并打标')
  assert.ok(html.includes('var REF_STORE_KEY = '), '有独立的 refs 本地存储 key')

  // 作用域回归：infra 必须在主脚本（与 renderRefs 同一个 <script>），
  // 不能塞进 set-mod 的 IIFE —— 否则主脚本调用时 ReferenceError，加图直接失效。
  const iInfra = html.indexOf('async function assetizeRef')
  const iRender = html.indexOf('function renderRefs()')
  assert.ok(iInfra >= 0 && iRender >= 0 && iInfra < iRender, 'infra 定义在 renderRefs 之前')
  assert.ok(!html.slice(iInfra, iRender).includes('</script>'), 'infra 与 renderRefs 在同一个 <script> 内')
  const iSetMod = html.indexOf('<script id="set-mod">')
  assert.ok(iSetMod < 0 || iInfra < iSetMod, 'infra 不在 set-mod 的 IIFE 脚本里')

  // 幂等 / 兼容：站内 URL、外置 URL、lib 引用不再重复上传
  assert.ok(html.includes('isAssetUrl(src) || isCardUrl(src)'), '已是 URL 的 ref 幂等跳过')
  assert.ok(html.includes('(ref && ref.libKey)'), '素材库 lib 引用跳过上传')

  // 持久化：只存 URL 不存 base64
  assert.ok(html.includes('function saveRefs()') && html.includes('function loadRefs()'), '有 refs 存/取函数')
  assert.ok(html.includes("localStorage.setItem(REF_STORE_KEY"), 'refs 写 localStorage')
  const slimMap = html.match(/var slim = \(state\.refs \|\| \[\]\)\.map\(function \(r\) \{[\s\S]*?\}\)/)
  assert.ok(slimMap && !slimMap[0].includes('base64:'), 'saveRefs 的 slim 映射不含 base64')

  // 存档：build / apply 都带 refs
  assert.ok(html.includes('refs: (state.refs || []).map('), 'buildProjectData 存 refs')
  assert.ok(html.includes('if (Array.isArray(data.refs))'), 'applyProjectData 读 refs')

  // 显示：缩略图用 thumb（资产化后 dataUrl 是 URL）
  assert.ok(html.includes('im.src = ref.thumb || ref.dataUrl'), '渲染优先用缩略图')

  // 提交：资产 URL 走透传（isCardUrl 认 / 开头），不再重复上传
  assert.ok(html.includes('if (isCardUrl(ref.dataUrl)) { urls.push(ref.dataUrl); continue; }'), '提交时素材 URL 直接透传')

  // 老通道兼容：callGemini 对 URL ref 现取现转内联
  assert.ok(html.includes('var b64 = ref.base64 || '), 'callGemini 兼容资产化 ref')
  assert.ok(html.includes('await fetch(ref.url || ref.dataUrl)'), '无 base64 时 fetch URL 转内联')
})

// ---------------------------------------------------------------- P36 / P37
test('P36 参考图资产条：序号 + 来源 + 已存标记 + 删除 + 锁定 + 全入口只读守卫', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 结构：滚动资产条 + 计数 + 锁定按钮
  assert.ok(html.includes('class="refs-strip" id="refList"'), 'refList 改成横向滚动资产条')
  assert.ok(html.includes('id="refCount"'), '有参考图计数')
  assert.ok(html.includes('id="refLock"'), '有手动锁定按钮')
  assert.ok(html.includes('class="ref-card"') || html.includes("'ref-card'"), '渲染成卡片而非裸缩略图')

  // ---- 只读判定：改词面板开着 or 手动锁定
  assert.ok(html.includes('function refsReadOnly()'), '有统一只读判定')
  assert.ok(html.includes("pm.classList.contains('open')"), '改词面板开着即只读')
  assert.ok(html.includes('return !!refsLockedByUser'), '手动锁定也只读')
  assert.ok(html.includes('function refSrcLabel(ref)'), '有来源标签判定')
  assert.ok(html.includes("'已存资产'") && html.includes("'素材库'") && html.includes("'本地上传'"), '区分已存资产 / 素材库 / 本地')

  // ---- 只读时不给删除、不给添加
  assert.ok(html.includes('if (!ro) {'), '只读态不渲染删除 ×')
  assert.ok(html.includes("addBtn.style.display = ro ? 'none' : ''"), '只读态隐藏添加按钮')
  assert.ok(html.includes("card.className = 'ref-card' + (ref.asset ? ' is-saved' : '')"), '已存资产卡打绿色标记')
  assert.ok(html.includes('seq.textContent = String(i + 1)'), '卡片带序号')

  // ---- 所有写入口都被守卫拦住（数一遍，新增入口漏了就报错）
  const guards = (html.match(/if \(refsReadOnly\(\)\)/g) || []).length
  assert.ok(guards >= 6, '写入口 + 删除都走只读守卫（至少 6 处），实际 ' + guards)
  assert.ok(html.includes("$('refLock').addEventListener('click'"), '锁定按钮有交互')

  // ---- embed 规则不能混进原始 <style>（P14 约定）
  const origCss = /<style>([\s\S]*?)<\/style>/.exec(html)
  assert.ok(origCss && !origCss[1].includes('body.embed'), 'P36 没把 body.embed 混进原始样式表')
  const embCss = /<style id="emb-css">([\s\S]*?)<\/style>/.exec(html)
  assert.ok(embCss && embCss[1].includes('body.embed .ref-card'), 'embed 紧凑规则放在 emb-css 块')
})

test('P37 改词对话联动：面板显示只读参考图资产，改词全程不动 state.refs', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 面板内只读资产条
  assert.ok(html.includes('id="chatRefStrip"') && html.includes('id="chatRefList"'), '改词面板有参考图资产条')
  assert.ok(html.includes('class="crs-badge" id="chatRefBadge">只读'), '明确标注只读')
  assert.ok(html.includes('仅用于生图，不自动发给改词模型'), '明确区分生图参考资产与本轮会发送的附件')
  assert.ok(html.includes('function renderChatRefs()'), '有只读资产条渲染函数')
  assert.ok(html.includes('im.src = rf.thumb || rf.dataUrl'), '缩略图用 thumb /original，不改 ref')
  assert.ok(html.includes('renderChatRefs();\n  $(\'promptMask\').classList.add(\'open\')'), '打开面板时渲染资产条')

  // ---- 开合自动切只读：MutationObserver 一处覆盖点关闭 / 点遮罩 / Esc
  assert.ok(html.includes("observe(pm, { attributes: true, attributeFilter: ['class'] })"), '监听面板 class 变化')
  assert.ok(html.includes('if (typeof renderRefs === \'function\') renderRefs();'), '开合时重渲染底部资产条切换只读')

  // ---- 核心契约：改词相关的函数绝不写 state.refs
  //      找出所有 state.refs 赋值点，确认它们都在「加图 / 读档 / boot」处，而非改词函数
  const assigns = [...html.matchAll(/state\.refs\s*=/g)].map(m => m.index)
  assert.ok(assigns.length >= 3, '存在 state.refs 赋值（加图 / 读档 / 复原）')
  for (const at of assigns) {
    const near = html.slice(Math.max(0, at - 220), at + 120)
    assert.ok(!/revisePrompt|sendChat|showPromptCard|renderChat/.test(near),
      '改词 / 对话函数附近不得出现 state.refs 赋值')
  }
  // P37 注入的 renderChatRefs 只读 state.refs，不赋值
  const fn = /function renderChatRefs\(\) \{[\s\S]*?\n  \}/.exec(html)
  assert.ok(fn && !/state\.refs\s*=/.test(fn[0]), 'renderChatRefs 只读不写 state.refs')
})

test('资产工作台：入口 / 两 tab / 卡编辑与四动作 / 技能同源 / 反推建卡 / 改词导入', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 入口与壳
  assert.ok(html.includes('id="assetsBtn"'), '工具栏有「资产」按钮')
  assert.ok(html.includes('id="assetsMask"'), '有工作台 modal')
  assert.ok(html.includes('data-tab="cards"') && html.includes('data-tab="skills"'), '角色卡 / 技能 两个 tab')
  assert.ok(html.includes('window.__assetsOpen'), '暴露 __assetsOpen')
  assert.ok(html.includes("window.__assetsOpen('skills')"), '旧「Skill 管理」按钮改开工作台技能 tab')

  // ---- 角色卡：网格 + 编辑 + 四动作
  assert.ok(html.includes("'/imgcanvas/api/cards'"), '卡列表走插件库接口')
  assert.ok(html.includes("'/imgcanvas/api/legacy/libs/lookup?ids='"), '缩略图走 libs 批量查')
  assert.ok(html.includes("id=\"awF_name\"") && html.includes("id=\"awF_prompt\"") && html.includes("id=\"awF_refs\""), '卡编辑全字段')
  assert.ok(html.includes("id=\"awEdRef\"") && html.includes("id=\"awEdFill\"") && html.includes("id=\"awEdCopy\""), '用作参考图 / 填提示词 / 复制 三个动作')
  assert.ok(html.includes('id="awEdDel"'), '卡可删除')
  assert.ok(html.includes("'/imgcanvas/api/cards/compose'"), '没有 promptText 时现场拼提示词')
  assert.ok(html.includes('function collectCard()'), '保存前收集全字段')
  assert.ok(html.includes('awFieldGrid'), '八个字段格子由 JS 填充')

  // ---- 抽象成角色卡（P34 升级：只抽服装/头发/妆容，脸留空）
  assert.ok(html.includes('id="awCapBtn"') && html.includes('function runCaption('), '有「抽象成角色卡」入口')
  assert.ok(html.includes("kind: 'caption', input: '', instruction: '抽象成角色卡'"), '走 caption 链路并落改词记录')
  assert.ok(html.includes('image_url: { url: du }'), '反推带图（多模态）')
  assert.ok(html.includes('绝对不要输出 face / 脸 / 五官 字段'), '明确禁止锁脸')
  assert.ok(html.includes("set('hair', o.hair);") && html.includes("set('makeup', o.makeup);"),
    '头发 / 妆容来自 AI 抽取')
  assert.ok(html.includes("set('face', '')"), '脸刻意留空')
  assert.ok(html.includes("['head', 'top', 'bottom', 'shoes', 'accessories'].forEach"), '五段服装全部抽出')
  assert.ok(html.includes("op: 'upload', data: r.du"), '原图上传当封面')

  // ---- 技能同源 + 导入
  assert.ok(html.includes("'/imgcanvas/api/skills'"), '技能走插件库接口')
  assert.ok(html.includes('function syncPageSkills()'), '把插件库同步进画布 state.skills')
  assert.ok(html.includes('if (typeof fillSkillSelect === ' + String.fromCharCode(39) + 'function' + String.fromCharCode(39) + ') fillSkillSelect();'), '同步后刷新右侧下拉')
  assert.ok(html.includes("kind=expand&limit=30"), '导入列表读改词记录')
  assert.ok(html.includes("'/llm/log/' + encodeURIComponent(it.id)"), '点记录取全文')

  // ---- 启动同源
  assert.ok(html.includes('jget(' + String.fromCharCode(39) + '/imgcanvas/api/skills' + String.fromCharCode(39) + ').then'), '页面启动时拉一次插件技能库')
})

test('P25 整理画布：三分法 + 网格分区 + 只挪位置可撤销', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 入口与面板
  assert.ok(html.includes('id="arrangeBtn"'), '工具栏有「整理」按钮')
  assert.ok(html.includes('id="arMask"') && html.includes('id="arOpts"'), '有整理面板与选项容器')
  assert.ok(html.includes('id="arGo"') && html.includes('id="arCancel"'), '有开始整理 / 取消')

  // ---- 三种策略
  assert.ok(html.includes("id: 'prompt', name: '按提示词 / 批次'"), '策略 A 按提示词/批次')
  assert.ok(html.includes("id: 'origin', name: '按来源'"), '策略 B 按来源')
  assert.ok(html.includes("id: 'ratio', name: '按尺寸比例'"), '策略 C 按尺寸比例')

  // ---- 分组与布局是纯函数，且图集当一个格子
  assert.ok(html.includes('function ratioBucket('), '按比例分桶')
  assert.ok(html.includes('function buildUnits('), '构建整理单元')
  assert.ok(html.includes("kind: 'set'"), '图集作为一个整理单元（不拆散）')
  assert.ok(html.includes('function groupUnits(') && html.includes('function planLayout('), '分组 + 网格布局')
  assert.ok(html.includes('function packGroup('), '按行流式打包（单张超大图不撑爆整块）')
  assert.ok(html.includes('Math.round(Math.sqrt(n))'), '按根号估列数')

  // ---- 只改 x/y，并且走历史（可撤销）
  assert.ok(html.includes('u.ref.x = nx; u.ref.y = ny;'), '整理只改卡片坐标')
  assert.ok(html.includes("el.style.left = nx + 'px'"), '同步更新 DOM 位置')
  assert.ok(html.includes('if (typeof window.__setRender'),
    '整理后重画图集层（图集用 set.x/set.y）')
  assert.ok(html.includes("toast(moved ? ('已整理 '"), '整理完给结果提示')
  assert.ok(!/removeCard\(.*arApply/.test(html), '整理不会删卡')
})

test('P33 提示词角色识别：命中角色卡 → 可选导入人物设定', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 检测条存在且默认隐藏
  assert.ok(html.includes('id="charDetect"') && html.includes('style="display:none"'), '有角色检测条且默认隐藏')
  assert.ok(html.includes('id="cdImport"'), '有「导入人物设定」按钮')
  assert.ok(html.includes('id="cdDismiss"'), '有「忽略」按钮')

  // ---- 别名映射覆盖主要角色（含易混淆的别名）
  assert.ok(html.includes("char_raiden_shogun: ['雷电将军', '雷电影', '巴尔'"), '雷电将军含别名')
  assert.ok(html.includes("char_yor_forger: ['约尔·福杰', '约尔', '荆棘公主'"), '约尔含代号')
  assert.ok(html.includes('西风骑士团'), '单字「琴」只在带限定词时才识别，避免误伤')

  // ---- 导入 = 身份+服装锁死段插到提示词最前
  assert.ok(html.includes('function charBlock(c)'), '有角色锁死段拼装')
  assert.ok(html.includes('【专属服装｜必须严格还原，不得替换为现代便服】'), '服装锁死')
  assert.ok(html.includes('【本次场景与动作】'), '原提示词降级为「本次场景」跟在后面')
  assert.ok(html.includes('imported[d.id] = true'), '导入后不再重复提示')
  assert.ok(html.includes('dismissed[d.id] = true'), '可忽略且本会话不再提示')

  // ---- 不自动套：识别到也只是提示，由用户点导入
  assert.ok(html.includes('检测到角色：'), '只是提示，不自动改提示词')
})

test('P32 角色设定卡 UI：系列徽标、五段服装编辑器、从角色生成', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  assert.ok(html.includes('id="awF_series"') && html.includes('id="awF_identity"'),
    '编辑器有系列 / 角色身份字段')
  assert.ok(html.includes('id="awF_palette"') && html.includes('id="awF_signature"'),
    '编辑器有专属配色 / 标志物')
  assert.ok(html.includes("var OUTFIT_SLOTS = ['head', 'top', 'bottom', 'shoes', 'accessories']"),
    '服装拆成五段')
  assert.ok(html.includes("'【服装】' + OUTFIT_LABELS[s]"), '服装字段有【服装】前缀，和场景/光线区分开')
  assert.ok(html.includes("id=\"awEdGen\""), '有「从角色生成」按钮')
  assert.ok(html.includes('function charPromptLocal(c)'),
    '本地拼装锁死提示词（DSH 没重启服务端也能用）')
  assert.ok(html.includes("'【专属服装｜必须严格还原，不得替换为现代便服】"), '明确锁死服装')
  assert.ok(html.includes("toast('已锁定「'"), '生成时明确告知锁死了角色与服装')
  assert.ok(html.includes("tpl.textContent = isChar ? (c.series || '角色')"),
    '网格徽标显示系列而不是模板 A')
  assert.ok(html.includes("n + ' 件专属服装'"), '卡片显示专属服装件数')
  assert.ok(html.includes('out.outfit[String(k).slice(7)] = v'), '保存时把五段服装组装回结构化对象')
})

test('P31 角色卡缩略图：thumb 字段优先 + refs 对象数组正确拼查库 key', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 来源图当封面
  assert.ok(html.includes('var tu = c.thumb || (refKey ? AW.libMap[refKey]'), 'thumb 字段优先')
  assert.ok(html.includes("var refKey = firstRef ? (typeof firstRef === 'string' ? firstRef : (firstRef.kind + '/' + firstRef.id))"),
    'refs 对象数组正确取 kind/id 拼查库 key')
  assert.ok(html.includes("if (c.thumb) return;"), '已有来源图的卡不用再查库')

  // ---- 抽取脚本存在且能落地
  const scriptPath = path.join(PLUGIN_DIR, 'tools', 'derive-card-thumbs.py')
  assert.ok(fs.existsSync(scriptPath), '离线抽取脚本存在')
  const script = fs.readFileSync(scriptPath, 'utf8')
  assert.ok(script.includes('canvases\\['), '按 sourceRef 解析画布坐标')
  assert.ok(script.includes('THUMB_WIDTH = 240'), '缩略图 240px 宽')
  assert.ok(script.includes('assets/cards/'), '缩略图存进 assets/cards/')
})

test('P30 资产工作台窄栏：紧凑两列、名字两行、技能按钮不被裁', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 方向二：两列，但不能被长名字的 min-content 撑出横向滚动
  assert.ok(html.includes('repeat(2, minmax(0, 1fr))'), '窄栏两列用 minmax(0,1fr)')
  assert.ok(html.includes('overflow-x: hidden'), '容器不冒横向滚动条')

  // ---- 缩略图更小、名字两行不省略号
  assert.ok(html.includes('body.embed .aw-thumb { height: 88px;'), '缩略图降到 88px')
  assert.ok(html.includes('-webkit-line-clamp: 2'), '名字/描述最多两行')
  assert.ok(html.includes('white-space: normal; overflow: hidden; text-overflow: clip;'),
    '窄栏名字不再一行省略号')

  // ---- 标签只留第一个，其余折叠成 +N
  assert.ok(html.includes("more.textContent = '+' + (tagList.length - 1)"), '生成 +N 角标')
  assert.ok(html.includes('body.embed .aw-tags .aw-tag:not(:first-child) { display: none; }'),
    '窄栏隐藏多余标签')
  assert.ok(html.includes("nm.title = c.name || ''"), 'hover 能看全名')

  // ---- 技能行三行结构，按钮组独占一行右对齐
  assert.ok(html.includes("acts.className = 'aw-sacts'"), '按钮包进 .aw-sacts')
  assert.ok(html.includes('body.embed .aw-srow .aw-sacts { grid-column: 1 / -1; grid-row: 3; justify-self: end; }'),
    '按钮组在第三行右对齐，不被裁')
})

test('P28 提示词框：长提示词能撑开 + 一键 展开/收起/还原', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 窄栏那条 !important 硬锁必须去掉，否则 JS 算多高都没用
  assert.ok(!html.includes('height: 38px !important'), '窄栏不再把提示词框锁死 38px')
  assert.ok(html.includes('height: auto; min-height: 40px; max-height: 34vh'),
    '窄栏改成自适应高度（有上下限）')

  // ---- 右上角按钮 + 三态
  assert.ok(html.includes('id="prSize"'), '有展开/收起按钮')
  assert.ok(html.includes("var ORDER = ['auto', 'big', 'mini']"), '三态：自动 / 展开 / 收起')
  assert.ok(html.includes("localStorage.getItem(KEY) || 'auto'"), '记住上次选择')
  assert.ok(html.includes("function miniH()"), '收起态是一行高')
  assert.ok(html.includes("function bigH()"), '展开态按视口取高度')

  // ---- 展开时不被 34vh 卡住（窄栏那条规则更具体，必须单独压）
  assert.ok(html.includes('body.embed .prompt-wrap.big textarea { max-height: 58vh; }'),
    '窄栏展开态放宽到 58vh')

  // ---- 打字 / 粘贴时保持设定高度，不跟内容缩回去
  assert.ok(html.includes('window.autoGrowPrompt = function ()'), '包一层自适应：展开/收起态不被内容改写')
  assert.ok(html.includes("if (m === 'mini') { ta.style.height = miniH() + 'px'; peek(); return; }"),
    '收起态下继续输入也保持一行')
})

test('P29 复制：图片用 ClipboardItem(Promise) 保住手势，失败有兜底与真实原因', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 关键修复：不能先 await fetch 再写剪贴板（手势会过期 → NotAllowedError）
  assert.ok(html.includes('new ClipboardItem({ \'image/png\': png })'),
    '剪贴板写入用 Promise<Blob>，不在写之前 await')
  assert.ok(!/await \(await fetch\(cardSrc\(card\)\)\)\.blob\(\)[\s\S]{0,120}clipboard\.write/.test(html),
    '不再「先取 blob 再写剪贴板」')

  // ---- 只认 png：其它格式先转
  assert.ok(html.includes('function blobToPng(blob, src)'), '非 png 先转 png')

  // ---- 失败要能说清原因，并且有兜底
  assert.ok(html.includes('window.__copyErr'), '记下失败原因（便于排障）')
  assert.ok(html.includes("kind: 'image'") && html.includes("kind: 'text'"), '图片/文字分别记')
  assert.ok(html.includes('function copyTextSafe(text, okMsg, quiet)'), '有文字复制兜底')
  assert.ok(html.includes("document.execCommand('copy')"), '退回 execCommand')
  assert.ok(html.includes('已改为下载'), '图片实在写不进剪贴板就落成文件')

  // ---- 右侧栏 iframe / Electron 里 clipboard-write 被拒：交给服务端写系统剪贴板的真位图
  assert.ok(html.includes('async function copyImageViaServer(src)'), '有服务端真位图兜底')
  assert.ok(html.includes("fetch('/imgcanvas/api/clipboard/set'"), '走插件服务端路由')
  assert.ok(html.includes("JSON.stringify({ kind: 'image', dataUrl })"), '图片压缩成 PNG dataURL 传过去')
  assert.ok(html.includes('已复制到系统剪贴板'), '成功时明确告知写的是系统剪贴板')
  assert.ok(html.includes('if (await copyImageViaServer(src))'), 'ClipboardItem 失败自动走服务端')
  assert.ok(!html.includes('已复制到剪贴板（兼容模式）'),
    '删掉 execCommand 那个「假成功」（只塞 HTML 片段，粘不上）')
  assert.ok(html.includes("JSON.stringify({ kind: 'text', text: txt })"), '文字复制也走服务端兜底')

  // ---- 各处复制都走同一套兜底
  assert.ok(html.includes("copyTextSafe(v, '已复制提示词')"), '提示词复制带兜底')
  assert.ok(html.includes("copyTextSafe(text, '已复制')"), '资产工作台复制带兜底')
  assert.ok(!html.includes("catch (e) { toast('复制失败', true); }"), '不再只有一句干巴巴的「复制失败」')
})

test('P26 暂存区：收进暂存 / 抽屉取回 / 标签栏不露出', () => {
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'app', 'legacy.html'), 'utf8')

  // ---- 暂存画布是独立画布，但不占标签栏
  assert.ok(html.includes("c = { id: 'staging', name: '📥 暂存'"), '暂存是独立画布')
  assert.ok(html.includes('staging: true'), '带 staging 标记')
  assert.ok(html.includes('if (c.staging) return;   // [legacy-patch] 暂存画布不在标签栏露出'),
    '画布标签栏跳过暂存画布')
  assert.ok(html.includes("state.canvases.filter(x => !x.staging).length + 1"),
    '新建画布编号跳过暂存画布')

  // ---- 收进来的三个入口
  assert.ok(html.includes('id="stagingBtn"') && html.includes('id="stCount"'), '工具栏暂存按钮 + 数量角标')
  assert.ok(html.includes("title: '收进暂存（先放一边，以后能取回）'"), '卡片工具条有收进暂存')
  assert.ok(html.includes('window.__stageCard = stStage'), '暴露 __stageCard')

  // ---- 图集整组搬，不拆散
  assert.ok(html.includes('var set = setOfCardIn(curSets(), id);'), '按图集取整组')
  assert.ok(html.includes("if (set) {") && html.includes('st.sets.push(set);'), '图集记录一起搬进暂存')

  // ---- 抽屉：放回 / 参考图 / 删除
  assert.ok(html.includes('id="stMask"') && html.includes('id="stGrid"'), '有暂存抽屉')
  assert.ok(html.includes('function stUnstage('), '可以放回画布')
  assert.ok(html.includes("mkEl('button', 'st-btn main', '放回画布')"), '每张有「放回画布」')
  assert.ok(html.includes('function stDelete(') && html.includes('window.confirm('), '删除要二次确认')
  assert.ok(html.includes('function stRef(') && html.includes('addRefFromCard(card)'), '可直接用作参考图')

  // ---- 持久化：进 workspace.json，重启不丢
  assert.ok(html.includes("state.canvases.push(c);") && html.includes('persist(); commitHistory();'),
    '收进 / 取回都写盘并进历史')
  assert.ok(html.includes('stBadge(); stRender();'), '操作后刷新角标与抽屉')

  // ---- 存盘要带上 staging 标记，否则重开页面会变成普通标签页
  assert.ok(html.includes('staging: c.staging ? 1 : undefined'),
    '服务端存档 / 导出工程带上 staging 标记')
  const stagingMarks = html.split('staging: c.staging ? 1 : undefined').length - 1
  assert.equal(stagingMarks, 3, 'localStorage 兜底存档 + 读档重建也都要认')

  // ---- 图集暂存入口（成员卡是隐藏的，必须有图集自己的入口，否则点不到）
  assert.ok(html.includes("label: '📥 收进暂存（整组搬，不拆开）'"), '图集右键菜单有收进暂存')
  assert.ok(html.includes("mk('button', 'btn btn-ghost btn-sm', '📥 收进暂存')"), '图集视图顶部有收进暂存')
  assert.ok(html.includes('window.__stageSet = function (setId)'), '暴露 __stageSet')
  assert.ok(html.includes('if (first) stStage(first);'), '图集暂存按成员卡走整组搬运')
})

test('补丁脚本可重复执行：重跑产物与仓库里的 legacy.html 完全一致', () => {
  const htmlPath = path.join(PLUGIN_DIR, 'app', 'legacy.html')
  const html = fs.readFileSync(htmlPath, 'utf8')
  const built = buildLegacyHtml({})
  assert.equal(built.text, html, 'app/legacy.html 是生成的产物，改了补丁就要重跑 node tools/legacy-patch.mjs')
  // 每条补丁都有命中记录（防止锚点悄悄失效）
  assert.ok(built.report.length >= 100)
  for (const r of built.report) assert.ok(r.hits >= 1, r.id + ' 没命中')
})

