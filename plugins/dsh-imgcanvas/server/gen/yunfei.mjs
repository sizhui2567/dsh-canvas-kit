// yunfei.mjs — yunfei 中转 API 通道（OpenAI 兼容 /v1/images/generations）
//
// 约束：
//   - 宿主进程不一定有外网：**TCP 握手** 3 秒内失败即判定无网并给可读错误，不做静默重试。
//     注意：只测 TCP 握手，不等响应头 —— 出图请求的响应头可能要几十秒，等它会误杀正常请求。
//   - 兼容返回 data[0].b64_json 与 data[0].url 两种形态。
//   - 默认模型 gpt-image-2.5-flare（settings 里写了 model 就以 settings 为准）；
//     遇到 4xx 的「model 类」错误自动重试一次 gpt-image-2，并把**实际用到的模型**回传给上层（job.modelUsed）。
//   - 任何错误信息、日志里都不出现 API Key。
// 零第三方依赖：只用全局 fetch / AbortController / node:net。

import net from 'node:net';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { gifInfo, isSvg, outputFields } from './media.mjs';

const noop = () => {};

function fail(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  e.degradable = extra.degradable === true;
  if (extra.detail !== undefined) e.detail = extra.detail;
  if (extra.status !== undefined) e.status = extra.status;
  if (extra.raw !== undefined) e.raw = extra.raw;
  return e;
}

export const CHANNEL = 'yunfei';

/** ratio → 后端支持的 size 档位（契约 §5.3：3:4 → 1024x1365） */
export const RATIO_SIZES = {
  '1:1': '1024x1024',
  '3:4': '1024x1365',
  '4:3': '1365x1024',
  '9:16': '1024x1820',
  '16:9': '1820x1024',
  '2:3': '1024x1536',
  '3:2': '1536x1024',
  '4:5': '1024x1280',
  '5:4': '1280x1024',
};

export const DEFAULTS = {
  baseUrl: 'https://img.yunfei.best',
  // 2026-11-13 实测 /v1/models 200 可用清单：
  // gpt-image-2, gpt-image-2.5-sunburst, gpt-image-2.5, gpt-image-2.5-flare,
  // gpt-image-2.6-sunburst, gpt-image-2.6-flare, gpt-image-2.6
  model: 'gpt-image-2.5-flare',
  fallbackModel: 'gpt-image-2',
  connectTimeoutMs: 3000,
  timeoutMs: 180000,
  maxN: 4,
  // 单张参考图上限（超过就跳过并记 refsSkipped）
  maxRefBytes: 20 * 1024 * 1024,
};

export function resolveConfig(config = {}) {
  const y = (config && config.yunfei) || {};
  const pick = (k, d) => (y[k] !== undefined && y[k] !== null && y[k] !== '' ? y[k] : d);
  const key = String(pick('key', pick('apiKey', config.yunfeiKey || process.env.YUNFEI_API_KEY || '')) || '');
  return {
    baseUrl: String(pick('baseUrl', config.yunfeiBaseUrl || DEFAULTS.baseUrl)).replace(/\/+$/, ''),
    key,
    model: String(pick('model', DEFAULTS.model)),
    fallbackModel: String(pick('fallbackModel', DEFAULTS.fallbackModel)),
    connectTimeoutMs: Number(pick('connectTimeoutMs', DEFAULTS.connectTimeoutMs)) || DEFAULTS.connectTimeoutMs,
    timeoutMs: Number(pick('timeoutMs', DEFAULTS.timeoutMs)) || DEFAULTS.timeoutMs,
    maxN: Number(pick('maxN', DEFAULTS.maxN)) || DEFAULTS.maxN,
    maxRefBytes: Number(pick('maxRefBytes', DEFAULTS.maxRefBytes)) || DEFAULTS.maxRefBytes,
    sizes: { ...RATIO_SIZES, ...(y.sizes && typeof y.sizes === 'object' ? y.sizes : {}) },
  };
}

