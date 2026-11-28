/**
 * tests/assets-api.test.mjs — 「统一资产工作台」HTTP 接口（包 1）质量闸。
 *
 *   node dsh-imgcanvas/tests/assets-api.test.mjs
 *
 * 覆盖（全部走 HTTP，回环 127.0.0.1）：
 *   GET  /imgcanvas/api/cards?q=&tag=&template=
 *   GET  /imgcanvas/api/cards/<id>          200 / 404 {error:{code:'NOT_FOUND'}}
 *   POST /imgcanvas/api/cards {card}        归一化：styleAnchors 截 2 / template 非法落 A / refs 去前缀
 *   POST /imgcanvas/api/cards/<id>/remove   200 / 404
 *   skills 同 4 条
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { createImgCanvas } from '../server/service.mjs'

const tmpDirs = []
after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响结论 */
    }
  }
})

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imgcanvas-assets-api-'))
tmpDirs.push(dataDir)

const svc = createImgCanvas({
  dataDir,
  config: { version: '0.1.0-assets-test', seedDir: false, distillModule: false },
})

const server = http.createServer((req, res) => {
  Promise.resolve(svc.handle(req, res)).catch((error) => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    }
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const BASE = `http://127.0.0.1:${server.address().port}/imgcanvas/api`

after(() => {
  try {
    server.closeAllConnections?.()
    server.close()
  } catch {
    /* 已关闭 */
  }
})

async function jget(pathname) {
  const res = await fetch(BASE + pathname)
  return { status: res.status, body: await res.json() }
}
async function jpost(pathname, body) {
  const res = await fetch(BASE + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  return { status: res.status, body: await res.json() }
}

/* ================================================================ 角色卡 */

test('cards：save（新形态 {card}）→ 归一化 + 回 {ok,card}', async () => {
  const r = await jpost('/cards', {
    card: {
      name: '工作台卡',
      face: '冷白皮',
      hair: '黑长直',
      styleAnchors: ['电影写实', '胶片颗粒', '多余锚点会被截掉'],
      template: 'Z', // 非法 → A
      tags: ['COS', '测试'],
      negative: ['低清'],
      refs: [
        { kind: 'face', id: 'face/f0001' }, // 前缀应剥掉
        { kind: 'pose', id: 'P0001_front' },
        { kind: 'bogus', id: 'x1' }, // 非法 kind 被过滤
        { kind: 'face', id: '' }, // 空 id 被过滤
      ],
    },
  })
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  const card = r.body.card
  assert.ok(card.id, '有 id')
  assert.equal(card.template, 'A', '非法 template 落回 A')
  assert.deepEqual(card.styleAnchors, ['电影写实', '胶片颗粒'], 'styleAnchors 截到 2')
  assert.deepEqual(
    card.refs,
    [
      { kind: 'face', id: 'f0001' },
      { kind: 'pose', id: 'P0001_front' },
    ],
    'refs 规范化：face/f0001 → f0001，非法/空被过滤',
  )
})

test('cards：list 过滤（q / tag / template）', async () => {
  const a = await jpost('/cards', { card: { name: '检索卡A', face: '桃花眼', tags: ['古风'], template: 'B' } })
  await jpost('/cards', { card: { name: '检索卡B', face: '杏眼', tags: ['现代'], template: 'C' } })

  const all = await jget('/cards')
  assert.equal(all.status, 200)
  assert.equal(all.body.ok, true)
  assert.ok(Array.isArray(all.body.items))
  assert.ok(all.body.items.length >= 2)

  const byQ = await jget('/cards?q=' + encodeURIComponent('桃花眼'))
  assert.ok(byQ.body.items.some((c) => c.id === a.body.card.id))

  const byTag = await jget('/cards?tag=' + encodeURIComponent('古风'))
  assert.ok(byTag.body.items.every((c) => (c.tags || []).includes('古风')))

  const byTpl = await jget('/cards?template=B')
  assert.ok(byTpl.body.items.every((c) => c.template === 'B'))
})

test('cards：get 单卡全文 + 404 统一错误格式', async () => {
  const saved = await jpost('/cards', { card: { name: '详情卡', promptText: '一段提示词' } })
  const id = saved.body.card.id

  const got = await jget(`/cards/${id}`)
  assert.equal(got.status, 200)
  assert.equal(got.body.ok, true)
  assert.equal(got.body.card.id, id)
  assert.equal(got.body.card.promptText, '一段提示词')
  // 业务字段都在，不带任何敏感字段
  for (const k of ['key', 'token', 'secret', 'password']) assert.equal(got.body.card[k], undefined)

  const missing = await jget('/cards/c_not_exist_404')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.error.code, 'NOT_FOUND')
  assert.ok(missing.body.error.message.includes('不存在'))
})

test('cards：remove 200 + 404', async () => {
  const saved = await jpost('/cards', { card: { name: '要删的卡' } })
  const id = saved.body.card.id

  const rm = await jpost(`/cards/${id}/remove`)
  assert.equal(rm.status, 200)
  assert.equal(rm.body.ok, true)
  assert.equal((await jget(`/cards/${id}`)).status, 404)

  const again = await jpost(`/cards/${id}/remove`)
  assert.equal(again.status, 404)
  assert.equal(again.body.error.code, 'NOT_FOUND')
})

test('cards：覆盖保存保留 createdAt，updatedAt 刷新', async () => {
  const saved = await jpost('/cards', { card: { name: '演进卡' } })
  const id = saved.body.card.id
  const createdAt = saved.body.card.createdAt

  await new Promise((r) => setTimeout(r, 10))
  const updated = await jpost('/cards', { card: { id, name: '演进卡v2', face: '新脸' } })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.card.createdAt, createdAt, 'createdAt 保留')
  assert.ok(updated.body.card.updatedAt >= saved.body.card.updatedAt)
  assert.equal(updated.body.card.face, '新脸')
})

/* ================================================================ 技能 */

test('skills：save / list / get / remove + 404', async () => {
  const saved = await jpost('/skills', {
    skill: { name: '工作台技能', summary: '一句话', systemPrompt: '你是提示词工程师', temperature: 0.7 },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  const id = saved.body.skill.id
  assert.ok(id)
  assert.equal(saved.body.skill.temperature, 0.7)

  const list = await jget('/skills')
  assert.equal(list.body.ok, true)
  assert.ok(list.body.items.some((s) => s.id === id))

  const got = await jget(`/skills/${id}`)
  assert.equal(got.status, 200)
  assert.equal(got.body.skill.systemPrompt, '你是提示词工程师')

  const missing = await jget('/skills/s_not_exist_404')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'NOT_FOUND')

  const rm = await jpost(`/skills/${id}/remove`)
  assert.equal(rm.status, 200)
  assert.equal((await jget(`/skills/${id}`)).status, 404)
  assert.equal((await jpost(`/skills/${id}/remove`)).status, 404)
})

test('skills：覆盖保存保留 createdAt；steps/rules 数组透传', async () => {
  const saved = await jpost('/skills', { skill: { name: '演进技能', steps: ['第一步'], rules: ['铁律一'] } })
  const id = saved.body.skill.id
  assert.deepEqual(saved.body.skill.steps, ['第一步'])

  const updated = await jpost('/skills', { skill: { id, name: '演进技能v2', summary: '新简介' } })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.skill.createdAt, saved.body.skill.createdAt)
  assert.deepEqual(updated.body.skill.steps, ['第一步'], '未给字段沿用旧值')
})

/* ============================================================== 旧形态兼容 */

test('旧形态 {action:save} 仍然可用（不破坏老调用方）', async () => {
  const card = await jpost('/cards', { action: 'save', card: { name: '旧形态卡' } })
  assert.equal(card.status, 200)
  assert.equal(card.body.ok, true)
  const id = card.body.card.id
  await jpost(`/cards/${id}/remove`)

  const skill = await jpost('/skills', { action: 'save', skill: { name: '旧形态技能' } })
  assert.equal(skill.status, 200)
  const sid = skill.body.skill.id
  await jpost(`/skills/${sid}/remove`)
})
