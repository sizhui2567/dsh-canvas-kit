// jimeng.mjs — 即梦网页端「0 积分」生图通道（CDP 驱动）
//
// 协议来源：<cdp-dir>\（cdp.mjs / gate.js / click_composer.js /
// click_toggle.js / click_submit.js / scroll_scan.js / keepalive.js / pageinfo.js /
// find_toggle.js / check_toggle.js / batch9.ps1）与 loop\RANDOM_LIB_LOG.md 的实测经验。
//
// 五条硬约束：
//   1. 取图字节必须在页面内完成（fetch → arrayBuffer → base64 回传）——
//      宿主进程不一定有外网，浏览器一定有。
//   2. 0 积分闸门 = switchOn === true && price === '0/张'（等价 gate.js 的 safe）。
//      「0积分畅用」开关只在**点过输入框之后**才出现，所以顺序必须是
//      点输入框 → 读/点开关 → 再读价格（RANDOM_LIB_LOG：刷新+点输入框恢复开关）。
//   3. 提交前**最后再读一次闸门**，不是 0/张 就绝不点提交（避免误扣积分）。
//   4. 只读探测（probe）绝不点开关、绝不提交、绝不导航、绝不刷新。
//   5. 「生成中」数量长时间不变才允许 Page.reload 一次（刷新会杀掉进行中的任务）。
//
// 页面内脚本都带 `/*genprobe:<kind>*/` 标记，测试里的假 CDP 端点靠它分发。
// 零第三方依赖：WebSocket 用 Node 22 全局 WebSocket，HTTP 用全局 fetch。

import path from 'node:path';
import { readFile } from 'node:fs/promises';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const noop = () => {};

/** 错误信息里只允许出现文件名，不许出现绝对路径。 */
function redactPath(msg, file) {
  const s = String(msg == null ? '' : msg);
  const f = String(file || '');
  if (!f) return s;
  return s.split(f).join(path.basename(f)).split(f.replace(/\\/g, '\\\\')).join(path.basename(f));
}

/** 造一个带 code / degradable 的错误；degradable=true 表示 auto 通道可以降级到 yunfei。 */
function fail(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  e.degradable = extra.degradable === true;
  if (extra.detail !== undefined) e.detail = extra.detail;
  return e;
}

export const CHANNEL = 'jimeng';

export const DEFAULTS = {
  cdpPort: 9333,
  genUrl: 'https://jimeng.jianying.com/ai-tool/generate?type=image&workspace=24514758677260',
  // 时序（毫秒）——batch9.ps1 的实测值；测试会把这些调小
  listTimeoutMs: 3000,
  evalTimeoutMs: 20000,
  readyTimeoutMs: 60000,
  readyPollMs: 3000,
  navigateWaitMs: 20000,
  fillWaitMs: 2700,
  submitWaitMs: 12000,
  pollMs: 8000,
  keepaliveMs: 30000,
  timeoutMs: 900000,
  gateSettleMs: 2000,
  // 价格标签会滞后（刚点完输入框还显示 3/张，过几秒才变 0/张）→ 轮询等它稳定
  gateWaitMs: 12000,
  gatePollMs: 1000,
  ratioSettleMs: 900,
  // 「生成中」数量连续这么久不变 → 视为卡死，Page.reload 一次
  stuckReloadMs: 90000,
  reloadWaitMs: 8000,
  // 行为开关
  navigate: true,
  applyRatio: true,
  toggleSwitch: true,
  // ⚠️ 默认**不刷新**：刷新会杀掉用户正在跑的任务（RANDOM_LIB_LOG 明确写过）。
  // 只有显式打开才会在「生成中数量长时间不变」时 Page.reload 一次。
  reloadOnStuck: false,
  // 比例按钮文案形如 "3:4\n1.5K"
  ratioButtonRe: '^\\d+:\\d+\\s*1\\.5K$',
  // 图片 hash 前缀（scroll_scan.js）
  hashPrefix: 'tos-cn-i-tb4s082cfz',
  // 参考图：单次上限 / 上传后等缩略图出现的总时长 / 轮询间隔
  maxRefs: 4,
  refUploadMs: 20000,
  refPollMs: 500,
  // 点「上传参考」后等 fileChooser 事件或 input 出现的时间
  fileChooserWaitMs: 3000,
  refChooserPollMs: 100,
  // 拖拽投放：每张图等缩略图出现的时长；单张 base64 上限（超过就不走 drop）
  refDropWaitMs: 8000,
  dropMaxB64Bytes: 16 * 1024 * 1024,
  // 宿主侧下载签名图 URL 的超时
  hostDownloadMs: 120000,
};

export function resolveConfig(config = {}) {
  const j = (config && config.jimeng) || {};
  const pick = (k, d) => (j[k] !== undefined && j[k] !== null ? j[k] : d);
  const cdpPort = Number(pick('cdpPort', config.cdpPort || DEFAULTS.cdpPort)) || DEFAULTS.cdpPort;
  return {
    cdpUrl: String(pick('cdpUrl', config.cdpUrl || `http://127.0.0.1:${cdpPort}`)).replace(/\/+$/, ''),
    genUrl: String(pick('genUrl', config.jimengGenUrl || DEFAULTS.genUrl)),
    listTimeoutMs: Number(pick('listTimeoutMs', DEFAULTS.listTimeoutMs)),
    evalTimeoutMs: Number(pick('evalTimeoutMs', DEFAULTS.evalTimeoutMs)),
    readyTimeoutMs: Number(pick('readyTimeoutMs', DEFAULTS.readyTimeoutMs)),
    readyPollMs: Number(pick('readyPollMs', DEFAULTS.readyPollMs)),
    navigateWaitMs: Number(pick('navigateWaitMs', DEFAULTS.navigateWaitMs)),
    fillWaitMs: Number(pick('fillWaitMs', DEFAULTS.fillWaitMs)),
    submitWaitMs: Number(pick('submitWaitMs', DEFAULTS.submitWaitMs)),
    pollMs: Number(pick('pollMs', DEFAULTS.pollMs)),
    keepaliveMs: Number(pick('keepaliveMs', DEFAULTS.keepaliveMs)),
    timeoutMs: Number(pick('timeoutMs', DEFAULTS.timeoutMs)),
    gateSettleMs: Number(pick('gateSettleMs', DEFAULTS.gateSettleMs)),
    gateWaitMs: Number(pick('gateWaitMs', DEFAULTS.gateWaitMs)),
    gatePollMs: Number(pick('gatePollMs', DEFAULTS.gatePollMs)),
    ratioSettleMs: Number(pick('ratioSettleMs', DEFAULTS.ratioSettleMs)),
    stuckReloadMs: Number(pick('stuckReloadMs', DEFAULTS.stuckReloadMs)),
    reloadWaitMs: Number(pick('reloadWaitMs', DEFAULTS.reloadWaitMs)),
    navigate: pick('navigate', DEFAULTS.navigate) !== false,
    applyRatio: pick('applyRatio', DEFAULTS.applyRatio) !== false,
    toggleSwitch: pick('toggleSwitch', DEFAULTS.toggleSwitch) !== false,
    reloadOnStuck: pick('reloadOnStuck', DEFAULTS.reloadOnStuck) !== false,
    ratioButtonRe: String(pick('ratioButtonRe', DEFAULTS.ratioButtonRe)),
    hashPrefix: String(pick('hashPrefix', DEFAULTS.hashPrefix)),
    maxRefs: Number(pick('maxRefs', DEFAULTS.maxRefs)) || DEFAULTS.maxRefs,
    refUploadMs: Number(pick('refUploadMs', DEFAULTS.refUploadMs)),
    refPollMs: Number(pick('refPollMs', DEFAULTS.refPollMs)),
    fileChooserWaitMs: Number(pick('fileChooserWaitMs', DEFAULTS.fileChooserWaitMs)),
    refChooserPollMs: Number(pick('refChooserPollMs', DEFAULTS.refChooserPollMs)),
    refDropWaitMs: Number(pick('refDropWaitMs', DEFAULTS.refDropWaitMs)),
    dropMaxB64Bytes: Number(pick('dropMaxB64Bytes', DEFAULTS.dropMaxB64Bytes)),
    hostDownloadMs: Number(pick('hostDownloadMs', DEFAULTS.hostDownloadMs)),
  };
}

// ---------------------------------------------------------------- 页面内脚本

