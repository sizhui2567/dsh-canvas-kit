/**
 * local-paths.mjs — 本机路径的「外置配置」。
 *
 * 仓库里不放任何本机绝对路径（换台机器就是垃圾信息，也容易带出用户名），
 * 需要本机库目录时读同目录下的 `local-roots.json`——它被 .gitignore 掉了，
 * 只在这台机器上存在。文件不存在时一律回空串，由调用方按「没装库」降级处理。
 *
 * local-roots.json 的形状（值都是绝对路径，缺项就留空）：
 * {
 *   "costume": "D:\\libs\\costume",
 *   "face": "D:\\libs\\faces",
 *   "depth": "D:\\libs\\pose-depth-gallery",
 *   "depthAlt": "D:\\libs\\aigc\\pose-depth-gallery",
 *   "aigcWorkspace": "D:\\libs\\aigc\\data\\workspace.json",
 *   "zySkillRoot": "D:\\libs\\aigc\\.workbuddy\\skills\\zy-cinematic-realism"
 * }
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FILE = path.join(HERE, 'local-roots.json')

let cached = null

/** 读整份本机覆盖（缓存一次；进程内改了这个文件要重启才生效，够用）。 */
export function localRoots() {
  if (cached) return cached
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    cached = raw && typeof raw === 'object' ? raw : {}
  } catch {
    cached = {}
  }
  return cached
}

/** 取一项本机路径；没有就是空串。 */
export function localRoot(name) {
  const v = localRoots()[name]
  return typeof v === 'string' ? v.trim() : ''
}

/** 拼路径，但任何一段为空就整体回空串（不会拼出相对路径喂给 fs）。 */
export function joinLocal(root, ...parts) {
  if (!root) return ''
  return path.join(root, ...parts)
}
