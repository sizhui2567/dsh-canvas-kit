#!/usr/bin/env node
/**
 * dsh-canvas-kit 启动器 —— 一条命令把 Prompt Desk 跑起来。
 *
 *   node start.mjs                 # 默认 8787
 *   node start.mjs --port 9000     # 换端口
 *   node start.mjs --no-open       # 不自动开浏览器
 *   node start.mjs --canvas http://127.0.0.1:50104   # 顺手写入画布服务地址
 *   node start.mjs --demo          # 用 data.example 的示例数据跑（不碰真实 data/）
 *
 * 做的事：检查 Node → 准备 data/ → 起 apps/prompt-desk/app/server.js → 等它健康 → 开浏览器
 * → 顺便探一下画布服务（DSH）通不通。Ctrl+C 一起退出。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const flag = (name) => argv.includes('--' + name);
const value = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};

// --app 可以指到另一份 checkout（比如你自己的 prompt-workbench/app，带真实 data/）
const appArg = value('app', '');
const appDir = appArg ? path.resolve(appArg) : path.join(here, 'apps', 'prompt-desk', 'app');
const exampleDir = path.join(appDir, 'data.example');
const dataDir = path.join(appDir, 'data');
const configFile = path.join(dataDir, 'config.json');

const port = Number(value('port', process.env.PORT || 8787));
const open = !flag('no-open');
const demo = flag('demo');
const canvasArg = value('canvas', '');
const DEFAULT_CANVAS = 'http://127.0.0.1:50104';
const base = `http://127.0.0.1:${port}`;

const C = {
  dim: '\u001b[2m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  red: '\u001b[31m',
  bold: '\u001b[1m',
  off: '\u001b[0m',
};
const say = (s = '') => console.log(s);
const ok = (s) => say(`  ${C.green}✓${C.off} ${s}`);
const warn = (s) => say(`  ${C.yellow}!${C.off} ${s}`);
const bad = (s) => say(`  ${C.red}✗${C.off} ${s}`);
const die = (s, hint) => {
  bad(s);
  if (hint) say(`    ${C.dim}${hint}${C.off}`);
  process.exit(1);
};

// ---------- 小工具 ----------
function get(url, timeout = 1500) {
  return new Promise((resolve) => {
    let mod = http;
    try {
      if (new URL(url).protocol === 'https:') mod = https;
    } catch {
      return resolve({ ok: false, why: '地址不合法' });
    }
    const req = mod.get(url, { timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', (e) => resolve({ ok: false, why: e.code || e.message }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 本机正在监听的端口 */
function listeningPorts() {
  try {
    const args = process.platform === 'win32' ? ['-ano', '-p', 'TCP'] : ['-an', '-p', 'tcp'];
    const out = execFileSync('netstat', args, { encoding: 'utf8', timeout: 5000, windowsHide: true, maxBuffer: 8 << 20 });
    const ports = new Set();
    for (const line of out.split(/\r?\n/)) {
      if (!/LISTEN/i.test(line)) continue;
      const m = line.match(/:(\d{2,5})\s/) || line.match(/\.(\d{2,5})\s/);
      if (!m) continue;
      const p = Number(m[1]);
      if (p > 1024 && p < 65536) ports.add(p);
    }
    return [...ports];
  } catch {
    return [];
  }
}

/** 挨个探 /imgcanvas/api/health；画布服务由 DSH 提供，端口每次启动都可能变 */
async function detectCanvas(ownPort) {
  const ports = listeningPorts().filter((p) => p !== ownPort).slice(0, 80);
  const hits = await Promise.all(
    ports.map(async (p) => {
      const r = await get(`http://127.0.0.1:${p}/imgcanvas/api/health`, 700);
      return r.ok && /"ok"\s*:\s*true/.test(r.body || '') ? p : 0;
    }),
  );
  return hits.find(Boolean) || 0;
}

async function waitFor(url, ms = 20000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const r = await get(url, 1200);
    if (r.ok) return true;
    await sleep(300);
  }
  return false;
}

