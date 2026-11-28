// gen/index.mjs — 生图通道总闸：通道选择 + 串行队列 + 降级 + job 生命周期
//
// 契约（CONTRACT.md §5.1）：
//   createGen({dataDir, config, log}) → {submit, job, cancel, health}
//   - 内部串行队列（并发 1），count>1 依次跑
//   - channel: auto（先即梦后 yunfei）/ jimeng / yunfei
//   - job 落 <dataDir>/jobs/<jobId>.json；产物落 <dataDir>/assets/<projectId|_adhoc>/<jobId>_<n>.png
//   - url 形如 /imgcanvas/api/assets/file?path=p_xxx/j_yyy_1.png
//
// 约定补充（Lead 2026-11-13）：
//   - 同时支持 export function createGen 与 export default { createGen }
//   - health() 永不抛错、2 秒内返回，形状 {wired, jimeng:{reachable,freeGate,balance,detail}, yunfei:{configured,ok,detail}}
//   - job() 省略 jid → 最近一次任务（持久化在 <dataDir>/jobs/last.json）
//   - submit() 返回带 ok:true
//   - 任何 key 都不进日志、不进 job 文件

import fs from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import * as jimeng from './jimeng.mjs';
import * as yunfei from './yunfei.mjs';
import { MEDIA_EXTENSIONS, outputFields } from './media.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHANNELS = new Set(['auto', 'jimeng', 'yunfei']);
const TERMINAL = new Set(['done', 'error']);

function err(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  e.degradable = extra.degradable === true;
  if (extra.detail !== undefined) e.detail = extra.detail;
  return e;
}

// ---------------------------------------------------------------- 参考图解析
// refs 元素允许三种写法（CONTRACT：refs?: string[]）：
//   1. 本机绝对路径        <libs>/faces\thumbs\x.webp
//   2. 相对 <dataDir>/assets p_xxx/j_yyy_1.png
//   3. 素材 URL            /imgcanvas/api/assets/file?path=p_xxx/j_yyy_1.png
// 拒绝含 `..` 的路径、越出 assets 的路径、不存在的文件；错误信息只用文件名，不回显绝对路径。

const hasDotDot = (p) => String(p).split(/[\\/]+/).includes('..');

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function checkFile(abs, name) {
  if (!existsSync(abs)) return { ok: false, name, why: '文件不存在' };
  let st;
  try { st = statSync(abs); } catch { return { ok: false, name, why: '读不到文件' }; }
  if (!st.isFile()) return { ok: false, name, why: '不是普通文件' };
  return { ok: true, file: abs, name, size: st.size };
}

function resolveOneRef(raw, assetsDir) {
  const s = String(raw == null ? '' : raw).trim();
  const name = s ? path.basename(s.split('?')[0].split('#')[0]) : '(空)';
  if (!s) return { ok: false, name, why: '空字符串' };
  if (hasDotDot(s)) return { ok: false, name, why: '路径含 ..' };

  // 4) 旧画布外置图：/imgcanvas/api/legacy/card-asset/<file> → <dataDir>/legacy/assets/<file>
  //    （图片外置迁移后，卡片里存的就是这种 URL；允许作为参考图直接引用）
  const legacyHit = /^\/imgcanvas\/api\/legacy\/card-asset\/([A-Za-z0-9._-]+)$/i.exec(s.split('?')[0])
  if (legacyHit) {
    const legacyAssets = path.resolve(assetsDir, '..', 'legacy', 'assets')
    const legacyFile = path.resolve(legacyAssets, legacyHit[1])
    if (legacyFile !== legacyAssets && !legacyFile.startsWith(legacyAssets + path.sep)) {
      return { ok: false, name, why: '越出图集素材目录' }
    }
    return checkFile(legacyFile, name)
  }

  // 3) /imgcanvas/api/assets/file?path=... 或任何带 path= 的 URL
  if (/^\/imgcanvas\/api\/assets\/file/i.test(s) || /[?&]path=/.test(s) || /^https?:\/\//i.test(s)) {
    let q = s;
    const qi = q.indexOf('?');
    q = qi >= 0 ? q.slice(qi + 1) : '';
    let rel = '';
    try { rel = new URLSearchParams(q).get('path') || ''; } catch { rel = ''; }
    if (!rel) return { ok: false, name, why: 'URL 里没有 path 参数' };
    return resolveRelRef(rel, assetsDir, name);
  }

  // 1) 绝对路径（盘符 / UNC / POSIX）
  if (path.isAbsolute(s) || /^[A-Za-z]:[\\/]/.test(s)) {
    return checkFile(path.resolve(s), name);
  }

  // 2) 相对 <dataDir>/assets
  return resolveRelRef(s, assetsDir, name);
}

