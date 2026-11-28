import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9333;
const BASE = 'http://127.0.0.1:56838';
const OUT = join(tmpdir(), 'imgcanvas-verify');
const CHROME_DATA = join(tmpdir(), 'imgcanvas-chrome-verify');

mkdirSync(OUT, { recursive: true });
rmSync(CHROME_DATA, { recursive: true, force: true });

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function waitReady() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      if (r.ok) return;
    } catch {}
    await sleep(250);
  }
  throw new Error('chrome not ready');
}

async function getPage(url) {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  return await res.json();
}

async function evalExpr(ws, expr) {
  return new Promise((resolve) => {
    const id = Math.floor(Math.random() * 1e9);
    const off = onWs(ws, (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.id === id) { off(); resolve(msg.result?.result?.value ?? msg.result); }
      } catch (e) {}
    });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
  });
}

async function screenshot(ws, path) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9);
    const off = onWs(ws, (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.id === id) {
          off();
          if (msg.result?.data) {
            writeFileSync(path, Buffer.from(msg.result.data, 'base64'));
            resolve(true);
          } else reject(new Error('no screenshot'));
        }
      } catch {}
    });
    ws.send(JSON.stringify({ id, method: 'Page.captureScreenshot', params: { format: 'png' } }));
  });
}

async function connectWs(wsUrl) {
  const ws = new WebSocket(wsUrl);
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', reject);
  });
}

function onWs(ws, handler) {
  const fn = (ev) => handler(ev);
  ws.addEventListener('message', fn);
  return () => ws.removeEventListener('message', fn);
}

