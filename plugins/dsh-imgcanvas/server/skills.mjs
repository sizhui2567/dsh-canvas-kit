/**
 * skills.mjs — 技能库 + 导出 SKILL.md（CONTRACT §2.5 / §9）。
 *
 * 技能 = 一段可复用的「角色提示词 + 步骤 + 铁律 + 参考文件」。
 * 导出产物：<dir>/<id>/SKILL.md，YAML frontmatter 只写 name / description，
 * 正文含 触发词 / 步骤 / 铁律 / 参考文件（外加系统提示词正文）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  ApiError,
  ensureDir,
  listJsonFiles,
  nowMs,
  readJson,
  stripSecrets,
  strOr,
  toStringArray,
  uid,
  writeJsonAtomic,
} from './store.mjs'

/** 默认导出目录：C:\Users\<me>\.agents\skills（契约 §3 的 `~/.agents/skills`）。 */
export function defaultSkillsDir() {
  return path.join(os.homedir(), '.agents', 'skills')
}

export function normalizeSkill(input = {}, prev = null) {
  const raw = input && typeof input === 'object' ? input : {}
  const skill = { ...(prev || {}) }
  for (const key of Object.keys(raw)) skill[key] = raw[key]

  skill.id = strOr(raw.id, '').trim() || strOr(prev?.id, '').trim() || uid('s', 6)
  skill.name = strOr(raw.name ?? prev?.name, '').trim() || '未命名技能'
  skill.summary = strOr(raw.summary ?? prev?.summary, '')
  skill.systemPrompt = strOr(raw.systemPrompt ?? prev?.systemPrompt, '')
  skill.steps = toStringArray(raw.steps ?? prev?.steps)
  skill.rules = toStringArray(raw.rules ?? prev?.rules)
  skill.refs = toStringArray(raw.refs ?? prev?.refs)
  skill.triggers = toStringArray(raw.triggers ?? prev?.triggers)
  skill.source = strOr(raw.source ?? prev?.source, 'manual')
  skill.exportedPath = strOr(raw.exportedPath ?? prev?.exportedPath, '')
  skill.createdAt = Number.isFinite(Number(prev?.createdAt))
    ? Number(prev.createdAt)
    : Number.isFinite(Number(raw.createdAt))
      ? Number(raw.createdAt)
      : nowMs()
  skill.updatedAt = nowMs()
  return skill
}

/** 触发词：显式 triggers 优先，否则用 name + 前两个 refs 兜底，绝不编造。 */
function skillTriggers(skill) {
  if (skill.triggers.length) return skill.triggers
  const derived = [skill.name]
  return derived.filter(Boolean)
}

