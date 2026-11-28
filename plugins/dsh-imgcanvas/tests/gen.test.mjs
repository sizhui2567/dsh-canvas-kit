// tests/gen.test.mjs — 生图通道全打桩测试（不起真浏览器、不连真网）
//
// 全部用本机 node:http 起假端点：
//   - 假 CDP：/json/list + 手写 WebSocket 服务端，按页面脚本里的 /*genprobe:<kind>*/ 标记分发结果
//   - 假 yunfei：/v1/images/generations，支持 b64_json / url / 超时 / 慢响应
// 覆盖：队列串行、auto 降级、b64 与 url 两种返回、超时、取消、job 落盘形状、闸门错误码、
//       health 形状与 2 秒上限、job() 缺省取最近、key 不落盘不进日志。
//
// 跑法：node dsh-imgcanvas/tests/gen.test.mjs

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

import genDefault, { createGen, resolveRefs } from '../server/gen/index.mjs';
import * as jimeng from '../server/gen/jimeng.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

// ------------------------------------------------------------------ 夹具

/** 造一个「结构合法」的 PNG 头（只要 IHDR 宽高，够被测代码解析）。 */
function fakePng(w = 1024, h = 1365, payload = 32) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  ihdr[16] = 8;  // bit depth
  ihdr[17] = 6;  // RGBA
  return Buffer.concat([sig, ihdr, Buffer.alloc(payload, 0x41)]);
}

function wsFrame(str) {
  const p = Buffer.from(str, 'utf8');
  const len = p.length;
  let head;
  if (len < 126) head = Buffer.from([0x81, len]);
  else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81; head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6);
  }
  return Buffer.concat([head, p]);
}

function attachWs(socket, onText) {
  let buf = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const data = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buf = buf.subarray(off + maskLen + len);
      if (opcode === 0x1) onText(data.toString('utf8'));
      else if (opcode === 0x8) { try { socket.end(Buffer.from([0x88, 0x00])); } catch {} return; }
      else if (opcode === 0x9) { try { socket.write(Buffer.from([0x8a, 0x00])); } catch {} }
    }
  });
}

const DEFAULT_PAGE_URL = 'https://jimeng.jianying.com/ai-tool/generate?type=image&workspace=1';

/**
 * 假 CDP 端点。script 里每个 key 对应一种页面脚本（pageinfo / gate / toggle / scan /
 * fill / submit / keepalive / fetchimg / ratio / composer），值可以是函数或对象。
 */
async function startFakeCdp(script = {}) {
  const state = {
    evals: [], navs: 0, reloads: 0, uploads: [], calls: [],
    domInputs: Number(script.initialFileInputs) || 0, intercept: false, chooserEvents: 0, dropped: 0,
  };
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/json/list')) {
      const port = server.address().port;
      const page = {
        id: 'P1',
        type: 'page',
        title: script.title || '即梦 - 图片生成',
        url: script.pageUrl || DEFAULT_PAGE_URL,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/P1`,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([page]));
      return;
    }
    // 给「页面内取字节失败 → 宿主下载」这条兜底路径用的静态图
    if (req.url.startsWith('/file.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fakePng(1086, 1448, 4096));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'] || '';
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    attachWs(socket, (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.method === 'Page.navigate' || msg.method === 'Page.reload') {
        if (msg.method === 'Page.reload') state.reloads += 1;
        else state.navs += 1;
        socket.write(wsFrame(JSON.stringify({ id: msg.id, result: msg.method === 'Page.reload' ? {} : { frameId: 'F1' } })));
        return;
      }
      // 参考图上传：DOM.setFileInputFiles
      if (msg.method === 'DOM.setFileInputFiles') {
        const files = (msg.params && msg.params.files) || [];
        state.uploads.push(files);
        state.calls.push({ kind: 'upload', files, by: (msg.params && msg.params.backendNodeId !== undefined) ? 'backendNodeId' : 'objectId' });
        socket.write(wsFrame(JSON.stringify({ id: msg.id, result: {} })));
        return;
      }
      if (msg.method === 'Page.enable' || msg.method === 'Page.setInterceptFileChooserDialog') {
        if (msg.method === 'Page.setInterceptFileChooserDialog') state.intercept = !!(msg.params && msg.params.enabled);
        socket.write(wsFrame(JSON.stringify({ id: msg.id, result: {} })));
        return;
      }
      // 真实鼠标点击：可触发「点击后才出现 input」或「fileChooser 事件」两种页面形态
      if (msg.method === 'Input.dispatchMouseEvent') {
        const p = msg.params || {};
        state.calls.push({ kind: 'mouse', type: p.type });
        if (p.type === 'mouseReleased') {
          if (script.fileChooser) {
            state.chooserEvents += 1;
            socket.write(wsFrame(JSON.stringify({ method: 'Page.fileChooserOpened', params: { backendNodeId: 42, mode: 'selectSingle' } })));
          }
          if (script.inputAfterClick) state.domInputs += 1;
        }
        socket.write(wsFrame(JSON.stringify({ id: msg.id, result: {} })));
        return;
      }
      const expr = (msg.params && msg.params.expression) || '';
      state.evals.push(expr);
      const kind = (expr.match(/genprobe:(\w+)/) || [])[1] || '';
      // 需要远端对象句柄（evaluateHandle）的调用
      if (msg.params && msg.params.returnByValue === false) {
        state.calls.push({ kind: 'handle', expr });
        socket.write(wsFrame(JSON.stringify({ id: msg.id, result: { result: { type: 'object', subtype: 'node', objectId: 'obj-file-input' } } })));
        return;
      }
      state.calls.push({ kind: kind || 'expr', expr });
      if (kind === 'drop') state.dropped += 1;
      let value;
      const fn = script[kind];
      if (typeof fn === 'function') value = fn(state);
      else if (fn !== undefined) value = fn;
      else value = fallbackValue(kind, script, state);
      const payload = typeof value === 'string' ? value : JSON.stringify(value);
      socket.write(wsFrame(JSON.stringify({ id: msg.id, result: { result: { type: 'string', value: payload } } })));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    state,
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

function fallbackValue(kind, script, state) {
  switch (kind) {
    case 'refcount': {
      // 默认行为：setFileInputFiles 的文件数 + 拖拽投放次数 = 缩略图数量
      const up = state ? state.uploads.reduce((a, u) => a + u.length, 0) : 0;
      const n = up + (state ? state.dropped : 0);
      return { imgs: n, refs: n, items: n, inputs: state ? state.domInputs : 1, total: n };
    }
    case 'drop':
      return { ok: true, tag: 'DIV', bytes: 1 };
    case 'fileinputs':
      return { count: state ? state.domInputs : 0, list: [] };
    case 'uploadbtn':
      return { ok: true, x: 480, y: 736, label: '上传参考', cls: 'reference-upload-Jp_yFQ' };
    case 'pageinfo':
      return { url: script.pageUrl || DEFAULT_PAGE_URL, editors: 1, generating: 0, hasFree: 1, freeText: 1, switchEls: 1, loginHint: false, imgs: 12 };
    case 'gate':
      return { switchOn: true, price: '0/张', original: '3/张', balance: '579', freeText: true, how: 'anchor+1', switchCls: 'lv-switch lv-switch-checked', safe: true };
    case 'toggle':
      return { switchOn: false, price: '0/张', balance: '579', freeText: true, how: 'anchor+1', clicked: true, safe: false };
    case 'ratio':
      return { ok: true, now: '3:4 1.5K' };
    case 'composer':
      return { ok: true, x: 1, y: 1, tag: 'DIV' };
    case 'fill':
      return { ok: true, len: 12 };
    case 'submit':
      return { ok: true, at: { x: 1, y: 1 }, busy: null, boxClsAfter: 'x', bodyHint: ['生成中'] };
    case 'scan':
      return { total: 0, list: [] };
    case 'keepalive':
      return { ok: true };
    case 'fetchimg':
      return { ok: true, imageUrl: '', b64: fakePng().toString('base64'), bytes: fakePng().length, why: null };
    default:
      return '';
  }
}

/** 假 yunfei 端点。handler(req, res, state) 自己决定怎么回。 */
async function startFakeYunfei(handler) {
  const state = { active: 0, maxActive: 0, calls: [] };
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    req.on('error', () => {});
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      state.calls.push({
        url: req.url,
        auth: req.headers.authorization || '',
        contentType: req.headers['content-type'] || '',
        body,
        raw: Buffer.concat(chunks),
      });
      Promise.resolve()
        .then(() => handler(req, res, state, body))
        .catch((e) => { try { res.writeHead(500); res.end(String(e && e.message)); } catch {} })
        .finally(() => { state.active -= 1; });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    state,
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

const json = (res, obj, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

async function tmpDir(tag) {
  return fs.mkdtemp(path.join(os.tmpdir(), `gen-test-${tag}-`));
}

async function waitFor(fn, { timeout = 8000, interval = 15 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('waitFor 超时');
    await sleep(interval);
  }
}

const done = async (g, jid) => {
  const j = await g.job(jid);
  return j.status === 'done' || j.status === 'error' ? j : null;
};

// ------------------------------------------------------------------ 用例

const results = [];
async function t(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok   ${name}  (${Date.now() - t0}ms)`);
  } catch (e) {
    results.push({ name, ok: false, e });
    console.log(`FAIL ${name}  (${Date.now() - t0}ms)`);
    console.log('     ' + ((e && e.stack) || e).toString().split('\n').slice(0, 6).join('\n     '));
  }
}