const JS_PAGEINFO = `/*genprobe:pageinfo*/ (() => {
  const t = (document.body && document.body.innerText) || '';
  const eds = [...document.querySelectorAll('.tiptap.ProseMirror')].filter(e => e.getBoundingClientRect().width > 0);
  // 只认「record 卡片里带生成中」的，别被 "N/M 生成中" 那种计数文案或缩略图 loading 骨架骗了
  const recs = [...document.querySelectorAll('[data-generated-record-key]')];
  const busyRecs = recs.filter(e => /生成中/.test(e.innerText || '')).length;
  const counter = (t.match(/\\d+\\s*\\/\\s*\\d+\\s*生成中/g) || []).length;
  return JSON.stringify({
    url: location.href,
    editors: eds.length,
    generating: busyRecs,
    genCounter: counter,
    genText: (t.match(/[^\\n]{0,12}生成中[^\\n]{0,6}/g) || []).slice(0, 3),
    hasFree: (t.match(/0积分畅用/g) || []).length,
    freeText: (t.match(/畅用/g) || []).length,
    loginHint: /扫码登录|手机号登录|登录后即可|请先登录/.test(t),
    switchEls: [...document.querySelectorAll('[role=switch], .lv-switch, [class*=switch], [class*=Switch]')].filter(e => e.getAttribute('role') === 'switch' || /lv-switch/.test((e.className || '').toString()) || !e.querySelector('button')).length,
    imgs: document.querySelectorAll('img').length
  });
})()`;

// 开关判定 + 文案锚点查找；gate（只读）与 toggle（点一次）共用同一份逻辑。
// 锚点思路照 _cdp/check_toggle.js：全页找 innerText 含「畅用」的叶子节点，
// 再往上最多 4 层找 [role=switch] / [class*=switch]，读 aria-checked / data-state / class。
function jsGate(marker, doClick) {
  return `/*genprobe:${marker}*/ (() => {
  const SEL = '[role=switch], .lv-switch, [class*=switch], [class*=Switch]';
  const bodyText = (document.body && document.body.innerText) || '';
  const isOn = (el) => {
    const cls = (el.className || '').toString();
    const ac = el.getAttribute('aria-checked');
    const ds = el.getAttribute('data-state');
    if (ac === 'true') return true;
    if (ac === 'false') return false;
    if (ds === 'checked' || ds === 'on' || ds === 'active') return true;
    if (ds === 'unchecked' || ds === 'off') return false;
    if (/unchecked/i.test(cls)) return false;
    return /(^|[-_\\s])(checked|is-checked|on|active)([-_\\s]|$)/i.test(cls);
  };
  const findAnchor = () => {
    if (bodyText.indexOf('畅用') < 0) return null;
    for (const el of document.querySelectorAll('*')) {
      if (el.children.length) continue;
      const t = (el.innerText || '').trim();
      if (!t || t.length > 20) continue;
      if (t.indexOf('畅用') >= 0) return el;
    }
    return null;
  };
  const findSwitch = () => {
    const anchor = findAnchor();
    if (anchor) {
      let p = anchor;
      for (let k = 0; k < 5 && p; k++) {
        const hit = (p.matches && p.matches(SEL)) ? p : (p.querySelector ? p.querySelector(SEL) : null);
        if (hit) return { el: hit, how: 'anchor+' + k };
        p = p.parentElement;
      }
      return { el: null, how: 'anchor-no-switch' };
    }
    const vis = [...document.querySelectorAll(SEL)].filter(e => e.getBoundingClientRect().width > 0).filter(e => {
      // 排除「长得像 switch 但其实是容器」的假阳性（例如 switch-area 里的左右箭头按钮区）
      if (e.getAttribute('role') === 'switch') return true;
      if (/lv-switch/.test((e.className || '').toString())) return true;
      return !e.querySelector('button');
    });
    const on = vis.find(isOn);
    if (on) return { el: on, how: 'wide-on' };
    if (vis.length) return { el: vis[0], how: 'wide-first' };
    return { el: null, how: 'none' };
  };

  const res = { switchOn: null, price: null, original: null, balance: null, freeText: bodyText.indexOf('畅用') >= 0, how: '', switchCls: null, clicked: false, safe: false };
  const pc = document.querySelector('[class*=actual-credits]');
  if (pc) res.price = (pc.innerText || '').trim();
  const og = document.querySelector('[class*=origin-credits]');
  if (og) res.original = (og.innerText || '').trim();
  for (const b of document.querySelectorAll('[class*=credit-amount-text], [class*=balance]')) {
    const v = (b.innerText || '').trim();
    if (/^\\d+$/.test(v)) { res.balance = v; break; }
  }

  const found = findSwitch();
  res.how = found.how;
  if (found.el) {
    res.switchOn = isOn(found.el);
    res.switchCls = (found.el.className || '').toString().slice(0, 90);
    if (${doClick ? 'true' : 'false'} && res.switchOn !== true) {
      const r = found.el.getBoundingClientRect();
      const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
      const base = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window, button: 0 };
      try {
        const t = document.elementFromPoint(x, y) || found.el;
        t.dispatchEvent(new PointerEvent('pointerdown', base));
        t.dispatchEvent(new MouseEvent('mousedown', base));
        t.dispatchEvent(new PointerEvent('pointerup', base));
        t.dispatchEvent(new MouseEvent('mouseup', base));
        t.dispatchEvent(new MouseEvent('click', base));
        res.clicked = true;
        res.clickTag = t.tagName;
      } catch (e) { res.clickErr = String(e); }
    }
  }
  res.safe = (res.switchOn === true) && (res.price === '0/张');
  return JSON.stringify(res);
})()`;
}

// 点输入框：事件直接派发到 .tiptap.ProseMirror 本体（elementFromPoint 常打到 IMG，坐标不可靠），
// 焦点没落到编辑器时再用 elementFromPoint 兜一次。
const JS_COMPOSER = `/*genprobe:composer*/ (() => {
  const eds = [...document.querySelectorAll('.tiptap.ProseMirror')].filter(e => e.getBoundingClientRect().width > 0);
  if (!eds.length) return JSON.stringify({ ok: false, why: 'no composer' });
  const el = eds[0];
  const r = el.getBoundingClientRect();
  const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
  const base = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window, button: 0 };
  const fire = (node) => {
    node.dispatchEvent(new PointerEvent('pointerdown', base));
    node.dispatchEvent(new MouseEvent('mousedown', base));
    node.dispatchEvent(new PointerEvent('pointerup', base));
    node.dispatchEvent(new MouseEvent('mouseup', base));
    node.dispatchEvent(new MouseEvent('click', base));
  };
  let how = 'editor';
  try { fire(el); } catch (e) { how = 'editor-err:' + e; }
  try { el.focus(); } catch (e) {}
  try {
    const ae = document.activeElement;
    if (!ae || (ae !== el && !el.contains(ae))) {
      const t = document.elementFromPoint(x, y);
      if (t && t !== el && !el.contains(t)) {
        how = 'point:' + t.tagName;
        fire(t);
        el.focus();
      }
    }
  } catch (e) {}
  return JSON.stringify({ ok: true, x, y, how, active: ((document.activeElement && document.activeElement.className) || '').toString().slice(0, 40) });
})()`;

// 等价 _cdp/scroll_scan.js：滚动一遍收集图片 hash
const JS_SCAN = `/*genprobe:scan*/ (async () => {
  const sc = document.scrollingElement || document.documentElement;
  const h = sc.scrollHeight;
  for (let y = 0; y < h; y += 400) { sc.scrollTop = y; await new Promise(r => setTimeout(r, 120)); }
  sc.scrollTop = 0;
  await new Promise(r => setTimeout(r, 400));
  const out = [];
  for (const i of document.querySelectorAll('img')) {
    const s = i.currentSrc || i.src || '';
    const m = s.match(/__PREFIX__\\/([a-f0-9]{32})/);
    if (m) out.push(m[1] + '|' + i.naturalWidth);
  }
  return JSON.stringify({ total: out.length, list: [...new Set(out)] });
})()`;