/** YAML 标量安全写法：带冒号/引号/换行的值一律用双引号包起来并转义。 */
function yamlScalar(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return '""'
  if (/^[a-zA-Z0-9\u4e00-\u9fa5._/\-]+$/.test(text)) return text
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * 渲染 SKILL.md 全文。frontmatter 只有 name / description（description 取 summary，
 * 空的话退回 systemPrompt 首句），正文四段固定：触发词 / 步骤 / 铁律 / 参考文件。
 */
export function renderSkillMd(skill) {
  const description = strOr(skill.summary, '').trim() || strOr(skill.systemPrompt, '').split(/[。\n]/)[0] || strOr(skill.name)
  const lines = ['---', `name: ${yamlScalar(skill.name)}`, `description: ${yamlScalar(description)}`, '---', '']

  lines.push(`# ${skill.name}`, '')
  if (strOr(skill.summary, '').trim()) lines.push(strOr(skill.summary).trim(), '')

  const triggers = skillTriggers(skill)
  lines.push('## 触发词', '')
  if (triggers.length) for (const t of triggers) lines.push(`- ${t}`)
  else lines.push('- （未登记）')
  lines.push('')

  lines.push('## 步骤', '')
  if (skill.steps.length) skill.steps.forEach((step, i) => lines.push(`${i + 1}. ${step}`))
  else lines.push('1. （未登记）')
  lines.push('')

  lines.push('## 铁律', '')
  if (skill.rules.length) for (const rule of skill.rules) lines.push(`- ${rule}`)
  else lines.push('- （未登记）')
  lines.push('')

  lines.push('## 参考文件', '')
  if (skill.refs.length) for (const ref of skill.refs) lines.push(`- ${ref}`)
  else lines.push('- （未登记）')
  lines.push('')

  if (strOr(skill.systemPrompt, '').trim()) {
    lines.push('## 系统提示词', '', strOr(skill.systemPrompt).trim(), '')
  }

  lines.push('<!-- 由 dsh-imgcanvas 导出（' + new Date().toISOString() + '） -->', '')
  return lines.join('\n')
}

/**
 * @param {{dataDir:string}} options
 */
export function createSkills({ dataDir }) {
  const dir = ensureDir(path.join(path.resolve(dataDir), 'skills'))

  const fileOf = (id) => {
    const safe = String(id || '').replace(/[^a-zA-Z0-9._-]/g, '')
    if (!safe) throw new ApiError('技能 id 非法', 400)
    return path.join(dir, `${safe}.json`)
  }

  function all() {
    const items = []
    for (const name of listJsonFiles(dir)) {
      const skill = readJson(path.join(dir, name), null)
      if (skill && typeof skill === 'object') items.push({ ...skill, id: strOr(skill.id, name.replace(/\.json$/i, '')) })
    }
    items.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
    return items
  }

  function list(query = {}) {
    const q = typeof query === 'string' ? { q: query } : query && typeof query === 'object' ? query : {}
    const keyword = strOr(q.q, '').trim().toLowerCase()
    const items = all().filter((skill) => {
      if (!keyword) return true
      return [skill.id, skill.name, skill.summary, skill.systemPrompt, ...(skill.steps || []), ...(skill.rules || [])]
        .join(' ')
        .toLowerCase()
        .includes(keyword)
    })
    return { items }
  }

  function get(id) {
    const skill = readJson(fileOf(id), null)
    if (!skill) throw new ApiError(`技能不存在：${id}`, 404)
    return { ...skill, id: strOr(skill.id, String(id)) }
  }

  function save(input) {
    const raw = input && typeof input === 'object' ? input : {}
    const prev = raw.id ? readJson(fileOf(raw.id), null) : null
    const skill = normalizeSkill(raw, prev)
    writeJsonAtomic(fileOf(skill.id), stripSecrets(skill))
    return skill
  }

  function remove(id) {
    const file = fileOf(id)
    if (!fs.existsSync(file)) return { ok: false, error: `技能不存在：${id}` }
    fs.unlinkSync(file)
    return { ok: true }
  }

  /** POST /skills：{action:"save"|"remove", skill} */
  function op(payload = {}) {
    const action = strOr(payload.action, '')
    const skill = payload.skill && typeof payload.skill === 'object' ? payload.skill : {}
    if (action === 'save') {
      if (!skill.name && !skill.id) return { ok: false, error: 'save 需要 skill.name 或 skill.id' }
      const saved = save(skill)
      return { ok: true, skill: saved, items: all() }
    }
    if (action === 'remove') {
      const id = strOr(skill.id, strOr(payload.id, ''))
      if (!id) return { ok: false, error: 'remove 需要 skill.id' }
      const result = remove(id)
      if (!result.ok) return result
      return { ok: true, items: all() }
    }
    return { ok: false, error: `未知 action：${action || '(空)'}（应为 save|remove）` }
  }

  /**
   * 导出 SKILL.md 到 <dir>/<id>/SKILL.md。
   * 目录不可写时返回 {ok:false, error}，不抛、不崩（契约要求）。
   */
  function exportSkill(id, options = {}) {
    let skill
    try {
      skill = get(id)
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
    const target = path.resolve(strOr(options.dir, '').trim() || defaultSkillsDir())
    const folder = path.join(target, skill.id)
    const file = path.join(folder, 'SKILL.md')
    try {
      ensureDir(folder)
      fs.writeFileSync(file, renderSkillMd(skill), 'utf8')
    } catch (error) {
      return { ok: false, error: `导出失败（目录不可写？）：${target} — ${String(error?.message ?? error)}` }
    }
    try {
      const updated = { ...skill, exportedPath: file, updatedAt: nowMs() }
      writeJsonAtomic(fileOf(skill.id), stripSecrets(updated))
    } catch {
      /* 导出成功但回写失败不该算失败，路径照样回给调用方 */
    }
    return { ok: true, path: file }
  }

  return { dir, all, list, get, save, remove, op, exportSkill, render: renderSkillMd }
}
