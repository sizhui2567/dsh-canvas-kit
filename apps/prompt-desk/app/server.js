// Prompt Desk 本地服务：零依赖 Node HTTP
// 用法：node server.js [端口]
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { collectOnce } from './collect.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const dataFile = path.join(here, 'data', 'db.json');
const PORT = Number(process.argv[2] || process.env.PORT || 8787);
const imagesDir = path.join(here, 'data', 'images');
fs.mkdirSync(imagesDir, { recursive: true });

if (!fs.existsSync(dataFile)) {
  console.error('缺少 data/db.json，请先运行：node import.mjs');
  process.exit(1);
}

let db = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
db.trash = db.trash || [];
let stamp = fs.statSync(dataFile).mtimeMs;
let saveTimer = null;

// 采集器会直接改写 db.json；请求前比对 mtime，变了就重载，避免内存旧数据覆盖文件
function reloadIfChanged() {
  try {
    const m = fs.statSync(dataFile).mtimeMs;
    if (m !== stamp) {
      db = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      stamp = m;
    }
  } catch {}
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const text = JSON.stringify(db, null, 1);
    fs.writeFileSync(dataFile, text, 'utf8');
    stamp = fs.statSync(dataFile).mtimeMs;
  }, 150);
}

/* ---- 生图通道：GPT Image（yunfei 中转，OpenAI 兼容）---- */
function imageConfig() {
  const local = path.join(here, 'data', 'config.json');
  try {
    if (fs.existsSync(local)) {
      const c = JSON.parse(fs.readFileSync(local, 'utf8'));
      if (c.image && c.image.baseUrl && c.image.key) {
        return { baseUrl: c.image.baseUrl, key: c.image.key, model: c.image.model || 'gpt-image-2' };
      }
    }
  } catch {}
  try {
    const outer = path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh-imgcanvas', 'settings.json');
    if (fs.existsSync(outer)) {
      const y = JSON.parse(fs.readFileSync(outer, 'utf8')).yunfei;
      if (y && y.baseUrl && y.key) return { baseUrl: y.baseUrl, key: y.key, model: y.model || 'gpt-image-2' };
    }
  } catch {}
  return null;
}

function sizeForRatio(ratio) {
  const r = String(ratio || '').replace(/\s+/g, '');
  if (['16:9', '3:2', '21:9', '2:1'].includes(r)) return '1536x1024';
  if (['9:16', '2:3', '3:4', '4:5', '1:2'].includes(r)) return '1024x1536';
  return '1024x1024';
}

function trialLog(t, text) {
  t.logs = t.logs || [];
  t.logs.push([new Date().toTimeString().slice(0, 5), text]);
}

async function generateImages(prompt, opts = {}) {
  const cfg = imageConfig();
  if (!cfg) throw new Error('没有生图通道：在 app/data/config.json 写 {"image":{"baseUrl":"…","key":"…","model":"gpt-image-2"}}');
  const url = cfg.baseUrl.replace(/\/+$/, '') + '/v1/images/generations';
  const body = {
    model: opts.model || cfg.model,
    prompt,
    n: Math.max(1, Math.min(4, opts.count || 1)),
    size: sizeForRatio(opts.ratio)
  };
  const r = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + cfg.key, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  if (!r.ok || !j) throw new Error('通道返回 ' + r.status + '：' + text.slice(0, 180));
  const list = (j.data || []).map((d) => d.b64_json || d.url).filter(Boolean);
  if (!list.length) throw new Error('通道没有返回图片');
  return { items: list, model: j.model || body.model, size: j.size || body.size };
}

async function runTrialGeneration(trialId) {
  const t = db.trials.find((x) => x.id === trialId);
  if (!t) return;
  const started = Date.now();
  t.status = 'running';
  t.pct = 15;
  t.time = '生成中';
  const cfg = imageConfig();
  trialLog(t, '已提交到生图通道（' + ((cfg && cfg.model) || 'gpt-image-2') + '）');
  save();
  const count = Math.max(1, Math.min(4, Number(t.count) || 1));
  t.results = [];
  try {
    for (let i = 0; i < count; i++) {
      const gen = await generateImages(t.prompt || t.original || '', { model: t.modelId, ratio: t.size, count: 1 });
      const item = gen.items[0];
      const url = /^https?:/i.test(item)
        ? item
        : '/data/images/' + (() => {
            const name = t.id + '-' + Date.now() + '-' + i + '.png';
            fs.writeFileSync(path.join(imagesDir, name), Buffer.from(item, 'base64'));
            return name;
          })();
      t.results.push({ url, index: i + 1, status: 'ok', model: gen.model });
      t.model = gen.model;
      t.pct = Math.round(15 + (85 * (i + 1)) / count);
      trialLog(t, '第 ' + (i + 1) + '/' + count + ' 张完成');
      save();
    }
    t.status = 'done';
    t.pct = 100;
    t.time = '完成 ' + Math.round((Date.now() - started) / 1000) + ' 秒';
    t.cost = '¥' + (0.12 * t.results.length).toFixed(2);
    trialLog(t, '生成完成，产出 ' + t.results.length + ' 张');
  } catch (e) {
    t.error = String((e && e.message) || e);
    if (t.results.length) {
      t.status = 'done';
      t.pct = 100;
      t.time = '完成 ' + Math.round((Date.now() - started) / 1000) + ' 秒';
      t.cost = '¥' + (0.12 * t.results.length).toFixed(2);
      trialLog(t, '只出了 ' + t.results.length + '/' + count + ' 张：' + t.error);
    } else {
      t.status = 'fail';
      t.pct = 100;
      t.time = '失败';
      trialLog(t, '失败：' + t.error);
    }
  }
  save();
}

