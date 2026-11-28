#!/usr/bin/env node
/**
 * sync.mjs — 从两个本机源仓库导出「可发布」的快照到这个仓库。
 *
 * 这里（dsh-canvas-kit）是发布用的单仓库；真正的日常开发在相邻的两个目录里：
 *   ../prompt-workbench   → apps/prompt-desk
 *   ../dsh-imgcanvas      → plugins/dsh-imgcanvas
 *
 * 为什么用 git archive 而不是直接 cp：
 *  - 只导出被 git 跟踪的内容，`data/`（本机抓回来的提示词、截图、cookie）、
 *    `server/local-roots.json`（本机绝对路径）这类东西天然进不来；
 *  - 导出的是提交快照，不会把编辑到一半的文件带出去。
 *
 * 用法：node tools/sync.mjs [--dry]
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const KIT = path.resolve(HERE, '..')
const PARENT = path.resolve(KIT, '..')

const dry = process.argv.includes('--dry')

const TARGETS = [
  { repo: path.join(PARENT, 'prompt-workbench'), ref: 'HEAD', to: 'apps/prompt-desk' },
  { repo: path.join(PARENT, 'dsh-imgcanvas'), ref: 'release', to: 'plugins/dsh-imgcanvas' },
]

function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'buffer', maxBuffer: 512 * 1024 * 1024 })
}

for (const t of TARGETS) {
  if (!fs.existsSync(path.join(t.repo, '.git'))) {
    console.error(`✗ ${t.repo} 不是 git 仓库，跳过`)
    continue
  }
  const head = sh('git', ['rev-parse', '--short', t.ref], t.repo).toString().trim()
  console.log(`${dry ? '[dry] ' : ''}${t.to}  ←  ${path.basename(t.repo)}@${t.ref} (${head})`)
  if (dry) continue

  const dest = path.join(KIT, t.to)
  fs.rmSync(dest, { recursive: true, force: true })
  fs.mkdirSync(dest, { recursive: true })

  const tar = sh('git', ['archive', '--format=tar', t.ref], t.repo)
  execFileSync('tar', ['-x', '-C', dest], { input: tar, maxBuffer: 512 * 1024 * 1024 })
  console.log(`  ✓ ${fs.readdirSync(dest).length} 个顶层条目`)
}

if (!dry) {
  console.log('\n提交：git add -A && git commit -m "sync: 从本机源仓库重新导出快照"')
}
