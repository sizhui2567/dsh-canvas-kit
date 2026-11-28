// Promptsref 增量采集：只走 robots 允许的详情页，串行 + 限速 + 断点续爬
// 用法：node crawl.mjs [--max 20] [--delay 6000]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dbFile = path.join(here, 'data', 'db.json');
const stateFile = path.join(here, 'data', 'crawl.json');

const args = process.argv.slice(2);
const argOf = (n, d) => {
  const i = args.indexOf('--' + n);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : d;
};
const MAX = argOf('max', 20);
const DELAY = argOf('delay', 6000);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
const state = fs.existsSync(stateFile)
  ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  : { done: [], queue: [] };

const id = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
const known = new Set(db.items.filter((i) => i.sourceName === 'Promptsref').map((i) => i.sourceUrl));

// 每轮先扫库页，把 HTML 里露出的 share_id 变成种子（库页允许抓，robots 只禁 /api/ 与 /_next/）
const LIB_PAGES = [
  'https://promptsref.com/zh/library/gpt-image',
  'https://promptsref.com/zh/library/photo-prompt',
  'https://promptsref.com/zh/library/nano-banana-pro'
];
async function discover() {
  let found = 0;
  for (const page of LIB_PAGES) {
    try {
      const r = await fetch(page, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' } });
      if (!r.ok) continue;
      const html = await r.text();
      const ids = [...new Set([...html.matchAll(/\b([a-f0-9]{32})\b/g)].map((m) => m[1]))];
      for (const sid of ids) {
        const url = `https://promptsref.com/zh/prompt/${sid}`;
        if (seen.has(url) || state.queue.includes(url)) continue;
        state.queue.push(url);
        found++;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 1500));
  }
  return found;
}

// 种子：先从已有条目的详情页出发，滚出“相关作品”
if (!state.queue.length && !state.started) {
  state.queue = db.items
    .filter((i) => i.sourceName === 'Promptsref' && i.sourceUrl)
    .slice(0, 40)
    .map((i) => i.sourceUrl);
  state.started = true;
}

const decode = (s) =>
  String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();

function classify(text) {
  const t = text.toLowerCase();
  if (/cosplay|\bcos\b|anime|character|figurine|chibi/.test(t)) return '二次元 COS';
  if (/street|flash|selfie|iphone|phone photo|snapshot|candid/.test(t)) return '抓拍写实';
  if (/x-ray|xray|infrared|glitch|pixel sort|scan/.test(t)) return '机制实验';
  if (/hanfu|kimono|traditional chinese|guofeng/.test(t)) return '国风古装';
  return '影棚画报';
}

function slotsOf(text) {
  const rules = [['角色', /subject|character|woman|man|人物/i], ['场景', /scene|background|setting|环境/i], ['光线', /light|光线|光照/i], ['镜头', /lens|camera|镜头|shot/i]];
  const out = [];
  for (const [n, re] of rules) if (re.test(text) && out.length < 4) out.push({ name: n, value: '待替换' });
  while (out.length < 2) out.push({ name: '自定义', value: '待替换' });
  return out;
}

let added = 0;
let visited = 0;
const seen = new Set(state.done);
if (state.discoverEachRun !== false) {
  const discovered = await discover();
  console.error('discovered seeds:', discovered);
}

while (state.queue.length && visited < MAX) {
  const url = state.queue.shift();
  if (!url || seen.has(url)) continue;
  if (known.has(url)) { state.done.push(url); seen.add(url); continue; }
  visited++;
  let html = '';
  try {
    const once = async () => {
      const res = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    };
    try {
      html = await once();
    } catch {
      await new Promise((r) => setTimeout(r, 2500));
      html = await once();
    }
  } catch (err) {
    state.done.push(url);
    seen.add(url);
    console.error('skip', url, err.message);
    await new Promise((r) => setTimeout(r, DELAY));
    continue;
  }

  const bodyMatch = html.match(/id="prompt-full-text"[^>]*>([\s\S]*?)<\/div>/);
  const prompt = bodyMatch ? decode(bodyMatch[1]) : '';
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/);
  const title = titleMatch ? decode(titleMatch[1]).replace(/\s*[|·-]\s*Promptsref.*$/i, '').trim() : '';
  const thumbMatch = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/);
  const langMatch = html.match(/<html[^>]+lang="([^"]+)"/);

  if (prompt.length > 60 && !known.has(url)) {
    db.items.unshift({
      id: id(url),
      title: title || prompt.slice(0, 40),
      prompt,
      negative: '',
      author: 'Promptsref',
      sourceType: 'site',
      sourceName: 'Promptsref',
      sourceUrl: url,
      use: classify(prompt + ' ' + title),
      tags: [],
      slots: slotsOf(prompt),
      hasFull: true,
      fav: false,
      capturedAt: new Date().toISOString().slice(0, 10),
      origin: `Promptsref · 详情页正文`,
      images: thumbMatch ? [{ url: thumbMatch[1], alt: title, w: 0, h: 0, type: 'photo' }] : []
    });
    known.add(url);
    added++;
  }

  // 顺着“相关作品”继续滚，只收站内 prompt 详情链接
  const related = [...new Set([...html.matchAll(/href="(\/[a-z]{2}(?:-[a-z]{2})?\/prompt\/[a-f0-9]{20,})"/g)].map((m) => 'https://promptsref.com' + m[1]))];
  for (const r of related) if (!seen.has(r) && !state.queue.includes(r)) state.queue.push(r);

  state.done.push(url);
  seen.add(url);
  await new Promise((r) => setTimeout(r, DELAY));
}

state.done = state.done.slice(-5000);
state.queue = state.queue.slice(0, 3000);
fs.writeFileSync(stateFile, JSON.stringify(state, null, 1), 'utf8');
fs.writeFileSync(dbFile, JSON.stringify(db, null, 1), 'utf8');

console.log(JSON.stringify({ visited, added, total: db.items.length, queue: state.queue.length, done: state.done.length }, null, 2));