// 等价 _cdp/keepalive.js：合成鼠标移动 + 轻微滚动 + 重新聚焦输入框
const JS_KEEPALIVE = `/*genprobe:keepalive*/ (() => {
  const fire = (type, x, y) => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window });
    const el = document.elementFromPoint(x, y) || document.body;
    el.dispatchEvent(ev);
  };
  const x = 600 + Math.round(Math.random() * 300);
  const y = 300 + Math.round(Math.random() * 200);
  fire('mousemove', x, y);
  fire('mouseover', x, y);
  const sc = document.scrollingElement || document.documentElement;
  const before = sc.scrollTop;
  sc.scrollTop = before + (Math.random() > 0.5 ? 60 : -60);
  setTimeout(() => { sc.scrollTop = before; }, 300);
  const eds = [...document.querySelectorAll('.tiptap.ProseMirror')].filter(e => e.getBoundingClientRect().width > 0);
  if (eds.length) { try { eds[0].focus(); } catch (e) {} }
  return JSON.stringify({ ok: true, x, y, scroll: before });
})()`;

// 等价 _cdp/click_submit.js
function jsSubmit() {
  return `/*genprobe:submit*/ (async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const btns = [...document.querySelectorAll('button[data-testid="dreamina.generator.submit"]')];
  const b = btns.filter(x => x.getBoundingClientRect().width > 0)[0];
  if (!b) return JSON.stringify({ ok: false, why: 'no submit' });
  const r = b.getBoundingClientRect();
  const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
  const busy = b.getAttribute('aria-busy');
  b.click();
  await sleep(2500);
  const box = document.querySelector('[class*=collapsed-submit-button-container]');
  const hints = (document.body.innerText || '').match(/生成中|失败|积分不足|排队|最多同时支持/g) || [];
  return JSON.stringify({ ok: true, at: { x, y }, busy, boxClsAfter: box ? box.className : 'none', bodyHint: hints });
})()`;
}

// 填词：ed.focus() + 全选 + execCommand('insertText')，然后等 fillWaitMs（batch9 里是 2700ms）
function jsFill(text, waitMs) {
  return `/*genprobe:fill*/ (async () => {
  const text = ${JSON.stringify(text)};
  const eds = [...document.querySelectorAll('.tiptap.ProseMirror')].filter(e => e.getBoundingClientRect().width > 0);
  const ed = eds[0];
  if (!ed) return JSON.stringify({ ok: false, why: 'no composer' });
  ed.focus();
  const sel = getSelection();
  sel.removeAllRanges();
  const r = document.createRange();
  r.selectNodeContents(ed);
  sel.addRange(r);
  document.execCommand('insertText', false, text);
  await new Promise(res => setTimeout(res, ${Number(waitMs) || 0}));
  return JSON.stringify({ ok: true, len: (ed.innerText || '').trim().length });
})()`;
}

// 比例：等价 _cdp/setratio34.js（打开比例菜单 → 点同名选项）
function jsRatio(ratio, btnReSrc) {
  return `/*genprobe:ratio*/ (async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const want = ${JSON.stringify(ratio)};
  const btnRe = new RegExp(${JSON.stringify(btnReSrc)});
  const findBtn = () => [...document.querySelectorAll('button')].find(b => btnRe.test((b.innerText || '').trim()));
  const btn = findBtn();
  if (!btn) return JSON.stringify({ ok: false, why: 'ratio button not found' });
  const cur = (btn.innerText || '').trim().replace(/\\s+/g, ' ');
  if (cur.indexOf(want) === 0) return JSON.stringify({ ok: true, now: cur, skipped: true });
  btn.click();
  await sleep(900);
  const labels = [...document.querySelectorAll('*')].filter(e => e.children.length === 0 && (e.innerText || '').trim() === want);
  const pos = labels.map(e => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width) }; }).filter(v => v.w > 0)[0];
  if (!pos) return JSON.stringify({ ok: false, why: 'no option ' + want });
  const el = document.elementFromPoint(pos.x, pos.y);
  if (el) el.click();
  await sleep(700);
  const btn2 = findBtn();
  return JSON.stringify({ ok: true, now: btn2 ? (btn2.innerText || '').trim().replace(/\\s+/g, ' ') : '?' });
})()`;
}

// 取原图：先在页面内走 get_image_by_uri 拿签名 URL，再尝试页面内取字节。
// ⚠️ 图片 CDN（p9-dreamina-sign.byteimg.com 之类）是**跨域**的，页面内 fetch(image_url) 会被 CORS
// 挡成 "Failed to fetch"。所以页面内取失败时，把 imageUrl 交回宿主，由宿主直接下载（签名 URL 公开可读，
// batch9.ps1 当年就是用 curl 下的）。两条都失败才算失败。
function jsFetchImage(hash, prefix) {
  const uri = `${prefix}/${hash}`;
  return `/*genprobe:fetchimg*/ (async () => {
  const uris = [${JSON.stringify(uri)}];
  const url = '/mweb/v1/get_image_by_uri?aid=513695&device_platform=web&region=CN&web_version=7.5.0&da_version=3.3.39&aigc_features=app_lip_sync';
  let r;
  try {
    r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uris }), credentials: 'include' });
  } catch (e) {
    return JSON.stringify({ ok: false, why: 'get_image_by_uri fetch 失败: ' + ((e && e.message) || e) });
  }
  if (!r.ok) return JSON.stringify({ ok: false, why: 'get_image_by_uri http ' + r.status });
  const j = await r.json();
  const e = Object.values(j.uri2image || {})[0] || null;
  if (!e || !e.image_url) return JSON.stringify({ ok: false, why: 'no image_url' });

  let b64 = null;
  let bytes = 0;
  let why = null;
  try {
    const ir = await fetch(e.image_url, { credentials: 'include' });
    if (!ir.ok) {
      why = 'image http ' + ir.status;
    } else {
      const buf = new Uint8Array(await ir.arrayBuffer());
      if (buf.length > 33554432) {
        why = 'image too large ' + buf.length;
      } else {
        let bin = '';
        const CH = 0x8000;
        for (let i = 0; i < buf.length; i += CH) bin += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
        b64 = btoa(bin);
        bytes = buf.length;
      }
    }
  } catch (err) {
    why = 'in-page fetch failed: ' + ((err && err.message) || err);
  }
  return JSON.stringify({ ok: true, imageUrl: e.image_url, b64, bytes, why });
})()`;
}

// 参考图缩略图计数。即梦的结构是：
//   [class*=references] > reference-group-* > reference-group-content-* > reference-item-*
//     ├─ reference-upload-*   ← 那个「+ 上传参考」按钮
//     └─ reference-*          ← 已上传的参考图（里面有 img，src 是 blob:）
// 所以数 [class*=references] 里的 img 最稳。
const JS_REFCOUNT = `/*genprobe:refcount*/ (() => {
  const strip = document.querySelector('[class*=references]');
  const imgs = strip ? strip.querySelectorAll('img').length : 0;
  const items = strip ? strip.querySelectorAll('[class*=reference-item]').length : 0;
  const uploads = strip ? strip.querySelectorAll('[class*=reference-upload]').length : 0;
  const fileInputs = document.querySelectorAll('input[type=file]').length;
  const refs = Math.max(0, items - uploads);
  return JSON.stringify({ imgs, refs, items, inputs: fileInputs, total: Math.max(imgs, refs) });
})()`;

// 拖拽投放一张参考图：把字节塞进页面造 File，再对「+ 上传参考」发 dragenter/dragover/drop。
// 这条路绕开 file input / 系统文件框，是这套页面实测唯一可靠的方式。
function jsDropFile(b64, name, mime) {
  return `/*genprobe:drop*/ (async () => {
  const b64 = ${JSON.stringify(b64)};
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
  const file = new File([bytes], ${JSON.stringify(name)}, { type: ${JSON.stringify(mime)} });
  const dt = new DataTransfer();
  dt.items.add(file);
  const el = document.querySelector('[aria-label="上传参考"]')
    || document.querySelector('[class*=reference-upload]')
    || document.querySelector('.tiptap.ProseMirror');
  if (!el) return JSON.stringify({ ok: false, why: 'no drop target' });
  const r = el.getBoundingClientRect();
  const base = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2) };
  for (const type of ['dragenter', 'dragover', 'drop']) {
    el.dispatchEvent(new DragEvent(type, base));
    await new Promise(res => setTimeout(res, 120));
  }
  return JSON.stringify({ ok: true, tag: el.tagName, bytes: bytes.length });
})()`;
}

function mimeOf(file) {
  const ext = String(file).toLowerCase().split('.').pop();
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/jpeg';
}

