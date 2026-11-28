#!/usr/bin/env node
/**
 * 探查 workspace.json 里 card 的真实结构（为「图片外置」迁移做依据）
 * 用法：node tools/probe-cards.mjs [--file <path>]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const args = process.argv.slice(2)
const i = args.indexOf('--file')
const file = i >= 0 ? args[i + 1] : path.join(os.homedir(), '.dsh-imgcanvas', 'legacy', 'workspace.json')

const stat = fs.statSync(file)
console.log('file:', file, (stat.size / 1048576).toFixed(1), 'MB')

// 只读前 3MB 找 cards 数组的第一张卡
const fd = fs.openSync(file, 'r')
const buf = Buffer.alloc(3 * 1024 * 1024)
fs.readSync(fd, buf, 0, buf.length, 0)
fs.closeSync(fd)
const s = buf.toString('utf8')

const ci = s.indexOf('"cards":[')
console.log('cards 数组偏移:', ci)
if (ci < 0) {
  console.log('没找到 cards 数组，文件头：', s.slice(0, 200))
  process.exit(0)
}
const start = s.indexOf('{', ci + 9)
const seg = s.slice(start, start + 300000)

// 统计第一张卡的键（值里如果有 "xxx": 会误判，所以只取前 60 个键名并去重）
const keys = []
const re = /"([A-Za-z_][A-Za-z0-9_]*)":/g
let m
while ((m = re.exec(seg)) && keys.length < 60) {
  if (!keys.includes(m[1])) keys.push(m[1])
  if (m.index > 60000) break
}
console.log('第一张卡候选键:', keys.join(', '))

// 打印卡的前 400 字符（把超长字符串截断，避免刷屏）
const head = seg.slice(0, 400).replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]{20,}/g, 'data:image/...;base64,<BASE64 已截断>')
console.log('卡片开头:', head.replace(/\s+/g, ' '))

// 找 dataURL 出现在哪个键上
const dm = seg.match(/"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*"data:image\/([a-z]+);base64,([A-Za-z0-9+/=]{100,})/)
if (dm) {
  console.log('dataURL 字段名:', dm[1], '| 类型:', dm[2], '| base64 长度:', dm[3].length)
} else {
  console.log('前 300KB 里没直接找到 dataURL，可能字段名不同或图片走别处')
  const anyData = seg.indexOf('data:image')
  console.log('首个 data:image 位置:', anyData)
  if (anyData > 0) console.log('附近 200 字:', seg.slice(Math.max(0, anyData - 200), anyData + 60).replace(/\s+/g, ' '))
}
