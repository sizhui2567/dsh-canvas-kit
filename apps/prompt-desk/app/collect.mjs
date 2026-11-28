// 采集一次：读 db.json 里开启的 X 账号，抓公开时间线，提取提示词后入库
// 用法：node collect.mjs [--accounts 3] [--per 20] [--dry]
// 也可以被 server.js import 直接调用：collectOnce({ accounts, per })
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataFile = path.join(here, 'data', 'db.json');

const localDate = (d = new Date()) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const id = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

function classify(text) {
  const t = text.toLowerCase();
  if (/coser|cosplay|\bcos\b|原神|明日方舟|碧蓝航线|雷电将军|初音未来|同人/.test(t)) return '二次元 COS';
  if (/汉服|古装|国风|仙侠|旗袍|凤冠|敦煌|水墨|园林/.test(t)) return '国风古装';
  if (/x光|xray|机制|故障|像素排序|伪影|实验/.test(t)) return '机制实验';
  if (/街拍|抓拍|手机|直闪|自拍|便利店|地铁|雨夜|vlog/.test(t)) return '抓拍写实';
  return '影棚画报';
}

function guessSlots(text) {
  const rules = [
    ['角色', /人物[：:]|coser|角色/],
    ['场景', /场景|环境|地点|背景/],
    ['光线', /光[线位]|打光|布光|直闪/],
    ['画幅', /\d+\s*:\s*\d+|竖版|横版|画幅/],
    ['镜头', /\d+\s*mm|镜头|机位/],
    ['服装', /服装|穿搭|衣服|裙|外套/]
  ];
  const out = [];
  for (const [name, re] of rules) {
    if (re.test(text) && out.length < 4) out.push({ name, value: '待替换' });
  }
  while (out.length < 2) out.push({ name: '自定义', value: '待替换' });
  return out;
}

function looksLikePrompt(text) {
  if (!text || text.length < 80) return false;
  const hits = [/提示词/, /\d+\s*:\s*\d+/, /镜头|机位|光圈/, /光[线位]|打光|布光/, /画幅|竖版|横版/, /负面|避免|不要/];
  return hits.filter((re) => re.test(text)).length >= 2;
}

function pickText(s) {
  const t = String(s.text || '').replace(/\r/g, '').trim();
  const alts = [];
  const images = [];
  const media = s.media || {};
  for (const key of ['all', 'photos', 'videos']) {
    const arr = media[key];
    if (Array.isArray(arr)) {
      for (const m of arr) {
        if (!m) continue;
        if (m.alt) alts.push(String(m.alt).trim());
        if (m.url && !images.some((x) => x.url === m.url)) {
          images.push({ url: m.url, alt: String(m.alt || '').trim(), w: m.width || 0, h: m.height || 0, type: m.type || 'photo' });
        }
      }
    }
  }
  return { text: t, alt: alts.join('\n').trim(), images: images.slice(0, 8) };
}

async function fetchTimeline(handle) {
  const url = `https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle.replace(/^@/, ''))}/statuses`;
  const attempt = async () => {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    if (!Array.isArray(data.results)) throw new Error('unexpected payload');
    return data.results;
  };
  try {
    return await attempt();
  } catch (e) {
    await new Promise((r) => setTimeout(r, 2500));
    return attempt();
  }
}

export async function collectOnce({ accounts = 3, per = 20, dry = false } = {}) {
  const db = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  const MAX_ACCOUNTS = accounts;
  const PER_ACCOUNT = per;
  const DRY = dry;

  const byUrl = new Map(db.items.filter((i) => i.sourceUrl).map((i) => [i.sourceUrl, i]));
  let enriched = 0;
  const targets = db.accounts.filter((a) => a.on).slice(0, MAX_ACCOUNTS);
  let added = 0;
  const report = [];

  for (const acc of targets) {
    let rows = [];
    try {
      rows = await fetchTimeline(acc.handle);
    } catch (err) {
      report.push({ account: acc.handle, ok: false, error: String(err.message || err), added: 0 });
      db.logs.unshift({ time: new Date().toISOString(), source: 'X 监控', result: `${acc.handle} 抓取失败：${err.message}`, added: 0 });
      continue;
    }

    let n = 0;
    for (const s of rows.slice(0, PER_ACCOUNT)) {
      const { text, alt, images } = pickText(s);
      const body = [text, alt].filter(Boolean).join('\n\n');
      if (!looksLikePrompt(body)) continue;
      const url = s.url || (s.id ? `https://x.com/${acc.handle.replace(/^@/, '')}/status/${s.id}` : '');
      if (url && byUrl.has(url)) {
        const ex = byUrl.get(url);
        if (images.length && !(ex.images && ex.images.length)) {
          ex.images = images;
          if (s.author && s.author.name) ex.authorName = s.author.name;
          enriched++;
        }
        continue;
      }

      const marker = body.search(/提示词\s*[👇:：]?/);
      const promptPart = marker >= 0 ? body.slice(marker).replace(/^提示词\s*[👇:：]?\s*/, '') : body;
      const lines = promptPart.split('\n').map((l) => l.trim()).filter(Boolean);
      const firstLine = lines.find((l) => l.length > 12 && !/[:：]$/.test(l)) || lines[0] || promptPart.slice(0, 40);
      const title = firstLine.replace(/^[-—·\s]+/, '').slice(0, 46);
      const item = {
        id: id(url || body.slice(0, 120)),
        title,
        prompt: body,
        negative: '',
        author: acc.handle,
        authorName: (s.author && s.author.name) || acc.name,
        sourceType: 'x',
        sourceName: 'X',
        sourceUrl: url,
        use: classify(body),
        tags: (text.match(/#[^\s#]+/g) || []).slice(0, 3).map((t) => t.replace('#', '')),
        slots: guessSlots(body),
        images,
        hasFull: true,
        fav: false,
        capturedAt: localDate(new Date(s.created_at || Date.now())),
        origin: `X · ${acc.handle} · 公开时间线${alt ? ' + 图片 Alt' : ''}`
      };
      if (!DRY) {
        db.items.unshift(item);
        byUrl.set(url, item);
      }
      n++;
    }

    const todayStr = localDate();
    acc.today = (acc.todayDate === todayStr ? (acc.today || 0) : 0) + n;
    acc.todayDate = todayStr;
    acc.lastCheck = '今天 ' + new Date().toTimeString().slice(0, 5);
    if (acc.issue === '回填预览') acc.issue = '';
    added += n;
    report.push({ account: acc.handle, ok: true, fetched: rows.length, added: n });
    if (!DRY) db.logs.unshift({ time: new Date().toISOString(), source: 'X 监控', result: `${acc.handle} 扫描 ${rows.length} 条`, added: n });
    await new Promise((r) => setTimeout(r, 1200));
  }

  db.logs = db.logs.slice(0, 50);
  if (!DRY) fs.writeFileSync(dataFile, JSON.stringify(db, null, 1), 'utf8');

  return { dry: DRY, accounts: targets.length, added, enriched, total: db.items.length, report };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const argOf = (name, fallback) => {
    const i = args.indexOf('--' + name);
    return i >= 0 && args[i + 1] ? Number(args[i + 1]) : fallback;
  };
  const res = await collectOnce({
    accounts: argOf('accounts', 3),
    per: argOf('per', 20),
    dry: args.includes('--dry'),
  });
  console.log(JSON.stringify(res, null, 2));
}
