#!/usr/bin/env node
// tools/jimeng-probe.mjs — 即梦通道体检（只读）
//
//   node tools/jimeng-probe.mjs                     # 只读体检，绝不提交生成
//   node tools/jimeng-probe.mjs --json              # 原始 JSON
//   node tools/jimeng-probe.mjs --port 9333         # 指定 CDP 端口
//   node tools/jimeng-probe.mjs --dry-prompt "..."  # 只填词、不提交
//   node tools/jimeng-probe.mjs --timeout 5000      # 单步超时
//
// 安全：默认只做 /json/list + Runtime.evaluate 读 DOM。
// 不点开关、不点提交、不导航 —— --dry-prompt 也只填词不提交。

import * as jimeng from '../server/gen/jimeng.mjs';

const argv = process.argv.slice(2);
function argOf(name, dflt) {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(name + '='));
  return eq ? eq.slice(name.length + 1) : dflt;
}
const asJson = argv.includes('--json');
const dryPrompt = argOf('--dry-prompt', null);
const port = Number(argOf('--port', process.env.CDP_PORT || 9333)) || 9333;
const timeoutMs = Number(argOf('--timeout', 5000)) || 5000;
const genUrl = argOf('--url', jimeng.DEFAULTS.genUrl);

const config = { jimeng: { cdpPort: port, genUrl } };

const p = await jimeng.probe({ config, timeoutMs });

if (asJson) {
  console.log(JSON.stringify({ ...p, mode: dryPrompt ? 'dry-prompt' : 'readonly' }, null, 2));
} else {
  const tick = (v) => (v ? '✓' : '✗');
  const line = (k, v) => console.log(k.padEnd(14, ' ') + ': ' + v);
  console.log('=== 即梦通道体检（只读）===');
  line('CDP 端点', `${p.cdpUrl}  ${tick(p.reachable)} ${p.reachable ? '可达' : '不可达'}`);
  line('标签页', `${p.pages.length} 个 page`);
  p.pages.forEach((pg, i) => console.log(`  [${i}] ${pg.title || '(无标题)'}\n      ${pg.url || '(无 URL)'}`));
  line('选中页面', p.url || '(无即梦页面)');
  line('页面标题', p.title || '(无)');
  line('编辑器数量', p.editors);
  line('生成中任务', p.generating);
  line('未登录迹象', p.loginHint ? '是（页面出现登录入口）' : '否');
  line('开关元素数', `${p.switchEls} 个 [role=switch] / .lv-switch / [class*=switch]`);
  line('畅用文案', p.gate.freeText ? '有（页面上有「0积分畅用」）' : '无 → 免费额度不可用');
  line('闸门 switchOn', String(p.gate.switchOn));
  line('开关定位', `${p.gate.how || '—'}${p.gate.switchCls ? '  ' + p.gate.switchCls : ''}`);
  line('闸门 price', String(p.gate.price));
  line('闸门 original', String(p.gate.original));
  line('余额 balance', String(p.gate.balance));
  line('闸门 safe', `${p.gate.safe}${p.gate.safe ? '  ← 0 积分闸门已开' : '  ← 不放行'}`);
  line('页面图片数', p.imgs);
  line('判定', p.detail || '—');
  line('模式', '只读（不会提交生成）');
}

if (dryPrompt) {
  try {
    const r = await jimeng.dryFill({ text: dryPrompt, config, log: (m) => console.log('[fill] ' + m) });
    console.log(`\n[dry-prompt] 已填入 ${r.len} 字，**未提交**。`);
  } catch (e) {
    console.error(`\n[dry-prompt] 失败 ${e.code || ''}: ${e.message}`);
    process.exitCode = 2;
  }
}

if (!p.reachable) process.exitCode = 1;
else if (!p.url) process.exitCode = 1;