function resolveRelRef(relRaw, assetsDir, name) {
  const rel = safeDecode(String(relRaw)).replace(/^[\\/]+/, '');
  if (!rel) return { ok: false, name, why: '路径为空' };
  if (hasDotDot(rel)) return { ok: false, name, why: '路径含 ..' };
  const abs = path.resolve(assetsDir, rel);
  if (abs !== assetsDir && !abs.startsWith(assetsDir + path.sep)) {
    return { ok: false, name, why: '越出 assets 目录' };
  }
  return checkFile(abs, name);
}

/**
 * 把 refs 统一解析成本机绝对路径。非法即抛 BAD_REFS（错误信息只含文件名）。
 * @param {string[]} refs
 * @param {string} dataDir 数据根目录（资产在 <dataDir>/assets 下）
 * @returns {string[]} 绝对路径数组
 */
export function resolveRefs(refs, dataDir) {
  if (refs === undefined || refs === null) return [];
  if (!Array.isArray(refs)) throw err('BAD_REFS', 'refs 必须是字符串数组');
  if (!refs.length) return [];
  if (!dataDir) throw err('BAD_REFS', '解析 refs 需要 dataDir');
  const assetsDir = path.resolve(String(dataDir), 'assets');
  const out = [];
  const bad = [];
  for (const raw of refs) {
    const r = resolveOneRef(raw, assetsDir);
    if (r.ok) out.push(r.file);
    else bad.push(r);
  }
  if (bad.length) {
    throw err(
      'BAD_REFS',
      '参考图不合法：' + bad.map((b) => `${b.name}（${b.why}）`).join('；'),
      { detail: { rejected: bad.map((b) => ({ name: b.name, why: b.why })) } },
    );
  }
  return out;
}

/** 给用户看的脱敏名（错误信息里只用文件名，不暴露绝对路径）。 */
export function refLabel(p) {
  try { return path.basename(String(p)); } catch { return 'ref'; }
}


function toErr(e) {
  if (!e) return { code: 'UNKNOWN', message: '未知错误' };
  return {
    code: e.code || 'UNKNOWN',
    message: String(e.message || e),
    degradable: e.degradable === true,
    detail: e.detail,
  };
}

function clampInt(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

const isBlank = (v) => v === undefined || v === null || v === '';

/** 用 extra 补 base 缺的键；yunfei / jimeng 两个子对象深度补（base 已有的值优先）。 */
function fillMissing(base, extra) {
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(extra || {})) {
    if (isBlank(v)) continue;
    if ((k === 'yunfei' || k === 'jimeng') && v && typeof v === 'object' && !Array.isArray(v)) {
      const cur = out[k] && typeof out[k] === 'object' ? out[k] : {};
      const next = { ...cur };
      for (const [k2, v2] of Object.entries(v)) {
        if (isBlank(next[k2]) && !isBlank(v2)) next[k2] = v2;
      }
      out[k] = next;
    } else if (isBlank(out[k])) {
      out[k] = v;
    }
  }
  return out;
}