/* ------------------------------------------------------------------
 * 画布桥：把 Prompt Desk 的条目送进 DSH 的 dsh-imgcanvas 主画布
 * ------------------------------------------------------------------
 * 只接主画布（/imgcanvas/app，aigc 那张无限画布）：整份存档，页面每几秒自动保存内存状态。
 * 所以外部不能直接写存档：先落素材（/legacy/card-asset），再由服务端并入存档（/legacy/push）；
 * 那一侧带「推送台账」，别的标签页拿旧内存保存时会把我们推进去的卡片并回去，不会被冲掉。
 */
const configFile = path.join(here, 'data', 'config.json');
const DEFAULT_CANVAS_BASE = 'http://127.0.0.1:50104';

function readConfigFile() {
  try {
    if (!fs.existsSync(configFile)) return {};
    const c = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    return c && typeof c === 'object' ? c : {};
  } catch {
    return {};
  }
}

function writeConfigFile(cfg) {
  fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

function canvasConfig() {
  const c = readConfigFile();
  const cv = c.canvas || {};
  const raw = cv.baseUrl || process.env.DSH_WEB_BASE || DEFAULT_CANVAS_BASE;
  return {
    baseUrl: String(raw).replace(/\/+$/, ''),
    legacyCanvasId: String(cv.legacyCanvasId || '')
  };
}

function saveCanvasConfig(patch = {}) {
  const c = readConfigFile();
  c.canvas = Object.assign({}, c.canvas, patch);
  if (c.canvas.baseUrl) c.canvas.baseUrl = String(c.canvas.baseUrl).replace(/\/+$/, '');
  writeConfigFile(c);
  return canvasConfig();
}

/** 调 imgcanvas 的 JSON API。它在 DSH web 上，CORS 全开、无需鉴权。 */
async function canvasApi(p, opt = {}) {
  const { baseUrl } = canvasConfig();
  const prefix = opt.prefix || '/imgcanvas/api';
  const init = {
    method: opt.method || 'GET',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(opt.timeout || 15000)
  };
  if (opt.body !== undefined) init.body = JSON.stringify(opt.body);
  let r;
  try {
    r = await fetch(baseUrl + prefix + p, init);
  } catch (e) {
    const err = new Error(`连不上画布服务（${baseUrl}）：${e.message || e}`);
    err.status = 502;
    throw err;
  }
  const text = await r.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 300) };
  }
  if (!r.ok) {
    const err = new Error((data && (data.error || data.errorMessage || data.message)) || 'HTTP ' + r.status);
    err.status = r.status;
    err.stale = !!(data && data.stale);
    err.refused = !!(data && data.refused);
    throw err;
  }
  return data;
}

/** 主画布（legacy aigc 无限画布）的接口：素材落盘 + 追加卡片 + 画布清单。 */
function legacyApi(p, opt = {}) {
  return canvasApi(p, Object.assign({}, opt, { prefix: '/imgcanvas/api/legacy' }));
}

/** 把那边的外链图下下来（很多图床要 referer），失败就退回原链接。 */
async function downloadImage(url) {
  const r = await fetch(url, {
    headers: { referer: 'https://x.com/', 'user-agent': 'Mozilla/5.0 (compatible; PromptDesk/1.0)' },
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw new Error('图片 HTTP ' + r.status);
  const mime = String(r.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
  if (!/^image\//i.test(mime)) throw new Error('不是图片（' + mime + '）');
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) throw new Error('取到的图是空的');
  if (buf.length > 25 * 1024 * 1024) throw new Error('图片超过 25MB');
  return { buf, mime };
}

const CANVAS_DEFAULT_IMAGES = 2;

/**
 * 推送条目到主画布（legacy 无限画布）：一条提示词 → 若干张图片卡片，卡片里带着提示词全文。
 * 图先下载、再落到画布的 assets（内容寻址），最后由服务端并入整份存档。
 * body: { canvasId, itemIds, maxImages?, withImages?, force? }
 */
async function canvasPushLegacy(body = {}) {
  const cfg = canvasConfig();

  const list = await legacyApi('/canvases', { timeout: 10000 });
  const canvases = (list && Array.isArray(list.canvases) ? list.canvases : []).filter((c) => c && !c.staging);
  if (!canvases.length) throw Object.assign(new Error('主画布里还没有画布'), { status: 409 });
  const wanted = String(body.canvasId || cfg.legacyCanvasId || (list && list.active) || '');
  const canvas = canvases.find((c) => c.id === wanted) || canvases[0];

  const itemIds = Array.isArray(body.itemIds) ? body.itemIds.map(String) : [];
  const items = itemIds.map((id) => db.items.find((i) => i.id === id)).filter(Boolean);
  if (!items.length) throw Object.assign(new Error('没有可发送的条目'), { status: 400 });

  const maxImages = body.withImages === false ? 0 : Math.max(1, Math.min(4, Number(body.maxImages ?? CANVAS_DEFAULT_IMAGES)));

  const cards = [];
  const failures = [];
  let noImage = 0;

  for (const it of items) {
    const imgs = (it.images || []).slice(0, maxImages);
    if (!imgs.length) {
      noImage++;
      continue;
    }
    const prompt = String(it.prompt || '').trim();
    for (let n = 0; n < imgs.length; n++) {
      const im = imgs[n];
      const src = String((im && im.url) || '');
      if (!src) continue;
      try {
        const got = await downloadImage(src);
        const up = await legacyApi('/card-asset', {
          method: 'POST',
          timeout: 30000,
          body: { data: got.buf.toString('base64'), mime: got.mime }
        });
        if (!up || !up.url) throw new Error('素材没返回地址');
        const ratio = Number(im.w) > 0 && Number(im.h) > 0 ? Number(im.h) / Number(im.w) : 1.5;
        const h = Math.max(120, Math.min(1400, Math.round(340 * ratio)));
        cards.push({
          dataUrl: up.url,
          origin: 'pd:' + it.id + (n ? '#' + (n + 1) : ''),
          prompt,
          rawPrompt: prompt,
          h
        });
      } catch (e) {
        failures.push(String((e && e.message) || e));
      }
    }
  }

  if (!cards.length) {
    const why = failures.length ? failures[0] : noImage ? '这些条目没有配图，主画布只能放图片卡片' : '没有可发送的图';
    throw Object.assign(new Error(why), { status: 502 });
  }

  const out = await legacyApi('/push', { method: 'POST', timeout: 40000, body: { canvasId: canvas.id, cards, force: !!body.force } });
  saveCanvasConfig({ legacyCanvasId: canvas.id });

  return {
    ok: true,
    canvasId: canvas.id,
    canvasName: String((out && out.canvasName) || canvas.name || ''),
    rev: (out && out.rev) || '',
    added: (out && out.added) || 0,
    skipped: (out && out.skipped) || 0,
    images: cards.length,
    noImage,
    failures: failures.slice(0, 3)
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { resolve({}); }
    });
  });
}

