#!/usr/bin/env node
/**
 * 生图画布 · 端到端联调脚本（Lead 用，不进插件运行时）
 *
 * 用法：
 *   node tools/smoke-live.mjs [--base http://127.0.0.1:8789/imgcanvas/api] [--gen] [--prompt "..."]
 *
 * 默认只跑不花钱的检查（画布 / 角色卡 / 技能 / 库 / 提示词 / 素材）；
 * 加 --gen 才真的提交一次出图（yunfei 通道，会消耗额度）。
 */

const args = process.argv.slice(2)
function arg(name, dflt) {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : dflt
}
const BASE = arg('base', 'http://127.0.0.1:8789/imgcanvas/api')
const DO_GEN = args.includes('--gen')
const PROMPT = arg('prompt', 'a photo of a red apple on a white wooden table, soft window light, 50mm')

const results = []
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail })
  const mark = ok ? 'ok  ' : 'FAIL'
  console.log(`${mark} ${name}${detail ? '  — ' + detail : ''}`)
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 二进制或非 JSON */ }
  return { status: res.status, json, text, res }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  console.log(`== 生图画布联调 @ ${BASE} ==\n`)

  /* 1. 健康 */
  const health = await api('/health')
  check('GET /health 200', health.status === 200, `ok=${health.json?.ok} cards=${health.json?.counts?.cards} skills=${health.json?.counts?.skills}`)
  check('两条通道有状态', Boolean(health.json?.channels), `jimeng.reachable=${health.json?.channels?.jimeng?.reachable} freeGate=${health.json?.channels?.jimeng?.freeGate} yunfei.configured=${health.json?.channels?.yunfei?.configured}`)

  /* 2. 画布：建 → 加节点 → 连线 → 分组 → 冲突 → 非法 op 不落盘 */
  const created = await api('/projects', { method: 'POST', body: { name: '联调画布' } })
  const project = created.json?.project
  check('POST /projects', Boolean(project?.id), `${project?.id} rev=${project?.rev}`)
  const pid = project.id

  const add = await api(`/projects/${pid}/ops`, {
    method: 'POST',
    body: {
      baseRev: project.rev,
      ops: [
        { op: 'node.add', node: { type: 'prompt', title: '提示词', x: 40, y: 40, text: 'a quiet room' } },
        { op: 'node.add', node: { type: 'card', title: '角色卡', x: 40, y: 260 } },
        { op: 'node.add', node: { type: 'gen', title: '生成', x: 400, y: 140, params: { channel: 'auto', ratio: '3:4', count: 1 } } },
      ],
    },
  })
  const nodes = add.json?.canvas?.nodes ?? []
  check('node.add ×3（缺省 id 自动生成）', nodes.length === 3 && nodes.every((n) => /^n_[0-9a-f]{8}$/.test(n.id)), `rev=${add.json?.rev}`)
  const [n1, n2, n3] = nodes

  const wire = await api(`/projects/${pid}/ops`, {
    method: 'POST',
    body: {
      baseRev: add.json.rev,
      ops: [
        { op: 'edge.add', edge: { from: { node: n1.id, port: 'text' }, to: { node: n3.id, port: 'text' } } },
        { op: 'edge.add', edge: { from: { node: n2.id, port: 'text' }, to: { node: n3.id, port: 'text' } } },
        { op: 'edge.add', edge: { from: { node: n1.id, port: 'text' }, to: { node: n3.id, port: 'text' } } },
        { op: 'group.add', group: { title: '组 1', color: 'blue', nodeIds: [n1.id, n3.id] } },
      ],
    },
  })
  const edges = wire.json?.canvas?.edges ?? []
  check('edge.add 幂等（重复连线不新增）', edges.length === 2, `edges=${edges.length}`)
  check('group.add', (wire.json?.canvas?.groups ?? []).length === 1)

  const stale = await api(`/projects/${pid}/ops`, { method: 'POST', body: { baseRev: 1, ops: [] } })
  check('落后 rev → 409 stale', stale.status === 409 && stale.json?.stale === true, `status=${stale.status}`)

  const bad = await api(`/projects/${pid}/ops`, { method: 'POST', body: { baseRev: wire.json.rev, ops: [{ op: 'node.add', node: { type: 'bogus' } }] } })
  const metaAfter = await api(`/projects/${pid}/meta`)
  check('非法 op → 400 且画布不变', bad.status === 400 && metaAfter.json?.rev === wire.json.rev, `status=${bad.status} rev=${metaAfter.json?.rev}`)

  const cascade = await api(`/projects/${pid}/ops`, { method: 'POST', body: { baseRev: metaAfter.json.rev, ops: [{ op: 'node.remove', id: n1.id }] } })
  const after = cascade.json?.canvas
  check('node.remove 级联删边 + 清分组', after?.nodes.length === 2 && after?.edges.length === 1 && after?.groups[0]?.nodeIds.length === 1, `nodes=${after?.nodes.length} edges=${after?.edges.length}`)

  /* 3. 角色卡 / 技能 */
  const cards = await api('/cards')
  const cardItems = cards.json?.items ?? []
  check('GET /cards', cardItems.length > 0, `共 ${cardItems.length} 张，示例：${cardItems[0]?.name ?? '—'}`)
  const one = cardItems[0]
  if (one) {
    const got = await api(`/cards/${one.id}`)
    check('GET /cards/{id}', got.json?.card?.id === one.id)
  }
  const skills = await api('/skills')
  const skillItems = skills.json?.items ?? []
  check('GET /skills', skillItems.length > 0, `共 ${skillItems.length} 个：${skillItems.slice(0, 3).map((s) => s.name).join(' / ')}`)

  /* 4. 拼提示词 */
  if (one) {
    const composed = await api('/cards/compose', { method: 'POST', body: { cardId: one.id, template: 'A' } })
    const text = composed.json?.text ?? ''
    check('POST /cards/compose', text.length > 20 && Array.isArray(composed.json?.parts), `${text.length} 字 / ${composed.json?.parts?.length} 段`)
  }

  /* 5. 四个库 */
  for (const kind of ['pose', 'costume', 'face', 'depth']) {
    const lib = await api(`/libs/${kind}?limit=3`)
    const items = lib.json?.items ?? []
    check(`GET /libs/${kind}`, items.length > 0, `total=${lib.json?.total} 首条=${items[0]?.name ?? items[0]?.title ?? '—'}`)
    if (items[0]) {
      const t = await api(`/libs/${kind}/thumb?id=${encodeURIComponent(items[0].id ?? '')}`)
      const len = Number(t.res.headers.get('content-length') ?? 0) || (t.text ? t.text.length : 0)
      check(`GET /libs/${kind}/thumb`, t.status === 200, `status=${t.status} type=${t.res.headers.get('content-type')}`)
    }
  }

  /* 6. 提示词库 */
  const prompts = await api('/prompts')
  check('GET /prompts', (prompts.json?.files ?? []).length > 0, `${(prompts.json?.files ?? []).length} 个 md 文件`)

  /* 7. 路径穿越 */
  const traversal = await api('/assets/file?path=..%2F..%2Fpackage.json')
  check('路径穿越被拒', traversal.status === 400 || traversal.status === 404, `status=${traversal.status}`)

  /* 8. 出图（可选） */
  if (DO_GEN) {
    const t0 = Date.now()
    const submitted = await api('/gen', { method: 'POST', body: { projectId: pid, nodeId: n3.id, prompt: PROMPT, channel: 'yunfei', ratio: '3:4', count: 1 } })
    check('POST /gen 受理', Boolean(submitted.json?.jobId), `jobId=${submitted.json?.jobId} channel=${submitted.json?.channel}`)
    const jid = submitted.json?.jobId
    let job = null
    const deadline = Date.now() + 300000
    while (Date.now() < deadline) {
      const got = await api(`/job?jid=${jid}`)
      job = got.json
      if (job?.status === 'done' || job?.status === 'error') break
      await sleep(3000)
    }
    check('出图完成', job?.status === 'done', `status=${job?.status} 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s ${job?.error ? '错误：' + (job.error.message ?? job.error) : ''}`)
    const out = job?.outputs?.[0]
    if (out) {
      const img = await fetch(new URL(out.url, BASE).href, { signal: AbortSignal.timeout(60000) })
      const buf = Buffer.from(await img.arrayBuffer())
      check('产物可下载', img.status === 200 && buf.length > 10000, `${buf.length} 字节 type=${img.headers.get('content-type')} 尺寸=${out.width}×${out.height}`)
      // HTTP /gen 只负责跑任务；回写节点是 agent 工具（imgcanvas_gen）与面板做的事，这里只核对 job 记的 nodeId
      check('job 记录 nodeId', job?.nodeId === n3.id, `nodeId=${job?.nodeId}`)
    }
  } else {
    console.log('skip  出图（加 --gen 才会真的提交，会消耗 yunfei 额度）')
  }

  /* 9. 素材库 */
  const assets = await api('/assets')
  check('GET /assets', Array.isArray(assets.json?.items), `共 ${assets.json?.items?.length ?? 0} 个素材`)

  const pass = results.filter((r) => r.ok).length
  console.log(`\n────────────────────────────────────────────────`)
  console.log(`通过 ${pass}/${results.length}`)
  if (pass !== results.length) {
    console.log('失败项：')
    for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}  ${r.detail ?? ''}`)
    process.exitCode = 1
  } else {
    console.log('全部通过 ✓')
  }
}

main().catch((error) => {
  console.error('联调脚本异常：', error)
  process.exitCode = 1
})