function openBrowser(url) {
  const cmd =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  } catch {
    warn('没能自动打开浏览器，手动开上面的地址就行');
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// ---------- 0. 环境检查 ----------
say();
say(`${C.bold}dsh-canvas-kit${C.off} ${C.dim}· 生图画布套件${C.off}`);
say(`${C.dim}────────────────────────────────────────────${C.off}`);

const major = Number(process.versions.node.split('.')[0]);
if (major < 18) die(`Node 版本太旧：${process.versions.node}`, '需要 Node 18 或更高（推荐 20+）');
ok(`Node ${process.versions.node}`);

if (!fs.existsSync(path.join(appDir, 'server.js'))) {
  die(`找不到工作台：${path.relative(here, appDir)}`, '请在 dsh-canvas-kit 目录里运行，或先跑 node tools/sync.mjs');
}

// ---------- 1. 准备数据 ----------
if (demo) {
  if (!fs.existsSync(exampleDir)) die('缺少 data.example，没法跑 --demo');
  if (fs.existsSync(dataDir)) {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
    const bak = path.join(appDir, `data.bak-${stamp}`);
    fs.renameSync(dataDir, bak);
    warn(`示例模式：原来的 data/ 已挪到 ${path.basename(bak)}（想换回来就改个名）`);
  }
  fs.cpSync(exampleDir, dataDir, { recursive: true });
  ok('示例模式：已用 data.example 建出 data/，界面里全是示例条目');
} else if (!fs.existsSync(path.join(dataDir, 'db.json'))) {
  if (!fs.existsSync(exampleDir)) die('缺少 data/db.json', '先运行 node import.mjs 生成，或从 data.example 复制一份');
  fs.cpSync(exampleDir, dataDir, { recursive: true });
  ok('首次运行：已从 data.example 生成 data/（关于示例数据的说明见 README）');
  warn('这份是示例数据，想换成自己的：删掉 data/ 后跑 node import.mjs');
} else {
  ok('数据就绪：data/db.json');
}

// 顺手写入画布服务地址
if (canvasArg) {
  const cfgNext = readJson(configFile, {});
  cfgNext.canvas = { ...(cfgNext.canvas || {}), baseUrl: canvasArg };
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(cfgNext, null, 2) + '\n');
  ok(`画布服务地址 → ${canvasArg}`);
}

const cfg = readJson(configFile, {});
const canvasBase = (cfg.canvas && cfg.canvas.baseUrl) || DEFAULT_CANVAS;

// ---------- 2. 端口占用？ ----------
const already = await get(`${base}/api/health`, 1200);
if (already.ok) {
  warn(`端口 ${port} 上已经跑着 Prompt Desk，直接用现成的`);
  say(`  ${C.dim}${base}${C.off}`);
  if (open) openBrowser(base + '/');
  say();
  process.exit(0);
}

// ---------- 3. 启动 ----------
say();
say(`  ${C.dim}启动工作台…${C.off}`);
const child = spawn(process.execPath, ['server.js', String(port)], { cwd: appDir, stdio: 'inherit' });
child.on('exit', (code, signal) => {
  if (signal) return;
  say();
  say(`${C.dim}工作台已退出（code ${code}）${C.off}`);
  process.exit(code ?? 0);
});

const shutdown = () => {
  say(`\n${C.dim}收到 Ctrl+C，正在关闭…${C.off}`);
  try {
    child.kill();
  } catch {}
  setTimeout(() => process.exit(0), 300);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const up = await waitFor(`${base}/api/health`);
say();
if (!up) {
  bad(`等了 20 秒，${base} 还是没起来`);
  say(`  ${C.dim}看上面 server.js 的输出；端口被占就换一个：node start.mjs --port 8790${C.off}`);
  try {
    child.kill();
  } catch {}
  process.exit(1);
}

// ---------- 4. 报告 ----------
ok(`工作台已就绪`);
say();
say(`  ${C.bold}打开这个${C.off}   ${C.green}${base}/${C.off}`);
say(`  ${C.dim}                    首页概览 / 收件箱 / 账号 / 提示词库 / 试验 / 体检 / 外接源 / 设置${C.off}`);
say(`  ${C.dim}                    画布页：${base}/canvas.html${C.off}`);

let canvasUrl = canvasBase;
let canvasHealth = await get(`${canvasUrl}/imgcanvas/api/health`, 1500);

// 配的地址连不上就自己在本机找一遍（DSH 的 web 端口每次启动会变）
if (!canvasHealth.ok && !flag('no-detect')) {
  const foundPort = await detectCanvas(port);
  if (foundPort) {
    canvasUrl = `http://127.0.0.1:${foundPort}`;
    canvasHealth = await get(`${canvasUrl}/imgcanvas/api/health`, 1500);
    if (canvasHealth.ok) {
      const cfgNow = readJson(configFile, {});
      cfgNow.canvas = { ...(cfgNow.canvas || {}), baseUrl: canvasUrl };
      fs.writeFileSync(configFile, JSON.stringify(cfgNow, null, 2) + '\n');
      ok(`自动找到画布服务 ${C.dim}${canvasUrl}${C.off}`);
      say(`  ${C.dim}已写进 config.json —— DSH 端口每次启动会变，这样画布页不用手改${C.off}`);
    }
  }
}

say();
if (canvasHealth.ok) {
  ok(`画布服务在线 ${C.dim}${canvasUrl}${C.off}`);
} else {
  warn(`画布服务没连上 ${C.dim}${canvasUrl}${C.off}`);
  say(`    ${C.dim}画布页会显示一张「连不上」的卡，其他页面都能正常用。${C.off}`);
  say(`    ${C.dim}画布由 DeepSeek Harness 的 dsh-imgcanvas 插件提供：先启动 DSH、装好插件，${C.off}`);
  say(`    ${C.dim}再跑一次本程序（会自动找端口），或指定：node start.mjs --canvas <地址>${C.off}`);
}

say();
say(`  ${C.dim}Ctrl+C 退出${C.off}`);
say();