function itemView(it) {
  return {
    id: it.id,
    title: it.title,
    prompt: it.prompt,
    negative: it.negative || '',
    author: it.author,
    authorName: it.authorName || '',
    images: it.images || [],
    sourceType: it.sourceType,
    sourceName: it.sourceName,
    sourceUrl: it.sourceUrl,
    use: it.use,
    tags: it.tags || [],
    slots: it.slots || [],
    hasFull: it.hasFull !== false,
    fav: !!it.fav,
    capturedAt: it.capturedAt,
    updatedAt: it.updatedAt || '',
    revCount: (it.revisions || []).length,
    verified: (it.verified || []).map((v) => v.url),
    origin: it.origin
  };
}

function searchItems(params) {
  const use = params.get('use') || '';
  const source = params.get('source') || '';
  const q = (params.get('q') || '').trim().toLowerCase();
  const favOnly = params.get('fav') === '1';
  const limit = Math.min(Number(params.get('limit') || 200), 5000);
  const offset = Number(params.get('offset') || 0);

  let list = db.items;
  if (use && use !== 'all') list = list.filter((i) => i.use === use);
  if (source && source !== 'all') list = list.filter((i) => i.sourceName === source);
  if (favOnly) list = list.filter((i) => i.fav);
  if (q) list = list.filter((i) => (i.title + ' ' + i.prompt + ' ' + i.author + ' ' + (i.tags || []).join(' ')).toLowerCase().includes(q));
  const total = list.length;
  return { total, items: list.slice(offset, offset + limit).map(itemView) };
}


/* ---- 版本 / 回收站 / 体检 / 导出 ---- */
function addRevision(it) {
  it.revisions = it.revisions || [];
  it.revisions.unshift({
    at: new Date().toISOString(),
    title: it.title,
    prompt: it.prompt,
    negative: it.negative || '',
    use: it.use,
    tags: it.tags || [],
    slots: it.slots || []
  });
  it.revisions = it.revisions.slice(0, 10);
}

function purgeOldTrash() {
  const cut = Date.now() - 30 * 864e5;
  db.trash = (db.trash || []).filter((t) => {
    const at = Date.parse(t.deletedAt || '');
    return Number.isFinite(at) ? at > cut : false;
  });
}

function healthScan() {
  purgeOldTrash();
  const dupMap = new Map();
  for (const it of db.items) {
    const fp = String(it.prompt || '').replace(/\s+/g, '').slice(0, 80) + '|' + String(it.title || '').slice(0, 24);
    if (!dupMap.has(fp)) dupMap.set(fp, []);
    dupMap.get(fp).push(it.id);
  }
  const dups = [...dupMap.values()].filter((v) => v.length > 1);
  const short = db.items.filter((i) => String(i.prompt || '').length < 200);
  const noImage = db.items.filter((i) => !(i.images && i.images.length));
  const noSource = db.items.filter((i) => !i.sourceUrl && i.sourceType !== 'manual');
  return {
    total: db.items.length,
    dupGroups: dups.length,
    dupItems: dups.reduce((n, g) => n + g.length, 0),
    groups: dups.slice(0, 20).map((g) => g.map((id) => {
      const it = db.items.find((x) => x.id === id) || {};
      return { id, title: it.title || '', len: String(it.prompt || '').length, capturedAt: it.capturedAt || '' };
    })),
    short: short.length,
    noImage: noImage.length,
    noSource: noSource.length,
    trash: (db.trash || []).length,
    samples: {
      dup: dups.slice(0, 5),
      short: short.slice(0, 8).map((i) => ({ id: i.id, title: i.title, len: String(i.prompt || '').length })),
      noImage: noImage.slice(0, 8).map((i) => ({ id: i.id, title: i.title })),
      noSource: noSource.slice(0, 8).map((i) => ({ id: i.id, title: i.title }))
    }
  };
}