const FAST_JIMENG = {
  navigate: false,
  applyRatio: false,
  readyPollMs: 15,
  readyTimeoutMs: 400,
  fillWaitMs: 0,
  submitWaitMs: 0,
  pollMs: 30,
  keepaliveMs: 100000,
  timeoutMs: 600,
  gateSettleMs: 10,
  gateWaitMs: 150,
  gatePollMs: 40,
  evalTimeoutMs: 2000,
  listTimeoutMs: 2000,
  refUploadMs: 400,
  refPollMs: 20,
};

// 1) 队列串行（并发 1）
await t('队列串行：3 个任务并发提交，yunfei 同时在飞只有 1 个', async () => {
  const dir = await tmpDir('serial');
  const y = await startFakeYunfei(async (req, res) => {
    await sleep(120);
    json(res, { data: [{ b64_json: fakePng().toString('base64') }] });
  });
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-serial' } } });
  try {
    const subs = [];
    for (let i = 0; i < 3; i++) subs.push(await g.submit({ prompt: 'p' + i, channel: 'yunfei', count: 1 }));
    assert.equal(subs.length, 3);
    assert.ok(subs[0].ok, 'submit 必须返回 ok:true');
    const jobs = await waitFor(async () => {
      const all = await Promise.all(subs.map((s) => done(g, s.jobId)));
      return all.every(Boolean) ? all : null;
    }, { timeout: 15000 });
    assert.deepEqual(jobs.map((j) => j.status), ['done', 'done', 'done']);
    assert.equal(y.state.maxActive, 1, `yunfei 并发必须为 1，实际 ${y.state.maxActive}`);
    assert.equal(y.state.calls.length, 3);
    for (const j of jobs) assert.equal(j.outputs.length, 1);
  } finally {
    await g.cancel((await g.job()).jobId).catch(() => {});
    await y.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 2) auto 降级：即梦闸门不过 → yunfei
await t('auto 降级：即梦闸门不过 → 落 yunfei 并记 fallbackFrom', async () => {
  const dir = await tmpDir('fallback');
  const cdp = await startFakeCdp({
    gate: () => ({ switchOn: false, price: '3/张', original: null, balance: '12', freeText: true, how: 'anchor+1', safe: false }),
  });
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng(900, 1200).toString('base64') }] }));
  const g = createGen({
    dataDir: dir,
    config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG }, yunfei: { baseUrl: y.url, key: 'sk-test-fb' } },
  });
  try {
    const { jobId, channel } = await g.submit({ prompt: '降级测试', channel: 'auto', count: 1 });
    assert.equal(channel, 'jimeng', 'auto 首通道应是 jimeng');
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(j.channel, 'yunfei');
    assert.equal(j.fallbackFrom, 'jimeng');
    assert.equal(j.attempts.length, 2);
    assert.equal(j.attempts[0].code, 'GATE_FAILED');
    assert.equal(j.attempts[1].ok, true);
    assert.equal(j.outputs[0].width, 900);
  } finally {
    await cdp.close(); await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 3) 即梦整条链路成功出图