/** 环境变量兜底（最低优先级）。 */
function envConfig(env = process.env) {
  const out = {};
  const y = {};
  if (env.YUNFEI_API_KEY) y.key = env.YUNFEI_API_KEY;
  if (env.YUNFEI_BASE) y.baseUrl = env.YUNFEI_BASE;
  if (env.YUNFEI_MODEL) y.model = env.YUNFEI_MODEL;
  if (Object.keys(y).length) out.yunfei = y;
  const j = {};
  if (env.IMGCANVAS_CDP_PORT) j.cdpPort = Number(env.IMGCANVAS_CDP_PORT);
  if (env.IMGCANVAS_JIMENG_URL) j.genUrl = env.IMGCANVAS_JIMENG_URL;
  if (Object.keys(j).length) out.jimeng = j;
  return out;
}

export function createGen(options = {}) {
  const { dataDir, config = {}, log = () => {} } = options || {};
  if (!dataDir) throw new Error('createGen: 需要 dataDir');
  const root = path.resolve(String(dataDir));
  const jobsDir = path.join(root, 'jobs');
  const assetsDir = path.join(root, 'assets');
  const lastFile = path.join(jobsDir, 'last.json');
  const settingsFile = path.join(root, 'settings.json');

  // config 允许传对象，也允许传「每次读最新设置」的函数
  const getConfig = typeof config === 'function' ? config : () => config || {};

  const state = {
    queue: [],          // 待跑 jobId
    pumping: false,
    runningId: null,
    lastJid: null,
    mem: new Map(),     // jobId → job（内存镜像）
    rt: new Map(),      // jobId → { ac, cancelled }
    settingsSig: null,
    settings: {},
  };

  /**
   * 读 <dataDir>/settings.json（用 mtimeMs+size 做缓存，别每次真读盘）。
   * 文件不存在 / 坏 JSON 一律当空对象。
   */
  function readSettings() {
    try {
      const st = statSync(settingsFile);
      const sig = `${st.mtimeMs}:${st.size}`;
      if (sig === state.settingsSig) return state.settings;
      let v = {};
      try {
        // Windows 侧工具（PowerShell Out-File / Set-Content）会写 UTF-8 BOM，JSON.parse 会因此抛错
        const raw = readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) v = parsed;
      } catch { v = {}; }
      state.settingsSig = sig;
      state.settings = v;
      return v;
    } catch {
      state.settingsSig = null;
      state.settings = {};
      return {};
    }
  }

  /**
   * 三级合并（后者只补前者缺的键）：
   *   1. 显式传入的 config（对象或函数）
   *   2. <dataDir>/settings.json（server-dev 写的真实设置，key 只存在这里）
   *   3. 环境变量 YUNFEI_API_KEY / YUNFEI_BASE / YUNFEI_MODEL / IMGCANVAS_CDP_PORT / IMGCANVAS_JIMENG_URL
   */
  function cfg() {
    let c = {};
    try { c = getConfig() || {}; } catch { c = {}; }
    c = fillMissing(c, readSettings());
    c = fillMissing(c, envConfig());
    return c;
  }

  function secretOf() {
    const c = cfg();
    const y = (c && c.yunfei) || {};
    const k = y.key || y.apiKey || c.yunfeiKey || process.env.YUNFEI_API_KEY || '';
    return typeof k === 'string' ? k : '';
  }

  /** 任何落盘 / 日志文本都过一遍：key 一律替换成 *** */
  function scrub(text) {
    const s = String(text == null ? '' : text);
    const key = secretOf();
    if (!key || key.length < 6) return s;
    return s.split(key).join('***');
  }

  function safeLog(...args) {
    try {
      log(...args.map((a) => (typeof a === 'string' ? scrub(a) : a)));
    } catch { /* 日志失败不影响任务 */ }
  }

  function scopeOf(projectId) {
    const s = String(projectId == null ? '' : projectId).replace(/[^A-Za-z0-9_-]/g, '');
    return s || '_adhoc';
  }

  function newJobId() {
    return `j_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`;
  }

  function channelOrder(requested, format) {
    if (format) return ['yunfei'];
    return requested === 'auto' ? ['jimeng', 'yunfei'] : [requested];
  }

  /**
   * 落盘 job。同一 jobId 的写按顺序串行（cancel() 与 runner 会同时写），
   * 且每次用唯一的 tmp 名 —— 否则两个写者共用一个 .tmp，先 rename 的那个会把 tmp 移走，
   * 另一个 rename 直接 ENOENT。
   */
  let writeSeq = 0;
  const writeChain = new Map();   // jobId → 最后一次写

  function persist(job) {
    const prev = writeChain.get(job.jobId) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => writeJob(job));
    writeChain.set(job.jobId, next);
    return next.finally(() => {
      if (writeChain.get(job.jobId) === next) writeChain.delete(job.jobId);
    });
  }

  async function writeJob(job) {
    await fs.mkdir(jobsDir, { recursive: true });
    const file = path.join(jobsDir, `${job.jobId}.json`);
    const tmp = `${file}.${process.pid}.${++writeSeq}.tmp`;
    await fs.writeFile(tmp, scrub(JSON.stringify(job, null, 2)), 'utf8');
    await fs.rename(tmp, file);
  }

  async function writeLast(jobId) {
    try {
      await fs.mkdir(jobsDir, { recursive: true });
      const tmp = `${lastFile}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ jobId, at: Date.now() }), 'utf8');
      await fs.rename(tmp, lastFile);
    } catch (e) { safeLog('gen: 写 last.json 失败 ' + e.message); }
  }

  async function readLast() {
    try {
      const j = JSON.parse(await fs.readFile(lastFile, 'utf8'));
      return j && j.jobId ? String(j.jobId) : null;
    } catch { return null; }
  }

  async function readJobFile(jid) {
    try {
      return JSON.parse(await fs.readFile(path.join(jobsDir, `${jid}.json`), 'utf8'));
    } catch { return null; }
  }

  function snapshot(job) {
    try { return structuredClone(job); } catch { return JSON.parse(JSON.stringify(job)); }
  }

  function finalizeError(job, e) {
    job.status = 'error';
    job.progress = job.progress >= 100 ? 99 : job.progress;
    job.finishedAt = Date.now();
    job.error = { code: e.code || 'UNKNOWN', message: scrub(e.message || String(e)) };
    if (e.detail !== undefined) job.error.detail = e.detail;
    if (e.code === 'CANCELLED') job.cancelled = true;
  }

  async function saveImage(job, img, n) {
    const scope = scopeOf(job.projectId);
    const dir = path.join(assetsDir, scope);
    await fs.mkdir(dir, { recursive: true });
    const name = `${job.jobId}_${n}${MEDIA_EXTENSIONS[img.mediaType] || '.png'}`;
    await fs.writeFile(path.join(dir, name), img.data);
    const rel = `${scope}/${name}`;
    // 为每张生成图片生成唯一标识ID
    const imageId = `img_${Date.now()}_${n}_${Math.random().toString(36).slice(2, 8)}`;
    job.outputs.push({
      imageId: imageId,
      url: `/imgcanvas/api/assets/file?path=${rel}`,
      path: rel,
      width: img.width || 0,
      height: img.height || 0,
      bytes: img.data.length,
      remoteUrl: img.remoteUrl || '',
      ...(img.mediaType ? { mediaType: img.mediaType } : {}),
      ...(img.frameCount ? { frameCount: img.frameCount, frameDurationsMs: img.frameDurationsMs } : {}),
    });
    return rel;
  }

  async function runChannel(ch, job, { ac, config: c, refs = [] }) {
    if (ch === 'jimeng') {
      // 即梦单次参考图上限（先按 4 张），超了截断并记 refsTruncated，不报错
      const maxRefs = Number(jimeng.resolveConfig(c).maxRefs) || 4;
      const useRefs = refs.slice(0, maxRefs);
      job.refsUsed = useRefs;
      if (refs.length > useRefs.length) job.refsTruncated = true;
      if (useRefs.length) safeLog(`jimeng: 带 ${useRefs.length} 张参考图（${useRefs.map(refLabel).join(', ')}）`);
      for (let n = 1; n <= job.count; n++) {
        if (ac.signal.aborted) throw err('CANCELLED', '任务已取消');
        job.progress = Math.min(90, 10 + Math.floor((80 * (n - 1)) / job.count));
        await persist(job);
        const img = await jimeng.generate({
          prompt: job.prompt,
          ratio: job.ratio,
          refs: useRefs,
          config: c,
          log: (m) => safeLog('jimeng: ' + m),
          signal: ac.signal,
          onProgress: (pct) => {
            const base = 10 + Math.floor((80 * (n - 1)) / job.count);
            job.progress = Math.min(95, base + Math.floor((Math.min(100, pct) * 80) / job.count / 100));
          },
        });
        await saveImage(job, img, n);
        await persist(job);
        safeLog(`gen: ${job.jobId} 第 ${n}/${job.count} 张已落盘`);
      }
      if (!job.outputs.length) throw err('NO_OUTPUT', '即梦通道没有产出图片');
      return job.outputs;
    }

    if (ch === 'yunfei') {
      const res = await yunfei.generate({
        prompt: job.prompt,
        ratio: job.ratio,
        count: job.count,
        model: job.model || '',
        refs,
        ...outputFields(job, refs),
        config: c,
        log: (m) => safeLog('yunfei: ' + m),
        signal: ac.signal,
        onProgress: (pct) => { job.progress = Math.max(job.progress, Math.min(95, 10 + Math.round(pct * 0.85))); },
      });
      const imgs = Array.isArray(res) ? res : (res && res.images) || [];
      if (res && !Array.isArray(res)) {
        // 记下真正用到的模型（默认模型被拒时会自动退到 fallbackModel）
        job.modelUsed = res.modelUsed || null;
        job.modelRequested = res.modelRequested || null;
        if (!job.model && res.modelUsed) job.model = res.modelUsed;
        job.size = res.size || null;
        job.refsUsed = Array.isArray(res.refsUsed) ? res.refsUsed : [];
        job.refsSkipped = Array.isArray(res.refsSkipped) ? res.refsSkipped : [];
        job.refsIgnored = res.refsIgnored === true;
        job.refsIgnoredReason = res.refsIgnoredReason || null;
      }
      let n = job.outputs.length;
      for (const img of imgs) {
        n += 1;
        await saveImage(job, img, n);
        await persist(job);
      }
      if (!job.outputs.length) throw err('NO_OUTPUT', 'yunfei 通道没有产出图片');
      return job.outputs;
    }

    throw err('BAD_CHANNEL', `未知通道：${ch}`);
  }

  async function runJob(job) {
    const ac = new AbortController();
    state.rt.set(job.jobId, { ac, cancelled: false });
    job.status = 'running';
    job.startedAt = Date.now();
    job.progress = 5;
    await persist(job);

    const c = cfg();
    const order = channelOrder(job.requestedChannel, job.output_format);
    let lastErr = null;

    // 参考图统一先解析成绝对路径；不合法就整单失败（BAD_REFS），不静默忽略
    let refsResolved = [];
    if (job.refsRequested && job.refsRequested.length) {
      try {
        refsResolved = resolveRefs(job.refsRequested, root);
        safeLog(`gen: ${job.jobId} 解析到 ${refsResolved.length} 张参考图`);
      } catch (e) {
        finalizeError(job, toErr(e));
        await persist(job);
        return;
      }
    }

    for (let i = 0; i < order.length; i++) {
      const ch = order[i];
      if (ac.signal.aborted) break;
      job.channel = ch;
      const attempt = { channel: ch, at: Date.now(), ok: false, code: null, message: null };
      job.attempts.push(attempt);
      try {
        await runChannel(ch, job, { ac, config: c, refs: refsResolved });
        attempt.ok = true;
        job.status = 'done';
        job.progress = 100;
        job.finishedAt = Date.now();
        job.error = null;
        await persist(job);
        safeLog(`gen: ${job.jobId} 完成 channel=${ch} 产出=${job.outputs.length}`);
        return;
      } catch (e) {
        const er = toErr(e);
        attempt.code = er.code;
        attempt.message = scrub(er.message);
        lastErr = er;
        const canFallback = er.degradable !== false && i < order.length - 1;
        safeLog(`gen: ${job.jobId} ${ch} 失败 ${er.code}: ${er.message}${canFallback ? ' → 降级到下一通道' : ''}`);
        if (canFallback) {
          job.fallbackFrom = ch;
          job.channel = order[i + 1];
          job.progress = Math.max(5, job.progress);
          await persist(job);
          continue;
        }
        break;
      }
    }

    if (ac.signal.aborted) finalizeError(job, err('CANCELLED', '任务已取消'));
    else finalizeError(job, lastErr || err('UNKNOWN', '生成失败'));
    await persist(job);
  }

  async function pump() {
    if (state.pumping) return;
    state.pumping = true;
    try {
      while (state.queue.length) {
        const jid = state.queue.shift();
        const job = state.mem.get(jid);
        if (!job) continue;
        if (job.cancelRequested) {
          finalizeError(job, err('CANCELLED', '任务已取消'));
          await persist(job);
          continue;
        }
        state.runningId = jid;
        try {
          await runJob(job);
        } catch (e) {
          finalizeError(job, toErr(e));
          await persist(job);
        } finally {
          state.runningId = null;
          state.rt.delete(jid);
        }
      }
    } finally {
      state.pumping = false;
    }
  }

  function kick() {
    setImmediate(() => {
      pump().catch((e) => safeLog('gen: 队列异常 ' + ((e && e.message) || e)));
    });
  }

  // -------------------------------------------------------------- 对外 API

  async function submit(payload = {}) {
    const p = payload || {};
    const prompt = jimeng.sanitizePrompt(p.prompt);
    if (!prompt) throw err('BAD_REQUEST', '提示词不能为空');
    const c = cfg();
    const refs = Array.isArray(p.refs) ? p.refs : [];
    const fields = outputFields(p, refs);
    if (fields.output_format && p.channel === 'jimeng') {
      throw err('BAD_OUTPUT_FORMAT', 'SVG 和 GIF 仅支持 yunfei；请选择 yunfei 或 auto');
    }
    const requested = CHANNELS.has(p.channel) ? p.channel : fields.output_format ? 'auto' : (CHANNELS.has(c.channel) ? c.channel : 'auto');
    const job = {
      jobId: newJobId(),
      status: 'queued',
      progress: 0,
      channel: channelOrder(requested, fields.output_format)[0],
      requestedChannel: requested,
      ...fields,
      fallbackFrom: null,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      projectId: p.projectId ? String(p.projectId) : null,
      nodeId: p.nodeId ? String(p.nodeId) : null,
      prompt,
      ratio: String(p.ratio || c.ratio || '3:4'),
      count: clampInt(p.count, 1, 8, 1),
      model: String(p.model || ''),
      modelUsed: null,
      modelRequested: null,
      size: null,
      refs: Array.isArray(p.refs) ? p.refs : [],
      refsRequested: Array.isArray(p.refs) ? p.refs.slice() : [],
      refsUsed: [],
      refsTruncated: false,
      refsSkipped: [],
      refsIgnored: false,
      refsIgnoredReason: null,
      outputs: [],
      attempts: [],
      error: null,
      cancelRequested: false,
    };
    state.mem.set(job.jobId, job);
    state.lastJid = job.jobId;
    await persist(job);
    await writeLast(job.jobId);
    state.queue.push(job.jobId);
    safeLog(`gen: 入队 ${job.jobId} channel=${job.channel} count=${job.count} ratio=${job.ratio}`);
    kick();
    return { ok: true, jobId: job.jobId, channel: job.channel };
  }

  async function job(jid) {
    let id = jid ? String(jid) : state.lastJid;
    if (!id) id = await readLast();
    if (!id) {
      return { status: 'unknown', progress: 0, channel: null, outputs: [], error: { code: 'NOT_FOUND', message: '还没有任何生成任务' } };
    }
    const mem = state.mem.get(id);
    if (mem) return snapshot(mem);
    const disk = await readJobFile(id);
    if (disk) return disk;
    return { status: 'unknown', progress: 0, channel: null, outputs: [], error: { code: 'NOT_FOUND', message: `任务不存在：${id}` } };
  }

  async function cancel(jid) {
    let id = jid ? String(jid) : state.lastJid;
    if (!id) id = await readLast();
    if (!id) return { ok: false, error: { code: 'BAD_REQUEST', message: '缺少 jid' } };

    const mem = state.mem.get(id);
    const disk = mem ? null : await readJobFile(id);
    if (!mem && !disk) return { ok: false, error: { code: 'NOT_FOUND', message: `任务不存在：${id}` } };

    const jobObj = mem || disk;
    if (TERMINAL.has(jobObj.status)) {
      return { ok: true, jid: id, status: jobObj.status, note: '任务已结束，无需取消' };
    }

    const rt = state.rt.get(id);
    if (rt) {
      rt.cancelled = true;
      try { rt.ac.abort(); } catch { /* ignore */ }
    }
    jobObj.cancelRequested = true;

    if (jobObj.status === 'queued') {
      state.queue = state.queue.filter((x) => x !== id);
      finalizeError(jobObj, err('CANCELLED', '任务已取消'));
      state.mem.set(id, jobObj);
      await persist(jobObj);
    } else {
      state.mem.set(id, jobObj);
      await persist(jobObj);
    }
    safeLog(`gen: 取消 ${id}（当前 ${jobObj.status}）`);
    return { ok: true, jid: id, status: jobObj.status };
  }

  /** 永不抛错，2 秒内返回（即梦探测上限 1.5s）。 */
  async function health() {
    const out = {
      wired: true,
      jimeng: { reachable: false, freeGate: false, balance: null, detail: '未探测' },
      yunfei: { configured: false, ok: null, detail: '未探测' },
    };
    try {
      const yh = yunfei.health({ config: cfg() });
      out.yunfei = { configured: !!yh.configured, ok: yh.ok === undefined ? null : yh.ok, detail: yh.detail || '' };
    } catch (e) {
      out.yunfei = { configured: false, ok: null, detail: '配置读取失败：' + ((e && e.message) || e) };
    }
    try {
      const p = await Promise.race([
        jimeng.probe({ config: cfg(), log: (m) => safeLog('jimeng-probe: ' + m), timeoutMs: 1400 }),
        sleep(1500).then(() => ({ __timeout: true })),
      ]);
      if (p && p.__timeout) {
        out.jimeng = { reachable: false, freeGate: false, balance: null, detail: '探测超时（1.5s）' };
      } else {
        out.jimeng = {
          reachable: !!p.reachable && !!p.url,
          freeGate: !!(p.gate && p.gate.safe),
          balance: p.gate && p.gate.balance != null ? String(p.gate.balance) : null,
          detail: p.detail || '',
        };
      }
    } catch (e) {
      out.jimeng = { reachable: false, freeGate: false, balance: null, detail: '探测失败：' + ((e && e.message) || e) };
    }
    return out;
  }

  function stats() {
    return {
      running: state.runningId,
      pending: state.queue.length,
      lastJid: state.lastJid,
    };
  }

  return { submit, job, cancel, health, stats, dataDir: root, jobsDir, assetsDir };
}

export default { createGen };