export const MARKERS = {
  pageinfo: 'genprobe:pageinfo',
  gate: 'genprobe:gate',
  toggle: 'genprobe:toggle',
  composer: 'genprobe:composer',
  scan: 'genprobe:scan',
  keepalive: 'genprobe:keepalive',
  submit: 'genprobe:submit',
  fill: 'genprobe:fill',
  ratio: 'genprobe:ratio',
  fetchimg: 'genprobe:fetchimg',
  refcount: 'genprobe:refcount',
  uploadbtn: 'genprobe:uploadbtn',
  fileinputs: 'genprobe:fileinputs',
  drop: 'genprobe:drop',
};

// ---------------------------------------------------------------- 工具

export function sanitizePrompt(text) {
  // batch9 里对提示词做了 `-replace '\*\*',''`：去掉 markdown 加粗星号
  return String(text == null ? '' : text).replace(/\*\*/g, '').replace(/\r\n/g, '\n').trim();
}

/** 从 PNG / JPEG / WebP 字节头读宽高（不需要第三方库）。 */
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
    if (kind === 'VP8L') {
      const b = buf.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1, mime: 'image/webp' };
    }
  }
  return { width: 0, height: 0, mime: 'application/octet-stream' };
}

async function fetchWithTimeout(url, { method = 'GET', timeoutMs = 3000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { method, signal: ac.signal });
  } catch (e) {
    throw fail('CDP_UNREACHABLE', `连不上 CDP 调试端口 ${url}（${(e && e.message) || e}）`, { degradable: true });
  } finally {
    clearTimeout(timer);
  }
}

/** 列出调试端口里的 page 目标。 */
export async function listTargets(cdpUrl, { timeoutMs = 3000 } = {}) {
  const r = await fetchWithTimeout(`${String(cdpUrl).replace(/\/+$/, '')}/json/list`, { timeoutMs });
  if (!r.ok) throw fail('CDP_UNREACHABLE', `CDP /json/list 返回 ${r.status}`, { degradable: true });
  let list;
  try { list = await r.json(); } catch { throw fail('CDP_UNREACHABLE', 'CDP /json/list 不是 JSON', { degradable: true }); }
  return (Array.isArray(list) ? list : []).filter((t) => t && t.type === 'page');
}

/** 挑即梦页面：优先 ai-tool/generate，其次任意 jimeng 页面。 */
export function pickPage(pages, genUrl = DEFAULTS.genUrl) {
  const usable = (pages || []).filter((p) => p && p.webSocketDebuggerUrl);
  return (
    usable.find((p) => /ai-tool\/generate/.test(p.url || '')) ||
    usable.find((p) => /jimeng\.jianying\.com/i.test(p.url || '')) ||
    (genUrl ? usable.find((p) => (p.url || '').startsWith(String(genUrl).slice(0, 40))) : null) ||
    null
  );
}

// ---------------------------------------------------------------- CDP 客户端

export class CDP {
  static async connect(wsUrl, { timeoutMs = 10000 } = {}) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        rej(fail('CDP_TIMEOUT', '连接调试 WebSocket 超时', { degradable: true }));
      }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); res(); }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        rej(fail('CDP_UNREACHABLE', '调试 WebSocket 连接失败', { degradable: true }));
      }, { once: true });
    });
    return new CDP(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this._id = 0;
    this._pending = new Map();
    this._listeners = new Map();   // method → Set<handler>
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.method) {
        const set = this._listeners.get(m.method);
        if (set) for (const h of [...set]) { try { h(m.params || {}); } catch { /* 监听器异常不影响主流程 */ } }
        return;
      }
      const p = this._pending.get(m.id);
      if (!p) return;
      this._pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.rej(fail('CDP_ERROR', JSON.stringify(m.error).slice(0, 300)));
      else p.res(m.result);
    });
    ws.addEventListener('close', () => {
      for (const [, p] of this._pending) {
        clearTimeout(p.timer);
        p.rej(fail('CDP_CLOSED', '调试连接已断开', { degradable: true }));
      }
      this._pending.clear();
    });
  }

  send(method, params = {}, { timeoutMs = 20000 } = {}) {
    const id = ++this._id;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        rej(fail('CDP_TIMEOUT', `${method} 超时（${timeoutMs}ms）`, { degradable: true }));
      }, timeoutMs);
      this._pending.set(id, { res, rej, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this._pending.delete(id);
        rej(fail('CDP_CLOSED', '调试连接已断开：' + ((e && e.message) || e), { degradable: true }));
      }
    });
  }

  async evaluate(expr, { timeoutMs = 20000 } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, { timeoutMs });
    if (r && r.exceptionDetails) {
      throw fail('CDP_EVAL', '页面脚本异常：' + String(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails)).slice(0, 300));
    }
    return r && r.result ? r.result.value : undefined;
  }

  async evaluateJSON(expr, opts) {
    const v = await this.evaluate(expr, opts);
    if (typeof v === 'string') {
      try { return JSON.parse(v); } catch { throw fail('CDP_EVAL', '页面返回不是 JSON：' + v.slice(0, 160)); }
    }
    return v;
  }

  /** 订阅 CDP 事件（如 Page.fileChooserOpened）。返回取消订阅函数。 */
  on(method, handler) {
    let set = this._listeners.get(method);
    if (!set) { set = new Set(); this._listeners.set(method, set); }
    set.add(handler);
    return () => { set.delete(handler); };
  }

  /** 取远端对象句柄（DOM.setFileInputFiles 需要 objectId）。 */
  async evaluateHandle(expr, { timeoutMs = 20000 } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: false,
      awaitPromise: false,
      userGesture: true,
    }, { timeoutMs });
    if (r && r.exceptionDetails) {
      throw fail('CDP_EVAL', '页面脚本异常：' + String(r.exceptionDetails.text || '').slice(0, 200));
    }
    return r && r.result;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

// ---------------------------------------------------------------- 页面流程

async function openPage(cfg, log) {
  let pages = await listTargets(cfg.cdpUrl, { timeoutMs: cfg.listTimeoutMs });
  let page = pickPage(pages, cfg.genUrl);
  if (!page) {
    // 没有即梦页面：开一个新标签页（PUT /json/new?<url>），不行再退回 Target.createTarget
    try {
      const r = await fetchWithTimeout(`${cfg.cdpUrl}/json/new?${cfg.genUrl}`, { method: 'PUT', timeoutMs: cfg.listTimeoutMs });
      if (r.ok) {
        const t = await r.json();
        if (t && t.webSocketDebuggerUrl) page = t;
      }
    } catch (e) { log('jimeng: 新开标签页失败 ' + e.message); }
    if (!page) {
      const any = (pages || []).find((p) => p.webSocketDebuggerUrl);
      if (!any) throw fail('NO_TARGET', '调试端口里没有可用的 page 目标', { degradable: true });
      const boot = await CDP.connect(any.webSocketDebuggerUrl, { timeoutMs: cfg.evalTimeoutMs });
      let targetId = null;
      try {
        const t = await boot.send('Target.createTarget', { url: cfg.genUrl }, { timeoutMs: cfg.evalTimeoutMs });
        targetId = t && t.targetId;
      } finally { boot.close(); }
      if (!targetId) throw fail('NO_TARGET', '无法新开即梦标签页', { degradable: true });
      await sleep(1500);
      pages = await listTargets(cfg.cdpUrl, { timeoutMs: cfg.listTimeoutMs });
      page = pages.find((p) => p.id === targetId) || pickPage(pages, cfg.genUrl);
      if (!page) throw fail('NO_TARGET', '新开的即梦标签页还没就绪', { degradable: true });
    }
  }
  const cdp = await CDP.connect(page.webSocketDebuggerUrl, { timeoutMs: cfg.evalTimeoutMs });
  return { cdp, page };
}

async function readPageInfo(cdp, cfg) {
  return (await cdp.evaluateJSON(JS_PAGEINFO, { timeoutMs: cfg.evalTimeoutMs })) || {};
}

async function readGate(cdp, cfg) {
  const g = await cdp.evaluateJSON(jsGate('gate', false), { timeoutMs: cfg.evalTimeoutMs });
  return g || { switchOn: null, price: null, balance: null, freeText: false, how: 'none', safe: false };
}

async function clickToggle(cdp, cfg) {
  return cdp.evaluateJSON(jsGate('toggle', true), { timeoutMs: cfg.evalTimeoutMs });
}