async function send(ws, method, params = {}) {
  return new Promise((resolve) => {
    const id = Math.floor(Math.random() * 1e9);
    const off = onWs(ws, (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.id === id) { off(); resolve(msg.result); }
      } catch {}
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

const chrome = spawn(CHROME, [
  '--headless=new', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${CHROME_DATA}`,
  '--disable-gpu',
  '--window-size=1600,900',
], { stdio: 'ignore' });

let failed = false;
const results = {};

try {
  await waitReady();
  const page = await getPage(`${BASE}/imgcanvas/app/`);
  const ws = await connectWs(page.webSocketDebuggerUrl);
  await send(ws, 'Page.enable');
  await send(ws, 'Runtime.enable');
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(3000);

  // Force collapsed state before any library interaction
  await evalExpr(ws, `libSetFilterOpen('pose', false)`);
  await sleep(200);

  // probe available globals
  let r = await evalExpr(ws, `
    (() => {
      const keys = Object.keys(window).filter(k => /set|viewer|lib|open/i.test(k)).slice(0, 80);
      return { keys, hasOpenViewer: typeof openViewer, hasOpenLibrary: typeof openLibrary, bodyChildren: document.body.children.length, title: document.title };
    })()
  `);
  console.log('PROBE', JSON.stringify(r));

  // open viewer via real UI: click on a setcard
  r = await evalExpr(ws, `
    (async () => {
      const card = document.querySelector('.setcard');
      if (!card) return { err: 'no setcard' };
      const r0 = card.getBoundingClientRect();
      const cx = r0.x + r0.width/2, cy = r0.y + r0.height/2;
      card.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: cx, clientY: cy }));
      await new Promise(r=>setTimeout(r,50));
      card.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: cx, clientY: cy }));
      await new Promise(r=>setTimeout(r,500));
      return { clicked: true, viewerOpen: !!document.querySelector('.setv-modal'), viewerSetId: typeof viewerSetId !== 'undefined' ? viewerSetId : null };
    })()
  `);
  results.openViewer = r;
  await sleep(800);

  // fallback: if viewer not open, try direct function
  r = await evalExpr(ws, `
    (() => {
      if (document.querySelector('.setv-modal')) return { already: true };
      if (typeof openViewer === 'function') {
        const sets = Array.isArray(setsState?.sets) ? setsState.sets : [];
        const s = sets.find(x => (x.cards||[]).length > 0);
        if (s) { openViewer(s.id); return { direct: true, id: s.id }; }
      }
      return { err: 'cannot open viewer' };
    })()
  `);
  results.openViewer = { ...results.openViewer, ...r };
  await sleep(1200);
  results.openViewer = r;
  await sleep(1200);

  // 2) Grid measurements (1600px)
  r = await evalExpr(ws, `
    (() => {
      const cells = [...document.querySelectorAll('.setv-cell')];
      if (!cells.length) return { err: 'no cells' };
      const rects = cells.map(c => {
        const r = c.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) };
      });
      const first = rects[0], second = rects[1] || {};
      const sameSize = first.w === (second.w || first.w) && first.h === (second.h || first.h);
      const grid = document.querySelector('.setv-grid') || document.querySelector('#setvGrid');
      const gridRect = grid ? grid.getBoundingClientRect() : {};
      const panel = document.querySelector('.setv') || document.querySelector('#setViewerMask .setv');
      const panelRect = panel ? panel.getBoundingClientRect() : {};
      const cover = cells.find(c => c.classList.contains('is-cover'));
      const badge = cover ? cover.querySelector('.setv-badge-cover') : null;
      return {
        count: cells.length,
        firstW: first.w, firstH: first.h,
        secondW: second.w, secondH: second.h,
        sameSize,
        hasCoverBadge: !!badge,
        coverIsFirst: cover === cells[0],
        gridW: Math.round(gridRect.width || 0), gridH: Math.round(gridRect.height || 0),
        panelH: Math.round(panelRect.height || 0),
      };
    })()
  `);
  results.grid1600 = r;
  await screenshot(ws, join(OUT, 'setv-grid.png'));

  // 3) Hover test: elementsFromPoint on image center
  r = await evalExpr(ws, `
    (async () => {
      const cell = document.querySelector('.setv-cell');
      if (!cell) return { err: 'no cell' };
      const img = cell.querySelector('img');
      if (!img) return { err: 'no img' };
      const r = img.getBoundingClientRect();
      const cx = Math.round(r.x + r.width/2), cy = Math.round(r.y + r.height/2);
      // dispatch hover
      cell.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      await new Promise(r=>setTimeout(r,80));
      const els = document.elementsFromPoint(cx, cy);
      const top = els[0];
      const tools = cell.querySelector('.setv-tools');
      const toolsRect = tools ? tools.getBoundingClientRect() : null;
      return {
        topTag: top?.tagName,
        topClass: top?.className,
        isImg: top === img,
        toolsRect: toolsRect ? { x: Math.round(toolsRect.x), y: Math.round(toolsRect.y), w: Math.round(toolsRect.width), h: Math.round(toolsRect.height) } : null,
        imgRect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      };
    })()
  `);
  results.hoverTest = r;

  // 4) Cover badge click does not open lightbox
  r = await evalExpr(ws, `
    (async () => {
      const badge = document.querySelector('.setv-badge-cover');
      if (!badge) return { err: 'no cover badge' };
      const lb = document.getElementById('setvLightbox');
      const before = lb ? getComputedStyle(lb).display : 'none';
      badge.click();
      await new Promise(r=>setTimeout(r,150));
      const after = lb ? getComputedStyle(lb).display : 'none';
      return { before, after, opened: after !== 'none' && after !== '' };
    })()
  `);
  results.coverBadge = r;

  // 5) Library collapsed height
  r = await evalExpr(ws, `
    (async () => {
      document.querySelector('.setv-close')?.click();
      await new Promise(r=>setTimeout(r,300));
      document.getElementById('libBtn')?.click();
      await new Promise(r=>setTimeout(r,3000));
      libSetFilterOpen(false);
      await new Promise(r=>setTimeout(r,300));
      const modal = document.querySelector('.lib-modal');
      const grid = document.querySelector('.lib-grid');
      const btn = document.getElementById('libFilterBtn');
      const filters = document.getElementById('libFilters');
      return {
        modalVisible: !!modal && getComputedStyle(modal.closest('.modal-mask') || modal).display !== 'none',
        collapsedH: grid ? Math.round(grid.getBoundingClientRect().height) : 0,
        filtersDisplay: filters ? getComputedStyle(filters).display : 'none',
        filtersClass: filters?.className,
        hasBtn: !!btn, btnExpanded: btn?.getAttribute('aria-expanded'),
        isOpen: typeof libFilterIsOpen === 'function' ? libFilterIsOpen() : null,
      };
    })()
  `);
  results.libCollapsed = r;
  // Reset to collapsed for screenshot
  await evalExpr(ws, `libSetFilterOpen(false)`);
  await sleep(300);
  await screenshot(ws, join(OUT, 'lib-collapsed.png'));

  // 6) Library expanded height
  r = await evalExpr(ws, `
    (async () => {
      libSetFilterOpen(true);
      await new Promise(r=>setTimeout(r,300));
      const grid = document.querySelector('.lib-grid');
      const filters = document.getElementById('libFilters');
      return {
        expandedH: grid ? Math.round(grid.getBoundingClientRect().height) : 0,
        filtersDisplay: filters ? getComputedStyle(filters).display : 'none',
        filtersClass: filters?.className,
        pillCount: filters ? filters.querySelectorAll('.lib-chip').length : 0,
      };
    })()
  `);
  results.libExpanded = r;
  await screenshot(ws, join(OUT, 'lib-expanded.png'));

  // 7) Filter select updates summary + refresh
  r = await evalExpr(ws, `
    (async () => {
      const filters = document.getElementById('libFilters');
      if (!filters) return { err: 'no filters' };
      const pills = [...filters.querySelectorAll('.lib-chip')];
      if (pills.length < 2) return { err: 'not enough pills', count: pills.length };
      // click a non-"全部" pill (skip the first one which is usually 全部)
      const pill = pills.find(p => !p.textContent.includes('全部')) || pills[1];
      const label = pill.textContent;
      pill.click();
      await new Promise(r=>setTimeout(r,400));
      const sum = document.getElementById('libFilterSum');
      const freshPills = [...document.querySelectorAll('.lib-chip')];
      const fresh = freshPills.find(p => p.textContent === label);
      return { sum: sum?.textContent || '', selected: fresh?.classList.contains('on') || false, label };
    })()
  `);
  results.filterSummary = r;

  // close library
  await evalExpr(ws, `document.getElementById('libClose')?.click()`);
  await sleep(300);

  // 8) Embed 420px
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: 420, height: 800, deviceScaleFactor: 1, mobile: true });
  await evalExpr(ws, `document.body.classList.add('embed')`);
  await sleep(400);
  r = await evalExpr(ws, `
    (() => {
      const cells = [...document.querySelectorAll('.setv-cell')];
      if (cells.length < 2) return { err: 'less than 2 cells' };
      const r1 = cells[0].getBoundingClientRect(), r2 = cells[1].getBoundingClientRect();
      return { w1: Math.round(r1.width), w2: Math.round(r2.width), cols: Math.abs(r1.y - r2.y) < 2 ? 2 : 1 };
    })()
  `);
  results.embed420 = r;
  await screenshot(ws, join(OUT, 'setv-embed.png'));

  ws.close();
} catch (e) {
  failed = true;
  console.error('ERR', e);
} finally {
  chrome.kill();
  try { rmSync(CHROME_DATA, { recursive: true, force: true }); } catch {}
}

console.log(JSON.stringify(results, null, 2));
process.exit(failed ? 1 : 0);