const csvCell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';

function buildExport(list, format) {
  if (format === 'json') return JSON.stringify(list.map(itemView), null, 2);
  if (format === 'txt') return list.map((i) => i.prompt || '').join('\n\n---\n\n');
  if (format === 'csv') {
    const head = ['id', 'title', 'prompt', 'use', 'source', 'author', 'capturedAt', 'tags', 'slots'].map(csvCell).join(',');
    const rows = list.map((i) => [
      i.id, i.title, i.prompt, i.use, i.sourceName, i.author, i.capturedAt,
      (i.tags || []).join('|'),
      (i.slots || []).map((s) => s.name + '|' + s.value).join(';')
    ].map(csvCell).join(','));
    return '\ufeff' + head + '\n' + rows.join('\n');
  }
  return list.map((i) => {
    const slots = (i.slots || []).length ? '槽位：' + i.slots.map((s) => s.name + '=' + s.value).join(' · ') + '\n\n' : '';
    const src = `来源：${i.sourceName} ${i.author} · ${i.capturedAt || ''}${i.sourceUrl ? ' · ' + i.sourceUrl : ''}`;
    return `## ${i.title}\n\n${i.prompt}\n\n${slots}${src}\n`;
  }).join('\n---\n\n');
}

function stats() {
  const verified = db.items.reduce((n, it) => n + ((it.verified || []).length), 0);
  const byUse = {};
  const bySource = {};
  let full = 0;
  let fav = 0;
  let today = 0;
  const todayStr = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  for (const a of db.accounts) {
    if (a.todayDate === todayStr) today += a.today || 0;
  }
  for (const i of db.items) {
    byUse[i.use] = (byUse[i.use] || 0) + 1;
    bySource[i.sourceName] = (bySource[i.sourceName] || 0) + 1;
    if (i.hasFull !== false) full++;
    if (i.fav) fav++;
  }
  return {
    total: db.items.length,
    verified,
    full,
    fav,
    byUse,
    bySource,
    today,
    accounts: db.accounts.length,
    accountsOn: db.accounts.filter((a) => a.on).length,
    sources: db.sources.length,
    trials: db.trials.length
  };
}


/* ---- 设置与自动采集 ---- */
const DEFAULT_SETTINGS = { collect: { enabled: false, intervalMinutes: 60, accounts: 4, per: 15 } };
let collectTimer = null;
let collectRunning = false;

function readSettings() {
  db.settings = db.settings || {};
  const c = db.settings.collect || {};
  const d = DEFAULT_SETTINGS.collect;
  return {
    collect: {
      enabled: c.enabled === true,
      intervalMinutes: Math.min(1440, Math.max(5, Number(c.intervalMinutes) || d.intervalMinutes)),
      accounts: Math.min(12, Math.max(1, Number(c.accounts) || d.accounts)),
      per: Math.min(50, Math.max(5, Number(c.per) || d.per)),
      lastRunAt: c.lastRunAt || null,
      lastStatus: c.lastStatus || null,
      lastMessage: c.lastMessage || '',
      running: collectRunning,
    },
  };
}

function scheduleCollect() {
  if (collectTimer) clearTimeout(collectTimer);
  collectTimer = null;
  const s = readSettings().collect;
  if (!s.enabled) return;
  const ms = s.intervalMinutes * 60 * 1000;
  collectTimer = setTimeout(() => runCollect('定时'), ms);
  if (collectTimer.unref) collectTimer.unref();
}