await t('即梦通道：闸门通过 → 填词 → 提交 → 新 hash → 页面内取字节', async () => {
  const dir = await tmpDir('jimeng-ok');
  const png = fakePng(1024, 1365);
  let scanN = 0;
  const cdp = await startFakeCdp({
    scan: () => {
      scanN += 1;
      return { total: 1, list: scanN === 1 ? [] : [`${HASH}|1024`] };
    },
    fetchimg: () => ({ ok: true, b64: png.toString('base64'), bytes: png.length, url: 'https://x/y.png' }),
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG } } });
  try {
    const { jobId } = await g.submit({ prompt: '一个少女，直闪，手机抓拍', channel: 'jimeng', count: 1, projectId: 'p_abc' });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(j.channel, 'jimeng');
    assert.equal(j.fallbackFrom, null);
    assert.equal(j.outputs.length, 1);
    const out = j.outputs[0];
    assert.equal(out.url, `/imgcanvas/api/assets/file?path=p_abc/${jobId}_1.png`);
    assert.equal(out.path, `p_abc/${jobId}_1.png`);
    assert.equal(out.width, 1024);
    assert.equal(out.height, 1365);
    assert.equal(out.bytes, png.length);
    const onDisk = await fs.readFile(path.join(dir, 'assets', 'p_abc', `${jobId}_1.png`));
    assert.equal(onDisk.length, png.length);
    assert.equal(onDisk.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    // 页面内取图的脚本必须带 hash
    assert.ok(cdp.state.evals.some((e) => e.includes('genprobe:fetchimg') && e.includes(HASH)), '取图脚本要带新 hash');
    // 只读闸门判定为 safe 时不该点开关
    assert.ok(!cdp.state.evals.some((e) => e.includes('genprobe:toggle')), '闸门已开时不该点开关');
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 4) 即梦超时
await t('即梦通道：等不到新图 → TIMEOUT', async () => {
  const dir = await tmpDir('jimeng-timeout');
  const cdp = await startFakeCdp({ scan: () => ({ total: 0, list: [] }) });
  const g = createGen({
    dataDir: dir,
    config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG, timeoutMs: 300, pollMs: 20 } },
  });
  try {
    const { jobId } = await g.submit({ prompt: '超时测试', channel: 'jimeng', count: 1 });
    const j = await waitFor(() => done(g, jobId), { timeout: 6000 });
    assert.equal(j.status, 'error');
    assert.equal(j.error.code, 'TIMEOUT');
    assert.equal(j.outputs.length, 0);
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 5) 闸门不过（channel=jimeng，不允许降级）→ GATE_FAILED
await t('闸门不过且不降级 → 错误码 GATE_FAILED', async () => {
  const dir = await tmpDir('gate');
  let gateCalls = 0;
  const cdp = await startFakeCdp({
    // 第一次读：开关没开 → 会点一次开关；点完开关开了但价格 3/张 → 仍然不放行
    gate: () => {
      gateCalls += 1;
      return { switchOn: gateCalls > 1, price: '3/张', original: null, balance: '0', freeText: true, how: 'anchor+1', safe: false };
    },
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG } } });
  try {
    const { jobId } = await g.submit({ prompt: '闸门测试', channel: 'jimeng', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'error');
    assert.equal(j.error.code, 'GATE_FAILED');
    assert.match(j.error.message, /switchOn=true/);
    assert.match(j.error.message, /price=3\/张/);
    assert.equal(j.attempts.length, 1);
    // 未选中开关 → 会尝试点一次
    assert.ok(cdp.state.evals.some((e) => e.includes('genprobe:toggle')));
    // 点了开关之后仍按 price 判定，不放行
    assert.ok(gateCalls >= 2);
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 6) yunfei b64_json 返回
await t('yunfei：b64_json 返回', async () => {
  const dir = await tmpDir('y-b64');
  const png = fakePng(1024, 1365);
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: png.toString('base64') }] }));
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-b64' } } });
  try {
    const { jobId } = await g.submit({ prompt: 'b64', channel: 'yunfei', ratio: '3:4', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(j.outputs[0].width, 1024);
    assert.equal(j.outputs[0].height, 1365);
    assert.equal(y.state.calls[0].url, '/v1/images/generations');
    assert.equal(y.state.calls[0].body.size, '1024x1365');
    assert.equal(y.state.calls[0].body.n, 1);
    assert.equal(y.state.calls[0].auth, 'Bearer sk-test-b64');
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 7) yunfei url 返回
await t('yunfei：url 返回（宿主自己下载字节）', async () => {
  const dir = await tmpDir('y-url');
  const png = fakePng(768, 1024);
  const y = await startFakeYunfei(async (req, res, state) => {
    if (req.url.startsWith('/files/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(png);
      return;
    }
    json(res, { data: [{ url: `http://127.0.0.1:${state.serverPort || y.port}/files/1.png` }] });
  });
  // 上面 handler 里引用 y 的时机较晚，这里补上端口
  y.state.serverPort = y.port;
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-url' } } });
  try {
    const { jobId } = await g.submit({ prompt: 'url', channel: 'yunfei', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(j.outputs[0].width, 768);
    assert.equal(j.outputs[0].height, 1024);
    assert.equal(j.outputs[0].bytes, png.length);
    assert.ok(y.state.calls.some((c) => c.url.startsWith('/files/')), '应当真的去下载图片');
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 8) yunfei 连不上 → 快速失败、可读错误
await t('yunfei：宿主无外网/端口不通 → YUNFEI_NO_NETWORK（快速失败）', async () => {
  const dir = await tmpDir('y-net');
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  const g = createGen({
    dataDir: dir,
    config: { yunfei: { baseUrl: `http://127.0.0.1:${deadPort}`, key: 'sk-test-net', connectTimeoutMs: 500 } },
  });
  try {
    const t0 = Date.now();
    const { jobId } = await g.submit({ prompt: 'net', channel: 'yunfei', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    const cost = Date.now() - t0;
    assert.equal(j.status, 'error');
    assert.equal(j.error.code, 'YUNFEI_NO_NETWORK');
    assert.match(j.error.message, /连不上/);
    assert.ok(cost < 4000, `应快速失败，实际 ${cost}ms`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 9) yunfei 响应体超时
await t('yunfei：响应体超时 → YUNFEI_TIMEOUT', async () => {
  const dir = await tmpDir('y-slow');
  const y = await startFakeYunfei((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"data":[');   // 只写一半，永不结束
  });
  const g = createGen({
    dataDir: dir,
    config: { yunfei: { baseUrl: y.url, key: 'sk-test-slow', timeoutMs: 300, connectTimeoutMs: 3000 } },
  });
  try {
    const { jobId } = await g.submit({ prompt: 'slow', channel: 'yunfei', count: 1 });
    const j = await waitFor(() => done(g, jobId), { timeout: 8000 });
    assert.equal(j.status, 'error');
    assert.equal(j.error.code, 'YUNFEI_TIMEOUT');
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 10) 取消
await t('取消：运行中的任务 → error/CANCELLED，无产物', async () => {
  const dir = await tmpDir('cancel');
  const y = await startFakeYunfei(async (req, res) => {
    await sleep(900);
    try { json(res, { data: [{ b64_json: fakePng().toString('base64') }] }); } catch {}
  });
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-cancel' } } });
  try {
    const { jobId } = await g.submit({ prompt: '取消测试', channel: 'yunfei', count: 1 });
    await waitFor(async () => (await g.job(jobId)).status === 'running');
    const c = await g.cancel(jobId);
    assert.equal(c.ok, true);
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'error');
    assert.equal(j.error.code, 'CANCELLED');
    assert.equal(j.cancelled, true);
    assert.equal(j.outputs.length, 0);
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 11) 排队中取消
await t('取消：还在排队（queued）的任务直接终态', async () => {
  const dir = await tmpDir('cancel-q');
  const y = await startFakeYunfei(async (req, res) => {
    await sleep(400);
    try { json(res, { data: [{ b64_json: fakePng().toString('base64') }] }); } catch {}
  });
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-q' } } });
  try {
    const a = await g.submit({ prompt: 'A', channel: 'yunfei', count: 1 });
    const b = await g.submit({ prompt: 'B', channel: 'yunfei', count: 1 });
    await sleep(60);
    const c = await g.cancel(b.jobId);
    assert.equal(c.ok, true);
    const jb = await waitFor(() => done(g, b.jobId));
    assert.equal(jb.error.code, 'CANCELLED');
    const ja = await waitFor(() => done(g, a.jobId), { timeout: 8000 });
    assert.equal(ja.status, 'done', '被取消的是 B，A 仍应跑完');
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 12) job 落盘形状 + job() 缺省取最近
await t('job 落盘形状 + job() 缺省返回最近一次', async () => {
  const dir = await tmpDir('shape');
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng().toString('base64') }] }));
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-shape' } } });
  try {
    const { jobId } = await g.submit({ prompt: '形状测试', channel: 'yunfei', ratio: '9:16', count: 1, projectId: 'p_shape' });
    await waitFor(() => done(g, jobId));
    const raw = JSON.parse(await fs.readFile(path.join(dir, 'jobs', `${jobId}.json`), 'utf8'));
    assert.equal(raw.jobId, jobId);
    assert.equal(raw.status, 'done');
    assert.equal(raw.progress, 100);
    assert.equal(raw.channel, 'yunfei');
    assert.equal(raw.requestedChannel, 'yunfei');
    assert.equal(raw.fallbackFrom, null);
    assert.equal(raw.prompt, '形状测试');
    assert.equal(raw.ratio, '9:16');
    assert.equal(raw.count, 1);
    assert.equal(typeof raw.createdAt, 'number');
    assert.equal(typeof raw.startedAt, 'number');
    assert.equal(typeof raw.finishedAt, 'number');
    assert.ok(Array.isArray(raw.outputs) && raw.outputs.length === 1);
    assert.equal(raw.outputs[0].url, `/imgcanvas/api/assets/file?path=p_shape/${jobId}_1.png`);
    assert.equal(raw.outputs[0].path, `p_shape/${jobId}_1.png`);
    assert.equal(typeof raw.outputs[0].bytes, 'number');
    assert.equal(raw.error, null);
    assert.equal(raw.attempts[0].channel, 'yunfei');

    const last = JSON.parse(await fs.readFile(path.join(dir, 'jobs', 'last.json'), 'utf8'));
    assert.equal(last.jobId, jobId);
    const viaDefault = await g.job();
    assert.equal(viaDefault.jobId, jobId);
    const unknown = await g.job('j_not_exist');
    assert.equal(unknown.status, 'unknown');
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 13) health 形状 + 2 秒上限 + 不打网络探测 yunfei
await t('health：形状严格、2 秒内返回、yunfei 不主动打网络', async () => {
  const dir = await tmpDir('health');
  const cdp = await startFakeCdp({});
  const g = createGen({
    dataDir: dir,
    config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG }, yunfei: { baseUrl: 'http://127.0.0.1:1', key: 'sk-test-health' } },
  });
  try {
    const t0 = Date.now();
    const h = await g.health();
    const cost = Date.now() - t0;
    assert.ok(cost < 2000, `health 必须 2 秒内返回，实际 ${cost}ms`);
    assert.equal(h.wired, true);
    assert.deepEqual(Object.keys(h).sort(), ['jimeng', 'wired', 'yunfei']);
    assert.deepEqual(Object.keys(h.jimeng).sort(), ['balance', 'detail', 'freeGate', 'reachable']);
    assert.deepEqual(Object.keys(h.yunfei).sort(), ['configured', 'detail', 'ok']);
    assert.equal(h.jimeng.reachable, true);
    assert.equal(h.jimeng.freeGate, true);
    assert.equal(h.jimeng.balance, '579');
    assert.equal(h.yunfei.configured, true);
    assert.equal(h.yunfei.ok, null, 'yunfei 不探测时 ok 必须是 null');
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 14) health 在 CDP 不可达时也不抛错
await t('health：CDP 不可达时返回 reachable:false 且不抛错', async () => {
  const dir = await tmpDir('health-dead');
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: `http://127.0.0.1:${deadPort}` } } });
  try {
    const t0 = Date.now();
    const h = await g.health();
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(h.jimeng.reachable, false);
    assert.equal(h.jimeng.freeGate, false);
    assert.ok(h.jimeng.detail.length > 0);
    assert.equal(h.yunfei.configured, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 15) key 不落盘、不进日志
await t('安全：API Key 不出现在 job 文件与日志里', async () => {
  const dir = await tmpDir('secret');
  const KEY = 'sk-SECRET-0123456789abcdef';
  const logs = [];
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng().toString('base64') }] }));
  const g = createGen({
    dataDir: dir,
    config: { yunfei: { baseUrl: y.url, key: KEY } },
    log: (m) => logs.push(String(m)),
  });
  try {
    const { jobId } = await g.submit({ prompt: 'secret', channel: 'yunfei', count: 1 });
    await waitFor(() => done(g, jobId));
    const jobText = await fs.readFile(path.join(dir, 'jobs', `${jobId}.json`), 'utf8');
    assert.ok(!jobText.includes(KEY), 'job 文件里不能出现 key');
    assert.ok(!logs.join('\n').includes(KEY), '日志里不能出现 key');
    const last = await fs.readFile(path.join(dir, 'jobs', 'last.json'), 'utf8');
    assert.ok(!last.includes(KEY));
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 16) 空提示词
await t('入参：空提示词 → BAD_REQUEST', async () => {
  const dir = await tmpDir('bad');
  const g = createGen({ dataDir: dir, config: {} });
  try {
    await assert.rejects(() => g.submit({ prompt: '   ' }), (e) => e.code === 'BAD_REQUEST');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 17) count>1 串行跑完一张再跑下一张（即梦）
await t('即梦 count>1：串行两次提交、两张产物', async () => {
  const dir = await tmpDir('count2');
  const png = fakePng(1024, 1365);
  let scanN = 0;
  let submits = 0;
  const cdp = await startFakeCdp({
    scan: () => {
      scanN += 1;
      // 每次提交前扫一次（空），提交后出现一个新 hash
      const before = scanN % 2 === 1;
      return { total: 1, list: before ? [] : [`${HASH}|1024`] };
    },
    submit: () => { submits += 1; return { ok: true, at: { x: 1, y: 1 }, bodyHint: ['生成中'] }; },
    fetchimg: () => ({ ok: true, b64: png.toString('base64'), bytes: png.length }),
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG } } });
  try {
    const { jobId } = await g.submit({ prompt: '两张', channel: 'jimeng', count: 2 });
    const j = await waitFor(() => done(g, jobId), { timeout: 15000 });
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(j.outputs.length, 2);
    assert.equal(submits, 2, 'count=2 应该点两次提交');
    assert.equal(j.outputs[0].path, `_adhoc/${jobId}_1.png`);
    assert.equal(j.outputs[1].path, `_adhoc/${jobId}_2.png`);
    for (const o of j.outputs) {
      await fs.access(path.join(dir, 'assets', '_adhoc', path.basename(o.path)));
    }
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 18) 模块导出形态 + 闸门判定纯函数
await t('模块形态：createGen 具名 + default 两种取法；jimeng 闸门/尺寸纯函数', async () => {
  assert.equal(typeof createGen, 'function');
  assert.equal(typeof genDefault.createGen, 'function');
  const g = createGen({ dataDir: await tmpDir('shape2') });
  for (const k of ['submit', 'job', 'cancel', 'health']) assert.equal(typeof g[k], 'function', `缺少 ${k}`);
  assert.equal(jimeng.sanitizePrompt('a**b**c'), 'abc');
  const png = fakePng(640, 480);
  assert.deepEqual(jimeng.imageSize(png), { width: 640, height: 480, mime: 'image/png' });
  await fs.rm(g.dataDir, { recursive: true, force: true });
});

// 19) 免费额度不可用（页面上没有「0积分畅用」文案）→ GATE_UNAVAILABLE
await t('免费额度不可用：没有「0积分畅用」文案 → GATE_UNAVAILABLE（auto 下照常降级）', async () => {
  const dir = await tmpDir('gate-unavail');
  const cdp = await startFakeCdp({
    pageinfo: () => ({ url: DEFAULT_PAGE_URL, editors: 1, generating: 0, freeText: 0, switchEls: 0, loginHint: false, imgs: 5 }),
    gate: () => ({ switchOn: null, price: '3/张', original: null, balance: '579', freeText: false, how: 'none', safe: false }),
  });
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng().toString('base64') }] }));
  const cfg = { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG }, yunfei: { baseUrl: y.url, key: 'sk-test-unavail' } };
  const g = createGen({ dataDir: dir, config: cfg });
  try {
    const a = await g.submit({ prompt: '免费额度不可用', channel: 'jimeng', count: 1 });
    const ja = await waitFor(() => done(g, a.jobId));
    assert.equal(ja.status, 'error');
    assert.equal(ja.error.code, 'GATE_UNAVAILABLE');
    assert.match(ja.error.message, /0积分畅用/);
    // 没有「畅用」文案时不该去点开关
    assert.ok(!cdp.state.evals.some((e) => e.includes('genprobe:toggle')), '没有开关就不该点');

    const b = await g.submit({ prompt: '免费额度不可用 auto', channel: 'auto', count: 1 });
    const jb = await waitFor(() => done(g, b.jobId));
    assert.equal(jb.status, 'done', JSON.stringify(jb.error));
    assert.equal(jb.channel, 'yunfei');
    assert.equal(jb.fallbackFrom, 'jimeng');
    assert.equal(jb.attempts[0].code, 'GATE_UNAVAILABLE');
  } finally {
    await cdp.close(); await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 20) yunfei 默认模型 + 请求体字段名 + job.modelUsed
await t('yunfei：默认模型 gpt-image-2.5-flare，请求体 {model,prompt,size,n}，job 记 modelUsed', async () => {
  const dir = await tmpDir('y-model');
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng().toString('base64') }] }));
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-model' } } });
  try {
    const { jobId } = await g.submit({ prompt: '模型测试', channel: 'yunfei', ratio: '3:4', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    const body = y.state.calls[0].body;
    assert.deepEqual(Object.keys(body).sort(), ['model', 'n', 'prompt', 'size']);
    assert.equal(body.model, 'gpt-image-2.5-flare');
    assert.equal(body.size, '1024x1365');
    assert.equal(body.n, 1);
    assert.equal(j.modelUsed, 'gpt-image-2.5-flare');
    assert.equal(j.size, '1024x1365');
    const raw = JSON.parse(await fs.readFile(path.join(dir, 'jobs', `${jobId}.json`), 'utf8'));
    assert.equal(raw.modelUsed, 'gpt-image-2.5-flare');
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 21) yunfei 模型被拒 → 自动重试 fallback 模型
await t('yunfei：模型类 4xx → 自动重试 gpt-image-2 并把实际模型记进 job', async () => {
  const dir = await tmpDir('y-fallback');
  const y = await startFakeYunfei((req, res, state, body) => {
    if (body.model === 'gpt-image-2.5-flare') {
      json(res, { error: { message: `model '${body.model}' not found`, type: 'invalid_request_error' } }, 400);
      return;
    }
    json(res, { data: [{ b64_json: fakePng().toString('base64') }] });
  });
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-mfb' } } });
  try {
    const { jobId } = await g.submit({ prompt: '模型回退', channel: 'yunfei', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(y.state.calls.length, 2, '应该重试一次');
    assert.equal(y.state.calls[0].body.model, 'gpt-image-2.5-flare');
    assert.equal(y.state.calls[1].body.model, 'gpt-image-2');
    assert.equal(j.modelUsed, 'gpt-image-2');
    assert.equal(j.modelRequested, 'gpt-image-2.5-flare');
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 22) 即梦「生成中」卡死 → Page.reload 一次后继续
await t('即梦卡死：生成中数量一直不变超过阈值 → Page.reload 一次后出图', async () => {
  const dir = await tmpDir('stuck');
  const png = fakePng(1024, 1365);
  let scanN = 0;
  const cdp = await startFakeCdp({
    pageinfo: (state) => ({
      url: DEFAULT_PAGE_URL,
      editors: 1,
      generating: state.reloads > 0 ? 0 : 1,
      freeText: 1,
      switchEls: 1,
      loginHint: false,
      imgs: 6,
    }),
    scan: () => { scanN += 1; return { total: 1, list: scanN === 1 ? [] : [`${HASH}|1024`] }; },
    fetchimg: () => ({ ok: true, b64: png.toString('base64'), bytes: png.length }),
  });
  const g = createGen({
    dataDir: dir,
    config: {
      jimeng: {
        cdpUrl: cdp.url, ...FAST_JIMENG,
        readyTimeoutMs: 900, readyPollMs: 20, stuckReloadMs: 150, reloadWaitMs: 20,
        reloadOnStuck: true,   // 显式打开（默认关：刷新会杀掉用户正在跑的任务）
      },
    },
  });
  try {
    const { jobId } = await g.submit({ prompt: '卡死重试', channel: 'jimeng', count: 1 });
    const j = await waitFor(() => done(g, jobId), { timeout: 15000 });
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(cdp.state.reloads, 1, '应当刷新恰好一次');
    assert.equal(j.outputs.length, 1);
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 23) probe 只读：不打网络以外的副作用
await t('probe：只读（不点开关、不提交、不导航），免费额度状态单列', async () => {
  const cdp = await startFakeCdp({
    pageinfo: () => ({ url: DEFAULT_PAGE_URL, editors: 1, generating: 2, freeText: 0, switchEls: 0, loginHint: false, imgs: 9 }),
    gate: () => ({ switchOn: null, price: '3/张', original: null, balance: '579', freeText: false, how: 'none', safe: false }),
  });
  try {
    const p = await jimeng.probe({ config: { jimeng: { cdpUrl: cdp.url } } });
    assert.equal(p.reachable, true);
    assert.equal(p.editors, 1);
    assert.equal(p.generating, 2);
    assert.equal(p.gate.freeText, false);
    assert.equal(p.gate.safe, false);
    assert.match(p.detail, /免费额度不可用/);
    assert.ok(!cdp.state.evals.some((e) => e.includes('genprobe:toggle')), 'probe 不能点开关');
    assert.ok(!cdp.state.evals.some((e) => e.includes('genprobe:submit')), 'probe 不能提交');
    assert.equal(cdp.state.navs, 0);
    assert.equal(cdp.state.reloads, 0);
  } finally {
    await cdp.close();
  }
});

// 24) key 只在 <dataDir>/settings.json 里也要生效（config 只给 {version}）
await t('配置：config 只有 {version} 时，<dataDir>/settings.json 里的 key/model/channel 必须生效', async () => {
  const dir = await tmpDir('settings');
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng().toString('base64') }] }));
  const settingsFile = path.join(dir, 'settings.json');
  await fs.writeFile(settingsFile, JSON.stringify({
    channel: 'yunfei',
    ratio: '3:4',
    jimeng: { cdpPort: 9333, genUrl: 'https://jimeng.jianying.com/ai-tool/home' },
    yunfei: { baseUrl: y.url, key: 'sk-from-settings-xyz', model: 'gpt-image-2' },
  }), 'utf8');

  const g = createGen({ dataDir: dir, config: { version: 'x' } });
  try {
    const h = await g.health();
    assert.equal(h.yunfei.configured, true, 'settings.json 里的 key 必须被 health 看到');
    assert.equal(h.yunfei.ok, null);

    // channel 也来自 settings（'yunfei'），model 用 settings 的 gpt-image-2
    const a = await g.submit({ prompt: 'settings 里的 key', count: 1 });
    assert.equal(a.channel, 'yunfei');
    const ja = await waitFor(() => done(g, a.jobId));
    assert.equal(ja.status, 'done', JSON.stringify(ja.error));
    assert.equal(y.state.calls[0].auth, 'Bearer sk-from-settings-xyz');
    assert.equal(y.state.calls[0].body.model, 'gpt-image-2');
    assert.equal(ja.modelUsed, 'gpt-image-2');

    // job 文件里不能出现 key
    const txt = await fs.readFile(path.join(dir, 'jobs', `${a.jobId}.json`), 'utf8');
    assert.ok(!txt.includes('sk-from-settings-xyz'), 'job 文件里不能出现 key');

    // 改 settings.json（mtime+size 变了）→ 下一次调用必须拿到新 key
    await sleep(5);
    await fs.writeFile(settingsFile, JSON.stringify({
      channel: 'yunfei',
      yunfei: { baseUrl: y.url, key: 'sk-rotated-abcdefghijkl', model: 'gpt-image-2' },
    }), 'utf8');
    const b = await g.submit({ prompt: '轮换后的 key', count: 1 });
    const jb = await waitFor(() => done(g, b.jobId));
    assert.equal(jb.status, 'done', JSON.stringify(jb.error));
    assert.equal(y.state.calls[1].auth, 'Bearer sk-rotated-abcdefghijkl', 'settings 改动后必须重读');
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 25) 环境变量兜底
await t('配置：环境变量 YUNFEI_API_KEY / YUNFEI_MODEL 兜底', async () => {
  const dir = await tmpDir('env');
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng().toString('base64') }] }));
  const old = { k: process.env.YUNFEI_API_KEY, b: process.env.YUNFEI_BASE, m: process.env.YUNFEI_MODEL };
  process.env.YUNFEI_API_KEY = 'sk-from-env-0123456789';
  process.env.YUNFEI_BASE = y.url;
  process.env.YUNFEI_MODEL = 'gpt-image-2.6';
  try {
    const g = createGen({ dataDir: dir, config: { version: 'x' } });
    const h = await g.health();
    assert.equal(h.yunfei.configured, true);
    const { jobId } = await g.submit({ prompt: 'env key', channel: 'yunfei', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(y.state.calls[0].auth, 'Bearer sk-from-env-0123456789');
    assert.equal(y.state.calls[0].body.model, 'gpt-image-2.6');
  } finally {
    if (old.k === undefined) delete process.env.YUNFEI_API_KEY; else process.env.YUNFEI_API_KEY = old.k;
    if (old.b === undefined) delete process.env.YUNFEI_BASE; else process.env.YUNFEI_BASE = old.b;
    if (old.m === undefined) delete process.env.YUNFEI_MODEL; else process.env.YUNFEI_MODEL = old.m;
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 26) settings.json 带 UTF-8 BOM 也要能读（Windows 侧工具会写 BOM）
await t('配置：settings.json 带 UTF-8 BOM 仍能读到 key', async () => {
  const dir = await tmpDir('bom');
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng().toString('base64') }] }));
  const body = JSON.stringify({ channel: 'yunfei', yunfei: { baseUrl: y.url, key: 'sk-bom-0123456789' } });
  await fs.writeFile(path.join(dir, 'settings.json'), '\uFEFF' + body, 'utf8');
  const g = createGen({ dataDir: dir, config: { version: 'x' } });
  try {
    const h = await g.health();
    assert.equal(h.yunfei.configured, true, 'BOM 不能让 settings 解析失败');
    const { jobId } = await g.submit({ prompt: 'bom', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(y.state.calls[0].auth, 'Bearer sk-bom-0123456789');
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 参考图（refs）

// 27) resolveRefs 三种输入形态
await t('refs 解析：绝对路径 / 相对 assets / 素材 URL 三种写法', async () => {
  const dir = await tmpDir('refs');
  await fs.mkdir(path.join(dir, 'assets', 'p_x'), { recursive: true });
  await fs.writeFile(path.join(dir, 'assets', 'p_x', 'a.png'), fakePng(64, 64));
  const outside = path.join(dir, 'outside.png');
  await fs.writeFile(outside, fakePng(64, 64));

  const want = path.resolve(dir, 'assets', 'p_x', 'a.png');
  const r = resolveRefs([
    outside,
    'p_x/a.png',
    `/imgcanvas/api/assets/file?path=${encodeURIComponent('p_x/a.png')}`,
  ], dir);
  assert.equal(r.length, 3);
  assert.equal(r[0], path.resolve(outside));
  assert.equal(r[1], want);
  assert.equal(r[2], want, 'URL 形态必须解出 path 参数');
  assert.deepEqual(resolveRefs([], dir), []);
  assert.deepEqual(resolveRefs(undefined, dir), []);
  await fs.rm(dir, { recursive: true, force: true });
});

// 28) 非法 refs 被拒，且错误信息不含绝对路径
await t('refs 解析：非法路径抛 BAD_REFS，错误信息只带文件名', async () => {
  const dir = await tmpDir('refs-bad');
  await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
  const missing = path.join(dir, 'assets', 'nope.png');
  for (const bad of ['../evil.png', 'nope.png', missing, '']) {
    assert.throws(() => resolveRefs([bad], dir), (e) => e.code === 'BAD_REFS', `应当拒绝 ${bad}`);
  }
  try {
    resolveRefs([missing], dir);
    assert.fail('应当抛错');
  } catch (e) {
    assert.equal(e.code, 'BAD_REFS');
    assert.ok(!e.message.includes(dir), '错误信息不能回显绝对路径：' + e.message);
    assert.ok(e.message.includes('nope.png'), '至少要有文件名');
  }
  await fs.rm(dir, { recursive: true, force: true });
});

// 29) 即梦：上传顺序（先图后词）+ job.refsUsed
await t('即梦参考图：先上传参考图再填词，job 记 refsUsed', async () => {
  const dir = await tmpDir('jm-refs');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'face.png'), fakePng(512, 512));
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'pose.png'), fakePng(512, 512));
  const png = fakePng(1024, 1365);
  let scanN = 0;
  const cdp = await startFakeCdp({
    initialFileInputs: 1,          // DOM 里本来就有 file input
    scan: () => { scanN += 1; return { total: 1, list: scanN === 1 ? [] : [`${HASH}|1024`] }; },
    fetchimg: () => ({ ok: true, b64: png.toString('base64'), bytes: png.length }),
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG } } });
  try {
    const { jobId } = await g.submit({ prompt: '带参考图', channel: 'jimeng', count: 1, refs: ['lib/face.png', 'lib/pose.png'] });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(j.refsRequested.length, 2);
    assert.equal(j.refsUsed.length, 2);
    assert.equal(j.refsTruncated, false);
    assert.equal(cdp.state.uploads.length, 1, '多张图一次性塞进同一次 setFileInputFiles');
    assert.equal(cdp.state.uploads[0].length, 2);
    assert.ok(path.isAbsolute(cdp.state.uploads[0][0]), '上传给 CDP 的必须是绝对路径');
    assert.ok(cdp.state.uploads[0][0].endsWith('face.png'));
    assert.ok(cdp.state.uploads[0][1].endsWith('pose.png'), '上传顺序要跟 refs 一致');
    const kinds = cdp.state.calls.map((c) => c.kind);
    const firstUpload = kinds.indexOf('upload');
    const firstFill = kinds.indexOf('fill');
    assert.ok(firstUpload >= 0, '应当有上传调用');
    assert.ok(firstFill >= 0, '应当有填词调用');
    assert.ok(firstUpload < firstFill, `上传(${firstUpload}) 必须在填词(${firstFill}) 之前`);
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 30) 即梦：>4 张截断
await t('即梦参考图：超过 4 张截断并记 refsTruncated（不报错）', async () => {
  const dir = await tmpDir('jm-refs5');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  const refs = [];
  for (let i = 1; i <= 5; i++) {
    await fs.writeFile(path.join(dir, 'assets', 'lib', `r${i}.png`), fakePng(64, 64));
    refs.push(`lib/r${i}.png`);
  }
  const png = fakePng(1024, 1365);
  let scanN = 0;
  const cdp = await startFakeCdp({
    initialFileInputs: 1,
    scan: () => { scanN += 1; return { total: 1, list: scanN === 1 ? [] : [`${HASH}|1024`] }; },
    fetchimg: () => ({ ok: true, b64: png.toString('base64'), bytes: png.length }),
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG } } });
  try {
    const { jobId } = await g.submit({ prompt: '五张参考图', channel: 'jimeng', count: 1, refs });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(j.refsRequested.length, 5);
    assert.equal(j.refsUsed.length, 4, '即梦上限 4 张');
    assert.equal(j.refsTruncated, true);
    assert.equal(cdp.state.uploads.length, 1);
    assert.equal(cdp.state.uploads[0].length, 4);
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 31) 即梦：上传后没有缩略图 → REF_UPLOAD_FAILED
await t('即梦参考图：上传后看不到缩略图 → REF_UPLOAD_FAILED（错误只带文件名）', async () => {
  const dir = await tmpDir('jm-refs-to');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'face.png'), fakePng(64, 64));
  const cdp = await startFakeCdp({
    initialFileInputs: 1,          // input 有，但缩略图永远不出现
    refcount: () => ({ imgs: 0, refs: 0, inputs: 1 }),
  });
  const g = createGen({
    dataDir: dir,
    config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG, refUploadMs: 80, refPollMs: 20 } },
  });
  try {
    const { jobId } = await g.submit({ prompt: '上传超时', channel: 'jimeng', count: 1, refs: ['lib/face.png'] });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'error');
    assert.equal(j.error.code, 'REF_UPLOAD_FAILED');
    assert.ok(!j.error.message.includes(dir), '错误信息不能回显绝对路径');
    assert.ok(j.error.message.includes('face.png'));
    assert.equal(cdp.state.uploads.length, 1, '还是会尝试上传一次');
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 32) yunfei：refs 非空 → /v1/images/edits（multipart）
await t('yunfei 参考图：走 /v1/images/edits，body 是 multipart 且含 image[] 段', async () => {
  const dir = await tmpDir('y-edits');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  const refBytes = fakePng(256, 256, 64);
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'face.png'), refBytes);
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng(1000, 1000).toString('base64') }] }));
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-edits' } } });
  try {
    const { jobId } = await g.submit({ prompt: '把背景换成浅灰色', channel: 'yunfei', count: 1, refs: ['lib/face.png'] });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    const call = y.state.calls[0];
    assert.equal(call.url, '/v1/images/edits');
    assert.match(call.contentType, /^multipart\/form-data; boundary=/);
    const text = call.raw.toString('latin1');
    for (const field of ['name="model"', 'name="prompt"', 'name="size"', 'name="n"', 'name="image[]"', 'filename="face.png"']) {
      assert.ok(text.includes(field), `multipart 里应有 ${field}`);
    }
    assert.ok(call.raw.includes(Buffer.from([0x89, 0x50, 0x4e, 0x47])), '参考图的 PNG 字节要真的进 body');
    assert.equal(j.refsUsed.length, 1);
    assert.equal(j.refsIgnored, false);
    assert.equal(j.refsUsed[0], path.resolve(dir, 'assets', 'lib', 'face.png'));
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 33) yunfei：edits 404 → 降级 generations 并记 refsIgnored
await t('yunfei 参考图：/v1/images/edits 404 → 降级 generations，记 refsIgnored + 原因', async () => {
  const dir = await tmpDir('y-edits404');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'face.png'), fakePng(64, 64));
  const y = await startFakeYunfei((req, res) => {
    if (req.url === '/v1/images/edits') { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"no such endpoint"}'); return; }
    json(res, { data: [{ b64_json: fakePng().toString('base64') }] });
  });
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-404' } } });
  try {
    const { jobId } = await g.submit({ prompt: '降级测试', channel: 'yunfei', count: 1, refs: ['lib/face.png'] });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', '404 不能让任务失败');
    assert.equal(j.refsIgnored, true);
    assert.match(String(j.refsIgnoredReason), /404/);
    assert.equal(j.outputs.length, 1);
    assert.equal(y.state.calls.length, 2);
    assert.equal(y.state.calls[0].url, '/v1/images/edits');
    assert.equal(y.state.calls[1].url, '/v1/images/generations');
    assert.equal(y.state.calls[1].contentType, 'application/json');
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 34) yunfei：超过大小上限的参考图被跳过
await t('yunfei 参考图：超过大小上限的跳过并记 refsSkipped', async () => {
  const dir = await tmpDir('y-skip');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'big.png'), fakePng(64, 64, 2048));
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'small.png'), fakePng(64, 64, 8));
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng().toString('base64') }] }));
  const g = createGen({
    dataDir: dir,
    config: { yunfei: { baseUrl: y.url, key: 'sk-test-skip', maxRefBytes: 1000 } },
  });
  try {
    const { jobId } = await g.submit({ prompt: '跳过太大的', channel: 'yunfei', count: 1, refs: ['lib/big.png', 'lib/small.png'] });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(j.refsSkipped.length, 1);
    assert.equal(j.refsSkipped[0].name, 'big.png');
    assert.equal(j.refsUsed.length, 1);
    assert.ok(j.refsUsed[0].endsWith('small.png'));
    const text = y.state.calls[0].raw.toString('latin1');
    assert.ok(text.includes('filename="small.png"'));
    assert.ok(!text.includes('filename="big.png"'));
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 35) refs 为空 → 仍然走 generations
await t('refs 为空：仍走 /v1/images/generations（refsUsed 为空）', async () => {
  const dir = await tmpDir('y-norefs');
  const y = await startFakeYunfei((req, res) => json(res, { data: [{ b64_json: fakePng().toString('base64') }] }));
  const g = createGen({ dataDir: dir, config: { yunfei: { baseUrl: y.url, key: 'sk-test-norefs' } } });
  try {
    const { jobId } = await g.submit({ prompt: '没有参考图', channel: 'yunfei', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(y.state.calls[0].url, '/v1/images/generations');
    assert.equal(y.state.calls[0].contentType, 'application/json');
    assert.deepEqual(j.refsUsed, []);
    assert.equal(j.refsIgnored, false);
  } finally {
    await y.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 36) 路 A：点「上传参考」后 input 才出现
await t('即梦上传：点「上传参考」后 input 才出现 → 走 objectId 塞文件（via=click+input）', async () => {
  const dir = await tmpDir('jm-routeA');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'face.png'), fakePng(64, 64));
  const png = fakePng(1024, 1365);
  let scanN = 0;
  const cdp = await startFakeCdp({
    initialFileInputs: 0,        // 点之前没有 input
    inputAfterClick: true,       // 点完才挂上
    drop: () => ({ ok: false, why: 'no drop target' }),   // 关掉拖拽路
    scan: () => { scanN += 1; return { total: 1, list: scanN === 1 ? [] : [`${HASH}|1024`] }; },
    fetchimg: () => ({ ok: true, b64: png.toString('base64'), bytes: png.length }),
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG } } });
  try {
    const { jobId } = await g.submit({ prompt: '路 A', channel: 'jimeng', count: 1, refs: ['lib/face.png'] });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(cdp.state.domInputs, 1, '点击后应出现 input');
    assert.equal(cdp.state.uploads.length, 1);
    assert.equal(cdp.state.uploads[0].length, 1);
    // 点过按钮（真实鼠标事件），并且是通过 objectId 塞的
    assert.ok(cdp.state.calls.some((c) => c.kind === 'mouse' && c.type === 'mouseReleased'));
    assert.equal(cdp.state.calls.find((c) => c.kind === 'upload').by, 'objectId');
    // 拦截必须收尾关掉
    assert.equal(cdp.state.intercept, false, '拦截文件选择器要关掉');
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 37) 路 B：只有 fileChooserOpened 事件（DOM 里始终没有 input）
await t('即梦上传路 B：只有 fileChooser 事件 → backendNodeId 塞文件（via=file-chooser）', async () => {
  const dir = await tmpDir('jm-routeB');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'face.png'), fakePng(64, 64));
  const png = fakePng(1024, 1365);
  let scanN = 0;
  const cdp = await startFakeCdp({
    initialFileInputs: 0,
    fileChooser: true,           // 点击 → 发 Page.fileChooserOpened，DOM 里永远没 input
    drop: () => ({ ok: false, why: 'no drop target' }),   // 关掉拖拽路，逼它走 chooser
    scan: () => { scanN += 1; return { total: 1, list: scanN === 1 ? [] : [`${HASH}|1024`] }; },
    fetchimg: () => ({ ok: true, b64: png.toString('base64'), bytes: png.length }),
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG } } });
  try {
    const { jobId } = await g.submit({ prompt: '路 B', channel: 'jimeng', count: 1, refs: ['lib/face.png'] });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(cdp.state.domInputs, 0, '这条路 DOM 里始终没有 input');
    assert.equal(cdp.state.chooserEvents, 1);
    assert.equal(cdp.state.uploads.length, 1);
    assert.equal(cdp.state.calls.find((c) => c.kind === 'upload').by, 'backendNodeId');
    assert.equal(cdp.state.intercept, false);
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 38) 两条路都失败 → REF_UPLOAD_FAILED 且错误里说明试过哪几条
await t('即梦上传：两条路都失败 → REF_UPLOAD_FAILED 且错误里列出试过的路', async () => {
  const dir = await tmpDir('jm-noroute');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'face.png'), fakePng(64, 64));
  const cdp = await startFakeCdp({
    initialFileInputs: 0,
    uploadbtn: () => ({ ok: false, why: 'no upload button', total: 0 }),
    drop: () => ({ ok: false, why: 'no drop target' }),
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG, fileChooserWaitMs: 120 } } });
  try {
    const { jobId } = await g.submit({ prompt: '两条路都不行', channel: 'jimeng', count: 1, refs: ['lib/face.png'] });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'error');
    assert.equal(j.error.code, 'REF_UPLOAD_FAILED');
    assert.match(j.error.message, /试过/);
    assert.match(j.error.message, /已有 input ×0/);
    assert.match(j.error.message, /上传按钮 ×0/);
    assert.equal(cdp.state.uploads.length, 0);
    assert.ok(!j.error.message.includes(dir), '错误信息不能回显绝对路径');
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 39) 路 C：拖拽投放（这套页面的实测主路径）
await t('即梦上传路 C：没有 file input、点按钮也没事件 → 拖拽投放成功（via=drop）', async () => {
  const dir = await tmpDir('jm-routeC');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'face.png'), fakePng(64, 64));
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'pose.png'), fakePng(64, 64));
  const png = fakePng(1024, 1365);
  let scanN = 0;
  const cdp = await startFakeCdp({
    initialFileInputs: 0,        // DOM 里没有 input
    // 默认 drop 成功
    scan: () => { scanN += 1; return { total: 1, list: scanN === 1 ? [] : [`${HASH}|1024`] }; },
    fetchimg: () => ({ ok: true, b64: png.toString('base64'), bytes: png.length }),
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG } } });
  try {
    const { jobId } = await g.submit({ prompt: '拖拽投放', channel: 'jimeng', count: 1, refs: ['lib/face.png', 'lib/pose.png'] });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(cdp.state.dropped, 2, '两张图各投放一次');
    assert.equal(cdp.state.uploads.length, 0, '这条路不该用到 setFileInputFiles');
    assert.equal(j.refsUsed.length, 2);
    // 投放脚本里要带真实文件名与 PNG 字节
    const dropExpr = cdp.state.evals.find((e) => e.includes('genprobe:drop'));
    assert.ok(dropExpr && dropExpr.includes('face.png'));
    assert.match(dropExpr, /new File\(\[bytes\]/);
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 40) 页面内取字节被 CORS 挡 → 宿主直接下签名 URL
await t('即梦取图：页面内 fetch 被 CORS 挡 → 宿主下载签名 URL 兜底成功', async () => {
  const dir = await tmpDir('jm-cors');
  let scanN = 0;
  const cdp = await startFakeCdp({
    initialFileInputs: 1,
    scan: () => { scanN += 1; return { total: 1, list: scanN === 1 ? [] : [`${HASH}|1024`] }; },
    // 模拟真实情况：拿到 imageUrl，但页面内取字节失败（CDN 跨域）
    fetchimg: () => ({
      ok: true,
      imageUrl: `http://127.0.0.1:${cdp.port}/file.png`,
      b64: null,
      bytes: 0,
      why: 'in-page fetch failed: Failed to fetch',
    }),
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG } } });
  try {
    const { jobId } = await g.submit({ prompt: 'CORS 兜底', channel: 'jimeng', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(j.outputs.length, 1);
    assert.equal(j.outputs[0].width, 1086, '宽高要来自宿主下载到的真实字节');
    assert.equal(j.outputs[0].height, 1448);
    assert.ok(j.outputs[0].bytes > 1000);
    assert.match(j.outputs[0].remoteUrl, /\/file\.png$/, '要把签名 URL 记下来');
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 41) 页面内 + 宿主下载都失败 → IMAGE_FETCH_FAILED
await t('即梦取图：页面内与宿主下载都失败 → IMAGE_FETCH_FAILED', async () => {
  const dir = await tmpDir('jm-nofetch');
  let scanN = 0;
  const cdp = await startFakeCdp({
    initialFileInputs: 1,
    scan: () => { scanN += 1; return { total: 1, list: scanN === 1 ? [] : [`${HASH}|1024`] }; },
    fetchimg: () => ({ ok: true, imageUrl: 'http://127.0.0.1:1/nope.png', b64: null, bytes: 0, why: 'in-page fetch failed: Failed to fetch' }),
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG, hostDownloadMs: 1500 } } });
  try {
    const { jobId } = await g.submit({ prompt: '取图全失败', channel: 'jimeng', count: 1 });
    const j = await waitFor(() => done(g, jobId), { timeout: 15000 });
    assert.equal(j.status, 'error');
    assert.equal(j.error.code, 'IMAGE_FETCH_FAILED');
    assert.equal(j.outputs.length, 0);
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 42) 价格滞后：先 3/张，几轮后变 0/张 → 仍应放行
await t('闸门：价格标签滞后（3/张 → 0/张）时要等到 0/张 再放行', async () => {
  const dir = await tmpDir('gate-lag');
  let reads = 0;
  const png = fakePng(1024, 1365);
  let scanN = 0;
  const cdp = await startFakeCdp({
    initialFileInputs: 1,
    gate: () => {
      reads += 1;
      const price = reads <= 2 ? '3/张' : '0/张';
      return { switchOn: true, price, original: null, balance: '579', freeText: true, how: 'anchor+1', safe: price === '0/张' };
    },
    scan: () => { scanN += 1; return { total: 1, list: scanN === 1 ? [] : [`${HASH}|1024`] }; },
    fetchimg: () => ({ ok: true, b64: png.toString('base64'), bytes: png.length }),
  });
  const g = createGen({
    dataDir: dir,
    config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG, gateWaitMs: 2000, gatePollMs: 50 } },
  });
  try {
    const { jobId } = await g.submit({ prompt: '价格滞后', channel: 'jimeng', count: 1 });
    const j = await waitFor(() => done(g, jobId));
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.ok(reads >= 3, '应当读了好几次闸门');
    assert.equal(j.outputs.length, 1);
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 43) 参考图回显不能被当成新图
await t('即梦取图：参考图回显（同字节）要被跳过，继续等真·新图', async () => {
  const dir = await tmpDir('jm-echo');
  await fs.mkdir(path.join(dir, 'assets', 'lib'), { recursive: true });
  const refBytes = fakePng(64, 64, 128);
  await fs.writeFile(path.join(dir, 'assets', 'lib', 'face.png'), refBytes);
  const realOut = fakePng(1024, 1365, 256);
  let scanN = 0;
  let fetchN = 0;
  const cdp = await startFakeCdp({
    initialFileInputs: 1,
    scan: () => {
      scanN += 1;
      // 第一次：before（空）；之后每次多出一个新 hash，模拟「先出现参考图回显，再出现真图」
      if (scanN === 1) return { total: 0, list: [] };
      const list = [`${HASH}|1024`];
      if (scanN >= 3) list.push(`${'b'.repeat(32)}|1024`);
      return { total: list.length, list };
    },
    fetchimg: () => {
      fetchN += 1;
      // 第一次取到的是参考图（同字节）→ 应被判为回显
      const buf = fetchN === 1 ? refBytes : realOut;
      return { ok: true, imageUrl: '', b64: buf.toString('base64'), bytes: buf.length, why: null };
    },
  });
  const g = createGen({ dataDir: dir, config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG } } });
  try {
    const { jobId } = await g.submit({ prompt: '回显测试', channel: 'jimeng', count: 1, refs: ['lib/face.png'] });
    const j = await waitFor(() => done(g, jobId), { timeout: 15000 });
    assert.equal(j.status, 'done', JSON.stringify(j.error));
    assert.equal(j.outputs.length, 1);
    assert.equal(j.outputs[0].bytes, realOut.length, '落盘的必须是真·新图，不是参考图回显');
    assert.ok(fetchN >= 2, '应当取过至少两次字节');
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// 44) reloadOnStuck=false：卡死也不刷新，但日志必须说清楚
await t('即梦卡死且 reloadOnStuck=false：绝不刷新页面，日志明确写「未刷新」', async () => {
  const dir = await tmpDir('stuck-noreload');
  const logs = [];
  const cdp = await startFakeCdp({
    pageinfo: () => ({ url: DEFAULT_PAGE_URL, editors: 1, generating: 1, freeText: 1, switchEls: 1, loginHint: false, imgs: 5 }),
  });
  const g = createGen({
    dataDir: dir,
    config: { jimeng: { cdpUrl: cdp.url, ...FAST_JIMENG, readyTimeoutMs: 700, readyPollMs: 20, stuckReloadMs: 100 } },
    log: (m) => logs.push(String(m)),
  });
  try {
    const { jobId } = await g.submit({ prompt: '不刷新', channel: 'jimeng', count: 1 });
    const j = await waitFor(() => done(g, jobId), { timeout: 10000 });
    assert.equal(j.status, 'error');
    assert.equal(j.error.code, 'BUSY');
    assert.equal(cdp.state.reloads, 0, 'reloadOnStuck=false 时绝不能刷新页面');
    assert.ok(logs.some((m) => m.includes('未刷新')), '日志要明确写出未刷新，实际：' + logs.join(' | ').slice(0, 300));
    assert.ok(logs.some((m) => m.includes('reloadOnStuck=false')));
  } finally {
    await cdp.close(); await fs.rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 汇总

const failed = results.filter((r) => !r.ok);
console.log('');
console.log('─'.repeat(64));
console.log(`通过 ${results.length - failed.length}/${results.length}`);
if (failed.length) {
  for (const f of failed) console.log(`  ✗ ${f.name}`);
  process.exitCode = 1;
} else {
  console.log('全部通过 ✓');
}
process.exit(process.exitCode || 0);
