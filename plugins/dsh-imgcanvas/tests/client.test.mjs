/**
 * dsh-imgcanvas 客户端冒烟测试（不需要真浏览器 / 不需要服务端）
 *   1) 用 mock window 加载 client.js，捕获 __ModuleLoader__.load 的模块描述；
 *   2) 调 factory（mock require('react')），在 mock ctx 上跑 apply，断言 1 tab + 1 body + 1 locale；
 *   3) 纯函数单测：视口变换 / 命中测试 / 端口坐标 / 框选 / rev 合并 / 409 stale / 任务映射；
 *   4) 渲染冒烟：5 类节点 + 抽屉 + 顶部条 + 空态/加载/错误（不白屏）。
 * 运行：node dsh-imgcanvas/tests/client.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const file = path.resolve(import.meta.dirname, '../client.js');
const code = fs.readFileSync(file, 'utf8');
const lineCount = code.split('\n').length;

// ---- 只允许 require('react') ----
const requires = [...code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
assert.deepEqual([...new Set(requires)], ['react'], '客户端只允许 require("react")');
assert.ok(!/^\s*import\s/m.test(code), '不得使用 ESM import');

// ---- 假 React ----
let captured = null;
let hookIndex = 0;
let hookOverrides = null;

const fakeReact = {
  createElement(type, props) {
    const merged = {};
    if (props) for (const key of Object.keys(props)) merged[key] = props[key];
    const children = Array.prototype.slice.call(arguments, 2);
    if (children.length === 1) merged.children = children[0];
    else if (children.length > 1) merged.children = children;
    return { type, props: merged };
  },
  useState(initial) {
    const index = hookIndex;
    hookIndex += 1;
    if (hookOverrides && Object.prototype.hasOwnProperty.call(hookOverrides, index)) {
      return [hookOverrides[index], () => {}];
    }
    return [typeof initial === 'function' ? initial() : initial, () => {}];
  },
  useRef(value) { return { current: value }; },
  useEffect() {},
  useLayoutEffect() {},
  useMemo(factory) { return factory(); },
  useCallback(fn) { return fn; },
  Component: class { constructor(props) { this.props = props; } },
};
const fakeRequire = (id) => {
  if (id === 'react') return fakeReact;
  throw new Error('unexpected require: ' + id);
};

globalThis.window = { __ModuleLoader__: { load(module) { captured = module; } } };
new Function('window', code)(globalThis.window);

// ---- 模块装载契约 ----
assert.ok(captured, 'window.__ModuleLoader__.load 应被调用');
assert.equal(captured.id, '@local/dsh-imgcanvas');
assert.equal(typeof captured.factory, 'function');

const mod = captured.factory(fakeRequire);
assert.ok(mod && typeof mod.apply === 'function', 'factory 应返回 { inject, apply }');
assert.deepEqual(mod.inject, ['slots', 'locale', 'sidebarRightTabs']);

const calls = { effects: [], locale: [], tabs: [], slots: [], injected: [] };
const ctx = {
  effect(fn, label) {
    calls.effects.push(label);
    const result = fn();
    return typeof result === 'function' ? result : () => {};
  },
  locale: { register(ns, dict) { calls.locale.push({ ns, dict }); return () => {}; } },
  sidebarRightTabs: { register(definition) { calls.tabs.push(definition); return () => {}; } },
  slots: {
    inject(name, cb) {
      calls.injected.push(name);
      const result = cb();
      return typeof result === 'function' ? result : () => {};
    },
    register(options, component) { calls.slots.push({ options, component }); return () => {}; },
  },
};

mod.apply(ctx);

assert.equal(calls.effects.length, 3, 'apply 应注册 3 个 effect');
assert.deepEqual(calls.effects, ['imgcanvas:copy', 'imgcanvas:tab', 'imgcanvas:body']);
assert.equal(calls.locale.length, 1, '应注册 1 份 locale');
assert.equal(calls.locale[0].ns, 'imgcanvas');
assert.ok(calls.locale[0].dict.zh && calls.locale[0].dict.en, 'locale 应含 zh/en');
assert.equal(calls.locale[0].dict.zh.title, '生图画布');
assert.equal(calls.tabs.length, 1, '应注册 1 个右侧栏 tab');
assert.equal(calls.tabs[0].id, '@local/dsh-imgcanvas');
assert.equal(calls.tabs[0].kind, 'imgcanvas');
assert.equal(calls.tabs[0].priority, 'extension');
assert.equal(calls.tabs[0].guide.length, 1);
assert.equal(calls.tabs[0].guide[0].id, 'canvas');
assert.equal(calls.tabs[0].guide[0].order, 41);
assert.equal(typeof calls.tabs[0].title, 'function');
assert.equal(calls.tabs[0].title(), '生图画布');
assert.deepEqual(calls.injected, ['sidebar.right.pane.tab']);
assert.equal(calls.slots.length, 1, '应注册 1 个 body 槽位');
assert.equal(calls.slots[0].options.name, 'sidebar.right.pane.tab');
assert.equal(calls.slots[0].options.key, '@local/dsh-imgcanvas');
assert.equal(calls.slots[0].options.locale, 'imgcanvas');
assert.equal(typeof calls.slots[0].component, 'function', '槽位组件应为函数');

const T = mod.__test;
assert.ok(T, '__test 应导出');

// ---- 文案完整性：代码里写死的 t('key') 必须在 zh / en 里都有 ----
const zhDict = calls.locale[0].dict.zh;
const enDict = calls.locale[0].dict.en;
const usedKeys = new Set();
for (const m of code.matchAll(/\bt\('([a-zA-Z][\w]*)'(?:,|\))/g)) usedKeys.add(m[1]);
const missingZh = [...usedKeys].filter((k) => !(k in zhDict));
const missingEn = [...usedKeys].filter((k) => !(k in enDict));
assert.deepEqual(missingZh, [], 'zh 缺文案 key：' + missingZh.join(', '));
assert.deepEqual(missingEn, [], 'en 缺文案 key：' + missingEn.join(', '));
assert.ok(usedKeys.size > 40, '至少解析出 40 个文案 key，实得 ' + usedKeys.size);
// 槽位标签（角色卡摘要 / 详情弹层）逐个校验
for (const pair of T.CARD_SLOTS.concat(T.CARD_SUMMARY)) {
  assert.ok(pair[1] in zhDict, '槽位标签缺 zh：' + pair[1]);
  assert.ok(pair[1] in enDict, '槽位标签缺 en：' + pair[1]);
}

// ---- 视口变换 ----
assert.deepEqual(T.screenToWorld(300, 250, { x: 100, y: 50, k: 2 }), { x: 100, y: 100 });
assert.deepEqual(T.worldToScreen(100, 100, { x: 100, y: 50, k: 2 }), { x: 300, y: 250 });
assert.deepEqual(T.screenToWorld(10, 20, undefined), { x: 10, y: 20 });
const rt = T.screenToWorld(T.worldToScreen(37, 91, { x: 12, y: -8, k: 1.7 }).x,
  T.worldToScreen(37, 91, { x: 12, y: -8, k: 1.7 }).y, { x: 12, y: -8, k: 1.7 });
assert.ok(Math.abs(rt.x - 37) < 1e-9 && Math.abs(rt.y - 91) < 1e-9, '世界↔屏幕应可逆');

// ---- 缩放：光标锚定 + 0.15–3 夹取 ----
assert.deepEqual(T.zoomAt({ x: 0, y: 0, k: 1 }, 100, 50, 2), { x: -100, y: -50, k: 2 });
assert.equal(T.zoomAt({ x: 0, y: 0, k: 1 }, 100, 50, 99).k, 3, '缩放上限 3');
assert.equal(T.zoomAt({ x: 0, y: 0, k: 1 }, 0, 0, 0.001).k, 0.15, '缩放下限 0.15');
const zoomed = T.zoomAt({ x: 30, y: 40, k: 1 }, 200, 120, 1.8);
const anchorBefore = T.screenToWorld(200, 120, { x: 30, y: 40, k: 1 });
const anchorAfter = T.screenToWorld(200, 120, zoomed);
assert.ok(Math.abs(anchorBefore.x - anchorAfter.x) < 1e-9, '缩放时光标下的世界点不动');

// ---- 端口坐标（CONTRACT §2.2） ----
assert.deepEqual(T.PORTS.prompt, { in: ['any'], out: ['text'] });
assert.deepEqual(T.PORTS.card, { in: ['any'], out: ['text', 'image'] });
assert.deepEqual(T.PORTS.gen, { in: ['text', 'image'], out: ['image'] });
assert.deepEqual(T.PORTS.note, { in: [], out: [] });
// 单端口：边中点
assert.deepEqual(T.portPosition({ type: 'prompt', x: 10, y: 20, w: 300, h: 180 }, 'in', 'any'), { x: 10, y: 110 });
assert.deepEqual(T.portPosition({ type: 'prompt', x: 10, y: 20, w: 300, h: 180 }, 'out', 'text'), { x: 310, y: 110 });
// gen 两个入端口：垂直三分点
const genIn1 = T.portPosition({ type: 'gen', x: 0, y: 0, w: 300, h: 300 }, 'in', 'text');
const genIn2 = T.portPosition({ type: 'gen', x: 0, y: 0, w: 300, h: 300 }, 'in', 'image');
assert.deepEqual(genIn1, { x: 0, y: 100 });
assert.deepEqual(genIn2, { x: 0, y: 200 });
// card 两个出端口
assert.equal(T.portPosition({ type: 'card', x: 0, y: 0, w: 300, h: 300 }, 'out', 'text').y, 100);
assert.equal(T.portPosition({ type: 'card', x: 0, y: 0, w: 300, h: 300 }, 'out', 'image').y, 200);
assert.equal(T.portPosition({ type: 'card', x: 0, y: 0, w: 300, h: 300 }, 'out', 'text').x, 300);
// note 无端口
assert.equal(T.portList('note').in.length + T.portList('note').out.length, 0);

const nodes5 = [
  { id: 'a', type: 'prompt', x: 0, y: 0, w: 300, h: 180 },
  { id: 'b', type: 'card', x: 400, y: 0, w: 300, h: 210 },
  { id: 'c', type: 'gen', x: 800, y: 0, w: 330, h: 320 },
  { id: 'd', type: 'image', x: 0, y: 400, w: 260, h: 230 },
  { id: 'e', type: 'note', x: 400, y: 400, w: 240, h: 150 },
];
const ports = T.collectPorts(nodes5);
assert.equal(ports.length, 2 + 3 + 3 + 2 + 0, '端口总数应为 10');

// ---- 命中测试 ----
const sample = [
  { node: 'a', port: 'text', dir: 'out', x: 0, y: 0 },
  { node: 'b', port: 'any', dir: 'in', x: 100, y: 0 },
];
assert.deepEqual(T.hitPort(sample, 3, 4, 10), sample[0], '半径内应命中');
assert.equal(T.hitPort(sample, 50, 50, 10), null, '半径外应落空');
assert.equal(T.hitPort(sample, 9, 0, 10).node, 'a', '应取最近端口');
assert.equal(T.hitPort([], 0, 0, 10), null);

// ---- 框选 ----
assert.deepEqual(T.nodesInRect(nodes5, { x1: -10, y1: -10, x2: 320, y2: 200 }), ['a']);
assert.deepEqual(T.nodesInRect(nodes5, { x1: -10, y1: -10, x2: 1000, y2: 700 }).sort(), ['a', 'b', 'c', 'd', 'e']);
assert.deepEqual(T.nodesInRect(nodes5, { x1: 2000, y1: 2000, x2: 2100, y2: 2100 }), []);
// 反向拖拽（从右下到左上）也应命中
assert.deepEqual(T.nodesInRect(nodes5, { x1: 320, y1: 200, x2: -10, y2: -10 }), ['a']);

// ---- 贝塞尔 ----
assert.equal(T.bezierPath(0, 0, 100, 50), 'M 0 0 C 50 0, 50 50, 100 50');
assert.ok(T.bezierPath(10, 20, 210, 90).startsWith('M 10 20 C '));

// ---- op 应用（乐观更新 / 服务端词表一致） ----
let canvas = T.emptyCanvas();
canvas = T.applyOpsLocal(canvas, [
  { op: 'node.add', node: { id: 'n1', type: 'prompt', x: 0, y: 0, text: '' } },
  { op: 'node.add', node: { id: 'n2', type: 'gen', x: 400, y: 0 } },
  { op: 'node.add', node: { id: 'bad', type: 'nope' } },
]);
assert.equal(canvas.nodes.length, 2, '非法 type 应被忽略');
canvas = T.applyOpsLocal(canvas, [
  { op: 'node.update', id: 'n1', patch: { text: 'cyberpunk girl' } },
  { op: 'edge.add', edge: { id: 'e1', from: { node: 'n1', port: 'text' }, to: { node: 'n2', port: 'text' } } },
]);
assert.equal(canvas.nodes[0].text, 'cyberpunk girl');
assert.equal(canvas.edges.length, 1);
canvas = T.applyOpsLocal(canvas, [
  { op: 'edge.add', edge: { id: 'e1-dup', from: { node: 'n1', port: 'text' }, to: { node: 'n2', port: 'text' } } },
  { op: 'edge.add', edge: { id: 'e-bad', from: { node: 'ghost', port: 'text' }, to: { node: 'n2', port: 'text' } } },
]);
assert.equal(canvas.edges.length, 1, '重复连线幂等 + 幽灵节点拒绝');
canvas = T.applyOpsLocal(canvas, [{ op: 'node.move', id: 'n2', x: 520, y: 80 }]);
assert.equal(canvas.nodes[1].x, 520);
canvas = T.applyOpsLocal(canvas, [{ op: 'group.add', group: { id: 'g1', title: '组 1', nodeIds: ['n1', 'n2'] } }]);
assert.equal(canvas.groups.length, 1);
canvas = T.applyOpsLocal(canvas, [{ op: 'node.remove', id: 'n1' }]);
assert.equal(canvas.nodes.length, 1, '删除节点');
assert.equal(canvas.edges.length, 0, '删除节点应级联删除连线');
assert.deepEqual(canvas.groups[0].nodeIds, ['n2'], '删除节点应从 group 移除');
canvas = T.applyOpsLocal(canvas, [{ op: 'view.set', view: { x: 10, y: 20, k: 2 } }]);
assert.deepEqual(canvas.view, { x: 10, y: 20, k: 2 });
canvas = T.applyOpsLocal(canvas, [{ op: 'view.set', view: { x: 0, y: 0, k: 99 } }]);
assert.equal(canvas.view.k, 3, 'view.set 也要夹取缩放');
const before = T.emptyCanvas();
const after = T.applyOpsLocal(before, [{ op: 'node.add', node: { id: 'x', type: 'prompt' } }]);
assert.equal(before.nodes.length, 0, 'applyOpsLocal 不应修改入参');
assert.equal(after.nodes.length, 1);

// ---- normalizeCanvas / fitView / newNode ----
const normalized = T.normalizeCanvas({
  view: { x: 1, y: 2, k: 100 },
  nodes: [{ id: 'n1', type: 'prompt' }, { id: '', type: 'image' }, { id: 'n3', type: 'weird' }],
  edges: [{ id: 'e1', from: { node: 'n1', port: 'text' }, to: { node: 'n1', port: 'any' } }, { id: '' }],
});
assert.equal(normalized.view.k, 3);
assert.equal(normalized.nodes.length, 2, '无 id 节点被丢弃');
assert.equal(normalized.nodes[0].w, 360, '缺省尺寸补齐（prompt 360×220）');
assert.equal(normalized.nodes[0].h, 220);
assert.equal(normalized.nodes[1].type, 'prompt', '未知类型回落 prompt');
assert.equal(normalized.edges.length, 1);

const fitted = T.fitView([
  { id: 'a', type: 'prompt', x: 0, y: 0, w: 300, h: 180 },
  { id: 'b', type: 'image', x: 500, y: 300, w: 260, h: 230 },
], 800, 600, 40);
assert.ok(fitted.k > 0.15 && fitted.k <= 3);
const centerX = ((0 + 500 + 260) / 2) * fitted.k + fitted.x;
assert.ok(Math.abs(centerX - 400) < 1, '适配视图应水平居中');
assert.deepEqual(T.fitView([], 400, 300, 40), { x: 200, y: 150, k: 1 }, '空画布居中');

for (const type of T.TYPE_ORDER) {
  const node = T.newNode(type, 12.6, -4.4, 'X');
  assert.equal(node.type, type);
  assert.equal(typeof node.id, 'string');
  assert.equal(node.x, 13);
  assert.equal(node.y, -4);
  assert.equal(node.title, 'X');
}
const genNode = T.newNode('gen', 0, 0);
assert.deepEqual(genNode.params, { channel: 'auto', ratio: '3:4', model: '', count: 1, refs: [] });
assert.equal(T.newNode('card', 0, 0).cardId, '');
assert.equal(T.newNode('image', 0, 0).image, null);

// ---- 生成节点：提示词 / 参考图 ----
const gen = { id: 'g', type: 'gen', text: '' };
const promptNode = { id: 'p', type: 'prompt', text: '  a girl  ' };
const imgNode = { id: 'i', type: 'image', image: { url: '/imgcanvas/api/assets/file?path=a.png' } };
const edges = [
  { id: 'e1', from: { node: 'p', port: 'text' }, to: { node: 'g', port: 'text' } },
  { id: 'e2', from: { node: 'i', port: 'image' }, to: { node: 'g', port: 'image' } },
];
assert.equal(T.resolveGenPrompt(gen, [gen, promptNode, imgNode], edges), 'a girl', '取上游 text');
assert.equal(T.resolveGenPrompt({ id: 'g', text: 'own' }, [promptNode], edges), 'own', '自身 text 优先');
assert.equal(T.resolveGenPrompt(gen, [gen], []), '', '无上游则为空');
assert.deepEqual(T.resolveGenRefs(gen, [gen, imgNode], edges), ['/imgcanvas/api/assets/file?path=a.png']);
assert.deepEqual(T.resolveGenRefs({ id: 'g', params: { refs: ['r1'] } }, [], []), ['r1']);

// ---- 卡片摘要截断（角色卡可读性） ----
const longText = '冷白皮、鹅蛋脸、单眼皮、眼尾微挑、鼻梁挺直、唇形偏薄、下颌线清晰、锁骨明显';
const clipped = T.clip(longText, 24);
assert.equal(clipped.length, 25, '24 字 + 省略号');
assert.ok(clipped.endsWith('…'));
assert.equal(T.clip('短句', 24), '短句', '短文本不截断');
assert.equal(T.clip(['A', 'B'], 24), 'A、B', '数组用顿号连接');
assert.equal(T.clip(null, 24), '');
assert.equal(T.clip('  多个   空格  ', 24), '多个 空格', '空白折叠');

const digest = T.cardDigest({
  id: 'c1', name: '兔耳扑克牌少女', tags: ['COS', '9:16'],
  face: longText, outfit: '黑白女仆装、蕾丝袖口、兔耳发箍',
  styleAnchors: ['CCD 直闪', 'Y2K 拼贴'],
  promptText: '一二三四五',
});
assert.equal(digest.name, '兔耳扑克牌少女');
assert.deepEqual(digest.tags, ['COS', '9:16']);
assert.equal(digest.lines.length, 3, '长相 / 服装 / 锚点 三行');
assert.deepEqual(digest.lines.map((l) => l.labelKey), ['slotFace', 'slotOutfit', 'slotAnchors']);
assert.equal(digest.lines[0].value.length, 25, '每行 24 字截断');
assert.equal(digest.lines[2].value, 'CCD 直闪、Y2K 拼贴', 'styleAnchors 数组拼成一行');
assert.equal(digest.promptChars, 5, '记录原文长度');
const emptyDigest = T.cardDigest({ id: 'c2', name: '空卡' });
assert.deepEqual(emptyDigest.lines, [], '没有槽位就没有摘要行');

// ---- 库分页拼 query ----
assert.equal(T.libsQuery({ kind: 'pose' }), '/libs/pose?limit=24&offset=0', '默认 limit 24 / offset 0');
assert.equal(T.libsQuery({ kind: 'costume', offset: 48, limit: 24 }), '/libs/costume?limit=24&offset=48', 'offset 累加');
assert.equal(T.libsQuery({ kind: 'face', q: '冷白 皮', group: '站姿' }),
  '/libs/face?limit=24&offset=0&q=%E5%86%B7%E7%99%BD%20%E7%9A%AE&group=%E7%AB%99%E5%A7%BF', '搜索与分组要编码');
assert.ok(T.libsQuery({ kind: 'bogus' }).startsWith('/libs/pose?'), '未知 kind 回落 pose');
assert.equal(T.libsQuery({ kind: 'depth', offset: -5 }).indexOf('offset=0') > 0, true, 'offset 负数归零');

const page1 = T.libPage(null, {
  total: 1439,
  groups: [{ name: '站姿', count: 150 }, '趴卧'],
  items: [{ id: 'a' }, { id: 'b' }],
}, 'pose', 0);
assert.equal(page1.total, 1439);
assert.equal(page1.items.length, 2);
assert.deepEqual(page1.groups.map((g) => g.name), ['站姿', '趴卧'], 'groups 元素 {name,count} 或字符串都容忍');
assert.equal(page1.groups[0].count, 150);
const page2 = T.libPage(page1, { total: 1439, groups: [], items: [{ id: 'b' }, { id: 'c' }] }, 'pose', 2);
assert.deepEqual(page2.items.map((i) => i.id), ['a', 'b', 'c'], '加载更多按 id 去重累加');
assert.equal(page2.groups.length, 2, '追加页不带 groups 时保留旧的');
const switched = T.libPage(page2, { total: 1407, items: [{ id: 'z' }] }, 'costume', 0);
assert.deepEqual(switched.items.map((i) => i.id), ['z'], '换库要重置列表');

// ---- 参考图去重与上限 ----
assert.deepEqual(T.mergeRefs(['a', 'b'], 'c'), ['a', 'b', 'c']);
assert.deepEqual(T.mergeRefs(['a', 'b'], 'a'), ['a', 'b'], '重复不再加');
assert.deepEqual(T.mergeRefs(['a'], ['b', 'a', 'c']), ['a', 'b', 'c']);
const many = T.mergeRefs([], ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
assert.equal(many.length, 8, '最多 8 个');
assert.deepEqual(T.mergeRefs(['a'], 'b', 2), ['a', 'b']);
assert.deepEqual(T.mergeRefs([], 'x', 1), ['x']);
assert.deepEqual(T.mergeRefs(['a'], null), ['a'], 'null 忽略');

// ---- 拖拽命中：世界坐标落在哪个生成节点上 ----
const dragNodes = [
  { id: 'g1', type: 'gen', x: 100, y: 100, w: 380, h: 360 },
  { id: 'p1', type: 'prompt', x: 600, y: 0, w: 360, h: 220 },
  { id: 'g2', type: 'gen', x: 600, y: 400, w: 380, h: 360 },
];
assert.equal(T.hitGenNodeAt({ x: 200, y: 200 }, dragNodes), 'g1', '落在生成节点里应命中');
assert.equal(T.hitGenNodeAt({ x: 100, y: 100 }, dragNodes), 'g1', '左上角边界算命中');
assert.equal(T.hitGenNodeAt({ x: 479, y: 459 }, dragNodes), 'g1', '右下角边界算命中');
assert.equal(T.hitGenNodeAt({ x: 481, y: 461 }, dragNodes), null, '越界不命中');
assert.equal(T.hitGenNodeAt({ x: 700, y: 100 }, dragNodes), null, '落在 prompt 节点上不算（只收生成节点）');
assert.equal(T.hitGenNodeAt({ x: 0, y: 0 }, dragNodes), null, '空白处落空');
assert.equal(T.hitGenNodeAt({ x: 700, y: 500 }, dragNodes), 'g2', '第二个生成节点');
assert.equal(T.hitGenNodeAt({ x: 200, y: 200 }, [
  { id: 'lower', type: 'gen', x: 100, y: 100, w: 380, h: 360 },
  { id: 'upper', type: 'gen', x: 150, y: 150, w: 380, h: 360 },
]), 'upper', '重叠时命中上层（后绘制）');
assert.equal(T.hitGenNodeAt(null, dragNodes), null, '无坐标返回 null');
assert.equal(T.hitGenNodeAt({ x: 200, y: 200 }, null), null, '无节点返回 null');
assert.equal(T.REF_MIME, 'application/x-imgc-ref', '自定义拖拽 MIME 稳定');

// ---- 任务映射（/job → node.update） ----
const done = T.jobPatch({
  status: 'done', progress: 100, channel: 'jimeng',
  outputs: [{ url: '/a.png', width: 1024, height: 1365 }],
}, 'j_1', {});
assert.equal(done.job.status, 'done');
assert.equal(done.job.jobId, 'j_1');
assert.deepEqual(done.image, { url: '/a.png', width: 1024, height: 1365 }, 'done 应把 outputs[0] 写回 image');
const doneNoOut = T.jobPatch({ status: 'done', outputs: [] }, 'j_1', {});
assert.equal(doneNoOut.image, undefined, '无产物时不写 image');
const running = T.jobPatch({ status: 'running', progress: 42 }, 'j_2', {});
assert.equal(running.job.status, 'running');
assert.equal(running.job.progress, 42);
assert.equal(T.jobPatch({ status: 'queued' }, 'j_3', {}).job.status, 'queued');
const failed = T.jobPatch({ status: 'error', error: 'gate failed' }, 'j_4', {});
assert.equal(failed.job.status, 'error');
assert.equal(failed.job.error, 'gate failed');
// 服务端（server/gen/index.mjs）的 error 是 {code, message} 对象
const failedObj = T.jobPatch({ status: 'error', error: { code: 'GATE', message: '0 积分闸门未通过' } }, 'j_4', {});
assert.equal(failedObj.job.error, '0 积分闸门未通过', '对象型 error 应取 message');
const lost = T.jobPatch({ status: 'unknown' }, 'j_5', { lost: '任务已丢失，请重新生成' });
assert.equal(lost.job.error, '任务已丢失，请重新生成');

// ---- rev 合并 / 409 stale 映射 ----
assert.equal(T.shouldReload({ rev: 5 }, 4), true, 'rev 不同 → 重载');
assert.equal(T.shouldReload({ rev: 5 }, 5), false, 'rev 相同 → 不动');
assert.equal(T.shouldReload({}, 5), false, '缺 rev → 不动');
assert.equal(T.shouldReload(null, 5), false);

const stale = T.classifySaveError(Object.assign(new Error('stale'), { status: 409, data: { stale: true, rev: 7 } }));
assert.equal(stale.kind, 'stale', '409 应归为 stale');
assert.equal(stale.rev, 7);
const staleFlag = T.classifySaveError(Object.assign(new Error('x'), { status: 500, data: { stale: true } }));
assert.equal(staleFlag.kind, 'stale', 'data.stale 也应识别');
const plain = T.classifySaveError(Object.assign(new Error('boom'), { status: 500 }));
assert.equal(plain.kind, 'error');
assert.equal(plain.message, 'boom');

// ---- api 封装：同源前缀 / 方法 / 错误映射 ----
const seen = [];
const fakeFetch = async (url, init) => {
  seen.push({ url, init });
  if (url.includes('/bad')) return { ok: false, status: 409, text: async () => JSON.stringify({ stale: true, rev: 7 }) };
  if (url.includes('/crash')) throw new Error('network down');
  return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
};
const api = T.createApi(fakeFetch, '/imgcanvas/api');
await api.get('/projects/p1');
assert.equal(seen[0].url, '/imgcanvas/api/projects/p1', '必须同源 /imgcanvas/api 前缀');
assert.equal(seen[0].init.method, 'GET');
await api.post('/projects', { name: '画布' });
assert.equal(seen[1].init.method, 'POST');
assert.equal(seen[1].init.body, JSON.stringify({ name: '画布' }));
await assert.rejects(() => api.get('/bad'), (err) => {
  assert.equal(err.status, 409);
  assert.equal(err.data.stale, true);
  assert.equal(T.classifySaveError(err).kind, 'stale', 'api 抛出的 409 应能映射为 stale');
  return true;
});
await assert.rejects(() => api.get('/crash'), (err) => {
  assert.equal(err.status, 0);
  assert.ok(err.message.length > 0);
  return true;
});

console.log('client.js lines:', lineCount);
console.log('module id:', captured.id);
console.log('effects:', calls.effects.join(', '));
console.log('locale:', calls.locale.length, '| tabs:', calls.tabs.length, '| bodies:', calls.slots.length);
console.log('__test keys:', Object.keys(T).length);
console.log('PURE FUNCTION CHECKS PASSED');

// ============================================================
// 渲染冒烟：手写最小 hooks 模拟器，直接调用组件函数
// ============================================================
function callComponent(component, props, overrides) {
  hookIndex = 0;
  hookOverrides = overrides || null;
  const output = component(props);
  hookOverrides = null;
  return output;
}
function expand(element) {
  if (Array.isArray(element)) return element.map(expand);
  if (element === null || element === undefined) return element;
  if (typeof element !== 'object') return element;
  const type = element.type;
  const props = element.props || {};
  if (typeof type === 'string') return { type, props: Object.assign({}, props, { children: expand(props.children) }) };
  if (typeof type === 'function') return expand(callComponent(type, props, null));
  return element;
}
function tokens(node, out) {
  const acc = out || [];
  if (!node) return acc;
  if (Array.isArray(node)) { for (const item of node) tokens(item, acc); return acc; }
  if (typeof node !== 'object') return acc;
  const props = node.props || {};
  if (typeof props.className === 'string') for (const token of props.className.split(/\s+/)) if (token) acc.push(token);
  tokens(props.children, acc);
  return acc;
}
const t = (key) => key;

const sampleCanvas = {
  version: 1,
  view: { x: 20, y: 30, k: 1.2 },
  nodes: [
    { id: 'n1', type: 'prompt', title: '提示词', x: 0, y: 0, w: 360, h: 220, text: 'cyberpunk girl' },
    { id: 'n2', type: 'card', title: '兔耳少女', x: 400, y: 0, w: 380, h: 260, cardId: 'c1', text: '拼好的提示词', ui: { tags: ['COS', '9:16'], card: { name: '兔耳少女', tags: ['COS', '9:16'], lines: [{ key: 'face', labelKey: 'slotFace', value: '冷白皮、鹅蛋脸' }, { key: 'outfit', labelKey: 'slotOutfit', value: '黑白女仆装' }, { key: 'styleAnchors', labelKey: 'slotAnchors', value: 'CCD 直闪' }], promptChars: 6 } } },
    { id: 'n3', type: 'gen', title: '生成', x: 820, y: 0, w: 380, h: 360, text: 'prompt', params: { channel: 'jimeng', ratio: '3:4', count: 2, refs: [] }, job: { jobId: 'j1', status: 'running', progress: 42 }, image: { url: '/imgcanvas/api/assets/file?path=out.png' } },
    { id: 'n4', type: 'image', title: '图片', x: 0, y: 300, w: 360, h: 300, image: { url: '/imgcanvas/api/assets/file?path=a.png' } },
    { id: 'n5', type: 'note', title: '便签', x: 400, y: 300, w: 300, h: 160, text: '记一笔' },
  ],
  edges: [
    { id: 'e1', from: { node: 'n1', port: 'text' }, to: { node: 'n3', port: 'text' } },
    { id: 'e2', from: { node: 'n2', port: 'image' }, to: { node: 'n3', port: 'image' } },
  ],
  groups: [],
};

// Panel 的 useState 顺序：size, status, error, projects, project, canvas, selection,
// editing, menu, drawer, assets, cards, libs, skills, health, save, link, creating, reloadKey, notice, cardDetail
const ready = {
  0: { width: 900, height: 600 },
  1: 'ready',
  2: '',
  3: [{ id: 'p1', name: '画布', rev: 3, updatedAt: 1 }],
  4: { id: 'p1', name: '画布', rev: 3, canvas: sampleCanvas },
  5: sampleCanvas,
  6: ['n3'],
  7: null,
  8: { sx: 40, sy: 50, wx: 10, wy: 20 },
  9: 'assets',
  10: { state: 'ready', error: '', items: [{ key: 'a.png', name: 'a.png', url: '/x' }], q: '', filter: '' },
  11: { state: 'ready', error: '', items: [{ id: 'c1', name: '兔耳少女', tags: ['COS'], promptText: 'p', face: '冷白皮', outfit: '女仆装' }], q: '', filter: '' },
  12: { state: 'ready', error: '', kind: 'pose', q: '', group: '', items: [{ id: 'p1', name: '站立·抱膝', group: '站姿', thumb: '/t', img: '/i' }], groups: [{ name: '站姿', count: 150 }], total: 1439, sel: 'p1', loadingMore: false },
  13: { state: 'ready', error: '', items: [{ id: 's1', name: '造梦师', summary: '一句话' }], sel: 's1', exporting: false, scanning: false, exported: '', exportError: '', scan: null, scanError: '' },
  14: { ok: true, channels: { jimeng: { reachable: true, freeGate: true }, yunfei: { configured: true, ok: true } } },
  15: 'saved',
  16: { from: { node: 'n1', port: 'text' }, wx: 300, wy: 100, target: { node: 'n3', port: 'text' } },
  17: false,
  18: 0,
  19: '',
  20: null,
  21: '',
  22: '',
};

const readyTree = expand(callComponent(T.NodeCanvas, { t }, ready));
const readyTokens = tokens(readyTree, []);
assert.ok(readyTokens.includes('imgc-stage'), 'ready 分支应渲染画布');
assert.ok(readyTokens.includes('imgc-top'), '应渲染顶部条');
assert.ok(readyTokens.includes('imgc-menu'), '应渲染节点菜单');
assert.ok(readyTokens.includes('imgc-drawer'), '应渲染抽屉');
assert.ok(readyTokens.includes('imgc-wire-layer'), '应渲染连线层');
assert.ok(readyTokens.includes('imgc-edge-layer'), '应渲染连线删除钮层');
assert.equal(readyTokens.filter((x) => x === 'imgc-node').length, 5, '应渲染 5 个节点（5 类各一）');
assert.ok(readyTokens.includes('imgc-node-selected'), '选中态应高亮');
assert.ok(readyTokens.includes('imgc-node-img'), 'image 节点应渲染图片');
assert.ok(readyTokens.includes('imgc-node-thumb'), 'gen 节点应有结果缩略图位');
assert.ok(readyTokens.includes('imgc-progress'), '运行中的 gen 节点应渲染进度条');
assert.ok(readyTokens.includes('imgc-digest'), 'card 节点应渲染三行摘要');
assert.ok(readyTokens.includes('imgc-port-in'), '应渲染入端口');
assert.ok(readyTokens.includes('imgc-port-out'), '应渲染出端口');
assert.ok(readyTokens.includes('imgc-port-hot'), '拖线时目标入端口应高亮');
assert.ok(readyTokens.includes('imgc-item'), '素材抽屉应渲染条目');
assert.ok(readyTokens.includes('imgc-edge-del'), '每条连线应有删除钮');

// 库抽屉 + 卡片详情弹层在 Panel 里也能渲染
const libsOpen = tokens(expand(callComponent(T.NodeCanvas, { t }, Object.assign({}, ready, { 9: 'libs' }))), []);
assert.ok(libsOpen.includes('imgc-libtabs'), '切到库抽屉应渲染四个 tab');
assert.ok(libsOpen.includes('imgc-libitem'), '库抽屉应渲染缩略图网格');
assert.ok(libsOpen.includes('imgc-add'), '每个库缩略图上有 ➕ 备选按钮');
assert.ok(libsOpen.includes('imgc-hintline'), '库抽屉顶部有「拖到画布」提示');
const modalOpen = tokens(expand(callComponent(T.NodeCanvas, { t }, Object.assign({}, ready, {
  20: { nodeId: 'n2', card: { name: '兔耳少女', promptText: '完整提示词正文', tags: ['COS'], face: '冷白皮', refs: [{ kind: 'face', id: 'f1' }], source: 'aigc' }, fallbackText: '', loading: false, error: '', copied: false },
}))), []);
assert.ok(modalOpen.includes('imgc-modal'), '卡片详情弹层应渲染');
assert.ok(modalOpen.includes('imgc-prompt'), '弹层应显示完整提示词');
assert.ok(modalOpen.includes('imgc-slot'), '弹层应显示槽位');

// 拖拽中：生成节点高亮 + 画布上的拖拽提示
const dragging = tokens(expand(callComponent(T.NodeCanvas, { t }, Object.assign({}, ready, { 21: '/x.png', 22: 'n3' }))), []);
assert.ok(dragging.includes('imgc-node-drop'), '拖到生成节点上应出现高亮描边类');
assert.ok(dragging.includes('imgc-drag-hint'), '拖拽时画布上有提示条');

// ---- 抽屉四态 + 四种模式 ----
const drawerProps = {
  t,
  state: { state: 'ready', error: '', items: [], q: '', filter: '' },
  hasGenTarget: true,
  onClose() {}, onSearch() {}, onFilter() {}, onReload() {},
  onInsertAsset() {}, onInsertCard() {}, onFillGen() {}, onSelectSkill() {}, onExportSkill() {}, onScan() {},
  onLibKind() {}, onLibGroup() {}, onLibMore() {}, onLibInsert() {},
  onDragImage() {}, onDragEnd() {}, onAddRef() {},
};
const assetsDrawer = tokens(expand(callComponent(T.Drawer, Object.assign({}, drawerProps, {
  mode: 'assets',
  state: { state: 'ready', error: '', items: [{ key: 'a.png', name: 'a.png', url: '/x' }], q: '', filter: '' },
}, null))), []);
assert.ok(assetsDrawer.includes('imgc-grid'));
assert.ok(assetsDrawer.includes('imgc-drawer-search'), '素材抽屉应有搜索框');
const cardsDrawer = tokens(expand(callComponent(T.Drawer, Object.assign({}, drawerProps, {
  mode: 'cards',
  state: {
    state: 'ready', error: '', q: '', filter: 'COS',
    items: [{ id: 'c1', name: '卡', tags: ['COS', '9:16'], face: '冷白皮、鹅蛋脸', outfit: '女仆装', promptText: '一二三' }],
  },
}, null))), []);
assert.ok(cardsDrawer.includes('imgc-rows'), '角色卡抽屉是列表行不是小方块');
assert.ok(cardsDrawer.includes('imgc-crow'), '每张卡一行');
assert.ok(cardsDrawer.includes('imgc-crow-name'), '行内有卡名');
assert.ok(cardsDrawer.includes('imgc-crow-line'), '行内有两行摘要');
assert.ok(cardsDrawer.includes('imgc-crow-meta'), '行内有原文长度等元信息');
assert.equal(cardsDrawer.filter((x) => x === 'imgc-crow-act').length, 1, '每行右侧有动作区');
const libsDrawer = tokens(expand(callComponent(T.Drawer, Object.assign({}, drawerProps, {
  mode: 'libs',
  state: {
    state: 'ready', error: '', kind: 'pose', q: '', group: '',
    items: [{ id: 'p1', name: '站立·抱膝', group: '站姿', thumb: '/t', img: '/i' }],
    groups: [{ name: '站姿', count: 150 }], total: 1439, sel: 'p1', loadingMore: false,
  },
}, null))), []);
assert.ok(libsDrawer.includes('imgc-libtabs'), '库抽屉应有四个 tab');
assert.equal(libsDrawer.filter((x) => x === 'imgc-libtab').length, 4, '姿势/服装/脸/深度');
assert.ok(libsDrawer.includes('imgc-libitem'), '库抽屉应渲染缩略图');
assert.ok(libsDrawer.includes('imgc-libmore'), '未拉完时应显示加载更多');
assert.ok(libsDrawer.includes('imgc-add'), '每张图上有一个 ➕ 备选按钮');
assert.ok(libsDrawer.includes('imgc-hintline'), '库抽屉有「拖到画布」提示行');
assert.ok(!libsDrawer.includes('imgc-libbar'), 'v2 不再有「点选后底部动作条」');
// 缩略图必须可拖（draggable + onDragStart）
const libImg = (function find(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) { const hit = find(item); if (hit) return hit; }
    return null;
  }
  const props = node.props || {};
  if (node.type === 'img' && String(props.src || '').indexOf('/t') === 0) return props;
  return find(props.children);
})(expand(callComponent(T.Drawer, Object.assign({}, drawerProps, {
  mode: 'libs',
  state: {
    state: 'ready', error: '', kind: 'pose', q: '', group: '',
    items: [{ id: 'p1', name: '站立·抱膝', group: '站姿', thumb: '/t', img: '/i' }],
    groups: [], total: 1, sel: '', loadingMore: false,
  },
}, null))));
assert.ok(libImg, '库缩略图应渲染 img');
assert.equal(libImg.draggable, true, '库缩略图必须可拖拽');
assert.equal(typeof libImg.onDragStart, 'function', '库缩略图要有 onDragStart');
assert.equal(typeof libImg.onDragEnd, 'function', '库缩略图要有 onDragEnd');
const libsDone = tokens(expand(callComponent(T.Drawer, Object.assign({}, drawerProps, {
  mode: 'libs',
  state: { state: 'ready', error: '', kind: 'face', q: '', group: '', items: [{ id: 'f1', name: '脸', thumb: '/t' }], groups: [], total: 1, sel: '', loadingMore: false },
}, null))), []);
assert.ok(!libsDone.includes('imgc-libmore'), '拉完不应再显示加载更多');
assert.ok(!libsDone.includes('imgc-select'), 'face 库没有分组维度时不出下拉');
const skillsDrawer = tokens(expand(callComponent(T.Drawer, Object.assign({}, drawerProps, {
  mode: 'skills',
  state: {
    state: 'ready', error: '', items: [{ id: 's1', name: '造梦师', summary: 'x', systemPrompt: 'sys', steps: ['1'], rules: ['2'] }],
    sel: 's1', exporting: false, scanning: false, exported: '/tmp/SKILL.md', exportError: '', scan: { cards: 3, skills: 2 }, scanError: '',
  },
}, null))), []);
assert.ok(skillsDrawer.includes('imgc-skill-list'), '技能抽屉应有列表');
assert.ok(skillsDrawer.includes('imgc-skill-detail'), '技能抽屉应有详情');
assert.ok(skillsDrawer.includes('imgc-pre'), '详情应展示 systemPrompt');
assert.ok(skillsDrawer.includes('imgc-ok'), '导出成功应显示路径');
const loadingDrawer = tokens(expand(callComponent(T.Drawer, Object.assign({}, drawerProps, {
  mode: 'assets', state: { state: 'loading', error: '', items: [], q: '', filter: '' },
}, null))), []);
assert.ok(loadingDrawer.includes('imgc-note'), '抽屉加载态');
const errorDrawer = tokens(expand(callComponent(T.Drawer, Object.assign({}, drawerProps, {
  mode: 'assets', state: { state: 'error', error: 'boom', items: [], q: '', filter: '' },
}, null))), []);
assert.ok(errorDrawer.includes('imgc-err'), '抽屉错误态应显示错误并可重试');
// 素材缩略图同样可拖
const assetTree = expand(callComponent(T.Drawer, Object.assign({}, drawerProps, {
  mode: 'assets', state: { state: 'ready', error: '', items: [{ key: 'a.png', name: 'a.png', url: '/x' }], q: '', filter: '' },
}, null)));
const assetImg = (function find(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) { const hit = find(item); if (hit) return hit; }
    return null;
  }
  const props = node.props || {};
  if (node.type === 'img') return props;
  return find(props.children);
})(assetTree);
assert.ok(assetImg && assetImg.draggable === true, '素材缩略图必须可拖拽');
assert.equal(typeof assetImg.onDragStart, 'function', '素材缩略图要有 onDragStart');

// ---- 5 类节点卡片 ----
const cardProps = {
  t, scale: 1, selection: [], editingId: null, link: null,
  onSelect() {}, onRemove() {}, onMove() {}, onMoveEnd() {}, onStartEdit() {}, onCancelEdit() {},
  onSaveText() {}, onParams() {}, onGenerate() {}, onExpandCard() {}, onCardDetail() {}, onGenFromCard() {},
  onPortDown() {}, onPortMove() {}, onPortUp() {},
  dropTarget: '', onNodeDragOver() {}, onNodeDragLeave() {}, onNodeDrop() {},
};
for (const node of sampleCanvas.nodes) {
  const cardTokens = tokens(expand(callComponent(T.NodeCard, Object.assign({}, cardProps, { node }), null)), []);
  assert.ok(cardTokens.includes('imgc-node'), node.type + ' 节点应渲染');
  const expectedPorts = T.PORTS[node.type].in.length + T.PORTS[node.type].out.length;
  const gotPorts = cardTokens.filter((x) => x === 'imgc-port').length;
  assert.equal(gotPorts, expectedPorts, node.type + ' 端口数应符合 CONTRACT §2.2');
}
// 生成节点：拖拽接收器 + 高亮态
const genRoot = expand(callComponent(T.NodeCard, Object.assign({}, cardProps, { node: sampleCanvas.nodes[2] }), null));
const genRootProps = (function find(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) { const hit = find(item); if (hit) return hit; }
    return null;
  }
  const props = node.props || {};
  if (String(props.className || '').split(/\s+/).indexOf('imgc-node') >= 0) return props;
  return find(props.children);
})(genRoot);
assert.ok(genRootProps, '应找到生成节点根元素');
assert.equal(typeof genRootProps.onDragOver, 'function', '生成节点要接收 dragover');
assert.equal(typeof genRootProps.onDragLeave, 'function', '生成节点要接收 dragleave');
assert.equal(typeof genRootProps.onDrop, 'function', '生成节点要接收 drop');
const dropTokens = tokens(expand(callComponent(T.NodeCard, Object.assign({}, cardProps, {
  node: sampleCanvas.nodes[2], dropTarget: 'n3',
}), null)), []);
assert.ok(dropTokens.includes('imgc-node-drop'), '拖拽悬停时生成节点应加高亮描边类');
const noDropTokens = tokens(expand(callComponent(T.NodeCard, Object.assign({}, cardProps, {
  node: sampleCanvas.nodes[0], dropTarget: 'n1',
}), null)), []);
assert.ok(!noDropTokens.includes('imgc-node-drop'), '非生成节点不应高亮');
// gen 节点：通道/比例/张数三个下拉 + 生成按钮 + 错误态
const genTokens = tokens(expand(callComponent(T.NodeCard, Object.assign({}, cardProps, {
  node: sampleCanvas.nodes[2],
}), null)), []);
assert.equal(genTokens.filter((x) => x === 'imgc-select').length, 3, 'gen 节点应有 3 个下拉');
const genErrorTokens = tokens(expand(callComponent(T.NodeCard, Object.assign({}, cardProps, {
  node: Object.assign({}, sampleCanvas.nodes[2], { job: { jobId: 'j1', status: 'error', error: '闸门未过' } }),
}), null)), []);
assert.ok(genErrorTokens.includes('imgc-err'), '生成失败应在节点上显示错误');
// prompt 编辑态
const editTokens = tokens(expand(callComponent(T.NodeCard, Object.assign({}, cardProps, {
  node: sampleCanvas.nodes[0], editingId: 'n1',
}), null)), []);
assert.ok(editTokens.includes('imgc-node-textarea'), 'prompt 编辑态应渲染 textarea');
// image 空态 / note / card 按钮
const emptyImage = tokens(expand(callComponent(T.NodeCard, Object.assign({}, cardProps, {
  node: { id: 'x', type: 'image', x: 0, y: 0 },
}), null)), []);
assert.ok(emptyImage.includes('imgc-node-empty'), '空图片节点应显示提示');
const cardNode = tokens(expand(callComponent(T.NodeCard, Object.assign({}, cardProps, {
  node: sampleCanvas.nodes[1],
}), null)), []);
assert.ok(cardNode.includes('imgc-tags'), 'card 节点应显示标签');
assert.ok(cardNode.includes('imgc-card-name'), 'card 节点应显示卡名');
assert.ok(cardNode.includes('imgc-digest'), 'card 节点应显示三行摘要');
assert.equal(cardNode.filter((x) => x === 'imgc-digest-row').length, 3, '长相/服装/锚点三行');
assert.equal(cardNode.filter((x) => x === 'imgc-btn').length, 3, 'card 节点三个按钮：展开/详情/生成');

// ---- 卡片详情弹层 ----
const modalTokens = tokens(expand(callComponent(T.CardModal, {
  t,
  card: {
    name: '兔耳扑克牌少女', tags: ['COS', '9:16'], face: '冷白皮、鹅蛋脸', outfit: '黑白女仆装',
    hair: '黑色长发', makeup: '', pose: '半身', scene: '卧室', light: '直闪', camera: '广角',
    styleAnchors: ['CCD 直闪'], negative: ['手指畸形'],
    promptText: '完整的提示词正文……', refs: [{ kind: 'face', id: 'faces/0123' }], source: 'aigc', template: 'A',
  },
  fallbackText: '', loading: false, error: '', copied: false, onCopy() {}, onClose() {},
}, null)), []);
assert.ok(modalTokens.includes('imgc-modal'), '弹层根节点');
assert.ok(modalTokens.includes('imgc-prompt'), '完整 promptText 可滚动区');
assert.equal(modalTokens.filter((x) => x === 'imgc-slot').length, 7, '八个槽位里有值的七个');
assert.ok(modalTokens.includes('imgc-meta'), '来源/参考等元信息');
assert.ok(modalTokens.includes('imgc-btn'), '有复制按钮');
const modalCopied = tokens(expand(callComponent(T.CardModal, {
  t, card: { name: 'x', promptText: 'p' }, fallbackText: '', loading: false, error: 'boom', copied: true, onCopy() {}, onClose() {},
}, null)), []);
assert.ok(modalCopied.includes('imgc-err'), '拉取失败也要显示错误');

// ---- 顶部条 / 菜单 ----
const topTokens = tokens(expand(callComponent(T.TopBar, {
  t, projects: [{ id: 'p1', name: '画布' }], project: { id: 'p1' }, creating: false,
  health: ready[14], drawer: 'cards', saveState: 'stale', saveLabel: '已重新载入',
  onSwitch() {}, onCreate() {}, onDrawer() {}, onFit() {}, onReset() {}, onOpenWindow() {},
}, null)), []);
assert.ok(topTokens.includes('imgc-top'));
assert.ok(topTokens.includes('imgc-health'), '顶部条应有通道状态灯');
assert.ok(topTokens.includes('imgc-dot-ok'), '两路通道可用时应显示绿点');
assert.ok(topTokens.includes('imgc-btn-on'), '当前抽屉按钮应高亮');
assert.ok(topTokens.includes('imgc-save-bad'), 'stale 保存态应用错误色');
const menuTokens = tokens(expand(callComponent(T.NodeMenu, { t, x: 1, y: 2, onPick() {} }, null)), []);
assert.ok(menuTokens.includes('imgc-menu'));
assert.equal(menuTokens.filter((x) => x === 'imgc-menu-item').length, 5, '菜单应有 5 类节点');

// ---- 空态 / 加载 / 错误（绝不白屏） ----
const emptyTokens = tokens(expand(callComponent(T.NodeCanvas, { t }, Object.assign({}, ready, { 1: 'empty', 4: null, 5: T.emptyCanvas() }))), []);
assert.ok(emptyTokens.includes('imgc-card'), '空态应渲染「新建画布」卡片');
const loadingTokens = tokens(expand(callComponent(T.NodeCanvas, { t }, Object.assign({}, ready, { 1: 'loading' }))), []);
assert.ok(loadingTokens.includes('imgc-loading'), '加载态应渲染文案');
const errorTokens = tokens(expand(callComponent(T.NodeCanvas, { t }, Object.assign({}, ready, { 1: 'error', 2: '接口挂了' }))), []);
assert.ok(errorTokens.includes('imgc-card-desc'), '错误态应渲染错误信息');
assert.ok(errorTokens.includes('imgc-btn'), '错误态应有重试按钮（不白屏）');

// ============================================================
// 面板（tab 主体）：同源 iframe 承载 /imgcanvas/app
// ============================================================
function findEl(node, pred) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) { const hit = findEl(item, pred); if (hit) return hit; }
    return null;
  }
  if (pred(node)) return node;
  return findEl(node.props && node.props.children, pred);
}
function texts(node, out) {
  const acc = out || [];
  if (node === null || node === undefined) return acc;
  if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc; }
  if (Array.isArray(node)) { for (const item of node) texts(item, acc); return acc; }
  if (typeof node !== 'object') return acc;
  texts(node.props && node.props.children, acc);
  return acc;
}

// Panel 的 useState 顺序：frame(0), frameError(1), attempt(2)
const panelLoading = expand(callComponent(T.Panel, { t }, { 0: 'loading', 1: null, 2: 0 }));
const loadingPanelTokens = tokens(panelLoading, []);
assert.ok(loadingPanelTokens.includes('imgc-app-root'), '面板根容器');
assert.ok(loadingPanelTokens.includes('imgc-app-bar'), '顶部应有 32px 工具条');
assert.ok(loadingPanelTokens.includes('imgc-app-title'), '工具条左侧小标题');
assert.ok(loadingPanelTokens.includes('imgc-frame'), 'iframe 要渲染');
assert.ok(loadingPanelTokens.includes('imgc-app-skeleton'), 'load 之前显示骨架/加载文案');

const frameEl = findEl(panelLoading, (el) => el.type === 'iframe');
assert.ok(frameEl, '应渲染 iframe 元素');
assert.equal(frameEl.props.src, '/imgcanvas/app?embed=1', 'iframe src 必须是同源 /imgcanvas/app?embed=1');
assert.ok(String(frameEl.props.src).indexOf('/imgcanvas/app?embed=1') >= 0);
assert.ok(String(frameEl.props.allow).indexOf('clipboard-read') >= 0, 'allow 要含 clipboard-read');
assert.ok(String(frameEl.props.allow).indexOf('clipboard-write') >= 0, 'allow 要含 clipboard-write');
assert.equal(frameEl.props.sandbox, undefined, '同源 iframe 不设 sandbox（要能读 localStorage / 下载）');
assert.equal(typeof frameEl.props.onLoad, 'function', '要有 onLoad 处理');
assert.equal(typeof frameEl.props.onError, 'function', '要有 onError 处理');

// 工具条两个按钮：刷新 / 全屏
const barEl = findEl(panelLoading, (el) => String(el.props && el.props.className || '').indexOf('imgc-app-bar') >= 0);
assert.ok(barEl, '工具条存在');
const barButtons = [];
(function collect(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach(collect); return; }
  if (node.type === 'button') barButtons.push(node);
  collect(node.props && node.props.children);
})(barEl);
assert.equal(barButtons.length, 2, '工具条上应有 2 个按钮');
assert.deepEqual(texts(barButtons, []), [zhDict.reload, zhDict.openBig], '按钮文案：刷新 / 全屏');
assert.equal(zhDict.reload, '刷新');
assert.equal(zhDict.openBig, '全屏');

// 加载完成态：骨架消失，iframe 仍在
const panelReady = tokens(expand(callComponent(T.Panel, { t }, { 0: 'ready', 1: null, 2: 0 })), []);
assert.ok(panelReady.includes('imgc-frame'), 'ready 时 iframe 仍在');
assert.ok(!panelReady.includes('imgc-app-skeleton'), 'ready 时不再显示骨架');

// 错误态：文案 + 重试 / 新窗口 + 地址 + 节点画布兜底链接
const panelError = expand(callComponent(T.Panel, { t }, { 0: 'error', 1: { kind: 'missing', status: 404 }, 2: 1 }));
const errorPanelTokens = tokens(panelError, []);
const errorTexts = texts(panelError, []);
assert.ok(errorPanelTokens.includes('imgc-app-error'), '错误态要渲染卡片（不白屏）');
assert.ok(errorTexts.includes(zhDict.frameFailed), '错误标题文案');
assert.ok(errorTexts.includes(zhDict.frameMissing), '404 时要提示宿主没加载新路由 / 重启 DSH');
assert.ok(errorTexts.some((x) => x.indexOf('/imgcanvas/app?embed=1') >= 0), '错误态要给出 URL 文本');
assert.ok(errorTexts.includes(zhDict.retry), '错误态有「重试」');
assert.ok(errorTexts.includes(zhDict.openNewWindow), '错误态有「在新窗口打开」');
assert.ok(errorTexts.includes(zhDict.openNodeCanvas), '错误态给出节点画布兜底入口');
const nodeLink = findEl(panelError, (el) => el.type === 'a' && String(el.props.href || '').indexOf('/imgcanvas/node') === 0);
assert.ok(nodeLink, '兜底链接要指向 /imgcanvas/node');
assert.equal(nodeLink.props.target, '_blank');

// 超时态走另一条文案
const panelTimeout = texts(expand(callComponent(T.Panel, { t }, { 0: 'error', 1: { kind: 'timeout', status: 0 }, 2: 1 })), []);
assert.ok(panelTimeout.includes(zhDict.frameTimeout), '8 秒超时文案');
const panelHttp = texts(expand(callComponent(T.Panel, { t }, { 0: 'error', 1: { kind: 'http', status: 500 }, 2: 1 })), []);
assert.ok(panelHttp.some((x) => x.indexOf('HTTP 500') >= 0), 'HTTP 错误文案要带状态码');

// ---- 请求失败 / 渲染异常都不白屏：PanelShell 包了错误边界 ----
const shell = callComponent(T.PanelShell, { t }, { 0: 'loading', 1: null, 2: 0 });
assert.ok(shell && shell.type, 'PanelShell 应渲染错误边界');
const boundary = shell.type;
const inst = new boundary({ t });
assert.deepEqual(inst.state, { failed: false, message: '' });
assert.equal(typeof boundary.getDerivedStateFromError, 'function');
assert.equal(boundary.getDerivedStateFromError(new Error('boom')).failed, true);
inst.state = { failed: true, message: 'boom' };
const crashTokens = tokens(expand(inst.render()), []);
assert.ok(crashTokens.includes('imgc-card'), '崩溃时应显示兜底卡片而不是白屏');
assert.ok(crashTokens.includes('imgc-btn'), '崩溃兜底应有重试按钮');

console.log('RENDER SMOKE PASSED (iframe panel, 5 node types, 4 drawers, card modal, empty/loading/error/crash)');
console.log('ALL CLIENT CHECKS PASSED');