async function runCollect(trigger) {
  if (collectRunning) return { ok: false, error: '采集正在进行中' };
  const s = readSettings().collect;
  collectRunning = true;
  const startedAt = new Date();
  db.settings = db.settings || {};
  db.settings.collect = db.settings.collect || {};
  db.settings.collect.lastRunAt = startedAt.toISOString();
  db.settings.collect.lastStatus = 'running';
  db.settings.collect.lastMessage = (trigger || '手动') + '采集进行中…';
  save();

  try {
    const res = await collectOnce({ accounts: s.accounts, per: s.per });
    const secs = Math.round((Date.now() - startedAt.getTime()) / 1000);
    collectRunning = false;
    reloadIfChanged();
    db.settings = db.settings || {};
    db.settings.collect = db.settings.collect || {};
    db.settings.collect.lastRunAt = new Date().toISOString();
    db.settings.collect.lastStatus = 'ok';
    db.settings.collect.lastMessage = `${trigger || '手动'}采集完成（${secs} 秒）· 扫描 ${res.accounts} 个账号 · 新增 ${res.added} 条`;
    db.logs = db.logs || [];
    db.logs.unshift({ time: new Date().toISOString(), source: '自动采集', result: `${trigger || '手动'}完成 · 新增 ${res.added} 条`, added: res.added });
    db.logs = db.logs.slice(0, 50);
    save();
    scheduleCollect();
    return { ok: true, added: res.added };
  } catch (e) {
    collectRunning = false;
    reloadIfChanged();
    db.settings = db.settings || {};
    db.settings.collect = db.settings.collect || {};
    db.settings.collect.lastStatus = 'fail';
    db.settings.collect.lastMessage = `${trigger || '手动'}采集失败：${e.message || e}`;
    save();
    scheduleCollect();
    return { ok: false, error: String(e.message || e) };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const method = req.method || 'GET';

  try {
    reloadIfChanged();
    if (p.startsWith('/api/')) {
      /* ---- 条目 ---- */
      if (p === '/api/items' && method === 'GET') {
        return json(res, 200, searchItems(url.searchParams));
      }
      if (p === '/api/stats' && method === 'GET') {
        return json(res, 200, stats());
      }
      const itemMatch = p.match(/^\/api\/items\/([\w-]+)$/);
      if (itemMatch && method === 'GET') {
        const it = db.items.find((i) => i.id === itemMatch[1]);
        return it ? json(res, 200, itemView(it)) : json(res, 404, { error: 'not found' });
      }
      if (itemMatch && method === 'PATCH') {
        const it = db.items.find((i) => i.id === itemMatch[1]);
        if (!it) return json(res, 404, { error: 'not found' });
        const body = await readBody(req);
        const before = [it.title, it.prompt, it.use, (it.tags || []).join(','), (it.slots || []).length].join('\u0001');
        if (typeof body.title === 'string' && body.title.trim()) it.title = body.title.trim().slice(0, 160);
        if (typeof body.prompt === 'string' && body.prompt.trim()) it.prompt = body.prompt.trim();
        if (typeof body.negative === 'string') it.negative = body.negative;
        if (typeof body.use === 'string' && body.use) it.use = body.use;
        if (Array.isArray(body.tags)) it.tags = body.tags.map(String).filter(Boolean).slice(0, 20);
        if (Array.isArray(body.slots)) it.slots = body.slots.filter((s) => s && s.name).map((s) => ({ name: String(s.name).slice(0, 20), value: String(s.value || '').slice(0, 80) }));
        if (typeof body.fav === 'boolean') it.fav = body.fav;
        const after = [it.title, it.prompt, it.use, (it.tags || []).join(','), (it.slots || []).length].join('\u0001');
        if (before !== after) { addRevision(it); it.updatedAt = new Date().toISOString(); }
        save();
        return json(res, 200, itemView(it));
      }
      if (itemMatch && method === 'DELETE') {
        const idx = db.items.findIndex((i) => i.id === itemMatch[1]);
        if (idx < 0) return json(res, 404, { error: 'not found' });
        const [it] = db.items.splice(idx, 1);
        db.trash = db.trash || [];
        db.trash.push({ ...it, deletedAt: new Date().toISOString() });
        purgeOldTrash();
        save();
        return json(res, 200, { ok: true, id: it.id, trash: db.trash.length });
      }
      if (p === '/api/items' && method === 'POST') {
        const body = await readBody(req);
        if (!body.title || !body.prompt) return json(res, 400, { error: 'title 和 prompt 必填' });
        const it = {
          id: crypto.randomBytes(8).toString('hex'),
          title: body.title,
          prompt: body.prompt,
          negative: body.negative || '',
          author: body.author || '手动',
          sourceType: 'manual',
          sourceName: body.sourceName || '手动',
          sourceUrl: body.sourceUrl || '',
          use: body.use || '抓拍写实',
          tags: body.tags || [],
          slots: body.slots || [],
          hasFull: true,
          fav: false,
          capturedAt: new Date().toISOString().slice(0, 10),
          origin: '手动创建 · 原文未改'
        };
        db.items.unshift(it);
        save();
        return json(res, 201, itemView(it));
      }
      if (p === '/api/items/bulk' && method === 'POST') {
        const body = await readBody(req);
        const ids = Array.isArray(body.ids) ? body.ids : [];
        if (!ids.length) return json(res, 400, { error: 'ids 不能为空' });
        let n = 0;
        if (body.action === 'delete') {
          const set = new Set(ids);
          const keep = [];
          db.trash = db.trash || [];
          for (const it of db.items) {
            if (set.has(it.id)) { db.trash.push({ ...it, deletedAt: new Date().toISOString() }); n++; }
            else keep.push(it);
          }
          db.items = keep;
          purgeOldTrash();
        } else {
          for (const it of db.items) {
            if (!ids.includes(it.id)) continue;
            if (body.action === 'fav') it.fav = true;
            else if (body.action === 'unfav') it.fav = false;
            else if (body.action === 'use' && body.use) it.use = body.use;
            else continue;
            n++;
          }
        }
        save();
        return json(res, 200, { ok: true, affected: n });
      }
      if (p === '/api/health' && method === 'GET') {
        return json(res, 200, healthScan());
      }
      if (p === '/api/health/apply' && method === 'POST') {
        const body = await readBody(req);
        const action = String(body.action || '');
        const now = new Date().toISOString();
        let affected = 0;
        if (action === 'merge-dups') {
          const map = new Map();
          for (const it of db.items) {
            const fp = String(it.prompt || '').replace(/\s+/g, '').slice(0, 80) + '|' + String(it.title || '').slice(0, 24);
            if (!map.has(fp)) map.set(fp, []);
            map.get(fp).push(it);
          }
          for (const g of map.values()) {
            if (g.length < 2) continue;
            g.sort((a, b) => String(a.capturedAt || '') <= String(b.capturedAt || '') ? -1 : 1);
            for (const other of g.slice(1)) {
              const i = db.items.indexOf(other);
              if (i < 0) continue;
              db.items.splice(i, 1);
              other.deletedAt = now;
              (db.trash = db.trash || []).push(other);
              affected++;
            }
          }
          db.logs.unshift({ time: now, source: '数据体检', result: `合并重复：移入回收站 ${affected} 条`, added: 0 });
        } else if (action === 'mark-catalog' || action === 'mark-dead') {
          const ids = new Set((body.ids || []).map(String));
          const auto = ids.size === 0;
          const tag = action === 'mark-catalog' ? '仅目录' : '失效';
          for (const it of db.items) {
            if (auto) {
              if (action === 'mark-catalog' && String(it.prompt || '').length >= 200) continue;
              if (action === 'mark-dead' && (it.sourceUrl || it.sourceType === 'manual')) continue;
            } else if (!ids.has(it.id)) continue;
            it.tags = Array.from(new Set([...(it.tags || []), tag]));
            it.updatedAt = now;
            affected++;
          }
          db.logs.unshift({ time: now, source: '数据体检', result: `标记「${tag}」${affected} 条`, added: 0 });
        } else if (action === 'ignore-noimg') {
          db.logs.unshift({ time: now, source: '数据体检', result: '无配图：本次忽略', added: 0 });
        } else {
          return json(res, 400, { error: 'unknown action' });
        }
        db.logs = db.logs.slice(0, 50);
        save();
        return json(res, 200, { ok: true, affected, health: healthScan() });
      }
      if (p === '/api/export' && method === 'GET') {
        const format = (url.searchParams.get('format') || 'md').toLowerCase();
        const ids = (url.searchParams.get('ids') || '').split(',').map((x) => x.trim()).filter(Boolean);
        const list = ids.length
          ? db.items.filter((i) => ids.includes(i.id))
          : searchItems(url.searchParams).items.map((v) => db.items.find((i) => i.id === v.id)).filter(Boolean);
        const ext = format === 'json' ? 'json' : format === 'csv' ? 'csv' : format === 'txt' ? 'txt' : 'md';
        const body = buildExport(list, format);
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': `attachment; filename="prompt-desk-${new Date().toISOString().slice(0, 10)}.${ext}"`,
          'cache-control': 'no-store'
        });
        return res.end(body);
      }
      if (p === '/api/trash' && method === 'GET') {
        purgeOldTrash();
        return json(res, 200, { total: (db.trash || []).length, items: (db.trash || []).slice(0, 100) });
      }
      const restoreMatch = p.match(/^\/api\/trash\/([\w-]+)\/restore$/);
      if (restoreMatch && method === 'POST') {
        const idx = (db.trash || []).findIndex((t) => t.id === restoreMatch[1]);
        if (idx < 0) return json(res, 404, { error: 'not found' });
        const [it] = db.trash.splice(idx, 1);
        delete it.deletedAt;
        db.items.unshift(it);
        save();
        return json(res, 200, { ok: true, id: it.id });
      }

      /* ---- 账号 ---- */
      if (p === '/api/accounts' && method === 'GET') {
        const today = db.accounts.reduce((s, a) => s + (a.today || 0), 0);
        return json(res, 200, { total: db.accounts.length, on: db.accounts.filter((a) => a.on).length, today, accounts: db.accounts });
      }
      if (p === '/api/accounts' && method === 'POST') {
        const body = await readBody(req);
        const handle = String(body.handle || '').trim();
        if (!handle) return json(res, 400, { error: 'handle 必填' });
        const acc = {
          id: 'acc-' + crypto.randomBytes(4).toString('hex'),
          name: body.name || handle.replace(/^@/, ''),
          handle: handle.startsWith('@') ? handle : '@' + handle,
          use: body.use || '抓拍写实',
          freq: body.freq || '30 分钟',
          scope: body.scope || '正文 + Alt',
          today: 0,
          on: true,
          issue: '回填预览',
          lastCheck: '待首次检查'
        };
        db.accounts.push(acc);
        save();
        return json(res, 201, acc);
      }
      const accMatch = p.match(/^\/api\/accounts\/([\w-]+)$/);
      if (accMatch && method === 'PATCH') {
        const acc = db.accounts.find((a) => a.id === accMatch[1]);
        if (!acc) return json(res, 404, { error: 'not found' });
        const body = await readBody(req);
        if (typeof body.on === 'boolean') acc.on = body.on;
        if (typeof body.freq === 'string' && body.freq) acc.freq = body.freq;
        if (typeof body.scope === 'string' && body.scope) acc.scope = body.scope;
        save();
        return json(res, 200, acc);
      }

      /* ---- 外接源 ---- */
      if (p === '/api/sources' && method === 'GET') {
        const enriched = db.sources.map((s) => {
          const count = db.items.filter((i) => i.sourceName === s.name).length;
          return { ...s, count };
        });
        return json(res, 200, { sources: enriched });
      }
      const syncMatch = p.match(/^\/api\/sources\/([\w-]+)\/sync$/);
      if (syncMatch && method === 'POST') {
        const s = db.sources.find((x) => x.id === syncMatch[1]);
        if (!s) return json(res, 404, { error: 'not found' });
        // 这里只记录一次同步意图；真实抓取由适配器脚本负责，避免在服务里悄悄跑网络任务
        s.lastSync = '刚刚';
        db.logs.unshift({
          time: new Date().toISOString(),
          source: s.name,
          result: s.id === 'webtomind' ? '登录墙：仅预览' : '已排队，等待适配器',
          added: 0
        });
        db.logs = db.logs.slice(0, 50);
        save();
        return json(res, 200, { ok: true, source: s, note: '同步任务已排队（适配器负责实际抓取）' });
      }
      if (p === '/api/settings' && method === 'GET') {
        return json(res, 200, readSettings());
      }
      if (p === '/api/settings' && method === 'PATCH') {
        const body = await readBody(req);
        const c = body.collect || {};
        db.settings = db.settings || {};
        const cur = db.settings.collect || {};
        db.settings.collect = {
          enabled: typeof c.enabled === 'boolean' ? c.enabled : cur.enabled === true,
          intervalMinutes: Math.min(1440, Math.max(5, Number(c.intervalMinutes) || cur.intervalMinutes || 60)),
          accounts: Math.min(12, Math.max(1, Number(c.accounts) || cur.accounts || 4)),
          per: Math.min(50, Math.max(5, Number(c.per) || cur.per || 15)),
          lastRunAt: cur.lastRunAt || null,
          lastStatus: cur.lastStatus || null,
          lastMessage: cur.lastMessage || '',
        };
        save();
        scheduleCollect();
        return json(res, 200, readSettings());
      }
      if (p === '/api/settings/collect/run' && method === 'POST') {
        if (collectRunning) return json(res, 409, { error: '采集正在进行中' });
        runCollect('手动').catch(() => {});
        return json(res, 202, { ok: true, ...readSettings() });
      }
      if (p === '/api/logs' && method === 'GET') {
        return json(res, 200, { logs: db.logs.slice(0, 30) });
      }

      /* ---- 试验 ---- */
      if (p === '/api/trials' && method === 'GET') {
        return json(res, 200, { trials: db.trials.slice(0, 100) });
      }
      if (p === '/api/trials' && method === 'POST') {
        const body = await readBody(req);
        const item = body.itemId ? db.items.find((i) => i.id === body.itemId) : null;
        if (!item) return json(res, 400, { error: 'itemId 无效' });
        const seq = db.trials.length + 1;
        const t = {
          id: 'T-' + String(180 + seq).padStart(4, '0'),
          itemId: item.id,
          name: body.name || item.title,
          source: item.author,
          model: body.model || 'GPT Image 2.5',
          size: body.ratio || '9:16',
          status: 'queued',
          pct: 0,
          cost: '待确认',
          time: '排队中',
          changed: body.changed || '未改：原文',
          prompt: body.prompt || item.prompt,
          count: Math.max(1, Math.min(4, Number(body.count) || 1)),
          original: item.prompt,
          logs: [[new Date().toTimeString().slice(0, 5), '已加入队列（未提交到生图通道）']],
          createdAt: new Date().toISOString()
        };
        db.trials.unshift(t);
        save();
        if (body.generate) runTrialGeneration(t.id).catch(() => {});
        return json(res, 201, t);
      }
      const genMatch = p.match(/^\/api\/trials\/([\w-]+)\/generate$/);
      if (genMatch && method === 'POST') {
        const t = db.trials.find((x) => x.id === genMatch[1]);
        if (!t) return json(res, 404, { error: 'not found' });
        if (t.status === 'running') return json(res, 409, { error: '正在生成中' });
        if (!imageConfig()) return json(res, 503, { error: '没有配置生图通道（app/data/config.json 或 ~/.dsh-imgcanvas/settings.json）' });
        const gb = await readBody(req).catch(() => ({}));
        if (gb && gb.count) t.count = Math.max(1, Math.min(4, Number(gb.count) || 1));
        runTrialGeneration(t.id).catch(() => {});
        return json(res, 202, { ok: true, id: t.id, status: 'running' });
      }
      const keepMatch = p.match(/^\/api\/trials\/([\w-]+)\/keep$/);
      if (keepMatch && method === 'POST') {
        const t = db.trials.find((x) => x.id === keepMatch[1]);
        if (!t) return json(res, 404, { error: 'not found' });
        const body = await readBody(req);
        const idx = Number(body.index);
        const r = (t.results || []).find((x) => x.index === idx);
        if (!r) return json(res, 404, { error: '这张结果不在了' });
        const kept = !!body.kept;
        r.kept = kept;
        const item = t.itemId ? db.items.find((i) => i.id === t.itemId) : null;
        if (item) {
          item.verified = (item.verified || []).filter((v) => v.url !== r.url);
          if (kept) item.verified.push({ url: r.url, trialId: t.id, at: new Date().toISOString() });
        }
        save();
        return json(res, 200, { ok: true, result: r, verified: item ? (item.verified || []).length : 0 });
      }
      const dropMatch = p.match(/^\/api\/trials\/([\w-]+)\/results\/(\d+)$/);
      if (dropMatch && method === 'DELETE') {
        const t = db.trials.find((x) => x.id === dropMatch[1]);
        if (!t) return json(res, 404, { error: 'not found' });
        const idx = Number(dropMatch[2]);
        const r = (t.results || []).find((x) => x.index === idx);
        if (!r) return json(res, 404, { error: '这张结果不在了' });
        if (r.url.startsWith('/data/images/')) {
          try { fs.unlinkSync(path.join(imagesDir, path.basename(r.url))); } catch {}
        }
        t.results = t.results.filter((x) => x.index !== idx);
        const item = t.itemId ? db.items.find((i) => i.id === t.itemId) : null;
        if (item) item.verified = (item.verified || []).filter((v) => v.url !== r.url);
        t.cost = '¥' + (0.12 * t.results.length).toFixed(2);
        save();
        return json(res, 200, { ok: true, results: t.results });
      }
      const trialMatch = p.match(/^\/api\/trials\/([\w-]+)$/);
      if (trialMatch && method === 'PATCH') {
        const t = db.trials.find((x) => x.id === trialMatch[1]);
        if (!t) return json(res, 404, { error: 'not found' });
        const body = await readBody(req);
        if (body.status) t.status = body.status;
        if (typeof body.pct === 'number') t.pct = body.pct;
        if (body.time) t.time = body.time;
        if (body.cost) t.cost = body.cost;
        save();
        return json(res, 200, t);
      }
      if (trialMatch && method === 'DELETE') {
        const t = db.trials.find((x) => x.id === trialMatch[1]);
        if (!t) return json(res, 404, { error: 'not found' });
        (t.results || []).forEach((r) => {
          if (r.url.startsWith('/data/images/')) {
            try { fs.unlinkSync(path.join(imagesDir, path.basename(r.url))); } catch {}
          }
        });
        const item = t.itemId ? db.items.find((i) => i.id === t.itemId) : null;
        if (item) item.verified = (item.verified || []).filter((v) => v.trialId !== t.id);
        db.trials = db.trials.filter((x) => x.id !== t.id);
        save();
        return json(res, 200, { ok: true });
      }

      /* ---- 画布（dsh-imgcanvas 主画布） ---- */
      if (p === '/api/imgcanvas' && method === 'GET') {
        const cfg = canvasConfig();
        const out = {
          ok: false,
          baseUrl: cfg.baseUrl,
          legacyCanvasId: cfg.legacyCanvasId,
          legacy: { ok: false, rev: '', canvases: [], picked: null, error: '' },
          version: '',
          error: ''
        };
        try {
          const health = await canvasApi('/health', { timeout: 6000 });
          out.ok = true;
          out.version = health.version || '';
        } catch (e) {
          out.error = String((e && e.message) || e);
          return json(res, 200, out);
        }

        // 主画布：只回画布清单和数量（整份存档 750KB，别往这搬）
        try {
          const lc = await legacyApi('/canvases', { timeout: 8000 });
          const list = (Array.isArray(lc.canvases) ? lc.canvases : []).map((c) => ({
            id: String(c.id || ''),
            name: String(c.name || '画布'),
            cards: Number(c.cards) || 0,
            pd: Number(c.pd) || 0,
            staging: !!c.staging
          }));
          const editable = list.filter((c) => !c.staging);
          const picked = editable.some((c) => c.id === cfg.legacyCanvasId) ? cfg.legacyCanvasId : (editable[0] && editable[0].id) || '';
          out.legacyCanvasId = picked;
          out.legacy = {
            ok: true,
            rev: String(lc.rev || ''),
            canvases: list,
            picked: editable.find((c) => c.id === picked) || null,
            // 画布页面上最后停在哪张（页面自己切过画布时，这个比 config 新）
            active: editable.some((c) => c.id === lc.active) ? String(lc.active) : '',
            error: ''
          };
        } catch (e) {
          out.legacy.error = String((e && e.message) || e);
        }
        return json(res, 200, out);
      }
      if (p === '/api/imgcanvas' && method === 'PATCH') {
        const body = await readBody(req);
        const patch = {};
        if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) {
          const u = body.baseUrl.trim().replace(/\/+$/, '');
          if (!/^https?:\/\//i.test(u)) return json(res, 400, { error: '地址要以 http:// 或 https:// 开头' });
          patch.baseUrl = u;
          patch.legacyCanvasId = '';
        }
        if (typeof body.legacyCanvasId === 'string') patch.legacyCanvasId = body.legacyCanvasId.trim();
        const next = saveCanvasConfig(patch);
        return json(res, 200, { ok: true, ...next });
      }
      if (p === '/api/imgcanvas/push' && method === 'POST') {
        const body = await readBody(req);
        try {
          const out = await canvasPushLegacy(body);
          const where = out.canvasName || out.canvasId || '画布';
          db.logs.unshift({
            time: new Date().toISOString(),
            source: '画布',
            result: `推送 ${out.added} 条到「${where}」${out.images ? ' · 图 ' + out.images + ' 张' : ''}${out.skipped ? ' · 跳过已存在 ' + out.skipped : ''}`,
            added: 0
          });
          db.logs = db.logs.slice(0, 50);
          save();
          return json(res, 200, out);
        } catch (e) {
          const code = Number(e.status);
          return json(res, code >= 400 && code < 600 ? code : 500, { error: String((e && e.message) || e) });
        }
      }

      return json(res, 404, { error: 'unknown api' });
    }

    /* ---- 静态文件 ---- */
    if (p.startsWith('/data/images/')) {
      const full = path.join(imagesDir, path.basename(p));
      if (!fs.existsSync(full)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('404');
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=31536000' });
      fs.createReadStream(full).pipe(res);
      return;
    }
    let file = p === '/' ? '/home.html' : p;
    file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
    const full = path.join(publicDir, file);
    if (!full.startsWith(publicDir)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 ' + file);
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(full).pipe(res);
  } catch (err) {
    console.error(err);
    json(res, 500, { error: String(err && err.message || err) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Prompt Desk → http://127.0.0.1:${PORT}`);
  console.log(`items: ${db.items.length} · accounts: ${db.accounts.length} · trials: ${db.trials.length}`);
  const cs = readSettings().collect;
  if (cs.enabled) { console.log(`自动采集：每 ${cs.intervalMinutes} 分钟`); scheduleCollect(); }
});