export function sizeFor(ratio, cfg) {
  const sizes = (cfg && cfg.sizes) || RATIO_SIZES;
  return sizes[String(ratio || '')] || sizes['3:4'] || '1024x1365';
}

export function imageSize(buf) {
  if (!buf || buf.length < 24) return { width: 0, height: 0, mime: 'application/octet-stream' };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), mime: 'image/png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let o = 2;
    while (o + 9 < buf.length) {
      if (buf[o] !== 0xff) { o += 1; continue; }
      const mk = buf[o + 1];
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) {
        return { height: buf.readUInt16BE(o + 5), width: buf.readUInt16BE(o + 7), mime: 'image/jpeg' };
      }
      const len = buf.readUInt16BE(o + 2);
      if (len < 2) break;
      o += 2 + len;
    }
    return { width: 0, height: 0, mime: 'image/jpeg' };
  }
  if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const kind = buf.toString('ascii', 12, 16);
    if (kind === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3), mime: 'image/webp' };
    if (kind === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff, mime: 'image/webp' };
  }
  return { width: 0, height: 0, mime: 'application/octet-stream' };
}

/** 同步、不打网络。ok=null 表示「未探测」（契约允许）。 */
export function health({ config } = {}) {
  const cfg = resolveConfig(config || {});
  const configured = !!cfg.key;
  return {
    configured,
    ok: null,
    detail: configured ? `未探测（baseUrl=${cfg.baseUrl} model=${cfg.model}）` : '未配置 API Key',
  };
}

/** 显式探测（会打网络，只在 CLI / 手动体检时用）。 */
export async function probe({ config } = {}) {
  const cfg = resolveConfig(config || {});
  if (!cfg.key) return { configured: false, ok: false, detail: '未配置 API Key' };
  const t0 = Date.now();
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), cfg.connectTimeoutMs);
    let res;
    try {
      res = await fetch(`${cfg.baseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${cfg.key}` },
        signal: ac.signal,
      });
    } finally { clearTimeout(timer); }
    let models = [];
    if (res.ok) {
      try {
        const j = await res.json();
        models = (j && Array.isArray(j.data) ? j.data : []).map((m) => m && m.id).filter(Boolean);
      } catch { /* 忽略 */ }
    }
    return {
      configured: true,
      ok: res.ok,
      detail: `GET /v1/models → HTTP ${res.status}（${Date.now() - t0}ms）${models.length ? ' models=' + models.join(',') : ''}`,
      models,
    };
  } catch (e) {
    return {
      configured: true,
      ok: false,
      detail: `连不上 ${cfg.baseUrl}（${(e && e.message) || e}）—— 宿主进程无外网时这是预期结果`,
    };
  }
}

function timeoutErr(cfg) {
  return fail('YUNFEI_TIMEOUT', `yunfei 响应超时（>${Math.round(cfg.timeoutMs / 1000)} 秒）`, { degradable: false });
}

/** 只测 TCP 握手（不等响应头）：无外网时 3 秒内就能判定，且不会误杀「响应头来得很慢」的正常出图请求。 */
export async function tcpProbe(baseUrl, timeoutMs = 3000) {
  const u = new URL(baseUrl);
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  await new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const sock = net.connect({ host: u.hostname, port });
    const fin = (err) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      if (err) reject(err); else resolve();
    };
    timer = setTimeout(() => fin(new Error(`${timeoutMs}ms 内 TCP 连不上 ${u.hostname}:${port}`)), timeoutMs);
    sock.once('connect', () => fin(null));
    sock.once('error', (e) => fin(e));
  });
}