async function clickComposer(cdp, cfg) {
  try {
    return await cdp.evaluateJSON(JS_COMPOSER, { timeoutMs: cfg.evalTimeoutMs });
  } catch (e) {
    return { ok: false, why: e.message };
  }
}

/** 只等输入框出现（不等页面空闲）——闸门判定要在这之后立刻做。 */
async function waitEditors(cdp, cfg, log) {
  const deadline = Date.now() + cfg.readyTimeoutMs;
  let last = {};
  while (Date.now() < deadline) {
    last = await readPageInfo(cdp, cfg);
    if (last.editors > 0) return last;
    if (last.loginHint) throw fail('NOT_LOGGED_IN', '即梦未登录（页面上出现登录入口）', { degradable: true, detail: last });
    await sleep(cfg.readyPollMs);
  }
  if (last.loginHint) throw fail('NOT_LOGGED_IN', '即梦未登录（页面上出现登录入口）', { degradable: true });
  throw fail('BUSY', `即梦输入框一直没出现（editors=${last.editors}）`, { degradable: true, detail: last });
}

/**
 * 等页面空闲（生成中 = 0）。
 * 「生成中」数量连续 stuckReloadMs 不变 → 视为卡死，Page.reload 一次后继续等
 * （RANDOM_LIB_LOG：刷新能清空卡死队列，但会杀掉进行中的任务，所以只在「一直不动」时才刷）。
 */
async function waitIdle(cdp, cfg, log) {
  let deadline = Date.now() + cfg.readyTimeoutMs;
  let stuckCount = -1;
  let stuckSince = 0;
  let reloaded = false;
  let notedStuck = false;
  let last = {};
  while (Date.now() < deadline) {
    last = await readPageInfo(cdp, cfg);
    const gen = Number(last.generating) || 0;
    if (last.editors > 0 && !gen) return { reloaded, info: last };
    if (gen > 0) {
      if (gen !== stuckCount) {
        stuckCount = gen;
        stuckSince = Date.now();
      } else if (!reloaded && Date.now() - stuckSince > cfg.stuckReloadMs) {
        if (!cfg.reloadOnStuck) {
          // 不刷新是刻意的：刷新会杀掉用户正在跑的任务。但必须说出来，别静默。
          if (!notedStuck) {
            notedStuck = true;
            log(`jimeng: 检测到疑似卡死（生成中数量 ${gen} 已 ${Math.round((Date.now() - stuckSince) / 1000)}s 没变化）但未刷新（reloadOnStuck=false）——如需清空队列请手动刷新即梦页面`);
          }
        } else {
          reloaded = true;
          log(`jimeng: 生成中数量 ${gen} 已 ${Math.round((Date.now() - stuckSince) / 1000)}s 没变化，判定卡死 → Page.reload 一次`);
          try {
            await cdp.send('Page.reload', { ignoreCache: false }, { timeoutMs: cfg.evalTimeoutMs });
          } catch (e) { log('jimeng: 刷新失败 ' + e.message); }
          await sleep(cfg.reloadWaitMs);
          stuckCount = -1;
          stuckSince = 0;
          deadline = Date.now() + cfg.readyTimeoutMs;
          continue;
        }
      }
      // 忙：只有真要刷新时，才把截止时间延到「卡死判定 + 刷新 + 再等一轮」之后
      if (cfg.reloadOnStuck) {
        const need = stuckSince + cfg.stuckReloadMs + cfg.reloadWaitMs + cfg.readyTimeoutMs;
        if (need > deadline) deadline = need;
      }
    } else {
      stuckCount = -1;
      stuckSince = 0;
    }
    await sleep(cfg.readyPollMs);
  }
  throw fail('BUSY', `即梦页面一直不空闲（生成中=${last.generating}，编辑器=${last.editors}）`, { degradable: true, detail: last });
}

async function ensurePage(cdp, cfg, log) {
  const info = await readPageInfo(cdp, cfg);
  if (!/ai-tool\/generate/.test(info.url || '')) {
    if (!cfg.navigate) {
      throw fail('NAVIGATE_REQUIRED', `当前页面不是即梦生成页（${info.url || '?'}），且已禁止跳转`, { degradable: true });
    }
    log(`jimeng: 跳转到生成页 ${cfg.genUrl}`);
    await cdp.send('Page.navigate', { url: cfg.genUrl }, { timeoutMs: cfg.evalTimeoutMs });
    await sleep(cfg.navigateWaitMs);
  }
  return waitEditors(cdp, cfg, log);
}

/** 闸门判定：不是「开关开 + 0/张」就抛错，绝不放过。 */
function assertFreeGate(gate) {
  const safe = gate.switchOn === true && gate.price === '0/张';
  if (safe) return gate;
  const noToggle = !gate.freeText || gate.how === 'anchor-no-switch' || gate.how === 'none' || !gate.how;
  if (noToggle) {
    throw fail(
      'GATE_UNAVAILABLE',
      `免费额度不可用：页面上没有「0积分畅用」开关（price=${gate.price} balance=${gate.balance} freeText=${gate.freeText} how=${gate.how}）`,
      { degradable: true, detail: gate },
    );
  }
  const why = gate.switchOn !== true ? '开关点了但没打开' : `开关已开，但价格是 ${gate.price} 而不是 0/张`;
  throw fail('GATE_FAILED', `0 积分闸门未开：switchOn=${gate.switchOn} price=${gate.price} balance=${gate.balance}（${why}）`, {
    degradable: true,
    detail: gate,
  });
}

/**
 * 点输入框 → 开关才出现 → 点掉未选中的开关 → 再读价格。
 * 只有「开关开 + 0/张」才放行，其余一律抛 GATE_UNAVAILABLE / GATE_FAILED（都可在 auto 下降级）。
 */
async function ensureFreeGate(cdp, cfg, log) {
  const cmp = await clickComposer(cdp, cfg);
  log('jimeng: 点输入框 ' + JSON.stringify(cmp));
  if (cfg.gateSettleMs > 0) await sleep(cfg.gateSettleMs);

  let gate = await readGate(cdp, cfg);
  log(`jimeng: 闸门初读 switchOn=${gate.switchOn} price=${gate.price} freeText=${gate.freeText} how=${gate.how}`);
  if (gate.switchOn !== true && cfg.toggleSwitch && gate.freeText && gate.how !== 'none' && gate.how !== 'anchor-no-switch') {
    try {
      const t = await clickToggle(cdp, cfg);
      log('jimeng: 点开关 ' + JSON.stringify({ clicked: t && t.clicked, how: t && t.how, cls: t && t.switchCls }));
    } catch (e) { log('jimeng: 点开关失败 ' + e.message); }
    if (cfg.gateSettleMs > 0) await sleep(cfg.gateSettleMs);
    gate = await readGate(cdp, cfg);
    log(`jimeng: 闸门复读 switchOn=${gate.switchOn} price=${gate.price} how=${gate.how}`);
  }

  // 价格标签滞后：开关已经打开但还显示 3/张 时，多等几轮再判死
  const safe = (g) => g.switchOn === true && g.price === '0/张';
  if (!safe(gate) && gate.freeText) {
    const deadline = Date.now() + cfg.gateWaitMs;
    let last = gate.price;
    while (Date.now() < deadline) {
      await sleep(cfg.gatePollMs);
      const g2 = await readGate(cdp, cfg);
      if (g2.price !== last) log(`jimeng: 价格变化 ${last} → ${g2.price}`);
      last = g2.price;
      gate = g2;
      if (safe(gate)) break;
    }
    if (safe(gate)) log('jimeng: 价格稳定为 0/张');
  }
  return assertFreeGate(gate);
}

// ---------------------------------------------------------------- 参考图上传
// 照 _cdp/cdp.mjs 的 upload 命令：找 input[type=file] 最后一个 → DOM.setFileInputFiles。
// 直接喂本机绝对路径，不复制到 assets（不留脏数据）。上传顺序必须是「先参考图，再填词」。

async function refCount(cdp, cfg) {
  const r = (await cdp.evaluateJSON(JS_REFCOUNT, { timeoutMs: cfg.evalTimeoutMs })) || {};
  const imgs = Number(r.imgs) || 0;
  const refs = Number(r.refs) || 0;
  return { imgs, refs, inputs: Number(r.inputs) || 0, total: imgs + refs };
}

