// 把现有 prompt_lib 采集结果导入成工作台统一数据
// 用法：node import.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', '..', 'prompt_lib');
const outDir = path.join(here, 'data');
fs.mkdirSync(outDir, { recursive: true });

const id = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
const items = [];

/* ---------- 1. X 分类文件 ---------- */
const CATS = [
  ['30-图片提示词-抓拍写实.md', '抓拍写实'],
  ['31-图片提示词-影棚画报.md', '影棚画报'],
  ['32-图片提示词-二次元COS.md', '二次元 COS'],
  ['33-图片提示词-机制实验.md', '机制实验'],
  ['34-图片提示词-国风古装.md', '国风古装']
];

const slotHints = [
  ['角色', /\{角色\}|｛角色｝|人物[:：]/],
  ['场景', /场景|地点|背景/],
  ['光线', /光[线位]|打光|布光/],
  ['画幅', /\d+:\d+|画幅|竖版|横版/],
  ['镜头', /\d+mm|镜头|机位/],
  ['服装', /服装|衣|裙|外套/]
];

function guessSlots(text) {
  const out = [];
  for (const [name, re] of slotHints) {
    if (re.test(text) && out.length < 4) out.push({ name, value: '待替换' });
  }
  while (out.length < 2) out.push({ name: '自定义', value: '待替换' });
  return out;
}

for (const [file, use] of CATS) {
  const p = path.join(libDir, file);
  console.log('read', file, fs.existsSync(p));
  if (!fs.existsSync(p)) continue;
  const md = fs.readFileSync(p, 'utf8');
  const chunks = md.split(/^##\s+/m).slice(1);
  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    const title = lines[0].trim().replace(/^\d+[.、]\s*/, '');
    if (!title || /^(目录|说明|备注)/.test(title)) continue;
    const metaLine = lines.find((l) => l.startsWith('`@')) || '';
    const urlMatch = chunk.match(/<(https:\/\/x\.com\/[^>]+)>/);
    const codeMatch = chunk.match(/```(?:text)?\r?\n([\s\S]*?)```/);
    if (!codeMatch) continue;
    const prompt = codeMatch[1].replace(/\r\n/g, '\n').trim();
    if (prompt.length < 40) continue;
    const author = (metaLine.match(/`(@[^·`]+)/) || [])[1] || '@unknown';
    const tags = metaLine.split('·').slice(2).join('·').split(/[\/、]/).map((s) => s.trim()).filter(Boolean).slice(0, 3);
    const dateMatch = metaLine.match(/(20\d\d-\d\d-\d\d)/);
    items.push({
      id: id(file + title),
      title,
      prompt,
      negative: '',
      author,
      sourceType: 'x',
      sourceName: 'X',
      sourceUrl: urlMatch ? urlMatch[1] : '',
      use,
      tags,
      slots: guessSlots(prompt),
      hasFull: true,
      fav: false,
      capturedAt: dateMatch ? dateMatch[1] : '2026-11-12',
      origin: `X · ${author} · 正文提取`
    });
  }
}

/* ---------- 2. Promptsref 本地库 ---------- */
function classify(text) {
  const t = text.toLowerCase();
  if (/cosplay|\bcos\b|anime|character sheet|figurine|chibi/.test(t)) return '二次元 COS';
  if (/street|flash|selfie|iphone|phone photo|snapshot|candid|night shot/.test(t)) return '抓拍写实';
  if (/x-ray|xray|infrared|glitch|pixel sort|scan|mechanism/.test(t)) return '机制实验';
  if (/hanfu|kimono|traditional chinese|guofeng/.test(t)) return '国风古装';
  return '影棚画报';
}

const psrFile = path.join(libDir, 'promptsref', 'promptsref-data.js');
if (fs.existsSync(psrFile)) {
  const raw = fs.readFileSync(psrFile, 'utf8');
  const jsonText = raw.replace(/^[\s\S]*?window\.PSRDATA\s*=\s*/, '').replace(/;\s*$/, '');
  try {
    const arr = JSON.parse(jsonText);
    for (const d of arr) {
      const prompt = (d.prompt || '').trim();
      if (!prompt) continue;
      items.push({
        id: id('psr' + d.id),
        title: d.title || '(无标题)',
        prompt,
        negative: d.negative || '',
        author: 'Promptsref',
        sourceType: 'site',
        sourceName: 'Promptsref',
        sourceUrl: d.url || '',
        use: classify(prompt + ' ' + (d.title || '')),
        tags: (d.categories || []).slice(0, 3),
        slots: guessSlots(prompt + ' ' + d.title),
        hasFull: true,
        fav: false,
        capturedAt: d.capturedAt || '2026-11-12',
        origin: `Promptsref · ${d.lang || 'en'} · 公开正文`
      });
    }
  } catch (e) {
    console.error('promptsref parse failed:', e.message);
  }
}

/* ---------- 3. 账号与源种子 ---------- */
const accounts = [
  // 换成你自己要监控的账号：名字、@handle、用途、频率、取文范围、今日条数、开关
  ['示例账号', '@sample_creator', '抓拍写实', '30 分钟', '正文 + Alt', 0, true],
  ['示例账号 2', '@sample_creator_2', '影棚画报', '60 分钟', '正文 + 回复', 0, true],
  ['示例账号 3', '@sample_creator_3', '二次元 COS', '6 小时', '图片 Alt', 0, false, '示例：Alt 全空']
].map(([name, handle, use, freq, scope, today, on, issue], i) => ({
  id: 'acc-' + (i + 1),
  name, handle, use, freq, scope, today, on, issue: issue || '',
  lastCheck: today ? '今天' : '昨天'
}));

const sources = [
  {
    id: 'promptsref', name: 'Promptsref', status: 'ok', mode: ['本地缓存', '公开抓取'],
    desc: 'GPT Image 提示词库。正文服务端渲染，公开可读；优先本地缓存，增量同步新案例。',
    freq: '每天 08:00', lastSync: '今天 09:40', login: '不需要'
  },
  {
    id: 'yooai', name: 'YOOAI', status: 'idle', mode: ['公开抓取'],
    desc: 'AI 图片提示词目录，约 5.9K 条。公开页面可浏览；分页、标签与正文结构待验证后接入。',
    freq: '手动', lastSync: '今天 09:12', login: '不需要'
  },
  {
    id: 'webtomind', name: 'WebToMind', status: 'warn', mode: ['登录态读取', '仅预览'],
    desc: '案例提示词在登录墙后。只保存预览片段与槽位结构；需要你打开自己的浏览器登录后，才读取当前页正文。',
    freq: '手动', lastSync: '11-15 22:31', login: '未连接'
  }
];

const db = {
  version: 1,
  builtAt: new Date().toISOString(),
  items,
  accounts,
  sources,
  trials: [],
  logs: []
};

fs.writeFileSync(path.join(outDir, 'db.json'), JSON.stringify(db, null, 1), 'utf8');
const byUse = {};
for (const it of items) byUse[it.use] = (byUse[it.use] || 0) + 1;
console.log('items:', items.length, byUse);