/** 带整体超时的 fetch（连接/响应头/响应体都算在 timeoutMs 里）。 */
async function fetchWithBudgets(url, init, cfg, signal) {
  const ac = new AbortController();
  const onOuter = () => ac.abort();
  if (signal) {
    if (signal.aborted) throw fail('CANCELLED', '任务已取消');
    signal.addEventListener('abort', onOuter, { once: true });
  }
  const timer = setTimeout(() => ac.abort(), cfg.timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } catch (e) {
    if (signal && signal.aborted) throw fail('CANCELLED', '任务已取消');
    throw fail('YUNFEI_REQUEST_FAILED', `请求 ${url} 失败（${(e && e.message) || e}）`, { degradable: false });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuter);
  }
}

async function readTextWithBudget(res, cfg) {
  let timer = null;
  try {
    return await Promise.race([
      res.text(),
      new Promise((_, rej) => { timer = setTimeout(() => rej(timeoutErr(cfg)), cfg.timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readBytesWithBudget(res, cfg) {
  let timer = null;
  try {
    const ab = await Promise.race([
      res.arrayBuffer(),
      new Promise((_, rej) => { timer = setTimeout(() => rej(timeoutErr(cfg)), cfg.timeoutMs); }),
    ]);
    return Buffer.from(ab);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 是不是「模型不被接受」这一类 4xx（决定要不要换 fallbackModel 重试一次）。 */
export function isModelError(e) {
  const status = Number(e && e.status) || 0;
  if (!(status >= 400 && status < 500)) return false;
  const text = String((e && e.message) || '') + ' ' + String((e && e.raw) || '');
  return /model|模型|unsupported|not\s*found|不存在|invalid/i.test(text);
}

/** 发一次请求并把响应解析成 JSON（失败带 status / raw 便于排错）。 */
async function sendJson(cfg, pathname, init, { signal, onProgress, progressAt = 55 } = {}) {
  const url = `${cfg.baseUrl}${pathname}`;
  const res = await fetchWithBudgets(url, init, cfg, signal);
  const raw = await readTextWithBudget(res, cfg);
  if (!res.ok) {
    throw fail(`YUNFEI_HTTP_${res.status}`, `yunfei ${pathname} 返回 HTTP ${res.status}：${raw.slice(0, 400)}`, {
      degradable: false,
      status: res.status,
      raw,
    });
  }
  if (onProgress) onProgress(progressAt);
  try {
    return { json: JSON.parse(raw), raw };
  } catch {
    throw fail('YUNFEI_BAD_JSON', 'yunfei 返回不是 JSON：' + raw.slice(0, 200), { degradable: false, raw });
  }
}

/** 一次 generations 请求（单模型）。 */
async function requestOnce(cfg, body, model, { signal, onProgress }) {
  const payload = { ...body, model };
  const { json, raw } = await sendJson(cfg, '/v1/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }, { signal, onProgress });
  return { json, raw, model };
}

function mimeOf(file) {
  const ext = String(file).toLowerCase().split('.').pop();
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/jpeg';
}

/**
 * 一次 edits 请求（multipart/form-data：model / prompt / size / n / image[]）。
 * 超过 maxRefBytes 的参考图跳过并记进 refsSkipped（不失败）。
 * 后端没有该接口时抛 YUNFEI_EDITS_UNSUPPORTED（由上层降级到 generations）。
 */
async function requestEdits(cfg, { model, ...fields }, refs, { signal, onProgress, log = noop }) {
  const fd = new FormData();
  fd.append('model', model);
  for (const [key, value] of Object.entries(fields)) fd.append(key, String(value));
  const { size, n } = fields;

  const used = [];
  const skipped = [];
  for (const file of refs) {
    const name = path.basename(String(file));
    let buf;
    try {
      buf = await readFile(file);
    } catch {
      throw fail('BAD_REFS', `参考图 ${name} 读不出来`, { degradable: false, detail: { name } });
    }
    if (buf.length > cfg.maxRefBytes) {
      if (fields.output_format === 'gif') {
        throw fail('BAD_REFS', `GIF 参考图 ${name} 超过中转大小上限，未提交生成`);
      }
      skipped.push({ path: String(file), name, why: `超过 ${Math.round(cfg.maxRefBytes / 1048576)}MB` });
      log(`yunfei: 参考图 ${name} 超过大小上限，跳过`);
      continue;
    }
    fd.append('image[]', new Blob([buf], { type: mimeOf(file) }), name);
    used.push(String(file));
  }
  if (!used.length) {
    throw fail('BAD_REFS', '参考图全部超过大小上限，无法送进 edits 接口', { degradable: false, detail: { skipped } });
  }

  log(`yunfei: POST ${cfg.baseUrl}/v1/images/edits model=${model} size=${size} n=${n} image=${used.length}`);
  try {
    const { json, raw } = await sendJson(cfg, '/v1/images/edits', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.key}` },   // 不要手动设 Content-Type，让 fetch 带 boundary
      body: fd,
    }, { signal, onProgress });
    return { json, raw, model, refsUsed: used, refsSkipped: skipped };
  } catch (e) {
    if (e.status === 404 || e.status === 405) {
      throw fail('YUNFEI_EDITS_UNSUPPORTED', `后端没有 /v1/images/edits（HTTP ${e.status}）`, {
        status: e.status,
        raw: e.raw,
        detail: { skipped },
      });
    }
    throw e;
  }
}

/** 从响应里抠出图片字节（b64_json 或 url 两种形态）。 */
async function collectImages(cfg, json, raw, size, signal, format) {
  let items = [];
  if (Array.isArray(json.data)) items = json.data;
  else if (json.data && typeof json.data === 'object') items = [json.data];
  else if (Array.isArray(json.images)) items = json.images;
  if (!items.length) {
    throw fail('YUNFEI_EMPTY', 'yunfei 返回里没有图片数据：' + String(raw).slice(0, 300), { degradable: false, raw });
  }
  const images = [];
  for (const it of items) {
    if (signal && signal.aborted) throw fail('CANCELLED', '任务已取消');
    let buf = null;
    const link = String(it?.url || it?.image_url || '');
    if (typeof it?.b64_json === 'string' && it.b64_json) {
      buf = Buffer.from(it.b64_json, 'base64');
    } else if (format === 'svg' && typeof it?.svg === 'string' && it.svg) {
      buf = Buffer.from(it.svg, 'utf8');
    } else if (link) {
      const r2 = await fetchWithBudgets(link, { method: 'GET' }, cfg, signal);
      if (!r2.ok) throw fail(`YUNFEI_HTTP_${r2.status}`, `下载图片失败 HTTP ${r2.status}：${link.slice(0, 120)}`, { degradable: false, status: r2.status });
      buf = await readBytesWithBudget(r2, cfg);
    }
    if (!buf || !buf.length) continue;
    let info;
    if (format === 'gif') {
      const gif = gifInfo(buf);
      if (!gif || gif.frameCount < 2) throw fail('YUNFEI_OUTPUT_MISMATCH', '当前模型或中转没有返回多帧 GIF，请检查其动图支持');
      info = { ...gif, mediaType: 'image/gif' };
    } else if (format === 'svg') {
      if (!isSvg(buf)) throw fail('YUNFEI_OUTPUT_MISMATCH', '当前模型或中转没有返回 SVG，请检查其矢量输出支持');
      info = { mediaType: 'image/svg+xml' };
    } else {
      const dim = imageSize(buf);
      const [sw, sh] = String(size).split('x').map((v) => Number(v) || 0);
      info = { width: dim.width || sw, height: dim.height || sh };
    }
    images.push({ data: buf, ...info, bytes: buf.length, remoteUrl: /^https?:/i.test(link) ? link : '' });
  }
  if (!images.length) throw fail('YUNFEI_EMPTY', 'yunfei 返回的条目里没有可用图片字节', { degradable: false, raw });
  return images;
}

/**
 * 出一批图。refs 为空 → /v1/images/generations；refs 非空 → /v1/images/edits（404/405 时降级并记 refsIgnored）。
 * 返回 { images, modelUsed, modelRequested, size, refsUsed, refsSkipped, refsIgnored, refsIgnoredReason }。
 */
export async function generate({ prompt, ratio, count = 1, model, refs, config, log = noop, onProgress = noop, signal, ...options } = {}) {
  const cfg = resolveConfig(config || {});
  const text = String(prompt == null ? '' : prompt).trim();
  if (!text) throw fail('BAD_PROMPT', '提示词为空');
  if (!cfg.key) {
    throw fail('YUNFEI_NO_KEY', 'yunfei 通道未配置 API Key（写在 <dataDir>/settings.json 的 yunfei.key）', { degradable: false });
  }
  const n = Math.max(1, Math.min(cfg.maxN, Number(count) || 1));
  const refsList = (Array.isArray(refs) ? refs : []).filter(Boolean);
  const fields = outputFields(options, refsList);
  const format = fields.output_format;
  const size = format === 'svg' ? undefined : format === 'gif' ? 'auto' : sizeFor(ratio, cfg);
  const aspect = format === 'gif' && /^\d{1,2}:\d{1,2}$/.test(ratio) ? `\n\nFrame composition aspect ratio: ${ratio}.` : '';
  const body = { prompt: text + aspect, ...(size ? { size } : {}), n, ...fields };
  const primary = String(model || cfg.model);

  if (onProgress) onProgress(10);

  // 先快速判定「有没有网」：只测 TCP 握手（3 秒），不等响应头
  try {
    await tcpProbe(cfg.baseUrl, cfg.connectTimeoutMs);
  } catch (e) {
    throw fail(
      'YUNFEI_NO_NETWORK',
      `宿主进程 ${cfg.connectTimeoutMs}ms 内连不上 ${cfg.baseUrl}（${(e && e.message) || e}）；本机无外网时这是预期行为`,
      { degradable: false },
    );
  }
  if (onProgress) onProgress(15);

  let result = null;
  let refsUsed = [];
  let refsSkipped = [];
  let refsIgnored = false;
  let refsIgnoredReason = null;

  if (refsList.length) {
    try {
      result = await requestEdits(cfg, { ...body, model: primary }, refsList, { signal, onProgress, log });
      refsUsed = result.refsUsed;
      refsSkipped = result.refsSkipped;
    } catch (e) {
      if (e.code !== 'YUNFEI_EDITS_UNSUPPORTED') throw e;
      if (format === 'gif') {
        throw fail(e.code, '当前中转不支持 GIF 图生图接口（/v1/images/edits）；未丢弃参考图或重试文生图', { status: e.status });
      }
      refsIgnored = true;
      refsIgnoredReason = `后端不支持 /v1/images/edits（HTTP ${e.status}），已退回 /v1/images/generations，参考图未使用`;
      refsSkipped = (e.detail && e.detail.skipped) || [];
      log('yunfei: ' + refsIgnoredReason);
    }
  }

  if (!result) {
    log(`yunfei: POST ${cfg.baseUrl}/v1/images/generations size=${size} n=${n} model=${primary}`);
    try {
      result = await requestOnce(cfg, body, primary, { signal, onProgress });
    } catch (e) {
      if (format || !isModelError(e) || primary === cfg.fallbackModel) throw e;
      log(`yunfei: 模型 ${primary} 不被接受（${e.code}），改用 ${cfg.fallbackModel} 重试一次`);
      result = await requestOnce(cfg, body, cfg.fallbackModel, { signal, onProgress });
    }
  }

  const images = await collectImages(cfg, result.json, result.raw, size, signal, format);
  if (onProgress) onProgress(95);
  return {
    images,
    modelUsed: result.model,
    modelRequested: primary,
    size,
    refsUsed,
    refsSkipped,
    refsIgnored,
    refsIgnoredReason,
  };
}

export default { CHANNEL, generate, health, probe, resolveConfig, sizeFor, imageSize, isModelError, RATIO_SIZES, DEFAULTS };