// 即梦的 file input 往往**不在 DOM 里**：点「上传参考」按钮之后才挂上，或者干脆走系统文件选择器。
// 所以两条路都铺：
//   路 A：DOM 里本来就有 input → 直接 DOM.setFileInputFiles(objectId)（不点按钮，避免弹系统框）
//         或点按钮后等 input 出现 → 同上
//   路 B：点按钮前先 Page.setInterceptFileChooserDialog，接 Page.fileChooserOpened →
//         DOM.setFileInputFiles(backendNodeId)。拦截开着的时候点击不会弹系统框，所以「先开拦截再点」是安全顺序。
// 多张图一次性塞进同一次 setFileInputFiles（files 支持数组）。

const JS_UPLOAD_BTN = `/*genprobe:uploadbtn*/ (() => {
  const sel = '[aria-label="上传参考"],[aria-label*=上传参考],[aria-label*=上传],[class*=reference-upload],[class*=upload-trigger]';
  const cands = [...document.querySelectorAll(sel)];
  const vis = cands.filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  const el = vis[0];
  if (!el) return JSON.stringify({ ok: false, why: 'no upload button', total: cands.length });
  const r = el.getBoundingClientRect();
  return JSON.stringify({ ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: el.getAttribute('aria-label') || '', cls: (el.className || '').toString().slice(0, 60) });
})()`;

const JS_FILE_INPUTS = `/*genprobe:fileinputs*/ (() => {
  const list = [...document.querySelectorAll('input[type=file]')].map(e => ({ accept: e.getAttribute('accept') || '', cls: (e.className || '').toString().slice(0, 40) }));
  return JSON.stringify({ count: list.length, list });
})()`;

const JS_FILE_INPUT_HANDLE = `(() => {
  const all = [...document.querySelectorAll('input[type=file]')];
  const img = all.filter(e => (e.getAttribute('accept') || '').indexOf('image') >= 0);
  return (img.length ? img[img.length - 1] : (all.length ? all[all.length - 1] : null));
})()`;

async function listFileInputs(cdp, cfg) {
  const r = await cdp.evaluateJSON(JS_FILE_INPUTS, { timeoutMs: cfg.evalTimeoutMs });
  return r && typeof r.count === 'number' ? r : { count: 0, list: [] };
}

async function pickFileInputHandle(cdp, cfg) {
  const h = await cdp.evaluateHandle(JS_FILE_INPUT_HANDLE, { timeoutMs: cfg.evalTimeoutMs });
  return h && h.objectId ? h.objectId : null;
}

/** 真实鼠标点击（先 hover 到附近再移到中心，避免「hover 才出现」的按钮点空）。 */
async function realClick(cdp, x, y, cfg) {
  const t = { timeoutMs: cfg.evalTimeoutMs };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.max(1, x - 24), y: Math.max(1, y - 16), buttons: 0 }, t);
  await sleep(80);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 }, t);
  await sleep(80);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, t);
  await sleep(60);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, t);
}

/** 等缩略图数量超过 prevTotal（超时返回最后一次读数）。 */
async function waitRefGrew(cdp, cfg, prevTotal, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let now = await refCount(cdp, cfg);
  while (Date.now() < deadline) {
    if (now.total > prevTotal) return now;
    await sleep(cfg.refPollMs);
    now = await refCount(cdp, cfg);
  }
  return now;
}

/**
 * 上传参考图。三条路依次尝试：A 已有 input → C 拖拽投放 → B 点按钮 + 拦截文件选择器。
 * 成功标准：参考图缩略图数量增加（超时 → REF_UPLOAD_FAILED）。
 * @param {string[]} files 已解析好的本机绝对路径
 * @returns {{uploaded:number, via:string, before:object, after:object, preexisting:number}}
 */
export async function uploadRefs(cdp, files, cfg, log = noop) {
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  const empty = { imgs: 0, refs: 0, total: 0 };
  if (!list.length) return { uploaded: 0, via: 'none', before: empty, after: empty };

  const names = list.map((f) => path.basename(f));
  const before = await refCount(cdp, cfg);
  const tried = [];
  let via = null;
  let lastErr = null;

  // ---- 路 A：DOM 里已经有 input，直接塞（不点按钮，避免弹系统文件框）
  const pre = await listFileInputs(cdp, cfg);
  tried.push(`已有 input ×${pre.count}`);
  if (pre.count > 0) {
    const objectId = await pickFileInputHandle(cdp, cfg);
    if (objectId) {
      try {
        await cdp.send('DOM.setFileInputFiles', { files: list, objectId }, { timeoutMs: cfg.evalTimeoutMs });
        via = 'existing-input';
      } catch (e) {
        lastErr = redactPath(e.message, list[0]);
        tried.push('已有 input 塞文件失败');
      }
    }
  }

  // ---- 路 C：拖拽投放（这套页面的实测主路径：没有 file input，点按钮也抓不到 chooser 节点）
  if (!via) {
    try {
      let cur = before;
      let dropped = 0;
      for (const file of list) {
        const name = path.basename(file);
        const buf = await readFile(file);
        const b64 = buf.toString('base64');
        if (b64.length > cfg.dropMaxB64Bytes) {
          throw fail('REF_UPLOAD_FAILED', `参考图 ${name} 太大（${Math.round(buf.length / 1048576)}MB），超过拖拽投放上限`, {
            degradable: true,
            detail: { name, bytes: buf.length },
          });
        }
        const r = await cdp.evaluateJSON(jsDropFile(b64, name, mimeOf(file)), { timeoutMs: cfg.evalTimeoutMs + 30000 });
        if (!r || !r.ok) {
          throw fail('REF_UPLOAD_FAILED', `参考图 ${name} 拖拽投放失败：${(r && r.why) || 'unknown'}`, {
            degradable: true,
            detail: { name },
          });
        }
        const grew = await waitRefGrew(cdp, cfg, cur.total, cfg.refDropWaitMs);
        if (grew.total <= cur.total) {
          throw fail('REF_UPLOAD_FAILED', `参考图 ${name} 拖进去后 ${Math.round(cfg.refDropWaitMs / 1000)} 秒内没看到缩略图`, {
            degradable: true,
            detail: { name, before: cur, after: grew },
          });
        }
        cur = grew;
        dropped += 1;
        log(`jimeng: 参考图 ${dropped}/${list.length} 已投放（${name}）total=${grew.total}`);
      }
      via = 'drop';
      tried.push(`拖拽投放 ×${dropped}`);
    } catch (e) {
      if (e && e.code === 'REF_UPLOAD_FAILED' && !tried.some((t) => t.startsWith('拖拽'))) {
        tried.push('拖拽投放 ×0');
      }
      lastErr = redactPath(e && e.message, list[0]);
      if (!tried.some((t) => t.startsWith('拖拽'))) tried.push('拖拽投放 ×0');
    }
  }

  // ---- 路 B：点「上传参考」按钮；拦截文件选择器，同时等 input 出现
  if (!via) {
    let chooser = null;
    let off = null;
    try {
      try { await cdp.send('Page.enable', {}, { timeoutMs: cfg.evalTimeoutMs }); } catch { /* 老版本可能不支持 */ }
      off = cdp.on('Page.fileChooserOpened', (p) => { if (!chooser) chooser = p || {}; });
      try {
        await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, { timeoutMs: cfg.evalTimeoutMs });
        tried.push('拦截文件选择器已开');
      } catch (e) {
        tried.push('拦截文件选择器失败：' + ((e && e.message) || e));
      }

      const btn = await cdp.evaluateJSON(JS_UPLOAD_BTN, { timeoutMs: cfg.evalTimeoutMs });
      if (!btn || !btn.ok) {
        tried.push('上传按钮 ×0');
      } else {
        log(`jimeng: 点「${btn.label || '上传参考'}」按钮 (${btn.x},${btn.y})`);
        await realClick(cdp, btn.x, btn.y, cfg);
        tried.push('点了上传按钮 ×1');
        // 真实鼠标事件在这套页面里点不动（实测），再补一次 DOM 级 click —— 拦截开着，不会弹系统框
        await sleep(300);
        try {
          await cdp.evaluate(`(() => { const el = document.querySelector('[aria-label="上传参考"]') || document.querySelector('[class*=reference-upload]'); if (el) el.click(); return 1; })()`, { timeoutMs: cfg.evalTimeoutMs });
          tried.push('补了 DOM click ×1');
        } catch { /* ignore */ }

        const deadline = Date.now() + cfg.fileChooserWaitMs;
        let grew = false;
        while (Date.now() < deadline) {
          await sleep(cfg.refChooserPollMs);
          if (chooser && Number.isInteger(chooser.backendNodeId)) break;
          const now = await listFileInputs(cdp, cfg);
          if (now.count > pre.count) { grew = true; break; }
        }

        if (chooser && Number.isInteger(chooser.backendNodeId)) {
          tried.push(`fileChooser 事件 ×1 (backendNodeId=${chooser.backendNodeId})`);
          try {
            await cdp.send('DOM.setFileInputFiles', { files: list, backendNodeId: chooser.backendNodeId }, { timeoutMs: cfg.evalTimeoutMs });
            via = 'file-chooser';
          } catch (e) {
            lastErr = redactPath(e.message, list[0]);
            tried.push('fileChooser 塞文件失败');
          }
        } else if (grew) {
          tried.push('点击后出现 input ×1');
          const objectId = await pickFileInputHandle(cdp, cfg);
          if (objectId) {
            try {
              await cdp.send('DOM.setFileInputFiles', { files: list, objectId }, { timeoutMs: cfg.evalTimeoutMs });
              via = 'click+input';
            } catch (e) {
              lastErr = redactPath(e.message, list[0]);
              tried.push('点击后 input 塞文件失败');
            }
          }
        } else {
          tried.push('fileChooser 事件 ×0；点击后 input ×0');
        }
      }
    } finally {
      if (off) off();
      try { await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }, { timeoutMs: 2000 }); } catch { /* ignore */ }
    }
  }

  if (!via) {
    throw fail(
      'REF_UPLOAD_FAILED',
      `找不到文件输入框，参考图 ${names.join('、')} 没能上传（试过：${tried.join('；')}${lastErr ? '；最后错误：' + lastErr : ''}）`,
      { degradable: true, detail: { names, tried, lastErr } },
    );
  }

  // ---- 等缩略图
  const deadline = Date.now() + cfg.refUploadMs;
  let now = before;
  while (Date.now() < deadline) {
    await sleep(cfg.refPollMs);
    now = await refCount(cdp, cfg);
    if (now.total > before.total) break;
  }
  if (now.total <= before.total) {
    throw fail(
      'REF_UPLOAD_FAILED',
      `参考图 ${names.join('、')} 塞进去了但 ${Math.round(cfg.refUploadMs / 1000)} 秒内没看到缩略图（via=${via}）`,
      { degradable: true, detail: { names, via, tried, before, after: now } },
    );
  }

  const grew = now.total - before.total;
  if (before.total > 0) log(`jimeng: 注意：输入框里原本已有 ${before.total} 张参考图，本次在其之上追加`);
  log(`jimeng: 参考图上传成功 via=${via} 缩略图 +${grew}（${names.join(', ')}）`);
  return { uploaded: list.length, via, before, after: now, preexisting: before.total };
}

async function scanHashes(cdp, cfg) {
  const r = await cdp.evaluateJSON(JS_SCAN.replace('__PREFIX__', cfg.hashPrefix), { timeoutMs: cfg.evalTimeoutMs });
  const list = (r && Array.isArray(r.list)) ? r.list : [];
  return list.map((row) => String(row).split('|')[0]).filter((h) => /^[a-f0-9]{32}$/i.test(h));
}

async function applyRatio(cdp, ratio, cfg) {
  return cdp.evaluateJSON(jsRatio(ratio, cfg.ratioButtonRe), { timeoutMs: cfg.evalTimeoutMs });
}

export async function fillPrompt(cdp, text, cfg, log = noop) {
  const clean = sanitizePrompt(text);
  if (!clean) throw fail('BAD_PROMPT', '提示词为空');
  try { await cdp.evaluateJSON(JS_COMPOSER, { timeoutMs: cfg.evalTimeoutMs }); } catch (e) { log('jimeng: 聚焦输入框失败 ' + e.message); }
  const r = await cdp.evaluateJSON(jsFill(clean, cfg.fillWaitMs), { timeoutMs: cfg.evalTimeoutMs + cfg.fillWaitMs });
  if (!r || !r.ok) throw fail('FILL_FAILED', '填入提示词失败：' + ((r && r.why) || 'unknown'), { degradable: true });
  if (!r.len) throw fail('FILL_FAILED', '填入后输入框仍为空', { degradable: true });
  return r;
}

async function submitOnce(cdp, cfg) {
  const r = await cdp.evaluateJSON(jsSubmit(), { timeoutMs: cfg.evalTimeoutMs + 3000 });
  if (!r || !r.ok) throw fail('SUBMIT_FAILED', '找不到提交按钮：' + ((r && r.why) || ''), { degradable: true });
  const hints = Array.isArray(r.bodyHint) ? r.bodyHint : [];
  if (hints.includes('积分不足')) throw fail('GATE_FAILED', '提交后页面提示「积分不足」', { degradable: true, detail: r });
  if (hints.includes('最多同时支持')) throw fail('BUSY', '页面提示「无限生成最多同时支持1个任务」——免费额度只允许 1 个并发', { degradable: true, detail: r });
  if (hints.includes('失败')) throw fail('SUBMIT_FAILED', '提交后页面提示「失败」', { degradable: true, detail: r });
  return r;
}

async function waitNewHash(cdp, before, cfg, log, onProgress, signal, isEcho) {
  const beforeSet = new Set(before);
  const startedAt = Date.now();
  const deadline = startedAt + cfg.timeoutMs;
  let lastKeep = Date.now();
  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw fail('CANCELLED', '任务已取消');
    await sleep(cfg.pollMs);
    if (signal && signal.aborted) throw fail('CANCELLED', '任务已取消');
    if (cfg.keepaliveMs > 0 && Date.now() - lastKeep >= cfg.keepaliveMs) {
      lastKeep = Date.now();
      try { await cdp.evaluateJSON(JS_KEEPALIVE, { timeoutMs: cfg.evalTimeoutMs }); } catch (e) { log('jimeng: keepalive 失败 ' + e.message); }
    }
    let list;
    try { list = await scanHashes(cdp, cfg); } catch (e) { log('jimeng: 扫描失败 ' + e.message); continue; }
    const fresh = list.filter((h) => !beforeSet.has(h));
    if (fresh.length) {
      // 带参考图时，即梦会把上传的参考图也转存成 TOS 图并渲染进 record —— 那不是新图，要剔掉
      for (const h of fresh) {
        if (!isEcho) return { hash: h, img: null };
        try {
          const img = await fetchImageBytes(cdp, h, cfg, log);
          if (isEcho(img.data)) {
            beforeSet.add(h);
            log(`jimeng: 跳过参考图回显 ${h.slice(0, 8)}（${img.bytes} 字节）`);
            continue;
          }
          return { hash: h, img };
        } catch (e) {
          log(`jimeng: 候选 ${h.slice(0, 8)} 取字节失败，继续等：${e.message}`);
          beforeSet.add(h);
        }
      }
    }
    if (onProgress) {
      const pct = 30 + Math.min(55, Math.round((55 * (Date.now() - startedAt)) / Math.max(1, cfg.timeoutMs)));
      onProgress(pct, '等待新图');
    }
  }
  throw fail('TIMEOUT', `等待新图超时（${Math.round(cfg.timeoutMs / 1000)} 秒）`, { degradable: true });
}

async function fetchImageBytes(cdp, hash, cfg, log = noop) {
  const r = await cdp.evaluateJSON(jsFetchImage(hash, cfg.hashPrefix), { timeoutMs: cfg.evalTimeoutMs * 3 });
  if (!r || !r.ok) throw fail('IMAGE_FETCH_FAILED', '页面内取图失败：' + ((r && r.why) || ''), { degradable: true });

  let buf = null;
  if (r.b64) {
    buf = Buffer.from(String(r.b64), 'base64');
  } else if (r.imageUrl) {
    // 页面内取字节失败（多半是 CDN 跨域 CORS）→ 宿主直接下载签名 URL
    log('jimeng: 页面内取字节失败（' + (r.why || '?') + '），改由宿主下载签名 URL');
    buf = await downloadFromHost(r.imageUrl, cfg, log);
  }
  if (!buf || !buf.length) throw fail('IMAGE_FETCH_FAILED', '取到空图片（' + ((r && r.why) || 'unknown') + '）', { degradable: true });
  const dim = imageSize(buf);
  return { data: buf, width: dim.width, height: dim.height, bytes: buf.length, hash, remoteUrl: r.imageUrl || '' };
}

/** 宿主侧下载（签名 URL 公开可读，不需要 cookie）。 */
async function downloadFromHost(url, cfg, log = noop) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), cfg.hostDownloadMs);
  try {
    const res = await fetch(url, { signal: ac.signal, redirect: 'follow' });
    if (!res.ok) throw fail('IMAGE_FETCH_FAILED', `宿主下载图片返回 HTTP ${res.status}`, { degradable: true, detail: { status: res.status } });
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (!buf.length) throw fail('IMAGE_FETCH_FAILED', '宿主下载到 0 字节', { degradable: true });
    log(`jimeng: 宿主下载成功 ${buf.length} 字节`);
    return buf;
  } catch (e) {
    if (e && e.code === 'IMAGE_FETCH_FAILED') throw e;
    throw fail('IMAGE_FETCH_FAILED', '宿主下载图片失败：' + ((e && e.message) || e), { degradable: true });
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- 对外：体检 / 填词 / 出图

/**
 * 只读体检：读 CDP 页面状态与闸门。绝不点开关、绝不提交、绝不导航、绝不刷新。
 * 永不抛错（出错时把原因写进 detail）。
 */
export async function probe({ config, log = noop, timeoutMs = 4000 } = {}) {
  const cfg = resolveConfig(config || {});
  const out = {
    cdpUrl: cfg.cdpUrl,
    reachable: false,
    pages: [],
    url: null,
    title: null,
    editors: 0,
    generating: 0,
    loginHint: false,
    switchEls: 0,
    freeText: false,
    imgs: 0,
    gate: { switchOn: null, price: null, original: null, balance: null, freeText: false, how: '', switchCls: null, safe: false },
    detail: '',
  };
  try {
    const pages = await listTargets(cfg.cdpUrl, { timeoutMs });
    out.reachable = true;
    out.pages = pages.map((p) => ({ title: p.title || '', url: p.url || '' }));
    const page = pickPage(pages, cfg.genUrl);
    if (!page) {
      out.detail = pages.length ? '调试端口里没有即梦页面' : '调试端口里没有 page 目标';
      return out;
    }
    out.url = page.url || null;
    out.title = page.title || null;
    const cdp = await CDP.connect(page.webSocketDebuggerUrl, { timeoutMs });
    try {
      const info = (await cdp.evaluateJSON(JS_PAGEINFO, { timeoutMs })) || {};
      out.editors = info.editors || 0;
      out.generating = info.generating || 0;
      out.loginHint = !!info.loginHint;
      out.switchEls = info.switchEls || 0;
      out.freeText = (info.freeText || 0) > 0;
      out.imgs = info.imgs || 0;
      if (info.url) out.url = info.url;
      const g = (await cdp.evaluateJSON(jsGate('gate', false), { timeoutMs })) || {};
      out.gate = {
        switchOn: g.switchOn === undefined ? null : g.switchOn,
        price: g.price === undefined ? null : g.price,
        original: g.original === undefined ? null : g.original,
        balance: g.balance === undefined ? null : g.balance,
        freeText: !!g.freeText,
        how: g.how || '',
        switchCls: g.switchCls || null,
        safe: !!(g.switchOn === true && g.price === '0/张'),
      };
      out.detail = out.gate.safe
        ? '0 积分闸门已开'
        : !out.gate.freeText
          ? `免费额度不可用：页面上没有「0积分畅用」文案（price=${out.gate.price} balance=${out.gate.balance}）`
          : `闸门未开（switchOn=${out.gate.switchOn} price=${out.gate.price} how=${out.gate.how}）`;
    } finally {
      cdp.close();
    }
  } catch (e) {
    out.detail = (e && e.code ? e.code + ': ' : '') + ((e && e.message) || String(e));
  }
  return out;
}

/** 只填词不提交（给 probe --dry-prompt 用）。注意：会覆盖用户输入框里的现有文字。 */
export async function dryFill({ text, config, log = noop } = {}) {
  const cfg = resolveConfig(config || {});
  const { cdp } = await openPage(cfg, log);
  try {
    await ensurePage(cdp, cfg, log);
    const r = await fillPrompt(cdp, text, cfg, log);
    return { ok: true, len: r.len, cfg };
  } finally {
    cdp.close();
  }
}

/**
 * 跑一张图（一张 = 一次提交）。返回 { data, width, height, bytes, hash, refsUploaded }。
 * count>1 由 index.mjs 串行调用，这里不做并发。
 * refs 必须是已解析好的本机绝对路径；顺序固定为「参考图 → 填词 → 提交」。
 */
export async function generate({ prompt, ratio, refs, config, log = noop, onProgress = noop, signal } = {}) {
  const cfg = resolveConfig(config || {});
  if (!sanitizePrompt(prompt)) throw fail('BAD_PROMPT', '提示词为空');
  const { cdp } = await openPage(cfg, log);
  try {
    const info = await ensurePage(cdp, cfg, log);
    log(`jimeng: 页面就绪 ${info.url}（编辑器 ${info.editors}，生成中 ${info.generating}）`);
    onProgress(8, '页面就绪');
    if (signal && signal.aborted) throw fail('CANCELLED', '任务已取消');

    // 闸门 → 等空闲 → 复核闸门；若中途 Page.reload 过，开关状态会丢，需要重新点输入框
    let gate = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      gate = await ensureFreeGate(cdp, cfg, log);
      onProgress(18, '闸门通过 ' + gate.price);
      const idle = await waitIdle(cdp, cfg, log);
      if (!idle.reloaded) break;
      log('jimeng: 刷新过页面，重新点输入框并复核闸门');
    }
    if (signal && signal.aborted) throw fail('CANCELLED', '任务已取消');

    if (cfg.applyRatio && ratio) {
      try {
        const rr = await applyRatio(cdp, String(ratio), cfg);
        log('jimeng: 比例 ' + JSON.stringify(rr));
      } catch (e) { log('jimeng: 设比例失败（继续）' + e.message); }
    }

    // 参考图必须在填词之前上传（顺序反了页面会清掉参考图）
    let refsUploaded = 0;
    if (Array.isArray(refs) && refs.length) {
      const up = await uploadRefs(cdp, refs, cfg, log);
      refsUploaded = up.uploaded;
      onProgress(24, `参考图 ${up.uploaded} 张已上传`);
    }

    const before = await scanHashes(cdp, cfg);
    log(`jimeng: 提交前已有 ${before.length} 张历史图`);

    const fill = await fillPrompt(cdp, prompt, cfg, log);
    log(`jimeng: 已填入 ${fill.len} 字`);
    onProgress(30, '已填词');

    // 提交前最后一道闸：再读一次，不是 0/张 绝不点提交
    const finalGate = await readGate(cdp, cfg);
    if (!(finalGate.switchOn === true && finalGate.price === '0/张')) {
      log(`jimeng: 提交前复核闸门不通过 switchOn=${finalGate.switchOn} price=${finalGate.price}`);
      assertFreeGate(finalGate);
    }

    const sub = await submitOnce(cdp, cfg);
    log('jimeng: 已点提交 ' + JSON.stringify(sub.bodyHint || []));
    if (cfg.submitWaitMs > 0) await sleep(cfg.submitWaitMs);

    // 参考图回显识别：带 refs 时，即梦会把上传的参考图转存成 TOS 图渲染进 record，别把它当新图
    let refBuffers = [];
    if (refsUploaded > 0 && Array.isArray(refs)) {
      for (const f of refs) {
        try { refBuffers.push(await readFile(f)); } catch { /* 读不到就算了 */ }
      }
    }
    const isEcho = refBuffers.length
      ? (buf) => refBuffers.some((b) => b.length === buf.length && b.equals(buf))
      : null;

    const hash = await waitNewHash(cdp, before, cfg, log, onProgress, signal, isEcho);
    onProgress(88, '新图 ' + hash.hash.slice(0, 8));

    const img = hash.img || await fetchImageBytes(cdp, hash.hash, cfg, log);
    onProgress(96, `取回 ${img.bytes} 字节`);
    return { ...img, refsUploaded };
  } finally {
    cdp.close();
  }
}

export default {
  CHANNEL,
  generate,
  probe,
  dryFill,
  fillPrompt,
  uploadRefs,
  resolveConfig,
  listTargets,
  pickPage,
  CDP,
  imageSize,
  sanitizePrompt,
  MARKERS,
  DEFAULTS,
};
