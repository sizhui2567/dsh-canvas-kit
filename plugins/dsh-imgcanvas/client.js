/**
 * 生图画布（dsh-imgcanvas）· DSH 客户端插件（单文件 / 无构建 / 无 JSX）
 * 右侧栏 tab（kind: imgcanvas）：无限画布 + 角色卡 + 技能 + 素材，同源 fetch('/imgcanvas/api/*')。
 * 契约：CONTRACT.md §2（数据模型）、§3（API 表）、§7（客户端 11 条能力）。
 * 交互：空白左键拖 = 平移；Shift + 左键拖 = 框选；滚轮缩放 0.15–3；`0` 复位；Delete 删除选中。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-imgcanvas',
  factory(require) {
    'use strict';
    const React = require('react');
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;
    const useCallback = React.useCallback;

    const API_ROOT = '/imgcanvas/api';
    /** tab 里承载的画布页（同源 iframe）；节点画布退到 NODE_URL。 */
    const APP_URL = '/imgcanvas/app?embed=1';
    const NODE_URL = '/imgcanvas/node';
    const FRAME_TIMEOUT_MS = 8000;
    const REQUEST_TIMEOUT = 20000;
    const MIN_SCALE = 0.15;
    const MAX_SCALE = 3;
    const META_POLL_MS = 4000;
    const JOB_POLL_MS = 2000;
    const HEALTH_POLL_MS = 20000;
    const GRID_STEP = 24;
    const PAD = 48;
    const TYPE_ORDER = ['prompt', 'card', 'gen', 'image', 'note'];
    const DRAWER_MODES = ['assets', 'cards', 'libs', 'skills'];
    const DRAWER_TITLES = { assets: 'drawerAssets', cards: 'drawerCards', libs: 'drawerLibs', skills: 'drawerSkills' };
    const SOURCES = [['', 'allSources'], ['output', 'sourceOutput'], ['upload', 'sourceUpload'], ['lib', 'sourceLib']];
    const LIB_KINDS = ['pose', 'costume', 'face', 'depth'];
    const LIB_PAGE = 24;
    const REF_LIMIT = 8;
    /** 拖图设参考图时用的自定义 MIME（同时写 text/plain 兜底）。 */
    const REF_MIME = 'application/x-imgc-ref';
    /** 角色卡摘要用到的槽位（顺序即显示顺序）与截断字数。 */
    const CARD_SUMMARY = [['face', 'slotFace'], ['outfit', 'slotOutfit'], ['styleAnchors', 'slotAnchors']];
    const CARD_SLOTS = [['face', 'slotFace'], ['hair', 'slotHair'], ['makeup', 'slotMakeup'],
      ['outfit', 'slotOutfit'], ['pose', 'slotPose'], ['scene', 'slotScene'],
      ['light', 'slotLight'], ['camera', 'slotCamera']];
    const SUMMARY_CHARS = 24;

    /** CONTRACT §2.2 端口表（硬约定）。 */
    const PORTS = {
      prompt: { in: ['any'], out: ['text'] }, image: { in: ['any'], out: ['image'] },
      card: { in: ['any'], out: ['text', 'image'] }, gen: { in: ['text', 'image'], out: ['image'] },
      note: { in: [], out: [] },
    };
    const NODE_DEFAULTS = {
      prompt: { w: 360, h: 220, title: '提示词', labelKey: 'nodePrompt' },
      card: { w: 380, h: 300, title: '角色卡', labelKey: 'nodeCard' },
      gen: { w: 380, h: 360, title: '生成', labelKey: 'nodeGen' },
      image: { w: 360, h: 300, title: '图片', labelKey: 'nodeImage' },
      note: { w: 300, h: 160, title: '便签', labelKey: 'nodeNote' },
    };
    const PORT_COLORS = { any: '#8b93a8', text: '#4c9aff', image: '#3fb950' };
    const TYPE_COLORS = { prompt: '#7a8cff', card: '#c678dd', gen: '#e3a008', image: '#3fb950', note: '#8b93a8' };
    const RATIOS = ['1:1', '3:4', '4:3', '9:16', '16:9'];
    const CHANNELS = ['auto', 'jimeng', 'yunfei'];
    const COUNTS = [1, 2, 3, 4];

    // ============================================================ 文案（内置兜底）
    const zh = {
       title: '生图画布', desc: '画布 · 角色卡 · 技能 · 双通道出图', loading: '正在载入…', loadFailed: '载入失败', retry: '重试', retryLoad: '重新加载', close: '关闭', emptyTitle: '还没有画布', emptyDesc: '新建一块无限画布，把提示词、角色卡和生成节点连起来出图。', createCanvas: '新建画布', untitled: '未命名画布', newCanvas: '新建画布', project: '切换画布',
      healthUnknown: '生图通道状态未知', fit: '适配', reset: '复位', saveIdle: '已同步', saveSaving: '保存中…', saveSaved: '已保存', saveFailed: '保存失败', saveStale: '已重新载入', staleMessage: '画布已被其他地方更新，已重新载入', retrySave: '重试保存', nodePrompt: '提示词', nodeImage: '图片', nodeCard: '角色卡', nodeGen: '生成', nodeNote: '便签',
      menuTitle: '新建节点', promptPlaceholder: '写下提示词…', editHint: '双击编辑提示词', noteHint: '双击编辑便签', imageEmpty: '从素材抽屉插入图片，或由生成节点产出', cardEmpty: '从角色卡抽屉插入一张卡', expand: '展开', channel: '通道', channelAuto: '自动', channelJimeng: '即梦', channelYunfei: 'yunfei',
      ratio: '比例', count: '张数', generate: '生成', generating: '生成中…', queued: '排队中', running: '生成中', done: '已完成', runFailed: '生成失败', jobLost: '任务已丢失，请重新生成', noPrompt: '先写提示词，或连一个提示词节点过来', deleteNode: '删除节点', deleteEdge: '删除连线', dragToConnect: '拖到另一个节点的入端口连线', assets: '素材', cards: '角色卡', skills: '技能',
      drawerAssets: '素材库', drawerCards: '角色卡库', drawerLibs: '姿势 / 服装 / 脸 / 深度库', drawerSkills: '技能库', search: '搜索…', allSources: '全部来源', allTags: '全部标签', emptyItems: '没有匹配的条目', loadItemsFailed: '加载失败', sourceOutput: '出图', sourceUpload: '上传', sourceLib: '库', insertImage: '插入画布', fillGen: '填入选中生成节点', exportSkill: '导出 SKILL.md',
      exported: '已导出：', distill: '沉淀扫描', distillScanning: '扫描中…', distillResult: '候选：{cards} 张角色卡 / {skills} 个技能', crashTitle: '画布渲染出错', retryRender: '重新渲染',
      dragHint: '按住图拖到画布上的生成节点 = 设为参考图', addRef: '设为参考图',
      refDup: '这张图已经在参考图里了', refFull: '参考图已满 8 张，先删几张再加',
      reload: '刷新', openBig: '全屏', openNewWindow: '在新窗口打开',
      frameLoading: '正在加载画布…', frameFailed: '画布没加载出来',
      frameMissing: '宿主还没加载新路由（/imgcanvas/app 返回 404），重启 DSH 后可用',
      frameTimeout: '等了 8 秒还没加载完，可能是宿主卡住了',
      frameHttp: '服务返回 HTTP {status}', frameOffline: '请求失败，宿主可能没响应',
      frameUrl: '地址', frameMissingHint: '也可以用旧版节点画布：', openNodeCanvas: '打开节点画布',
      libs: '库', libPose: '姿势', libCostume: '服装', libFace: '脸', libDepth: '深度',
      allGroups: '全部分组', loadMore: '加载更多（{loaded}/{total}）', insertNode: '插入为图片节点',
      setAsRef: '设为参考图', refAdded: '已加入参考图', noGenTarget: '先选中一个生成节点',
      detail: '详情', copy: '复制', copied: '已复制', promptText: '提示词原文', slots: '槽位',
      slotFace: '长相', slotHair: '发型', slotMakeup: '妆容', slotOutfit: '服装',
      slotPose: '姿势', slotScene: '场景', slotLight: '光线', slotCamera: '镜头',
      slotAnchors: '锚点', tags: '标签', refs: '参考', source: '来源', noCardData: '这张卡没有更多字段',
      promptChars: '原文 {n} 字', fillGenNode: '填入生成节点', insertCard: '插入画布',
      cardNodeHint: '双击可编辑提示词', libsEmpty: '这个库里没有匹配的条目',
    };
    const en = {
       title: 'Image Canvas', desc: 'Canvas · cards · skills · dual-channel generation', loading: 'Loading…', loadFailed: 'Failed to load', retry: 'Retry', retryLoad: 'Reload', close: 'Close', emptyTitle: 'No canvas yet', emptyDesc: 'Create an infinite canvas and wire prompts, cards and generation nodes.',
      createCanvas: 'New canvas', untitled: 'Untitled canvas', newCanvas: 'New canvas', project: 'Switch canvas', healthUnknown: 'Channel status unknown', fit: 'Fit', reset: 'Reset', saveIdle: 'Synced', saveSaving: 'Saving…', saveSaved: 'Saved', saveFailed: 'Save failed',
      saveStale: 'Reloaded', staleMessage: 'Canvas was updated elsewhere and has been reloaded', retrySave: 'Retry save', nodePrompt: 'Prompt', nodeImage: 'Image', nodeCard: 'Card', nodeGen: 'Generate', nodeNote: 'Note',
      menuTitle: 'New node', promptPlaceholder: 'Write a prompt…', editHint: 'Double-click to edit', noteHint: 'Double-click to edit note', imageEmpty: 'Insert an image from the assets drawer, or generate one', cardEmpty: 'Insert a card from the cards drawer', expand: 'Expand',
      channel: 'Channel', channelAuto: 'Auto', channelJimeng: 'Jimeng', channelYunfei: 'yunfei', ratio: 'Ratio', count: 'Count', generate: 'Generate', generating: 'Generating…', queued: 'Queued', running: 'Running', done: 'Done', runFailed: 'Generation failed', jobLost: 'Job lost, please generate again',
      noPrompt: 'Write a prompt first, or connect a prompt node', deleteNode: 'Delete node', deleteEdge: 'Delete link', dragToConnect: 'Drag onto an input port', assets: 'Assets', cards: 'Cards', skills: 'Skills', drawerAssets: 'Asset library', drawerCards: 'Character cards', drawerSkills: 'Skills',
      search: 'Search…', allSources: 'All sources', allTags: 'All tags', emptyItems: 'Nothing matched', loadItemsFailed: 'Failed to load', sourceOutput: 'Output', sourceUpload: 'Upload', sourceLib: 'Library', insertImage: 'Insert', fillGen: 'Fill selected generate node', exportSkill: 'Export SKILL.md',
      exported: 'Exported: ', distill: 'Distill', distillScanning: 'Scanning…', distillResult: 'Candidates: {cards} cards / {skills} skills', crashTitle: 'Canvas failed to render', retryRender: 'Render again',
      drawerLibs: 'Pose / costume / face / depth',
      dragHint: 'Drag an image onto a generate node to use it as a reference', addRef: 'Use as reference',
      refDup: 'That image is already a reference', refFull: 'Up to 8 references — remove one first',
      reload: 'Reload', openBig: 'Fullscreen', openNewWindow: 'Open in new window',
      frameLoading: 'Loading canvas…', frameFailed: 'The canvas did not load',
      frameMissing: 'The host has not mounted the new route yet (/imgcanvas/app returned 404) — restart DSH',
      frameTimeout: 'Still loading after 8 seconds — the host may be stuck',
      frameHttp: 'Server returned HTTP {status}', frameOffline: 'Request failed — the host did not respond',
      frameUrl: 'URL', frameMissingHint: 'You can also use the legacy node canvas:', openNodeCanvas: 'Open node canvas',
      libs: 'Libs', libPose: 'Pose', libCostume: 'Costume', libFace: 'Face', libDepth: 'Depth',
      allGroups: 'All groups', loadMore: 'Load more ({loaded}/{total})', insertNode: 'Insert as image node',
      setAsRef: 'Use as reference', refAdded: 'Added to references', noGenTarget: 'Select a generate node first',
      detail: 'Details', copy: 'Copy', copied: 'Copied', promptText: 'Prompt text', slots: 'Slots',
      slotFace: 'Face', slotHair: 'Hair', slotMakeup: 'Makeup', slotOutfit: 'Outfit',
      slotPose: 'Pose', slotScene: 'Scene', slotLight: 'Light', slotCamera: 'Camera', slotAnchors: 'Anchors',
      tags: 'Tags', refs: 'Refs', source: 'Source', noCardData: 'No further fields on this card',
      promptChars: '{n} chars', fillGenNode: 'Fill generate node', insertCard: 'Insert',
      cardNodeHint: 'Double-click to edit prompt', libsEmpty: 'Nothing in this library',
    };

    function interpolate(text, vars) {
      if (!vars) return text;
      return String(text).replace(/\{(\w+)\}/g, function (m, k) { return vars[k] === undefined ? m : String(vars[k]); });
    }
    /** 包装 locale 的 t：外部返回 key 本身时回落到内置 zh 字典。 */
    function makeT(external) {
      return function t(key, vars) {
        let value;
        if (typeof external === 'function') { try { value = external(key); } catch (_) { value = undefined; } }
        if (typeof value !== 'string' || value === '' || value === key) value = zh[key] === undefined ? key : zh[key];
        return interpolate(value, vars);
      };
    }
    function msgOf(err) { return err && err.message ? err.message : String(err); }
    function stopEvent(event) { if (event && event.stopPropagation) event.stopPropagation(); }
    // 元素简写（不用 JSX）：d=div / b=button / sp=span / inp=input / sel=select
    const d = function (c, p, k) { return h('div', Object.assign({ className: c }, p), k); };
    const b = function (c, p, k) { return h('button', Object.assign({ type: 'button', className: c }, p), k); };
    const sp = function (c, p, k) { return h('span', Object.assign({ className: c }, p), k); };
    const inp = function (c, p) { return h('input', Object.assign({ className: c }, p)); };
    const sel = function (c, p, k) { return h('select', Object.assign({ className: c }, p), k); };

    // ============================================================ 纯函数（几何 / 模型 / 任务）
    function num(value, fallback) {
      if (typeof value === 'number' && isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() !== '' && isFinite(Number(value))) return Number(value);
      return fallback;
    }
    function clamp(value, low, high) { return Math.min(high, Math.max(low, value)); }
    function uid(prefix) {
      let body = '';
      for (let i = 0; i < 8; i += 1) body += Math.floor(Math.random() * 36).toString(36);
      return (prefix || 'x') + '_' + body;
    }
    function listOf(value) { return Array.isArray(value) ? value : []; }
    function emptyCanvas() { return { version: 1, view: { x: 0, y: 0, k: 1 }, nodes: [], edges: [], groups: [] }; }
    function portList(type) { return PORTS[type] || { in: [], out: [] }; }
    function screenToWorld(sx, sy, view) {
      const k = num(view && view.k, 1) || 1;
      return { x: (num(sx, 0) - num(view && view.x, 0)) / k, y: (num(sy, 0) - num(view && view.y, 0)) / k };
    }
    function worldToScreen(wx, wy, view) {
      const k = num(view && view.k, 1) || 1;
      return { x: num(wx, 0) * k + num(view && view.x, 0), y: num(wy, 0) * k + num(view && view.y, 0) };
    }
    /** 以屏幕点为锚缩放（光标下的世界点不动），k 夹在 0.15–3。 */
    function zoomAt(view, screenX, screenY, nextK) {
      const k = clamp(num(nextK, 1) || 1, MIN_SCALE, MAX_SCALE);
      const anchor = screenToWorld(screenX, screenY, view);
      return { k: k, x: num(screenX, 0) - anchor.x * k, y: num(screenY, 0) - anchor.y * k };
    }
    function nodeSize(node) {
      const def = NODE_DEFAULTS[node && node.type] || NODE_DEFAULTS.prompt;
      return { w: Math.max(120, num(node && node.w, def.w)), h: Math.max(80, num(node && node.h, def.h)) };
    }
    /** 端口世界坐标：入贴左边 / 出贴右边；同侧多端口沿垂直方向均匀分布。 */
    function portPosition(node, dir, port) {
      const size = nodeSize(node);
      const list = portList(node && node.type)[dir === 'in' ? 'in' : 'out'];
      let index = port ? list.indexOf(port) : 0;
      if (index < 0) index = 0;
      return {
        x: num(node && node.x, 0) + (dir === 'in' ? 0 : size.w),
        y: num(node && node.y, 0) + (size.h * (index + 1)) / (Math.max(1, list.length) + 1),
      };
    }
    function collectPorts(nodes) {
      const out = [];
      listOf(nodes).forEach(function (node) {
        if (!node || !NODE_DEFAULTS[node.type]) return;
        const def = portList(node.type);
        ['in', 'out'].forEach(function (dir) {
          def[dir].forEach(function (port) {
            const p = portPosition(node, dir, port);
            out.push({ node: node.id, port: port, dir: dir, x: p.x, y: p.y });
          });
        });
      });
      return out;
    }
    /** 命中最近的端口；半径内没有则返回 null。 */
    function hitPort(ports, x, y, radius) {
      let best = null;
      let bestDist = num(radius, 12);
      listOf(ports).forEach(function (port) {
        if (!port) return;
        const dx = num(port.x, 0) - num(x, 0);
        const dy = num(port.y, 0) - num(y, 0);
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist <= bestDist) { bestDist = dist; best = port; }
      });
      return best;
    }
    /** 三次贝塞尔，首尾水平切线。 */
    function bezierPath(x1, y1, x2, y2) {
      const offset = Math.max(40, Math.abs(num(x2, 0) - num(x1, 0)) * 0.5);
      const r = function (v) { return Math.round(v * 100) / 100; };
      return 'M ' + r(num(x1, 0)) + ' ' + r(num(y1, 0)) + ' C ' + r(num(x1, 0) + offset) + ' ' + r(num(y1, 0)) +
        ', ' + r(num(x2, 0) - offset) + ' ' + r(num(y2, 0)) + ', ' + r(num(x2, 0)) + ' ' + r(num(y2, 0));
    }
    /** 框选命中：世界坐标矩形与节点包围盒相交 → 节点 id 列表。 */
    function nodesInRect(nodes, rect) {
      const box = rect || {};
      const x1 = Math.min(num(box.x1, 0), num(box.x2, 0));
      const y1 = Math.min(num(box.y1, 0), num(box.y2, 0));
      const x2 = Math.max(num(box.x1, 0), num(box.x2, 0));
      const y2 = Math.max(num(box.y1, 0), num(box.y2, 0));
      const ids = [];
      listOf(nodes).forEach(function (node) {
        if (!node || !NODE_DEFAULTS[node.type]) return;
        const size = nodeSize(node);
        const nx = num(node.x, 0);
        const ny = num(node.y, 0);
        if (nx + size.w >= x1 && nx <= x2 && ny + size.h >= y1 && ny <= y2) ids.push(node.id);
      });
      return ids;
    }
    function cloneCanvas(canvas) {
      const s = canvas && typeof canvas === 'object' ? canvas : {};
      return {
        version: num(s.version, 1),
        view: {
          x: num(s.view && s.view.x, 0), y: num(s.view && s.view.y, 0),
          k: clamp(num(s.view && s.view.k, 1) || 1, MIN_SCALE, MAX_SCALE),
        },
        nodes: listOf(s.nodes).filter(function (n) { return n && typeof n === 'object'; }).map(function (n) { return Object.assign({}, n); }),
        edges: listOf(s.edges).filter(function (e) { return e && typeof e === 'object' && e.from && e.to; })
          .map(function (e) { return Object.assign({}, e, { from: Object.assign({}, e.from), to: Object.assign({}, e.to) }); }),
        groups: listOf(s.groups).filter(function (g) { return g && typeof g === 'object'; })
          .map(function (g) { return Object.assign({}, g, { nodeIds: listOf(g.nodeIds).slice() }); }),
      };
    }
    /** 补全服务端返回的画布，保证渲染层拿到的字段总是可用。 */
    function normalizeCanvas(raw) {
      const canvas = cloneCanvas(raw || emptyCanvas());
      canvas.nodes = canvas.nodes.filter(function (n) { return n && typeof n.id === 'string' && n.id !== ''; })
        .map(function (n) {
          const known = NODE_DEFAULTS[n.type] ? n.type : 'prompt';
          const def = NODE_DEFAULTS[known];
          return Object.assign({}, n, {
            type: known, x: num(n.x, 0), y: num(n.y, 0), w: num(n.w, def.w), h: num(n.h, def.h),
            text: typeof n.text === 'string' ? n.text : '',
            title: typeof n.title === 'string' && n.title !== '' ? n.title : def.title,
            ui: n.ui && typeof n.ui === 'object' ? n.ui : {},
          });
        });
      canvas.edges = canvas.edges.filter(function (e) {
        return e && typeof e.id === 'string' && e.id !== '' && e.from && e.to && e.from.node && e.to.node;
      });
      return canvas;
    }
    /** 本地应用 op 列表（与服务端 op 词表一致；乐观更新 + 单测）。输入不被修改。 */
    function applyOpsLocal(canvas, ops) {
      const next = cloneCanvas(canvas);
      const at = function (id) { return next.nodes.findIndex(function (n) { return n.id === id; }); };
      listOf(ops).forEach(function (op) {
        if (!op || typeof op !== 'object') return;
        const i = op.id === undefined ? -1 : at(op.id);
        if (op.op === 'node.add') {
          const node = op.node;
          if (!node || !node.id || !NODE_DEFAULTS[node.type]) return;
          const hit = at(node.id);
          if (hit >= 0) next.nodes[hit] = Object.assign({}, next.nodes[hit], node);
          else next.nodes.push(Object.assign({}, node));
        } else if (op.op === 'node.update') {
          if (i >= 0 && op.patch && typeof op.patch === 'object') next.nodes[i] = Object.assign({}, next.nodes[i], op.patch);
        } else if (op.op === 'node.move') {
          if (i >= 0) { next.nodes[i].x = num(op.x, next.nodes[i].x); next.nodes[i].y = num(op.y, next.nodes[i].y); }
        } else if (op.op === 'node.remove') {
          next.nodes = next.nodes.filter(function (n) { return n.id !== op.id; });
          next.edges = next.edges.filter(function (e) { return e.from.node !== op.id && e.to.node !== op.id; });
          next.groups = next.groups.map(function (g) {
            return Object.assign({}, g, { nodeIds: g.nodeIds.filter(function (id) { return id !== op.id; }) });
          });
        } else if (op.op === 'edge.add') {
          const edge = op.edge;
          if (!edge || !edge.from || !edge.to || at(edge.from.node) < 0 || at(edge.to.node) < 0) return;
          const dup = next.edges.some(function (e) {
            return e.from.node === edge.from.node && e.from.port === edge.from.port &&
              e.to.node === edge.to.node && e.to.port === edge.to.port;
          });
          if (dup) return;
          next.edges.push(Object.assign({}, edge, {
            id: edge.id || uid('e'), from: Object.assign({}, edge.from), to: Object.assign({}, edge.to),
          }));
        } else if (op.op === 'edge.remove') {
          next.edges = next.edges.filter(function (e) { return e.id !== op.id; });
        } else if (op.op === 'group.add') {
          if (op.group) next.groups.push(Object.assign({}, op.group, { nodeIds: listOf(op.group.nodeIds).slice() }));
        } else if (op.op === 'group.update') {
          const group = next.groups.find(function (g) { return g.id === op.id; });
          if (group && op.patch && typeof op.patch === 'object') Object.assign(group, op.patch);
        } else if (op.op === 'group.remove') {
          next.groups = next.groups.filter(function (g) { return g.id !== op.id; });
        } else if (op.op === 'view.set' && op.view) {
          next.view = { x: num(op.view.x, 0), y: num(op.view.y, 0), k: clamp(num(op.view.k, 1) || 1, MIN_SCALE, MAX_SCALE) };
        }
      });
      return next;
    }
    /** 把节点全部装进视口（含边距，缩放不超过 1.5）。 */
    function fitView(nodes, width, height, padding) {
      const pad = num(padding, PAD);
      const w = Math.max(1, num(width, 1));
      const hgt = Math.max(1, num(height, 1));
      const list = listOf(nodes).filter(function (n) { return n && NODE_DEFAULTS[n.type]; });
      if (list.length === 0) return { x: w / 2, y: hgt / 2, k: 1 };
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      list.forEach(function (node) {
        const size = nodeSize(node);
        minX = Math.min(minX, num(node.x, 0));
        minY = Math.min(minY, num(node.y, 0));
        maxX = Math.max(maxX, num(node.x, 0) + size.w);
        maxY = Math.max(maxY, num(node.y, 0) + size.h);
      });
      const k = clamp(Math.min(Math.max(80, w - pad * 2) / Math.max(1, maxX - minX),
        Math.max(80, hgt - pad * 2) / Math.max(1, maxY - minY), 1.5), MIN_SCALE, MAX_SCALE);
      return { k: k, x: w / 2 - ((minX + maxX) / 2) * k, y: hgt / 2 - ((minY + maxY) / 2) * k };
    }
    function newNode(type, x, y, title) {
      const known = NODE_DEFAULTS[type] ? type : 'prompt';
      const def = NODE_DEFAULTS[known];
      const node = {
        id: uid('n'), type: known, title: typeof title === 'string' && title !== '' ? title : def.title,
        x: Math.round(num(x, 0)), y: Math.round(num(y, 0)), w: def.w, h: def.h, text: '', ui: {},
      };
      if (known === 'gen') node.params = { channel: 'auto', ratio: '3:4', model: '', count: 1, refs: [] };
      if (known === 'card') node.cardId = '';
      if (known === 'image') node.image = null;
      return node;
    }
    function indexNodes(nodes) {
      const byId = {};
      listOf(nodes).forEach(function (n) { if (n && n.id) byId[n.id] = n; });
      return byId;
    }
    /** 生成节点的提示词：自身 text 优先，否则取 text 端口连进来的上游节点。 */
    function resolveGenPrompt(node, nodes, edges) {
      if (!node) return '';
      const own = typeof node.text === 'string' ? node.text.trim() : '';
      if (own) return own;
      const byId = indexNodes(nodes);
      const links = listOf(edges);
      for (let i = 0; i < links.length; i += 1) {
        const edge = links[i];
        if (!edge || !edge.to || edge.to.node !== node.id || edge.to.port !== 'text') continue;
        const src = byId[edge.from && edge.from.node];
        const text = src && typeof src.text === 'string' ? src.text.trim() : '';
        if (text) return text;
      }
      return '';
    }
    /** 生成节点参考图：连到 image 入端口的节点图 + params.refs。 */
    function resolveGenRefs(node, nodes, edges) {
      const out = [];
      if (!node) return out;
      const byId = indexNodes(nodes);
      listOf(edges).forEach(function (edge) {
        if (!edge || !edge.to || edge.to.node !== node.id || edge.to.port !== 'image') return;
        const src = byId[edge.from && edge.from.node];
        const url = src && src.image && typeof src.image.url === 'string' ? src.image.url : '';
        if (url && out.indexOf(url) < 0) out.push(url);
      });
      listOf(node.params && node.params.refs).forEach(function (ref) {
        if (typeof ref === 'string' && ref && out.indexOf(ref) < 0) out.push(ref);
      });
      return out.slice(0, 8);
    }
    /** `/job` 响应 → `node.update` 的 patch（error 文案由调用方给）。 */
    function jobPatch(res, jid, messages) {
      const msg = messages || {};
      const status = res && typeof res.status === 'string' ? res.status : 'unknown';
      const base = {
        jobId: jid || (res && typeof res.jobId === 'string' ? res.jobId : ''),
        progress: num(res && res.progress, 0),
      };
      if (status === 'done') {
        const outputs = listOf(res && res.outputs);
        const first = outputs.find(function (o) { return o && typeof o.url === 'string' && o.url; }) || null;
        const patch = { job: Object.assign({}, base, { status: 'done', progress: 100 }) };
        if (res && typeof res.channel === 'string') patch.job.channel = res.channel;
        if (first) patch.image = { url: first.url, width: num(first.width, 0), height: num(first.height, 0) };
        return patch;
      }
      if (status === 'error' || status === 'unknown') {
        // 服务端 job.error 是 {code, message} 对象；也兼容纯字符串。
        const raw = res && res.error;
        const text = (typeof raw === 'string' && raw) ||
          (raw && typeof raw === 'object' && typeof raw.message === 'string' && raw.message) ||
          (status === 'unknown' ? (msg.lost || 'job lost') : (msg.failed || 'generation failed'));
        return { job: Object.assign({}, base, { status: 'error', error: text }) };
      }
      return { job: Object.assign({}, base, { status: status === 'queued' ? 'queued' : 'running' }) };
    }
    /** rev 轮询判定：meta.rev 与本地 rev 不同就需要重载。 */
    function shouldReload(meta, localRev) {
      return !!meta && typeof meta.rev === 'number' && meta.rev !== num(localRev, 0);
    }
    /** 保存失败归类：409 / stale 走「重载」，其余走「重试」。 */
    function classifySaveError(error) {
      const status = num(error && error.status, 0);
      const data = error && error.data;
      const stale = status === 409 || !!(data && data.stale === true);
      return {
        kind: stale ? 'stale' : 'error',
        message: error && error.message ? String(error.message) : (stale ? 'stale' : 'save failed'),
        rev: data && typeof data.rev === 'number' ? data.rev : null,
      };
    }
    /** 截断到 n 字（超出加省略号）；数组先 join。 */
    function clip(value, n) {
      const text = Array.isArray(value) ? value.join('、') : (value == null ? '' : String(value));
      const limit = Math.max(1, num(n, SUMMARY_CHARS));
      const flat = text.replace(/\s+/g, ' ').trim();
      return flat.length > limit ? flat.slice(0, limit) + '…' : flat;
    }
    /** 角色卡 → 节点/列表行用的摘要（卡名、标签、三行截断摘要、原文长度）。 */
    function cardDigest(card) {
      const src = card && typeof card === 'object' ? card : {};
      const lines = [];
      CARD_SUMMARY.forEach(function (pair) {
        const value = clip(src[pair[0]], SUMMARY_CHARS);
        if (value) lines.push({ key: pair[0], labelKey: pair[1], value: value });
      });
      const promptText = typeof src.promptText === 'string' ? src.promptText : '';
      return {
        id: typeof src.id === 'string' ? src.id : '',
        name: typeof src.name === 'string' && src.name ? src.name : '',
        tags: listOf(src.tags).slice(0, 6).map(String),
        lines: lines,
        face: clip(src.face, SUMMARY_CHARS),
        outfit: clip(src.outfit, SUMMARY_CHARS),
        promptChars: promptText.length,
        promptText: promptText,
        template: typeof src.template === 'string' ? src.template : '',
      };
    }
    /** GET /libs/{kind} 的查询串（分页 + 搜索 + 分组）。 */
    function libsQuery(params) {
      const p = params || {};
      const kind = LIB_KINDS.indexOf(p.kind) >= 0 ? p.kind : 'pose';
      const parts = ['limit=' + Math.max(1, num(p.limit, LIB_PAGE)), 'offset=' + Math.max(0, num(p.offset, 0))];
      if (p.q) parts.push('q=' + encodeURIComponent(p.q));
      if (p.group) parts.push('group=' + encodeURIComponent(p.group));
      return '/libs/' + kind + '?' + parts.join('&');
    }
    /** 分页合并 libs 结果：同一 kind 累加 items，记录 total/groups。 */
    function libPage(prev, res, kind, offset) {
      const base = prev && typeof prev === 'object' ? prev : {};
      const items = listOf(res && res.items);
      const sameKind = base.kind === kind && num(offset, 0) > 0;
      const seen = {};
      const merged = [];
      (sameKind ? listOf(base.items) : []).forEach(function (item) {
        if (item && item.id && !seen[item.id]) { seen[item.id] = true; merged.push(item); }
      });
      items.forEach(function (item) {
        if (item && item.id && !seen[item.id]) { seen[item.id] = true; merged.push(item); }
      });
      const groups = listOf(res && res.groups).map(function (g) {
        return typeof g === 'string' ? { name: g, count: 0 } : { name: String((g && g.name) || ''), count: num(g && g.count, 0) };
      }).filter(function (g) { return g.name; });
      return {
        kind: kind,
        items: merged,
        total: num(res && res.total, merged.length),
        // 追加页通常不带 groups：沿用上一页的（否则下拉会闪空）
        groups: groups.length > 0 ? groups : (sameKind ? listOf(base.groups) : []),
      };
    }
    /** 参考图去重合并，最多 REF_LIMIT 个。 */
    function mergeRefs(current, add, limit) {
      const max = Math.max(1, num(limit, REF_LIMIT));
      const out = [];
      const push = function (value) {
        if (typeof value !== 'string' || !value) return;
        if (out.indexOf(value) >= 0 || out.length >= max) return;
        out.push(value);
      };
      listOf(current).forEach(push);
      listOf(Array.isArray(add) ? add : [add]).forEach(push);
      return out;
    }
    /** 世界坐标点命中的生成节点 id（后绘制的在上层，倒序找）；没有则 null。 */
    function hitGenNodeAt(point, nodes) {
      const x = num(point && point.x, NaN);
      const y = num(point && point.y, NaN);
      if (!isFinite(x) || !isFinite(y)) return null;
      const list = listOf(nodes);
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const node = list[i];
        if (!node || node.type !== 'gen') continue;
        const size = nodeSize(node);
        const nx = num(node.x, 0);
        const ny = num(node.y, 0);
        if (x >= nx && x <= nx + size.w && y >= ny && y <= ny + size.h) return node.id;
      }
      return null;
    }

    // ============================================================ 同源请求
    function tagError(error, status, data) { error.status = status; error.data = data; return error; }
    function apiErrorMessage(response, data) {
      if (data && typeof data === 'object') {
        if (typeof data.error === 'string' && data.error !== '') return data.error;
        if (typeof data.message === 'string' && data.message !== '') return data.message;
      }
      return '请求失败（HTTP ' + (response && response.status) + '）';
    }
    function createApi(fetchImpl, root) {
      const base = root || API_ROOT;
      async function request(method, path, body) {
        const fetcher = fetchImpl || (typeof fetch === 'function' ? fetch : null);
        if (!fetcher) throw tagError(new Error('当前环境不支持 fetch'), 0, null);
        const suffix = String(path).charAt(0) === '/' ? path : '/' + path;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT) : null;
        let response;
        try {
          const init = { method: method, credentials: 'same-origin', headers: { accept: 'application/json' } };
          if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
          if (controller) init.signal = controller.signal;
          response = await fetcher(base + suffix, init);
        } catch (error) {
          const aborted = error && error.name === 'AbortError';
          throw tagError(new Error(aborted ? '请求超时' + suffix : '网络请求失败：' + msgOf(error)), 0, null);
        } finally { if (timer) clearTimeout(timer); }
        let text = '';
        try { text = await response.text(); } catch (_) { text = ''; }
        let data = null;
        if (text) { try { data = JSON.parse(text); } catch (_) { data = null; } }
        if (!response.ok) throw tagError(new Error(apiErrorMessage(response, data)), response.status, data);
        if (data === null) {
          if (text) throw tagError(new Error('响应不是合法 JSON' + suffix), response.status, null);
          return {};
        }
        return data;
      }
      return {
        get: function (path) { return request('GET', path); },
        post: function (path, body) { return request('POST', path, body === undefined ? {} : body); },
        request: request,
      };
    }
    const api = createApi();

    // ============================================================ 样式（imgc- 前缀；颜色只走 --dsw-alias-*）
    const CSS = `
.imgc-root{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-width:260px;min-height:260px;overflow:hidden;background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font-family:inherit;font-size:12px;line-height:1.4}.imgc-root *,.imgc-root *::before,.imgc-root *::after{box-sizing:border-box}.imgc-top{display:flex;align-items:center;gap:4px;flex-wrap:wrap;row-gap:4px;padding:5px 6px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l3,GreyText);background:var(--dsw-alias-bg-layer-1,Canvas)}.imgc-brand{font-weight:600;white-space:nowrap}.imgc-top-note{max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary,GreyText)}.imgc-top-spacer{flex:1 1 6px;min-width:0}.imgc-select,.imgc-input{min-width:0;height:22px;padding:0 4px;border:1px solid var(--dsw-alias-border-l3,GreyText);border-radius:5px;background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font:inherit;font-size:11px;outline:none}
.imgc-select:focus,.imgc-input:focus{border-color:var(--dsw-alias-brand-primary,Highlight)}.imgc-project-select{flex:1 1 84px;max-width:140px}.imgc-btn{display:inline-flex;align-items:center;justify-content:center;gap:3px;height:22px;padding:0 7px;border:1px solid var(--dsw-alias-border-l3,GreyText);border-radius:5px;background:transparent;color:var(--dsw-alias-label-primary,CanvasText);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap;flex:none;max-width:100%;overflow:hidden;text-overflow:ellipsis}.imgc-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}.imgc-btn:disabled{opacity:.45;cursor:not-allowed}.imgc-btn-primary{background:var(--dsw-alias-button-primary-fill,Highlight);color:var(--dsw-alias-label-primary-inverted,#fff);border-color:transparent}.imgc-btn-on{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}.imgc-btn-sm{height:20px;padding:0 6px;font-size:11px}
.imgc-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:none;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary,GreyText);font:inherit;font-size:13px;line-height:1;cursor:pointer;flex:none}.imgc-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,CanvasText)}.imgc-health{display:inline-flex;align-items:center;gap:3px;flex:none;cursor:help}.imgc-dot{display:inline-block;width:7px;height:7px;border-radius:50%;flex:none}.imgc-dot-ok{background:var(--dsw-alias-state-success-primary,#2ea043)}.imgc-dot-bad{background:var(--dsw-alias-state-error-primary,#d1242f)}.imgc-dot-off{background:var(--dsw-alias-border-l3,GreyText)}.imgc-save{font-size:10px;color:var(--dsw-alias-label-tertiary,GreyText);white-space:nowrap}.imgc-save-bad{color:var(--dsw-alias-state-error-primary,#d1242f)}
.imgc-stage{position:relative;flex:1;min-height:0;overflow:hidden;touch-action:none;cursor:grab;background-color:var(--dsw-alias-bg-base,Canvas);background-image:radial-gradient(circle,color-mix(in srgb,var(--dsw-alias-border-l3,GreyText) 70%,transparent) 1px,transparent 1px);background-repeat:repeat}.imgc-panning{cursor:grabbing}.imgc-world{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}.imgc-wire-layer{position:absolute;left:0;top:0;overflow:visible;pointer-events:none;z-index:0}.imgc-wire-layer svg{position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible}.imgc-edge-layer{position:absolute;left:0;top:0;overflow:visible;pointer-events:none;z-index:3}.imgc-wire{fill:none;stroke-linecap:round;pointer-events:none}.imgc-wire-pending{stroke-dasharray:6 5;opacity:.85}
.imgc-edge-del{position:absolute;display:flex;align-items:center;justify-content:center;padding:0;border:1px solid var(--dsw-alias-border-l3,GreyText);border-radius:50%;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-secondary,GreyText);cursor:pointer;pointer-events:auto;line-height:1;transform:translate(-50%,-50%);opacity:.7}.imgc-edge-del:hover{background:var(--dsw-alias-state-error-primary,#d1242f);border-color:transparent;color:#fff;opacity:1}.imgc-node{position:absolute;display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l3,GreyText);border-radius:8px;background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 1px 2px rgba(0,0,0,.14);z-index:1;user-select:none}.imgc-node-selected{border-color:var(--dsw-alias-brand-primary,Highlight);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary,Highlight),0 2px 8px rgba(0,0,0,.18)}
.imgc-node-head{display:flex;align-items:center;gap:5px;height:26px;padding:0 3px 0 7px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2,GreyText);border-radius:7px 7px 0 0;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));cursor:move}.imgc-node-title{flex:1;min-width:0;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.imgc-type-dot{width:6px;height:6px;border-radius:50%;flex:none}.imgc-node-body{position:relative;display:flex;flex-direction:column;gap:7px;flex:1;min-height:0;padding:8px 9px;overflow:hidden;border-radius:0 0 7px 7px}.imgc-node-text{flex:1;min-height:0;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-secondary,GreyText)}.imgc-muted{color:var(--dsw-alias-label-tertiary,GreyText)}
.imgc-node-textarea{flex:1;width:100%;min-height:0;resize:none;padding:5px 6px;border:1px solid var(--dsw-alias-border-l3,GreyText);border-radius:4px;background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font:inherit;font-size:13px;line-height:1.5;outline:none}.imgc-node-textarea:focus{border-color:var(--dsw-alias-brand-primary,Highlight)}.imgc-node-img{width:100%;height:100%;min-height:0;object-fit:contain;display:block;border-radius:4px;background:rgba(127,127,127,.1)}.imgc-node-thumb{flex:none;width:100%;height:64px;object-fit:cover;border-radius:4px;display:block;background:rgba(127,127,127,.1)}.imgc-node-empty{flex:1;display:flex;align-items:center;justify-content:center;text-align:center;padding:6px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,GreyText)}.imgc-node-status{flex:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-tertiary,GreyText);min-width:0}
.imgc-err{color:var(--dsw-alias-state-error-primary,#d1242f);word-break:break-word;font-size:12px;line-height:1.45}.imgc-progress{flex:none;height:4px;border-radius:2px;overflow:hidden;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.2))}.imgc-progress > i{display:block;height:100%;background:var(--dsw-alias-brand-primary,Highlight);transition:width .2s linear}.imgc-row{display:flex;align-items:center;gap:4px;flex:none;min-width:0}.imgc-grow{flex:1 1 auto;min-width:0}.imgc-narrow{flex:0 0 44px;width:44px}.imgc-card-name{flex:none;font-size:16px;font-weight:700;line-height:1.3;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}.imgc-tags{display:flex;gap:3px;flex-wrap:wrap;flex:none;max-height:40px;overflow:hidden}.imgc-tag{padding:0 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14));font-size:11px;color:var(--dsw-alias-label-secondary,GreyText);white-space:nowrap}
.imgc-digest{display:flex;flex-direction:column;gap:3px;flex:1;min-height:0;overflow:hidden;font-size:13px;line-height:1.45;color:var(--dsw-alias-label-secondary,GreyText)}.imgc-digest-row{display:flex;gap:5px;min-width:0;align-items:flex-start}.imgc-digest-key{flex:none;padding:0 4px;border-radius:3px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.18));color:var(--dsw-alias-label-tertiary,GreyText);font-size:11px;line-height:1.6}.imgc-digest-val{min-width:0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}.imgc-node-drop{outline:2px dashed var(--dsw-alias-border-focus,var(--dsw-alias-brand-primary,Highlight));outline-offset:2px}.imgc-drag-hint{position:absolute;left:8px;right:8px;top:8px;z-index:14;padding:5px 9px;border:1px dashed var(--dsw-alias-border-focus,var(--dsw-alias-brand-primary,Highlight));border-radius:7px;background:var(--dsw-alias-bg-layer-1,Canvas);font-size:12px;pointer-events:none;text-align:center}.imgc-tile{position:relative;display:block;min-width:0}
.imgc-tile > .imgc-item,.imgc-tile > .imgc-libitem{width:100%}.imgc-add{position:absolute;top:3px;right:3px;z-index:2;display:flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:1px solid var(--dsw-alias-border-l3,GreyText);border-radius:50%;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font:inherit;font-size:13px;line-height:1;cursor:pointer;opacity:.92}.imgc-add:hover{background:var(--dsw-alias-button-primary-fill,Highlight);color:var(--dsw-alias-label-primary-inverted,#fff);border-color:transparent}.imgc-port{position:absolute;width:10px;height:10px;border-radius:50%;border:2px solid var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 0 0 1px var(--dsw-alias-border-l3,GreyText);z-index:3;cursor:crosshair}.imgc-port-in{left:-5px}.imgc-port-out{right:-5px}.imgc-port-hot{box-shadow:0 0 0 3px var(--dsw-alias-state-success-primary,#2ea043)}
.imgc-menu{position:absolute;z-index:12;min-width:130px;max-width:90%;padding:4px;border:1px solid var(--dsw-alias-border-l3,GreyText);border-radius:8px;background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 10px 28px rgba(0,0,0,.28)}.imgc-menu-title{padding:3px 7px 5px;font-size:10px;color:var(--dsw-alias-label-tertiary,GreyText)}.imgc-menu-item{display:flex;align-items:center;gap:7px;width:100%;padding:5px 7px;border:none;border-radius:5px;background:transparent;color:var(--dsw-alias-label-primary,CanvasText);font:inherit;font-size:12px;text-align:left;cursor:pointer}.imgc-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}.imgc-marquee{position:absolute;z-index:9;border:1px solid var(--dsw-alias-brand-primary,Highlight);background:color-mix(in srgb,var(--dsw-alias-brand-primary,Highlight) 16%,transparent);pointer-events:none}
.imgc-drawer{position:absolute;top:0;right:0;bottom:0;z-index:10;width:min(360px,100%);display:flex;flex-direction:column;border-left:1px solid var(--dsw-alias-border-l3,GreyText);background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:-10px 0 28px rgba(0,0,0,.2);contain:layout style paint}.imgc-drawer-head{display:flex;align-items:center;gap:5px;padding:5px 5px 5px 9px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2,GreyText)}.imgc-drawer-title{flex:1;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.imgc-drawer-search{display:flex;align-items:center;gap:4px;flex:none;padding:5px}.imgc-drawer-search .imgc-input{flex:1;min-width:0}.imgc-drawer-search .imgc-select{max-width:88px}.imgc-note{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;flex:1;padding:14px;text-align:center;font-size:11px;color:var(--dsw-alias-label-tertiary,GreyText)}.imgc-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-content:start;gap:5px;flex:1;min-height:0;overflow:auto;padding:5px}
.imgc-item{position:relative;display:flex;flex-direction:column;min-width:0;padding:0;overflow:hidden;border:1px solid var(--dsw-alias-border-l2,GreyText);border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));cursor:pointer;font:inherit;text-align:left;color:inherit}.imgc-item:hover{border-color:var(--dsw-alias-brand-primary,Highlight)}.imgc-item img{display:block;width:100%;height:62px;cursor:grab;object-fit:cover;background:rgba(127,127,127,.12)}.imgc-item-name{padding:2px 4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;color:var(--dsw-alias-label-secondary,GreyText)}.imgc-skill-wrap{display:flex;flex-direction:column;flex:1;min-height:0}.imgc-skill-list{display:flex;flex-direction:column;gap:3px;flex:none;max-height:38%;overflow:auto;padding:5px;border-bottom:1px solid var(--dsw-alias-border-l2,GreyText)}.imgc-skill{display:flex;flex-direction:column;gap:1px;padding:4px 6px;border:1px solid transparent;border-radius:5px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.imgc-skill:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}.imgc-skill-on{border-color:var(--dsw-alias-brand-primary,Highlight)}.imgc-skill-name{font-size:11px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.imgc-skill-sum{font-size:10px;color:var(--dsw-alias-label-tertiary,GreyText);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.imgc-skill-detail{display:flex;flex-direction:column;gap:5px;flex:1;min-height:0;overflow:auto;padding:6px}.imgc-skill-title{font-size:12px;font-weight:600}.imgc-pre{margin:0;padding:5px;border-radius:5px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));font-family:inherit;font-size:10px;line-height:1.5;white-space:pre-wrap;word-break:break-word;max-height:150px;overflow:auto}.imgc-ol,.imgc-ul{margin:0;padding-left:16px;font-size:10px;color:var(--dsw-alias-label-secondary,GreyText)}.imgc-ok{font-size:10px;color:var(--dsw-alias-state-success-primary,#2ea043);word-break:break-all}.imgc-center{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:14px}
.imgc-card{display:flex;flex-direction:column;gap:7px;max-width:270px;padding:14px;text-align:center;border:1px dashed var(--dsw-alias-border-l3,GreyText);border-radius:10px;background:var(--dsw-alias-bg-layer-1,Canvas)}.imgc-card-title{font-size:13px;font-weight:600}.imgc-card-desc{font-size:11px;color:var(--dsw-alias-label-secondary,GreyText);word-break:break-word}.imgc-errorbar{position:absolute;left:6px;right:6px;top:6px;z-index:13;display:flex;align-items:center;gap:5px;flex-wrap:wrap;row-gap:4px;padding:5px 7px;border:1px solid var(--dsw-alias-state-error-primary,#d1242f);border-radius:7px;background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 6px 18px rgba(0,0,0,.2);font-size:11px}.imgc-errorbar-text{flex:1;min-width:100px;word-break:break-word}.imgc-loading{font-size:12px;color:var(--dsw-alias-label-secondary,GreyText)}
.imgc-notice{position:absolute;left:8px;right:8px;bottom:8px;z-index:14;display:flex;align-items:center;gap:6px;padding:6px 9px;border:1px solid var(--dsw-alias-border-l3,GreyText);border-radius:7px;background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 6px 18px rgba(0,0,0,.18);font-size:12px}.imgc-notice-text{flex:1;min-width:0;word-break:break-word}.imgc-modal-mask{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(0,0,0,.42)}.imgc-modal{display:flex;flex-direction:column;width:min(680px,94vw);max-height:86vh;overflow:hidden;border:1px solid var(--dsw-alias-border-l3,GreyText);border-radius:12px;background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 18px 50px rgba(0,0,0,.4)}.imgc-modal-head{display:flex;align-items:center;gap:8px;padding:10px 12px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2,GreyText)}.imgc-modal-title{flex:1;min-width:0;font-size:14px;font-weight:600;word-break:break-word}
.imgc-modal-body{display:flex;flex-direction:column;gap:8px;padding:12px;overflow:auto;font-size:13px;line-height:1.55;min-height:0;flex:1;contain:layout style paint}.imgc-modal-label{font-size:12px;font-weight:600;color:var(--dsw-alias-label-tertiary,GreyText)}.imgc-slot{display:flex;gap:6px;font-size:13px;line-height:1.5;user-select:text;word-break:break-word}.imgc-slot-key{flex:none;min-width:46px;color:var(--dsw-alias-label-tertiary,GreyText)}.imgc-prompt{user-select:text;white-space:pre-wrap;word-break:break-word;padding:10px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));font-family:inherit;font-size:14px;line-height:1.65;max-height:300px;overflow:auto}.imgc-meta{font-size:12px;color:var(--dsw-alias-label-tertiary,GreyText);word-break:break-all}.imgc-rows{display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));align-content:start;gap:6px;flex:1;min-height:0;overflow:auto;padding:6px;contain:layout style paint}.imgc-crow{display:flex;gap:8px;min-width:0;padding:8px 9px;border:1px solid var(--dsw-alias-border-l2,GreyText);border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08))}
.imgc-crow-main{display:flex;flex-direction:column;gap:3px;flex:1;min-width:0}.imgc-crow-name{font-size:16px;font-weight:700;line-height:1.3;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}.imgc-crow-line{font-size:13px;line-height:1.45;color:var(--dsw-alias-label-secondary,GreyText);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}.imgc-crow-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,GreyText)}.imgc-crow-act{display:flex;flex-direction:column;gap:4px;flex:none;justify-content:center}.imgc-libtabs{display:flex;gap:3px;flex:none;flex-wrap:wrap;padding:5px;border-bottom:1px solid var(--dsw-alias-border-l2,GreyText)}.imgc-libtab{flex:1 1 auto;height:24px;padding:0 6px;border:1px solid var(--dsw-alias-border-l3,GreyText);border-radius:5px;background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.imgc-libtab-on{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));border-color:var(--dsw-alias-brand-primary,Highlight)}.imgc-libgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));align-content:start;gap:5px;flex:1;min-height:0;overflow:auto;padding:5px}.imgc-libitem{position:relative;display:flex;flex-direction:column;min-width:0;padding:0;overflow:hidden;border:1px solid var(--dsw-alias-border-l2,GreyText);border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));cursor:pointer;font:inherit;color:inherit;text-align:left}.imgc-libitem img{display:block;width:100%;height:96px;cursor:grab;object-fit:cover;background:rgba(127,127,127,.12)}.imgc-libname{font-size:11px;line-height:1.35;padding:2px 4px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word;color:var(--dsw-alias-label-secondary,GreyText)}.imgc-libgroup{font-size:10px;padding:0 4px 3px;color:var(--dsw-alias-label-tertiary,GreyText);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.imgc-libmore{flex:none;padding:6px;text-align:center}.imgc-hintline{flex:none;padding:4px 8px;font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary,GreyText)}.imgc-app-root{display:flex;flex-direction:column;width:100%;height:100%;min-width:220px;min-height:220px;overflow:hidden;background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font-family:inherit;font-size:12px;line-height:1.4}.imgc-app-root *,.imgc-app-root *::before,.imgc-app-root *::after{box-sizing:border-box}.imgc-app-bar{display:flex;align-items:center;gap:6px;height:32px;min-height:32px;padding:0 8px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l3,GreyText);background:var(--dsw-alias-bg-layer-1,Canvas)}.imgc-app-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;font-size:12px}.imgc-app-body{position:relative;flex:1;min-height:0;overflow:hidden}.imgc-frame{display:block;width:100%;height:100%;border:0;background:var(--dsw-alias-bg-base,Canvas)}
.imgc-app-skeleton{position:absolute;inset:0;z-index:2;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:16px;background:var(--dsw-alias-bg-base,Canvas)}.imgc-skel-bar{height:10px;max-width:260px;border-radius:5px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.2));animation:imgc-pulse 1.4s ease-in-out infinite}@keyframes imgc-pulse{0%,100%{opacity:.55}50%{opacity:1}.imgc-app-note{font-size:12px;color:var(--dsw-alias-label-secondary,GreyText)}.imgc-app-error{position:absolute;inset:0;z-index:3;display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:14px;overflow:auto;background:var(--dsw-alias-bg-base,Canvas)}.imgc-app-error-title{font-size:14px;font-weight:600}.imgc-app-error-msg{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,GreyText);word-break:break-word}.imgc-app-url{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary,GreyText);word-break:break-all}.imgc-link{color:var(--dsw-alias-brand-primary,Highlight);text-decoration:underline;cursor:pointer}`;

    // ============================================================ 通用 hook
    function useLatest(value) {
      const ref = useRef(value);
      ref.current = value;
      return ref;
    }
    function useElementSize(ref) {
      const [size, setSize] = useState({ width: 0, height: 0 });
      useEffect(function () {
        const element = ref.current;
        if (!element) return undefined;
        const measure = function () {
          const width = element.clientWidth || 0;
          const height = element.clientHeight || 0;
          setSize(function (prev) {
            return prev.width === width && prev.height === height ? prev : { width: width, height: height };
          });
        };
        measure();
        if (typeof ResizeObserver !== 'undefined') {
          const observer = new ResizeObserver(measure);
          observer.observe(element);
          return function () { observer.disconnect(); };
        }
        if (typeof window !== 'undefined' && window.addEventListener) {
          window.addEventListener('resize', measure);
          return function () { window.removeEventListener('resize', measure); };
        }
        return undefined;
      }, [ref, setSize]);
      return size || { width: 0, height: 0 };
    }

    // ============================================================ 连线层
    function Wires(props) {
      const byId = indexNodes(props.nodes);
      const stroke = Math.max(0.75, 2 / (num(props.scale, 1) || 1));
      const paths = [];
      const addPath = function (key, start, end, color, pending) {
        paths.push(h('path', {
          key: key, className: 'imgc-wire' + (pending ? ' imgc-wire-pending' : ''),
          d: bezierPath(start.x, start.y, end.x, end.y),
          style: { stroke: color, strokeWidth: stroke },
        }));
      };
      listOf(props.edges).forEach(function (edge) {
        if (!edge || !edge.from || !edge.to) return;
        const from = byId[edge.from.node];
        const to = byId[edge.to.node];
        if (!from || !to) return;
        addPath('wire-' + edge.id, portPosition(from, 'out', edge.from.port), portPosition(to, 'in', edge.to.port),
          PORT_COLORS[edge.from.port] || PORT_COLORS.any, false);
      });
      if (props.link && props.link.from && byId[props.link.from.node]) {
        const start = portPosition(byId[props.link.from.node], 'out', props.link.from.port);
        let end = { x: num(props.link.wx, 0), y: num(props.link.wy, 0) };
        if (props.link.target && byId[props.link.target.node]) {
          end = portPosition(byId[props.link.target.node], 'in', props.link.target.port);
        }
        addPath('wire-pending', start, end, PORT_COLORS[props.link.from.port] || PORT_COLORS.any, true);
      }
      return d('imgc-wire-layer', null, h('svg', { width: 1, height: 1 }, paths));
    }

    /** 连线中点删除钮（独立 HTML 层，保证在节点之上可点）。 */
    function EdgeActions(props) {
      const byId = indexNodes(props.nodes);
      const scale = num(props.scale, 1) || 1;
      const size = 14 / scale;
      const buttons = [];
      listOf(props.edges).forEach(function (edge) {
        if (!edge || !edge.from || !edge.to) return;
        const from = byId[edge.from.node];
        const to = byId[edge.to.node];
        if (!from || !to) return;
        const start = portPosition(from, 'out', edge.from.port);
        const end = portPosition(to, 'in', edge.to.port);
        buttons.push(b('imgc-edge-del', {
          key: 'del-' + edge.id, title: props.t('deleteEdge'), 'data-imgc-interactive': '1',
          style: {
            left: ((start.x + end.x) / 2) + 'px', top: ((start.y + end.y) / 2) + 'px',
            width: size + 'px', height: size + 'px', fontSize: (9 / scale) + 'px',
          },
          onPointerDown: stopEvent,
          onClick: function (event) { event.stopPropagation(); props.onRemoveEdge(edge.id); },
        }, '×'));
      });
      return d('imgc-edge-layer', null, buttons);
    }

    // ============================================================ 节点卡片（5 类）
    function channelLabel(t, id) {
      if (id === 'jimeng') return t('channelJimeng');
      if (id === 'yunfei') return t('channelYunfei');
      return t('channelAuto');
    }

    function NodeCard(props) {
      const node = props.node || {};
      const t = props.t;
      const type = node.type;
      const def = NODE_DEFAULTS[type] || NODE_DEFAULTS.prompt;
      const dims = nodeSize(node);
      const selected = listOf(props.selection).indexOf(node.id) >= 0;
      const editing = props.editingId === node.id;
      const dragRef = useRef(null);
      const cancelRef = useRef(false);
      const [draft, setDraft] = useState(node.text || '');
      useEffect(function () { if (editing) setDraft(node.text || ''); }, [editing]);
      const onHeadDown = function (event) {
        if (event.button !== 0) return;
        event.stopPropagation();
        props.onSelect(node.id);
        dragRef.current = {
          sx: event.clientX, sy: event.clientY, x: num(node.x, 0), y: num(node.y, 0),
          k: num(props.scale, 1) || 1, moved: false,
        };
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch (_) { /* noop */ }
      };
      const onHeadMove = function (event) {
        const drag = dragRef.current;
        if (!drag) return;
        const dx = (event.clientX - drag.sx) / (drag.k || 1);
        const dy = (event.clientY - drag.sy) / (drag.k || 1);
        if (!drag.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
        drag.moved = true;
        props.onMove(node.id, Math.round(drag.x + dx), Math.round(drag.y + dy));
      };
      const onHeadUp = function (event) {
        const drag = dragRef.current;
        if (!drag) return;
        dragRef.current = null;
        try { event.currentTarget.releasePointerCapture(event.pointerId); } catch (_) { /* noop */ }
        if (drag.moved) props.onMoveEnd(node.id);
      };
      const onTextBlur = function () {
        if (cancelRef.current) { cancelRef.current = false; setDraft(node.text || ''); props.onCancelEdit(node.id); return; }
        props.onSaveText(node.id, draft);
      };
      const onTextKeyDown = function (event) {
        if (event.key === 'Enter' && (event.shiftKey || event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          cancelRef.current = true;
          event.currentTarget.blur();
        }
      };
      const rows = [];
      const canEdit = type === 'prompt' || type === 'note' || type === 'gen';
      const job = node.job && typeof node.job === 'object' ? node.job : null;
      const busy = !!(job && (job.status === 'queued' || job.status === 'running'));
      const progress = clamp(num(job && job.progress, 0), 0, 100);
      const textRow = function (key, empty) {
        return d('imgc-node-text' + (node.text ? '' : ' imgc-muted'), { key: key }, node.text || t(empty));
      };
      if (canEdit && editing) {
        rows.push(h('textarea', {
          key: 'editor', className: 'imgc-node-textarea', value: draft, autoFocus: true, spellCheck: false,
          placeholder: t(type === 'note' ? 'noteHint' : 'promptPlaceholder'),
          onChange: function (event) { setDraft(event.target.value); },
          onPointerDown: stopEvent, onBlur: onTextBlur, onKeyDown: onTextKeyDown,
        }));
      }
      if (type === 'prompt' || type === 'note') {
        if (!editing) rows.push(textRow('text', type === 'note' ? 'noteHint' : 'editHint'));
      } else if (type === 'image') {
        rows.push(node.image && node.image.url
          ? h('img', { key: 'img', className: 'imgc-node-img', src: node.image.url, alt: '', draggable: false, onPointerDown: stopEvent })
          : d('imgc-node-empty', { key: 'empty' }, t('imageEmpty')));
      } else if (type === 'card') {
        // 卡片节点：卡名（2 行）+ 长相/服装/锚点三行摘要 + 展开/详情/生成
        const tags = node.ui ? listOf(node.ui.tags) : [];
        const digest = node.ui && node.ui.card && typeof node.ui.card === 'object' ? node.ui.card : null;
        rows.push(d('imgc-card-name', { key: 'name', title: node.title }, node.title || t('nodeCard')));
        if (tags.length > 0) {
          rows.push(d('imgc-tags', { key: 'tags' }, tags.slice(0, 4).map(function (tag, i) {
            return sp('imgc-tag', { key: 'tag-' + i }, String(tag));
          })));
        }
        if (digest && listOf(digest.lines).length > 0) {
          rows.push(d('imgc-digest', { key: 'digest' }, digest.lines.map(function (line, i) {
            return d('imgc-digest-row', { key: 'dl-' + i }, [
              sp('imgc-digest-key', { key: 'k' }, t(line.labelKey || 'slotFace')),
              sp('imgc-digest-val', { key: 'v', title: line.value }, line.value),
            ]);
          })));
        } else {
          rows.push(textRow('text', 'cardEmpty'));
        }
        rows.push(d('imgc-row', { key: 'act' }, [
          b('imgc-btn imgc-btn-sm', {
            key: 'expand', disabled: !node.cardId, title: t('expand'), onPointerDown: stopEvent,
            onClick: function (event) { event.stopPropagation(); props.onExpandCard(node.id); },
          }, t('expand')),
          b('imgc-btn imgc-btn-sm', {
            key: 'detail', disabled: !node.cardId, title: t('detail'), onPointerDown: stopEvent,
            onClick: function (event) { event.stopPropagation(); props.onCardDetail(node.id); },
          }, t('detail')),
          b('imgc-btn imgc-btn-primary imgc-btn-sm', {
            key: 'gen', title: t('generate'), onPointerDown: stopEvent,
            onClick: function (event) { event.stopPropagation(); props.onGenFromCard(node.id); },
          }, t('generate')),
        ]));
      } else if (type === 'gen') {
        const params = node.params && typeof node.params === 'object' ? node.params : {};
        const picker = function (key, extra, value, title, values, label, onPick) {
          return sel('imgc-select ' + extra, {
            key: key, value: value, title: title, onPointerDown: stopEvent,
            onChange: function (event) { props.onParams(node.id, onPick(event.target.value)); },
          }, values.map(function (v) { return h('option', { key: String(v), value: String(v) }, label(v)); }));
        };
        rows.push(d('imgc-row', { key: 'ctl' }, [
          picker('channel', 'imgc-grow', params.channel || 'auto', t('channel'), CHANNELS,
            function (v) { return channelLabel(t, v); }, function (v) { return { channel: v }; }),
          picker('ratio', '', params.ratio || '3:4', t('ratio'), RATIOS,
            function (v) { return v; }, function (v) { return { ratio: v }; }),
          picker('count', 'imgc-narrow', String(num(params.count, 1)), t('count'), COUNTS,
            function (v) { return String(v); }, function (v) { return { count: num(v, 1) }; }),
        ]));
        let statusText = '';
        if (busy) statusText = (job.status === 'queued' ? t('queued') : t('running')) + (progress ? ' ' + Math.round(progress) + '%' : '');
        else if (job && job.status === 'done') statusText = t('done');
        else if (job && job.channel) statusText = channelLabel(t, job.channel);
        rows.push(d('imgc-row', { key: 'run' }, [
          b('imgc-btn imgc-btn-primary imgc-btn-sm', {
            key: 'go', disabled: busy, onPointerDown: stopEvent,
            onClick: function (event) { event.stopPropagation(); props.onGenerate(node.id); },
          }, busy ? t('generating') : (job && job.status === 'error' ? t('retry') : t('generate'))),
          sp('imgc-node-status', { key: 'status' }, statusText),
        ]));
        if (busy) rows.push(d('imgc-progress', { key: 'bar' }, h('i', { style: { width: (progress || 8) + '%' } })));
        if (job && job.status === 'error') rows.push(d('imgc-err', { key: 'err' }, job.error || t('runFailed')));
        if (!editing) rows.push(textRow('text', 'noPrompt'));
        if (node.image && node.image.url) {
          rows.push(h('img', {
            key: 'thumb', className: 'imgc-node-thumb', src: node.image.url, alt: '',
            draggable: false, onPointerDown: stopEvent,
          }));
        }
      }
      const ports = [];
      const ins = portList(type).in;
      const outs = portList(type).out;
      const hot = !!(props.link && props.link.target && props.link.target.node === node.id);
      ins.forEach(function (port, i) {
        ports.push(sp('imgc-port imgc-port-in' + (hot ? ' imgc-port-hot' : ''), {
          key: 'in-' + port, title: port, 'data-imgc-interactive': '1', onPointerDown: stopEvent,
          style: { top: ((dims.h * (i + 1)) / (ins.length + 1) - 5) + 'px', background: PORT_COLORS[port] || PORT_COLORS.any },
        }));
      });
      outs.forEach(function (port, i) {
        ports.push(sp('imgc-port imgc-port-out', {
          key: 'out-' + port, title: t('dragToConnect'), 'data-imgc-interactive': '1',
          style: { top: ((dims.h * (i + 1)) / (outs.length + 1) - 5) + 'px', background: PORT_COLORS[port] || PORT_COLORS.any },
          onPointerDown: function (event) { props.onPortDown(node, port, event); },
          onPointerMove: function (event) { props.onPortMove(event); },
          onPointerUp: function (event) { props.onPortUp(event); },
          onPointerCancel: function (event) { props.onPortUp(event); },
        }));
      });
      const dropping = props.dropTarget === node.id && type === 'gen';
      return d('imgc-node' + (selected ? ' imgc-node-selected' : '') + (dropping ? ' imgc-node-drop' : ''), {
        'data-imgc-node': node.id,
        style: { left: num(node.x, 0) + 'px', top: num(node.y, 0) + 'px', width: dims.w + 'px', height: dims.h + 'px' },
        onPointerDown: function (event) {
          if (event.button === 1) return;
          event.stopPropagation();
          props.onSelect(node.id);
        },
        onDoubleClick: function (event) {
          event.stopPropagation();
          if (canEdit) props.onStartEdit(node.id);
        },
        onDragOver: function (event) { if (props.onNodeDragOver) props.onNodeDragOver(node.id, event); },
        onDragEnter: function (event) { if (props.onNodeDragOver) props.onNodeDragOver(node.id, event); },
        onDragLeave: function () { if (props.onNodeDragLeave) props.onNodeDragLeave(node.id); },
        onDrop: function (event) { if (props.onNodeDrop) props.onNodeDrop(node.id, event); },
      }, [
        d('imgc-node-head', {
          key: 'head',
          onPointerDown: onHeadDown, onPointerMove: onHeadMove, onPointerUp: onHeadUp, onPointerCancel: onHeadUp,
        }, [
          sp('imgc-type-dot', { key: 'dot', style: { background: TYPE_COLORS[type] || TYPE_COLORS.prompt } }),
          sp('imgc-node-title', { key: 'title', title: node.title || def.title }, node.title || def.title),
          b('imgc-icon-btn', {
            key: 'del', title: t('deleteNode'), 'data-imgc-interactive': '1', onPointerDown: stopEvent,
            onClick: function (event) { event.stopPropagation(); props.onRemove(node.id); },
          }, '×'),
        ]),
        d('imgc-node-body', { key: 'body' }, rows),
        ports,
      ]);
    }

    // ============================================================ 顶部条 / 节点菜单
    function TopBar(props) {
      const t = props.t;
      const options = listOf(props.projects).filter(function (item) { return item && item.id; })
        .map(function (item) { return h('option', { key: item.id, value: item.id }, item.name || item.id); });
      const jm = props.health && props.health.channels ? props.health.channels.jimeng : null;
      const yf = props.health && props.health.channels ? props.health.channels.yunfei : null;
      const jmOk = !!(jm && jm.reachable && jm.freeGate);
      const yfOk = !!(yf && yf.configured && yf.ok);
      const healthTitle = !props.health ? t('healthUnknown')
        : ('即梦：' + (jmOk ? '可用（0 积分）' : ((jm && (jm.detail || (jm.reachable ? '闸门未过' : '不可达'))) || '未知')) +
          ' / yunfei：' + (yfOk ? '可用' : (yf && yf.configured ? '异常' : '未配置')));
      const small = function (key, label, title, disabled, onClick, extra) {
        return b('imgc-btn imgc-btn-sm' + (extra || ''), {
          key: key, title: title || label, disabled: !!disabled, onClick: onClick,
        }, label);
      };
      const dots = ['jmOk', 'yfOk'].map(function (flag, i) {
        const info = i === 0 ? jm : yf;
        const ok = i === 0 ? jmOk : yfOk;
        return sp('imgc-dot ' + (ok ? 'imgc-dot-ok' : (info ? 'imgc-dot-bad' : 'imgc-dot-off')), { key: flag });
      });
      return d('imgc-top', null, [
        sp('imgc-brand', { key: 'brand', title: t('desc') }, t('title')),
        options.length > 0
          ? sel('imgc-select imgc-project-select', {
            key: 'proj', value: props.project ? props.project.id : '', title: t('project'),
            onChange: function (event) { props.onSwitch(event.target.value); },
          }, options)
          : sp('imgc-top-note', { key: 'proj' }, t('emptyTitle')),
        b('imgc-icon-btn', {
          key: 'new', title: t('newCanvas'), disabled: !!props.creating,
          onClick: function () { props.onCreate(); },
        }, '+'),
        sp('imgc-top-spacer', { key: 'gap' }),
        sp('imgc-health', { key: 'health', title: healthTitle }, dots),
        DRAWER_MODES.map(function (mode) {
          return small('drawer-' + mode, t(mode), t(DRAWER_TITLES[mode]), !props.project,
            function () { props.onDrawer(mode); }, props.drawer === mode ? ' imgc-btn-on' : '');
        }),
        small('fit', t('fit'), t('fit'), !props.project, function () { props.onFit(); }),
        small('reset', t('reset'), t('reset'), !props.project, function () { props.onReset(); }),
        sp('imgc-save' + (props.saveState === 'error' || props.saveState === 'stale' ? ' imgc-save-bad' : ''), { key: 'save' }, props.saveLabel),
      ]);
    }

    function NodeMenu(props) {
      const t = props.t;
      return d('imgc-menu', {
        'data-imgc-interactive': '1',
        style: { left: props.x + 'px', top: props.y + 'px' }, onPointerDown: stopEvent,
      }, [
        d('imgc-menu-title', { key: 'title' }, t('menuTitle')),
        TYPE_ORDER.map(function (type) {
          return b('imgc-menu-item', { key: type, onClick: function () { props.onPick(type); } }, [
            sp('imgc-type-dot', { key: 'dot', style: { background: TYPE_COLORS[type] } }),
            sp(null, { key: 'label' }, t(NODE_DEFAULTS[type].labelKey)),
          ]);
        }),
      ]);
    }

    // ============================================================ 抽屉（素材 / 角色卡 / 库 / 技能）
    function Drawer(props) {
      const t = props.t;
      const mode = props.mode;
      const state = props.state || {};
      const items = listOf(state.items).filter(function (item) {
        return item && (mode === 'assets' ? item.url : item.id);
      });
      const note = function () {
        if (state.state === 'loading') return d('imgc-note', null, t('loading'));
        if (state.state === 'error') {
          return d('imgc-note', null, [
            sp('imgc-err', { key: 'e' }, state.error || t('loadItemsFailed')),
            b('imgc-btn imgc-btn-sm', { key: 'r', onClick: props.onReload }, t('retry')),
          ]);
        }
        return null;
      };
      /** 搜索行；options 少于 2 项时不显示下拉（face 库没有分组维度）。 */
      const searchRow = function (options, value, onPick, extra) {
        return d('imgc-drawer-search', { key: 'search' }, [
          inp('imgc-input', {
            key: 'q', placeholder: t('search'), value: state.q || '',
            onChange: function (event) { props.onSearch(event.target.value); },
          }),
          options && options.length > 1
            ? sel('imgc-select', {
              key: 'f', value: value || '', title: options[0].label,
              onChange: function (event) { onPick(event.target.value); },
            }, options.map(function (o) { return h('option', { key: o.value || 'all', value: o.value }, o.label); }))
            : null,
          extra || null,
        ]);
      };
      const shell = function (title, parts) {
        return d('imgc-drawer', { 'data-imgc-interactive': '1' }, [
          d('imgc-drawer-head', { key: 'head' }, [
            sp('imgc-drawer-title', { key: 'title' }, title),
            b('imgc-icon-btn', { key: 'close', title: t('close'), onClick: props.onClose }, '×'),
          ]),
        ].concat(parts));
      };
      // ---- 库（姿势 / 服装 / 脸 / 深度）：图可拖到画布，➕ 直接加参考图 ----
      if (mode === 'libs') {
        const kinds = LIB_KINDS.map(function (kind) {
          return b('imgc-libtab' + (state.kind === kind ? ' imgc-libtab-on' : ''), {
            key: 'tab-' + kind, onClick: function () { props.onLibKind(kind); },
          }, t('lib' + kind.charAt(0).toUpperCase() + kind.slice(1)));
        });
        const groups = listOf(state.groups).map(function (g) {
          return { value: g.name, label: g.name + (g.count ? '（' + g.count + '）' : '') };
        });
        groups.unshift({ value: '', label: t('allGroups') });
        const total = num(state.total, items.length);
        const grid = note() || (items.length === 0 ? d('imgc-note', null, t('libsEmpty'))
          : d('imgc-libgrid', null, items.map(function (item) {
            const url = item.img || item.thumb || '';
            return d('imgc-tile', { key: item.id }, [
              d('imgc-libitem', {
                key: 'item',
                title: (item.name || item.id) + (item.group ? ' · ' + item.group : '') + '\n' + t('dragHint'),
                onClick: function () { props.onLibInsert(item); },
              }, [
                h('img', {
                  key: 'img', src: item.thumb || item.img, alt: '', loading: 'lazy', draggable: true,
                  onDragStart: function (event) { props.onDragImage(event, url); },
                  onDragEnd: props.onDragEnd,
                }),
                sp('imgc-libname', { key: 'n' }, item.name || item.id),
                sp('imgc-libgroup', { key: 'g' }, item.group || ''),
              ]),
              b('imgc-add', {
                key: 'add', title: t('addRef'),
                onClick: function (event) { event.stopPropagation(); props.onAddRef(url, item.name); },
              }, '＋'),
            ]);
          })));
        return shell(t('drawerLibs'), [
          d('imgc-libtabs', { key: 'tabs' }, kinds),
          searchRow(groups, state.group, function (value) { props.onLibGroup(value); }),
          d('imgc-hintline', { key: 'hint' }, t('dragHint')),
          grid,
          items.length < total ? d('imgc-libmore', { key: 'more' },
            b('imgc-btn imgc-btn-sm', { disabled: !!state.loadingMore, onClick: props.onLibMore },
              t('loadMore', { loaded: items.length, total: total }))) : null,
        ]);
      }
      // ---- 角色卡：列表行（卡名 + 两行摘要 + 标签 + 两个动作）----
      if (mode === 'cards') {
        const opts = [{ value: '', label: t('allTags') }];
        items.forEach(function (card) {
          listOf(card.tags).forEach(function (tag) {
            if (tag && !opts.some(function (o) { return o.value === String(tag); })) {
              opts.push({ value: String(tag), label: String(tag) });
            }
          });
        });
        const rows = note() || (items.length === 0 ? d('imgc-note', null, t('emptyItems'))
          : d('imgc-rows', null, items.map(function (card) {
            const digest = cardDigest(card);
            const meta = [digest.promptChars > 0 ? t('promptChars', { n: digest.promptChars }) : t('noCardData')];
            if (card.template) meta.push('template ' + card.template);
            if (card.source) meta.push(String(card.source));
            return d('imgc-crow', { key: card.id }, [
              d('imgc-crow-main', { key: 'main' }, [
                d('imgc-crow-name', { key: 'n', title: card.name || card.id }, card.name || card.id),
                digest.face ? d('imgc-crow-line', { key: 'f', title: card.face }, t('slotFace') + '：' + digest.face) : null,
                digest.outfit ? d('imgc-crow-line', { key: 'o', title: card.outfit }, t('slotOutfit') + '：' + digest.outfit) : null,
                listOf(card.tags).length > 0
                  ? d('imgc-tags', { key: 'tags' }, listOf(card.tags).slice(0, 4).map(function (tag, i) {
                    return sp('imgc-tag', { key: 'tg' + i }, String(tag));
                  })) : null,
                d('imgc-crow-meta', { key: 'meta' }, meta.join(' · ')),
              ]),
              d('imgc-crow-act', { key: 'act' }, [
                b('imgc-btn imgc-btn-sm', { key: 'ins', onClick: function () { props.onInsertCard(card); } }, t('insertCard')),
                b('imgc-btn imgc-btn-sm', {
                  key: 'fill', disabled: !props.hasGenTarget,
                  title: props.hasGenTarget ? t('fillGenNode') : t('noGenTarget'),
                  onClick: function () { props.onFillGen(card); },
                }, t('fillGenNode')),
              ]),
            ]);
          })));
        return shell(t('drawerCards'), [searchRow(opts, state.filter, function (v) { props.onFilter(v); }), rows]);
      }
      // ---- 素材：图可拖到画布，也可点插入 ----
      if (mode === 'assets') {
        const opts = SOURCES.map(function (pair) { return { value: pair[0], label: t(pair[1]) }; });
        const grid = note() || (items.length === 0 ? d('imgc-note', null, t('emptyItems'))
          : d('imgc-grid', null, items.map(function (item) {
            return d('imgc-tile', { key: item.key || item.url }, [
              d('imgc-item', {
                key: 'item', title: (item.name || item.key || '') + '\n' + t('dragHint'),
                onClick: function () { props.onInsertAsset(item); },
              }, [
                h('img', {
                  key: 'img', src: item.url, alt: '', loading: 'lazy', draggable: true,
                  onDragStart: function (event) { props.onDragImage(event, item.url); },
                  onDragEnd: props.onDragEnd,
                }),
                sp('imgc-item-name', { key: 'name' }, item.name || item.key || ''),
              ]),
              b('imgc-add', {
                key: 'add', title: t('addRef'),
                onClick: function (event) { event.stopPropagation(); props.onAddRef(item.url, item.name || item.key); },
              }, '＋'),
            ]);
          })));
        return shell(t('drawerAssets'), [searchRow(opts, state.filter, function (v) { props.onFilter(v); }), grid]);
      }
      // ---- 技能 ----
      let selSkill = null;
      items.forEach(function (item) { if (item.id === state.sel) selSkill = item; });
      const detail = selSkill ? d('imgc-skill-detail', null, [
        d('imgc-skill-title', { key: 'title' }, selSkill.name || selSkill.id),
        selSkill.summary ? d('imgc-skill-sum', { key: 'sum', style: { whiteSpace: 'normal' } }, selSkill.summary) : null,
        selSkill.systemPrompt ? h('pre', { key: 'sys', className: 'imgc-pre' }, selSkill.systemPrompt) : null,
        listOf(selSkill.steps).length > 0
          ? h('ol', { key: 'steps', className: 'imgc-ol' }, selSkill.steps.map(function (step, i) { return h('li', { key: 's' + i }, String(step)); }))
          : null,
        listOf(selSkill.rules).length > 0
          ? h('ul', { key: 'rules', className: 'imgc-ul' }, selSkill.rules.map(function (rule, i) { return h('li', { key: 'r' + i }, String(rule)); }))
          : null,
        d('imgc-row', { key: 'act' }, [
          b('imgc-btn imgc-btn-sm', {
            key: 'export', disabled: !!state.exporting, onClick: function () { props.onExportSkill(selSkill.id); },
          }, t('exportSkill')),
          b('imgc-btn imgc-btn-sm', {
            key: 'scan', disabled: !!state.scanning, onClick: props.onScan,
          }, state.scanning ? t('distillScanning') : t('distill')),
        ]),
        state.exported ? d('imgc-ok', { key: 'ok' }, t('exported') + state.exported) : null,
        state.exportError ? d('imgc-err', { key: 'ee' }, state.exportError) : null,
        state.scan ? d('imgc-skill-sum', { key: 'scan', style: { whiteSpace: 'normal' } },
          t('distillResult', { cards: num(state.scan.cards, 0), skills: num(state.scan.skills, 0) })) : null,
        state.scanError ? d('imgc-err', { key: 'se' }, state.scanError) : null,
      ]) : d('imgc-note', null, t('emptyItems'));
      const skillBody = note() || d('imgc-skill-wrap', null, [
        d('imgc-skill-list', { key: 'list' }, items.map(function (item) {
          return b('imgc-skill' + (item.id === state.sel ? ' imgc-skill-on' : ''), {
            key: item.id, onClick: function () { props.onSelectSkill(item.id); },
          }, [
            sp('imgc-skill-name', { key: 'n' }, item.name || item.id),
            sp('imgc-skill-sum', { key: 's' }, item.summary || ''),
          ]);
        })),
        detail,
      ]);
      return shell(t('drawerSkills'), [skillBody]);
    }

    // ============================================================ 卡片详情弹层
    function CardModal(props) {
      const t = props.t;
      const card = props.card && typeof props.card === 'object' ? props.card : {};
      const tags = listOf(card.tags).map(String);
      const refs = listOf(card.refs).map(function (ref) {
        if (ref && typeof ref === 'object') return String(ref.kind || '') + ':' + String(ref.id || '');
        return String(ref || '');
      }).filter(Boolean);
      const slots = CARD_SLOTS.map(function (pair) {
        const value = card[pair[0]];
        const text = Array.isArray(value) ? value.join('、') : (value == null ? '' : String(value));
        if (!text) return null;
        return d('imgc-slot', { key: 'slot-' + pair[0] }, [
          sp('imgc-slot-key', { key: 'k' }, t(pair[1])),
          sp('imgc-slot-val', { key: 'v' }, text),
        ]);
      }).filter(Boolean);
      const promptText = typeof card.promptText === 'string' && card.promptText
        ? card.promptText : (typeof props.fallbackText === 'string' ? props.fallbackText : '');
      return d('imgc-modal-mask', {
        'data-imgc-interactive': '1',
        onClick: function (event) { event.stopPropagation(); props.onClose(); },
      }, d('imgc-modal', { onClick: function (event) { event.stopPropagation(); } }, [
        d('imgc-modal-head', { key: 'head' }, [
          sp('imgc-modal-title', { key: 't' }, card.name || t('detail')),
          b('imgc-btn imgc-btn-sm', {
            key: 'copy', disabled: !promptText, onClick: function () { props.onCopy(promptText); },
          }, props.copied ? t('copied') : t('copy')),
          b('imgc-icon-btn', { key: 'close', title: t('close'), onClick: props.onClose }, '×'),
        ]),
        d('imgc-modal-body', { key: 'body' }, [
          props.loading ? d('imgc-meta', { key: 'load' }, t('loading')) : null,
          props.error ? d('imgc-err', { key: 'err' }, props.error) : null,
          tags.length > 0 ? d('imgc-tags', { key: 'tags' }, tags.map(function (tag, i) {
            return sp('imgc-tag', { key: 'tg' + i }, tag);
          })) : null,
          slots.length > 0 ? d('imgc-modal-label', { key: 'sl' }, t('slots')) : null,
          slots.length > 0 ? slots : d('imgc-meta', { key: 'noslot' }, t('noCardData')),
          d('imgc-modal-label', { key: 'pl' },
            t('promptText') + (promptText ? ' · ' + t('promptChars', { n: promptText.length }) : '')),
          promptText ? h('div', { key: 'prompt', className: 'imgc-prompt' }, promptText)
            : d('imgc-meta', { key: 'nop' }, t('noCardData')),
          refs.length > 0 ? d('imgc-modal-label', { key: 'rl' }, t('refs')) : null,
          refs.length > 0 ? d('imgc-meta', { key: 'refs' }, refs.join(' · ')) : null,
          d('imgc-meta', { key: 'src' },
            t('source') + '：' + (card.source || '-') + (card.template ? ' · template ' + card.template : '')),
        ]),
      ]));
    }

    // ============================================================ 节点画布（v2 起退到 /imgcanvas/node，tab 里不再渲染；代码保留供测试与后续复用）
    function NodeCanvas(props) {
      const t = makeT(props && props.t);
      const rootRef = useRef(null), stageRef = useRef(null);
      const size = useElementSize(rootRef);
      const [status, setStatus] = useState('loading'), [error, setError] = useState('');
      const [projects, setProjects] = useState([]), [project, setProject] = useState(null);
      const [canvas, setCanvas] = useState(emptyCanvas), [selection, setSelection] = useState([]);
      const [editing, setEditing] = useState(null), [menu, setMenu] = useState(null), [drawer, setDrawer] = useState('');
      const [assets, setAssets] = useState({ state: 'idle', error: '', items: [], q: '', filter: '' });
      const [cards, setCards] = useState({ state: 'idle', error: '', items: [], q: '', filter: '' });
      const [libs, setLibs] = useState({
        state: 'idle', error: '', kind: 'pose', q: '', group: '',
        items: [], groups: [], total: 0, sel: '', loadingMore: false,
      });
      const [skills, setSkills] = useState({
        state: 'idle', error: '', items: [], sel: '', exporting: false,
        scanning: false, exported: '', exportError: '', scan: null, scanError: '',
      });
      const [health, setHealth] = useState(null), [save, setSave] = useState('idle');
      const [link, setLink] = useState(null), [creating, setCreating] = useState(false), [reloadKey, setReloadKey] = useState(0);
      const [notice, setNotice] = useState('');
      const [cardDetail, setCardDetail] = useState(null);
      const [dragUrl, setDragUrl] = useState('');
      const [dropTarget, setDropTarget] = useState('');      const tRef = useLatest(t), canvasRef = useLatest(canvas), projectRef = useLatest(project);
      const selectionRef = useLatest(listOf(selection)), editingRef = useLatest(editing), drawerRef = useLatest(drawer);
      const assetsRef = useLatest(assets), cardsRef = useLatest(cards), libsRef = useLatest(libs);
      const dragUrlRef = useRef(''), dropTargetRef = useRef('');
      dragUrlRef.current = dragUrl;
      dropTargetRef.current = dropTarget;
      const runningRef = useRef([]), revRef = useRef(0), pendingRef = useRef([]), flushingRef = useRef(false);
      const draggingRef = useRef(null), panningRef = useRef(null), marqueeRef = useRef(null);
      const linkingRef = useRef(null), linkTargetRef = useRef(null), finalizedRef = useRef({});
      const viewTimerRef = useRef(null), searchTimerRef = useRef(null), reloadRef = useRef(null), activeRef = useRef(false);
      const autoFitRef = useRef(false);
      const stageRect = function () {
        const stage = stageRef.current;
        return stage && stage.getBoundingClientRect ? stage.getBoundingClientRect()
          : { left: 0, top: 0, width: num(size.width, 0), height: num(size.height, 0) };
      };
      const toWorld = function (cx, cy) {
        const r = stageRect();
        return screenToWorld(cx - num(r.left, 0), cy - num(r.top, 0), canvasRef.current.view || { x: 0, y: 0, k: 1 });
      };
      const viewCenter = function () {
        const r = stageRect();
        return screenToWorld(num(r.width, 320) / 2, num(r.height, 320) / 2, canvasRef.current.view || { x: 0, y: 0, k: 1 });
      };
      const findNode = function (id) {
        return listOf(canvasRef.current.nodes).find(function (n) { return n.id === id; }) || null;
      };
      // ---------- 保存队列（自动保存 / 409 stale / 重试） ----------
      const flush = useCallback(async function flush() {
        if (flushingRef.current) return;
        flushingRef.current = true;
        try {
          while (pendingRef.current.length > 0) {
            const pid = projectRef.current && projectRef.current.id;
            if (!pid) { pendingRef.current = []; break; }
            const ops = pendingRef.current.splice(0, pendingRef.current.length);
            setSave('saving');
            let res = null;
            try {
              res = await api.post('/projects/' + encodeURIComponent(pid) + '/ops', { baseRev: revRef.current, ops: ops });
            } catch (err) {
              const info = classifySaveError(err);
              if (info.kind !== 'stale') {
                pendingRef.current = ops.concat(pendingRef.current);
                setSave('error');
                setError(info.message || tRef.current('saveFailed'));
                break;
              }
              pendingRef.current = [];
              const message = tRef.current('staleMessage');
              setSave('stale'); setError(message);
              if (reloadRef.current) await reloadRef.current(pid);
              setSave('stale'); setError(message);
              break;
            }
            revRef.current = res && typeof res.rev === 'number' ? res.rev : revRef.current + 1;
            setProject(function (prev) { return prev ? Object.assign({}, prev, { rev: revRef.current }) : prev; });
            setProjects(function (prev) {
              return prev.map(function (it) { return it.id === pid ? Object.assign({}, it, { rev: revRef.current }) : it; });
            });
            if (pendingRef.current.length === 0) {
              if (res && res.canvas) setCanvas(normalizeCanvas(res.canvas));
              setSave('saved'); setError('');
            }
          }
        } finally { flushingRef.current = false; }
      }, []);
      const enqueue = useCallback(function (ops, optimistic) {
        const current = projectRef.current;
        if (!current || !current.id || !Array.isArray(ops) || ops.length === 0) return;
        if (optimistic !== false) setCanvas(function (prev) { return applyOpsLocal(prev, ops); });
        pendingRef.current = pendingRef.current.concat(ops);
        setSave('saving');
        void flush();
      }, [flush]);
      const patchNode = function (id, patch) { enqueue([{ op: 'node.update', id: id, patch: patch }]); };
      const scheduleViewSave = useCallback(function () {
        if (viewTimerRef.current) clearTimeout(viewTimerRef.current);
        viewTimerRef.current = setTimeout(function () {
          viewTimerRef.current = null;
          const view = canvasRef.current.view;
          if (!projectRef.current || !view) return;
          enqueue([{ op: 'view.set', view: { x: view.x, y: view.y, k: view.k } }], false);
        }, 600);
      }, [enqueue]);
      // ---------- 载入项目 ----------
      const loadProject = useCallback(async function (projectId) {
        if (!projectId) {
          setProject(null); setCanvas(emptyCanvas());
          revRef.current = 0; pendingRef.current = [];
          setStatus('empty');
          return;
        }
        setStatus(function (prev) { return prev === 'ready' ? 'ready' : 'loading'; });
        setError('');
        try {
          const res = await api.get('/projects/' + encodeURIComponent(projectId));
          const loaded = res && res.project ? res.project : null;
          if (!loaded || !loaded.id) throw new Error(tRef.current('loadFailed'));
          revRef.current = num(loaded.rev, 0);
          pendingRef.current = [];
          finalizedRef.current = {};
          setProject(loaded); setCanvas(normalizeCanvas(loaded.canvas));
          setSelection([]); setEditing(null); setMenu(null);
          setSave('idle'); setStatus('ready'); setError('');
          // 打开画布后自动适配一次（只改本地视图，不写 view.set，避免一开就 bump rev）
          autoFitRef.current = listOf(loaded.canvas && loaded.canvas.nodes).length > 0;
        } catch (err) {
          setStatus(function (prev) { return prev === 'ready' ? 'ready' : 'error'; });
          setError(msgOf(err));
        }
      }, []);
      reloadRef.current = loadProject;
      // ---------- 首次载入 / 健康轮询 / rev 轮询（4s） ----------
      useEffect(function () {
        let alive = true;
        (async function () {
          setStatus('loading'); setError('');
          const healthRes = await api.get('/health').catch(function () { return null; });
          if (alive && healthRes) setHealth(healthRes);
          try {
            const res = await api.get('/projects');
            if (!alive) return;
            const items = listOf(res && res.items).filter(function (it) { return it && it.id; })
              .sort(function (a, b) { return num(b.updatedAt, 0) - num(a.updatedAt, 0); });
            setProjects(items);
            if (items.length === 0) setStatus('empty'); else await loadProject(items[0].id);
          } catch (err) { if (alive) { setStatus('error'); setError(msgOf(err)); } }
        })();
        return function () { alive = false; };
      }, [reloadKey, loadProject]);
      useEffect(function () {
        const timer = setInterval(function () {
          api.get('/health').then(function (res) { if (res) setHealth(res); }).catch(function () { /* 忽略 */ });
        }, HEALTH_POLL_MS);
        return function () { clearInterval(timer); };
      }, []);
      useEffect(function () {
        const pid = project && project.id;
        if (!pid || status !== 'ready') return undefined;
        const timer = setInterval(async function () {
          if (pendingRef.current.length > 0 || flushingRef.current) return;
          if (draggingRef.current || panningRef.current || linkingRef.current || marqueeRef.current ||
            editingRef.current || viewTimerRef.current) return;
          try {
            const meta = await api.get('/projects/' + encodeURIComponent(pid) + '/meta');
            if (shouldReload(meta, revRef.current)) await loadProject(pid);
          } catch (_) { /* 瞬时错误忽略 */ }
        }, META_POLL_MS);
        return function () { clearInterval(timer); };
      }, [project && project.id, status, loadProject]);
      // ---------- 任务轮询（2s） ----------
      const running = [];
      listOf(canvas.nodes).forEach(function (node) {
        const job = node && node.job;
        if (job && typeof job.jobId === 'string' && job.jobId && job.status !== 'done' && job.status !== 'error') {
          running.push({ nodeId: node.id, jid: job.jobId });
        }
      });
      runningRef.current = running;
      const runningKey = running.map(function (item) { return item.nodeId + ':' + item.jid; }).join('|');
      useEffect(function () {
        if (!runningKey) return undefined;
        let stopped = false;
        const tick = async function () {
          const items = runningRef.current.slice();
          for (let i = 0; i < items.length; i += 1) {
            if (stopped) return;
            const item = items[i];
            const key = item.nodeId + ':' + item.jid;
            if (finalizedRef.current[key]) continue;
            let res = null;
            try { res = await api.get('/job?jid=' + encodeURIComponent(item.jid)); } catch (_) { continue; }
            if (!res) continue;
            if (res.status !== 'done' && res.status !== 'error' && res.status !== 'unknown') {
              const live = jobPatch(res, item.jid, {});
              setCanvas(function (prev) { return applyOpsLocal(prev, [{ op: 'node.update', id: item.nodeId, patch: live }]); });
              continue;
            }
            finalizedRef.current[key] = true;
            const node = findNode(item.nodeId);
            if (!node || !node.job || node.job.jobId !== item.jid) continue;
            enqueue([{
              op: 'node.update', id: item.nodeId,
              patch: jobPatch(res, item.jid, { lost: tRef.current('jobLost'), failed: tRef.current('runFailed') }),
            }]);
          }
        };
        void tick();
        const timer = setInterval(function () { void tick(); }, JOB_POLL_MS);
        return function () { stopped = true; clearInterval(timer); };
      }, [runningKey, enqueue]);
      // ---------- 滚轮缩放（原生监听，preventDefault 生效） ----------
      useEffect(function () {
        const stage = stageRef.current;
        if (!stage || !stage.addEventListener) return undefined;
        const onWheel = function (event) {
          event.preventDefault();
          const rect = stage.getBoundingClientRect();
          const view = canvasRef.current.view || { x: 0, y: 0, k: 1 };
          const next = zoomAt(view, event.clientX - rect.left, event.clientY - rect.top,
            num(view.k, 1) * Math.exp(-event.deltaY * 0.0015));
          setCanvas(function (prev) { return Object.assign({}, prev, { view: next }); });
          scheduleViewSave();
        };
        stage.addEventListener('wheel', onWheel, { passive: false });
        return function () { stage.removeEventListener('wheel', onWheel, { passive: false }); };
      }, [status, scheduleViewSave]);
      // ---------- 焦点归属 + 键盘（Delete 删除 / 0 复位 / Esc 取消） ----------
      useEffect(function () {
        if (typeof document === 'undefined' || !document.addEventListener) return undefined;
        const onPointerDown = function (event) {
          const root = rootRef.current;
          activeRef.current = !!(root && event.target && root.contains && root.contains(event.target));
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        return function () { document.removeEventListener('pointerdown', onPointerDown, true); };
      }, []);
      useEffect(function () {
        if (typeof window === 'undefined' || !window.addEventListener) return undefined;
        const onKeyDown = function (event) {
          const target = event.target;
          const tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
          const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' ||
            (target && target.isContentEditable === true);
          if (event.key === 'Escape') {
            if (!activeRef.current) return;
            setMenu(null); setDrawer(''); setLink(null);
            linkingRef.current = null; linkTargetRef.current = null;
            return;
          }
          if (typing || !activeRef.current) return;
          if ((event.key === 'Delete' || event.key === 'Backspace') && selectionRef.current.length > 0 && !editingRef.current) {
            event.preventDefault();
            const ids = selectionRef.current.slice();
            setSelection([]); setEditing(null);
            enqueue(ids.map(function (id) { return { op: 'node.remove', id: id }; }));
            return;
          }
          if (event.key === '0') {
            event.preventDefault();
            setView({ x: 0, y: 0, k: 1 });
          }
        };
        window.addEventListener('keydown', onKeyDown);
        return function () { window.removeEventListener('keydown', onKeyDown); };
      }, [enqueue]);
      useEffect(function () {
        return function () {
          if (viewTimerRef.current) clearTimeout(viewTimerRef.current);
          if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
        };
      }, []);
      // ---------- 打开画布后自动适配视图（只改本地，不写盘） ----------
      useEffect(function () {
        if (status !== 'ready' || !autoFitRef.current) return undefined;
        autoFitRef.current = false;
        const timer = setTimeout(function () {
          const nodes = listOf(canvasRef.current.nodes);
          if (nodes.length === 0) return;
          const rect = stageRect();
          const width = num(rect.width, 0);
          const height = num(rect.height, 0);
          if (width < 60 || height < 60) return;
          setCanvas(function (prev) { return Object.assign({}, prev, { view: fitView(nodes, width, height, PAD) }); });
        }, 60);
        return function () { clearTimeout(timer); };
      }, [status, project && project.id]);
      // ---------- 项目 ----------
      const createProject = useCallback(async function () {
        if (creating) return;
        setCreating(true); setError('');
        try {
          const res = await api.post('/projects', { name: tRef.current('untitled') });
          const created = res && res.project ? res.project : null;
          if (!created || !created.id) throw new Error(tRef.current('loadFailed'));
          setProjects(function (prev) {
            const item = {
              id: created.id, name: created.name || tRef.current('untitled'),
              rev: num(created.rev, 0), updatedAt: num(created.updatedAt, Date.now()),
            };
            return [item].concat(prev.filter(function (entry) { return entry.id !== item.id; }));
          });
          await loadProject(created.id);
        } catch (err) {
          setStatus(function (prev) { return prev === 'ready' ? 'ready' : 'error'; });
          setError(msgOf(err));
        } finally { setCreating(false); }
      }, [creating, loadProject]);
      const switchProject = function (projectId) {
        const current = projectRef.current;
        if (!projectId || (current && current.id === projectId)) return;
        setStatus('loading');
        void loadProject(projectId);
      };
      const retryAll = function () { setReloadKey(function (prev) { return prev + 1; }); };
      const retrySave = function () {
        const current = projectRef.current;
        if (!current || !current.id) { retryAll(); return; }
        if (pendingRef.current.length === 0) void loadProject(current.id); else void flush();
      };
      // ---------- 节点操作 ----------
      const removeNode = function (nodeId) {
        setSelection(function (prev) { return prev.filter(function (id) { return id !== nodeId; }); });
        if (editingRef.current === nodeId) setEditing(null);
        enqueue([{ op: 'node.remove', id: nodeId }]);
      };
      const moveNodeLocal = function (nodeId, x, y) {
        draggingRef.current = nodeId;
        setCanvas(function (prev) {
          return Object.assign({}, prev, {
            nodes: prev.nodes.map(function (node) { return node.id === nodeId ? Object.assign({}, node, { x: x, y: y }) : node; }),
          });
        });
      };
      const finishMove = function (nodeId) {
        draggingRef.current = null;
        const node = findNode(nodeId);
        if (node) enqueue([{ op: 'node.move', id: nodeId, x: num(node.x, 0), y: num(node.y, 0) }], false);
      };
      const startEdit = function (nodeId) { setSelection([nodeId]); setEditing(nodeId); };
      const saveText = function (nodeId, text) {
        setEditing(null);
        const node = findNode(nodeId);
        if (!node || String(node.text || '') === String(text || '')) return;
        patchNode(nodeId, { text: text });
      };
      const updateParams = function (nodeId, patch) {
        const node = findNode(nodeId);
        if (!node) return;
        patchNode(nodeId, {
          params: Object.assign({ channel: 'auto', ratio: '3:4', model: '', count: 1, refs: [] }, node.params || {}, patch),
        });
      };
      const generate = async function (nodeId) {
        const node = findNode(nodeId);
        if (!node || node.type !== 'gen') return;
        const nodes = canvasRef.current.nodes;
        const edges = canvasRef.current.edges;
        const prompt = resolveGenPrompt(node, nodes, edges);
        if (!prompt) { setError(tRef.current('noPrompt')); return; }
        const params = node.params || {};
        const current = projectRef.current;
        setError('');
        try {
          const res = await api.post('/gen', {
            projectId: current && current.id ? current.id : undefined,
            nodeId: node.id, prompt: prompt,
            channel: params.channel || 'auto', ratio: params.ratio || '3:4',
            model: params.model || '', count: num(params.count, 1),
            refs: resolveGenRefs(node, nodes, edges),
          });
          const jid = res && typeof res.jobId === 'string' ? res.jobId : '';
          if (!jid) throw new Error(tRef.current('runFailed'));
          patchNode(node.id, { job: { jobId: jid, status: 'queued', progress: 0, channel: res.channel || '' } });
        } catch (err) {
          const message = msgOf(err);
          setError(message);
          patchNode(node.id, { job: { jobId: (node.job && node.job.jobId) || '', status: 'error', error: message } });
        }
      };
      const expandCard = async function (nodeId) {
        const node = findNode(nodeId);
        if (!node || !node.cardId) return;
        try {
          const res = await api.post('/cards/compose', { cardId: node.cardId });
          patchNode(node.id, { text: res && typeof res.text === 'string' ? res.text : '' });
        } catch (err) { setError(msgOf(err)); }
      };
      const genFromCard = function (nodeId) {
        const node = findNode(nodeId);
        if (!node) return;
        const genNode = newNode('gen', num(node.x, 0) + nodeSize(node).w + 60, num(node.y, 0), tRef.current('nodeGen'));
        genNode.text = typeof node.text === 'string' ? node.text : '';
        setSelection([genNode.id]);
        enqueue([
          { op: 'node.add', node: genNode },
          { op: 'edge.add', edge: { id: uid('e'), from: { node: node.id, port: 'text' }, to: { node: genNode.id, port: 'text' } } },
        ]);
      };
      // ---------- 卡片详情弹层 ----------
      const openCardDetail = async function (nodeId) {
        const node = findNode(nodeId);
        if (!node || !node.cardId) return;
        const cached = node.ui && node.ui.card && node.ui.card.full;
        setCardDetail({
          nodeId: node.id, card: cached || { id: node.cardId, name: node.title, promptText: node.text },
          fallbackText: node.text || '', loading: !cached, error: '', copied: false,
        });
        if (cached) return;
        try {
          const res = await api.get('/cards/' + encodeURIComponent(node.cardId));
          const card = res && res.card ? res.card : null;
          setCardDetail(function (prev) {
            if (!prev || prev.nodeId !== node.id) return prev;
            return Object.assign({}, prev, { card: card || prev.card, loading: false });
          });
          if (card) {
            const digest = cardDigest(card);
            digest.full = true;
            patchNode(node.id, { ui: Object.assign({}, node.ui || {}, { card: digest, tags: digest.tags.slice(0, 4) }) });
          }
        } catch (err) {
          setCardDetail(function (prev) {
            return prev ? Object.assign({}, prev, { loading: false, error: msgOf(err) }) : prev;
          });
        }
      };
      const closeCardDetail = function () { setCardDetail(null); };
      const copyText = function (text) {
        const value = typeof text === 'string' ? text : '';
        if (!value) return;
        const done = function () {
          setCardDetail(function (prev) { return prev ? Object.assign({}, prev, { copied: true }) : prev; });
          setTimeout(function () {
            setCardDetail(function (prev) { return prev ? Object.assign({}, prev, { copied: false }) : prev; });
          }, 1600);
        };
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(value).then(done).catch(function () { done(); });
            return;
          }
        } catch (_) { /* 回落 */ }
        done();
      };
      // ---------- 拖图设参考图（素材 / 库抽屉 → 生成节点） ----------
      const readDragUrl = function (event) {
        const dt = event && event.dataTransfer;
        if (dt) {
          try {
            const custom = dt.getData(REF_MIME);
            if (custom) return custom;
            const plain = dt.getData('text/uri-list') || dt.getData('text/plain');
            if (plain) return String(plain).split('\n')[0].trim();
          } catch (_) { /* dragover 阶段部分浏览器禁止读数据 */ }
        }
        return dragUrlRef.current || '';
      };
      const startImageDrag = function (event, url) {
        if (!url) return;
        dragUrlRef.current = url;
        setDragUrl(url);
        setNotice('');
        const dt = event && event.dataTransfer;
        if (!dt) return;
        try {
          dt.effectAllowed = 'copy';
          dt.setData(REF_MIME, url);
          dt.setData('text/uri-list', url);
          dt.setData('text/plain', url);
        } catch (_) { /* noop */ }
      };
      const endImageDrag = function () {
        dragUrlRef.current = '';
        setDragUrl('');
        setDropTarget('');
      };
      /** 给 gen 节点加参考图（去重、上限 8）。 */
      const addRefToGen = function (nodeId, url) {
        const node = findNode(nodeId);
        if (!node || node.type !== 'gen' || !url) return false;
        const params = Object.assign({ channel: 'auto', ratio: '3:4', model: '', count: 1, refs: [] }, node.params || {});
        const before = listOf(params.refs);
        if (before.indexOf(url) >= 0) {
          setNotice(tRef.current('refDup') + '（' + before.length + '/' + REF_LIMIT + '）');
          return false;
        }
        if (before.length >= REF_LIMIT) {
          setNotice(tRef.current('refFull'));
          return false;
        }
        const refs = mergeRefs(before, url, REF_LIMIT);
        patchNode(nodeId, { params: Object.assign({}, params, { refs: refs }) });
        setNotice(tRef.current('refAdded') + '（' + refs.length + '/' + REF_LIMIT + '）');
        return true;
      };
      /** ➕ 备用路径：有选中的 gen 就挂上去，没有就新建一个 gen 再挂。 */
      const addRefSmart = function (url, name) {
        if (!url) return;
        const sel = selectionRef.current;
        const target = sel.length === 1 ? findNode(sel[0]) : null;
        if (target && target.type === 'gen') { addRefToGen(target.id, url); return; }
        const center = viewCenter();
        const def = NODE_DEFAULTS.gen;
        const node = newNode('gen', center.x - def.w / 2, center.y - def.h / 2, name || tRef.current('nodeGen'));
        node.params = { channel: 'auto', ratio: '3:4', model: '', count: 1, refs: mergeRefs([], url, REF_LIMIT) };
        setSelection([node.id]);
        enqueue([{ op: 'node.add', node: node }]);
        setNotice(tRef.current('refAdded') + '（1/' + REF_LIMIT + '）');
      };
      const onNodeDragOver = function (nodeId, event) {
        const node = findNode(nodeId);
        if (!node || node.type !== 'gen') return;
        const dt = event && event.dataTransfer;
        if (dt) {
          const types = dt.types ? Array.prototype.slice.call(dt.types) : [];
          const ours = types.indexOf(REF_MIME) >= 0 || types.indexOf('text/plain') >= 0 ||
            types.indexOf('text/uri-list') >= 0 || types.length === 0;
          if (!ours) return;
          dt.dropEffect = 'copy';
        }
        if (event && event.preventDefault) event.preventDefault();
        if (dropTargetRef.current !== nodeId) setDropTarget(nodeId);
      };
      const onNodeDragLeave = function (nodeId) {
        if (dropTargetRef.current === nodeId) setDropTarget('');
      };
      const onNodeDrop = function (nodeId, event) {
        if (event && event.preventDefault) event.preventDefault();
        if (event && event.stopPropagation) event.stopPropagation();
        const url = readDragUrl(event);
        endImageDrag();
        if (url) addRefToGen(nodeId, url);
      };
      /** 兜底：直接落在画布空白处时，用世界坐标命中最近的生成节点。 */
      const onStageDragOver = function (event) {
        if (!dragUrlRef.current && !readDragUrl(event)) return;
        if (event && event.preventDefault) event.preventDefault();
      };
      const onStageDrop = function (event) {
        const url = readDragUrl(event);
        if (event && event.preventDefault) event.preventDefault();
        const point = toWorld(num(event && event.clientX, 0), num(event && event.clientY, 0));
        const nodeId = hitGenNodeAt(point, canvasRef.current.nodes);
        endImageDrag();
        if (url && nodeId) addRefToGen(nodeId, url);
      };
      // ---------- 画布交互（空白拖平移 / Shift 拖框选 / 双击建节点 / 端口拖线） ----------
      const startPan = function (event) {
        const stage = stageRef.current;
        panningRef.current = {
          pointerId: event.pointerId, sx: event.clientX, sy: event.clientY,
          view: Object.assign({}, canvasRef.current.view), moved: false,
        };
        if (stage && stage.setPointerCapture) {
          try { stage.setPointerCapture(event.pointerId); } catch (_) { /* noop */ }
        }
      };
      const onStagePointerDown = function (event) {
        const target = event.target;
        if (target && target.closest && target.closest('[data-imgc-interactive="1"]')) return;
        if (menu) setMenu(null);
        if (event.button === 1) { event.preventDefault(); startPan(event); return; }
        if (event.button !== 0) return;
        if (event.shiftKey) {
          const start = toWorld(event.clientX, event.clientY);
          marqueeRef.current = {
            pointerId: event.pointerId, sx: event.clientX, sy: event.clientY,
            x1: start.x, y1: start.y, x2: start.x, y2: start.y, moved: false,
          };
          setSelection([]);
          return;
        }
        if (selectionRef.current.length > 0) setSelection([]);
        startPan(event);
      };
      const onStagePointerMove = function (event) {
        const marquee = marqueeRef.current;
        if (marquee && marquee.pointerId === event.pointerId) {
          const point = toWorld(event.clientX, event.clientY);
          marquee.x2 = point.x;
          marquee.y2 = point.y;
          if (Math.abs(event.clientX - marquee.sx) + Math.abs(event.clientY - marquee.sy) > 2) marquee.moved = true;
          setSelection(nodesInRect(canvasRef.current.nodes, marquee));
          return;
        }
        const pan = panningRef.current;
        if (!pan || pan.pointerId !== event.pointerId) return;
        const dx = event.clientX - pan.sx;
        const dy = event.clientY - pan.sy;
        if (Math.abs(dx) + Math.abs(dy) > 2) pan.moved = true;
        setCanvas(function (prev) {
          return Object.assign({}, prev, { view: { x: pan.view.x + dx, y: pan.view.y + dy, k: pan.view.k } });
        });
      };
      const onStagePointerUp = function (event) {
        if (linkingRef.current) { linkingRef.current = null; linkTargetRef.current = null; setLink(null); }
        const marquee = marqueeRef.current;
        if (marquee && marquee.pointerId === event.pointerId) {
          marqueeRef.current = null;
          if (marquee.moved) setSelection(nodesInRect(canvasRef.current.nodes, marquee));
          return;
        }
        const pan = panningRef.current;
        if (!pan || pan.pointerId !== event.pointerId) return;
        panningRef.current = null;
        try {
          if (stageRef.current && stageRef.current.releasePointerCapture) stageRef.current.releasePointerCapture(event.pointerId);
        } catch (_) { /* noop */ }
        if (pan.moved) scheduleViewSave();
      };
      const onStageDoubleClick = function (event) {
        const target = event.target;
        if (target && target.closest && target.closest('[data-imgc-interactive="1"]')) return;
        const rect = stageRect();
        const point = screenToWorld(event.clientX - num(rect.left, 0), event.clientY - num(rect.top, 0), canvasRef.current.view);
        setMenu({
          sx: clamp(event.clientX - num(rect.left, 0), 4, Math.max(4, num(rect.width, 320) - 150)),
          sy: clamp(event.clientY - num(rect.top, 0), 4, Math.max(4, num(rect.height, 320) - 190)),
          wx: point.x, wy: point.y,
        });
      };
      const createNodeFromMenu = function (type) {
        const center = menu ? { x: menu.wx, y: menu.wy } : viewCenter();
        const node = newNode(type, center.x, center.y, tRef.current(NODE_DEFAULTS[type].labelKey));
        setMenu(null);
        setSelection([node.id]);
        enqueue([{ op: 'node.add', node: node }]);
      };
      const startLink = function (node, port, event) {
        if (event.button !== 0) return;
        event.stopPropagation();
        event.preventDefault();
        const point = toWorld(event.clientX, event.clientY);
        linkingRef.current = { pointerId: event.pointerId, from: { node: node.id, port: port } };
        linkTargetRef.current = null;
        setLink({ from: { node: node.id, port: port }, wx: point.x, wy: point.y, target: null });
        setSelection([node.id]);
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch (_) { /* noop */ }
      };
      const moveLink = function (event) {
        const linking = linkingRef.current;
        if (!linking || linking.pointerId !== event.pointerId) return;
        event.stopPropagation();
        const point = toWorld(event.clientX, event.clientY);
        const hit = hitPort(collectPorts(canvasRef.current.nodes).filter(function (item) {
          return item.dir === 'in' && item.node !== linking.from.node;
        }), point.x, point.y, 18 / (num(canvasRef.current.view.k, 1) || 1));
        linkTargetRef.current = hit || null;
        setLink({ from: linking.from, wx: point.x, wy: point.y, target: hit ? { node: hit.node, port: hit.port } : null });
      };
      const endLink = function (event) {
        const linking = linkingRef.current;
        if (!linking) return;
        linkingRef.current = null;
        event.stopPropagation();
        try { event.currentTarget.releasePointerCapture(event.pointerId); } catch (_) { /* noop */ }
        const target = linkTargetRef.current;
        linkTargetRef.current = null;
        setLink(null);
        if (target && target.node && target.node !== linking.from.node) {
          enqueue([{
            op: 'edge.add',
            edge: {
              id: uid('e'), from: { node: linking.from.node, port: linking.from.port },
              to: { node: target.node, port: target.port },
            },
          }]);
        }
      };
      const setView = function (view) {
        setCanvas(function (prev) { return Object.assign({}, prev, { view: view }); });
        enqueue([{ op: 'view.set', view: view }], false);
      };
      // ---------- 抽屉数据 ----------
      const loadInto = useCallback(async function (setter, path, params) {
        setter(function (prev) { return Object.assign({}, prev, { state: 'loading', error: '' }, params); });
        const qs = Object.keys(params).filter(function (key) { return params[key]; })
          .map(function (key) { return key + '=' + encodeURIComponent(params[key]); }).join('&');
        try {
          const res = await api.get(path + (qs ? '?' + qs : ''));
          setter(function (prev) {
            return Object.assign({}, prev, { state: 'ready', error: '', items: listOf(res && res.items) });
          });
        } catch (err) {
          setter(function (prev) { return Object.assign({}, prev, { state: 'error', error: msgOf(err) }); });
        }
      }, []);
      const loadAssets = function (q, filter) { void loadInto(setAssets, '/assets', { q: q || '', source: filter || '' }); };
      const loadCards = function (q, filter) { void loadInto(setCards, '/cards', { q: q || '', tag: filter || '' }); };
      const loadSkills = useCallback(async function () {
        setSkills(function (prev) { return Object.assign({}, prev, { state: 'loading', error: '' }); });
        try {
          const res = await api.get('/skills');
          const items = listOf(res && res.items);
          setSkills(function (prev) {
            const keep = prev.sel && items.some(function (item) { return item && item.id === prev.sel; });
            return Object.assign({}, prev, {
              state: 'ready', error: '', items: items,
              sel: keep ? prev.sel : (items[0] && items[0].id ? items[0].id : ''),
            });
          });
        } catch (err) {
          setSkills(function (prev) { return Object.assign({}, prev, { state: 'error', error: msgOf(err) }); });
        }
      }, []);
      // ---------- 库（姿势 / 服装 / 脸 / 深度，分页） ----------
      const loadLibs = useCallback(async function (params) {
        const p = params || {};
        const kind = LIB_KINDS.indexOf(p.kind) >= 0 ? p.kind : (libsRef.current.kind || 'pose');
        const offset = Math.max(0, num(p.offset, 0));
        const append = offset > 0;
        const query = { kind: kind, q: p.q || '', group: p.group || '', offset: offset, limit: LIB_PAGE };
        setLibs(function (prev) {
          return append
            ? Object.assign({}, prev, { loadingMore: true, error: '' })
            : Object.assign({}, prev, {
              state: 'loading', error: '', kind: kind, q: query.q, group: query.group,
              items: [], groups: [], total: 0, sel: '', loadingMore: false,
            });
        });
        try {
          const res = await api.get(libsQuery(query));
          setLibs(function (prev) {
            const page = libPage(append ? prev : null, res, kind, offset);
            return Object.assign({}, prev, {
              state: 'ready', error: '', loadingMore: false,
              items: page.items, total: page.total, groups: page.groups,
              sel: page.items.some(function (item) { return item.id === prev.sel; }) ? prev.sel : '',
            });
          });
        } catch (err) {
          setLibs(function (prev) {
            return Object.assign({}, prev, { state: prev.items.length ? 'ready' : 'error', error: msgOf(err), loadingMore: false });
          });
        }
      }, []);
      const libState = function () { return libsRef.current; };
      const reloadLibs = function (patch) {
        const prev = libState();
        void loadLibs(Object.assign({ kind: prev.kind, q: prev.q, group: prev.group, offset: 0 }, patch || {}));
      };
      const openDrawer = function (mode) {
        const next = drawerRef.current === mode ? '' : mode;
        setDrawer(next);
        if (next === 'assets') loadAssets(assetsRef.current.q, assetsRef.current.filter);
        else if (next === 'cards') loadCards(cardsRef.current.q, cardsRef.current.filter);
        else if (next === 'libs') {
          const prev = libsRef.current;
          if (prev.items.length > 0) return;
          void loadLibs({ kind: prev.kind || 'pose', q: prev.q, group: prev.group, offset: 0 });
        } else if (next === 'skills') void loadSkills();
      };
      const onSearch = function (setter, loader, ref) {
        return function (value) {
          setter(function (prev) { return Object.assign({}, prev, { q: value }); });
          if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
          searchTimerRef.current = setTimeout(function () {
            searchTimerRef.current = null;
            loader(value, ref.current.filter);
          }, 350);
        };
      };
      const onLibSearch = function (value) {
        setLibs(function (prev) { return Object.assign({}, prev, { q: value }); });
        if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
        searchTimerRef.current = setTimeout(function () {
          searchTimerRef.current = null;
          const prev = libState();
          void loadLibs({ kind: prev.kind, q: value, group: prev.group, offset: 0 });
        }, 350);
      };
      const insertAsset = function (asset) {
        if (!asset || !asset.url) return;
        const center = viewCenter();
        const def = NODE_DEFAULTS.image;
        const node = newNode('image', center.x - def.w / 2, center.y - def.h / 2, asset.name || tRef.current('nodeImage'));
        node.image = { url: asset.url, width: num(asset.width, 0), height: num(asset.height, 0) };
        setSelection([node.id]);
        enqueue([{ op: 'node.add', node: node }]);
      };
      const insertImageUrl = function (url, name) {
        if (!url) return;
        const center = viewCenter();
        const def = NODE_DEFAULTS.image;
        const node = newNode('image', center.x - def.w / 2, center.y - def.h / 2, name || tRef.current('nodeImage'));
        node.image = { url: url, width: 0, height: 0 };
        setSelection([node.id]);
        enqueue([{ op: 'node.add', node: node }]);
      };
      /** 插入 card 节点（卡名 + 摘要快照写进 ui.card）。 */
      const insertCardNode = function (card) {
        if (!card || !card.id) return;
        const center = viewCenter();
        const def = NODE_DEFAULTS.card;
        const node = newNode('card', center.x - def.w / 2, center.y - def.h / 2, card.name || tRef.current('nodeCard'));
        const digest = cardDigest(card);
        node.cardId = card.id;
        node.text = typeof card.promptText === 'string' ? card.promptText : '';
        node.ui = { tags: digest.tags.slice(0, 4), card: digest };
        setSelection([node.id]);
        enqueue([{ op: 'node.add', node: node }]);
      };
      /** 把卡片填进当前选中的 gen 节点（走 /cards/compose 拼好正文）。 */
      const fillGenWithCard = async function (card) {
        if (!card || !card.id) return;
        const sel1 = selectionRef.current;
        const target = sel1.length === 1 ? findNode(sel1[0]) : null;
        if (!target || target.type !== 'gen') { setError(tRef.current('noGenTarget')); return; }
        try {
          const res = await api.post('/cards/compose', { cardId: card.id });
          patchNode(target.id, { text: res && typeof res.text === 'string' && res.text ? res.text : (card.promptText || '') });
        } catch (err) { setError(msgOf(err)); }
      };
      const exportSkill = async function (skillId) {
        if (!skillId) return;
        setSkills(function (prev) { return Object.assign({}, prev, { exporting: true, exportError: '', exported: '' }); });
        try {
          const res = await api.post('/skills/' + encodeURIComponent(skillId) + '/export', {});
          setSkills(function (prev) {
            return Object.assign({}, prev, { exporting: false, exported: (res && res.path) || 'OK' });
          });
        } catch (err) {
          setSkills(function (prev) { return Object.assign({}, prev, { exporting: false, exportError: msgOf(err) }); });
        }
      };
      const distillScan = async function () {
        setSkills(function (prev) { return Object.assign({}, prev, { scanning: true, scanError: '', scan: null }); });
        try {
          const res = await api.post('/distill/scan', { source: 'all' });
          const candidates = res && res.candidates ? res.candidates : {};
          setSkills(function (prev) {
            return Object.assign({}, prev, {
              scanning: false,
              scan: { cards: listOf(candidates.cards).length, skills: listOf(candidates.skills).length },
            });
          });
        } catch (err) {
          setSkills(function (prev) { return Object.assign({}, prev, { scanning: false, scanError: msgOf(err) }); });
        }
      };
      // ---------- 渲染 ----------
      const view = canvas.view || { x: 0, y: 0, k: 1 };
      let saveLabel = t('saveIdle');
      if (save === 'saving') saveLabel = t('saveSaving');
      else if (save === 'saved') saveLabel = t('saveSaved');
      else if (save === 'error') saveLabel = t('saveFailed');
      else if (save === 'stale') saveLabel = t('saveStale');
      const shell = function (body) {
        return d('imgc-root', { ref: rootRef }, [
          h('style', { key: 'imgc-css' }, CSS),
          h(TopBar, {
            key: 'top', t: t, projects: projects, project: project, creating: creating, health: health,
            drawer: drawer, saveState: save, saveLabel: saveLabel,
            onSwitch: switchProject, onCreate: createProject, onDrawer: openDrawer,
            onFit: function () {
              const rect = stageRect();
              setView(fitView(canvasRef.current.nodes, num(rect.width, 320), num(rect.height, 320), PAD));
            },
            onReset: function () { setView({ x: 0, y: 0, k: 1 }); },
          }),
          body,
        ]);
      };
      if (status === 'loading') {
        return shell(d('imgc-center', null, d('imgc-loading', null, t('loading'))));
      }
      if (status === 'error') {
        return shell(d('imgc-center', null, d('imgc-card', null, [
          d('imgc-card-title', { key: 't' }, t('loadFailed')),
          d('imgc-card-desc', { key: 'd' }, error || ''),
          b('imgc-btn imgc-btn-primary', { key: 'r', onClick: retryAll }, t('retry')),
        ])));
      }
      if (status === 'empty') {
        return shell(d('imgc-center', null, d('imgc-card', null, [
          d('imgc-card-title', { key: 't' }, t('emptyTitle')),
          d('imgc-card-desc', { key: 'd' }, t('emptyDesc')),
          b('imgc-btn imgc-btn-primary', { key: 'c', disabled: creating, onClick: createProject },
            creating ? t('loading') : t('createCanvas')),
        ])));
      }
      const nodeViews = canvas.nodes.map(function (node) {
        return h(NodeCard, {
          key: node.id, node: node, t: t, scale: num(view.k, 1) || 1,
          selection: selection, editingId: editing, link: link,
          onSelect: function (nodeId) { setSelection([nodeId]); },
          onRemove: removeNode, onMove: moveNodeLocal, onMoveEnd: finishMove,
          onStartEdit: startEdit, onCancelEdit: function () { setEditing(null); },
          onSaveText: saveText, onParams: updateParams,
          onGenerate: function (nodeId) { void generate(nodeId); },
          onExpandCard: function (nodeId) { void expandCard(nodeId); },
          onCardDetail: function (nodeId) { void openCardDetail(nodeId); },
          onGenFromCard: genFromCard,
          onPortDown: startLink, onPortMove: moveLink, onPortUp: endLink,
          dropTarget: dropTarget,
          onNodeDragOver: onNodeDragOver, onNodeDragLeave: onNodeDragLeave, onNodeDrop: onNodeDrop,
        });
      });
      const genSelected = (function () {
        if (selection.length !== 1) return null;
        const node = findNode(selection[0]);
        return node && node.type === 'gen' ? node : null;
      })();
      let drawerView = null;
      if (drawer) {
        drawerView = h(Drawer, {
          key: 'drawer', t: t, mode: drawer,
          state: drawer === 'assets' ? assets
            : (drawer === 'cards' ? cards : (drawer === 'libs' ? libs : skills)),
          hasGenTarget: !!genSelected,
          onClose: function () { setDrawer(''); },
          onSearch: drawer === 'assets' ? onSearch(setAssets, loadAssets, assetsRef)
            : (drawer === 'cards' ? onSearch(setCards, loadCards, cardsRef) : onLibSearch),
          onFilter: function (value) {
            if (drawer === 'assets') loadAssets(assetsRef.current.q, value);
            else loadCards(cardsRef.current.q, value);
          },
          onReload: function () {
            if (drawer === 'assets') loadAssets(assetsRef.current.q, assetsRef.current.filter);
            else if (drawer === 'cards') loadCards(cardsRef.current.q, cardsRef.current.filter);
            else if (drawer === 'libs') reloadLibs();
            else void loadSkills();
          },
          onInsertAsset: insertAsset,
          onInsertCard: insertCardNode,
          onFillGen: function (card) { void fillGenWithCard(card); },
          onLibKind: function (kind) { reloadLibs({ kind: kind }); },
          onLibGroup: function (group) { reloadLibs({ group: group }); },
          onLibMore: function () {
            const prev = libsRef.current;
            void loadLibs({ kind: prev.kind, q: prev.q, group: prev.group, offset: prev.items.length });
          },
          onLibInsert: function (item) { insertImageUrl(item.thumb || item.img, item.name || t('nodeImage')); },
          onDragImage: startImageDrag,
          onDragEnd: endImageDrag,
          onAddRef: function (url, name) { addRefSmart(url, name); },
          onSelectSkill: function (id) {
            setSkills(function (prev) {
              return Object.assign({}, prev, { sel: id, exported: '', exportError: '', scan: null, scanError: '' });
            });
          },
          onExportSkill: function (id) { void exportSkill(id); },
          onScan: function () { void distillScan(); },
        });
      }
      const box = marqueeRef.current;
      let marqueeStyle = null;
      if (box) {
        const a = worldToScreen(Math.min(box.x1, box.x2), Math.min(box.y1, box.y2), view);
        const c = worldToScreen(Math.max(box.x1, box.x2), Math.max(box.y1, box.y2), view);
        marqueeStyle = {
          left: a.x + 'px', top: a.y + 'px',
          width: Math.max(0, c.x - a.x) + 'px', height: Math.max(0, c.y - a.y) + 'px',
        };
      }
      return shell(d('imgc-stage' + (panningRef.current ? ' imgc-panning' : ''), {
        ref: stageRef,
        style: {
          backgroundPosition: view.x + 'px ' + view.y + 'px',
          backgroundSize: (GRID_STEP * view.k) + 'px ' + (GRID_STEP * view.k) + 'px',
        },
        onPointerDown: onStagePointerDown,
        onPointerMove: onStagePointerMove,
        onPointerUp: onStagePointerUp,
        onPointerCancel: onStagePointerUp,
        onDoubleClick: onStageDoubleClick,
        onDragOver: onStageDragOver,
        onDrop: onStageDrop,
      }, [
        d('imgc-world', { key: 'world', style: { transform: 'translate(' + view.x + 'px, ' + view.y + 'px) scale(' + view.k + ')' } }, [
          h(Wires, { key: 'wires', t: t, nodes: canvas.nodes, edges: canvas.edges, scale: num(view.k, 1) || 1, link: link }),
          nodeViews,
          h(EdgeActions, {
            key: 'edges', t: t, nodes: canvas.nodes, edges: canvas.edges, scale: num(view.k, 1) || 1,
            onRemoveEdge: function (id) { enqueue([{ op: 'edge.remove', id: id }]); },
          }),
        ]),
        marqueeStyle ? d('imgc-marquee', { key: 'marquee', style: marqueeStyle }) : null,
        menu ? h(NodeMenu, { key: 'menu', t: t, x: menu.sx, y: menu.sy, onPick: createNodeFromMenu }) : null,
        dragUrl ? d('imgc-drag-hint', { key: 'draghint' }, t('dragHint')) : null,
        drawerView,
        error ? d('imgc-errorbar', { key: 'err', 'data-imgc-interactive': '1' }, [
          sp('imgc-errorbar-text', { key: 'msg' }, error),
          b('imgc-btn imgc-btn-sm', { key: 'save', onClick: retrySave }, t('retrySave')),
          b('imgc-btn imgc-btn-sm', {
            key: 'load',
            onClick: function () {
              setError('');
              const current = projectRef.current;
              if (current && current.id) void loadProject(current.id);
            },
          }, t('retryLoad')),
          b('imgc-icon-btn', { key: 'x', title: t('close'), onClick: function () { setError(''); } }, '×'),
        ]) : null,
        notice ? d('imgc-notice', { key: 'notice', 'data-imgc-interactive': '1' }, [
          sp('imgc-notice-text', { key: 't' }, notice),
          b('imgc-icon-btn', { key: 'x', title: t('close'), onClick: function () { setNotice(''); } }, '×')]) : null,
        cardDetail ? h(CardModal, {
          key: 'card-modal', t: t, card: cardDetail.card, fallbackText: cardDetail.fallbackText,
          loading: cardDetail.loading, error: cardDetail.error, copied: cardDetail.copied,
          onCopy: copyText, onClose: closeCardDetail,
        }) : null,
      ]));
    }

    // ============================================================ 面板：同源 iframe 承载 /imgcanvas/app
    function Panel(props) {
      const t = makeT(props && props.t);
      const frameRef = useRef(null);
      const [frame, setFrame] = useState('loading');
      const [frameError, setFrameError] = useState(null);
      const [attempt, setAttempt] = useState(0);
      const aliveRef = useRef(true);
      const src = attempt === 0 ? APP_URL : APP_URL + '&r=' + attempt;
      /** 404 / 空文档 / JSON 报错页 → 探一次真实状态码，决定文案。 */
      const probe = async function () {
        let status = 0;
        try { const res = await fetch(APP_URL, { credentials: 'same-origin', cache: 'no-store' }); status = res.status; } catch (_) { status = 0; }
        if (!aliveRef.current) return;
        setFrame('error');
        setFrameError({ kind: status === 404 ? 'missing' : (status === 0 ? 'offline' : 'http'), status: status });
      };
      const onFrameLoad = function () {
        if (!aliveRef.current) return;
        let ok = true;
        try {
          const doc = frameRef.current && frameRef.current.contentDocument;
          if (doc) {
            const body = doc.body ? String(doc.body.textContent || '').trim() : '';
            const title = doc.title ? String(doc.title).trim() : '';
            const head = body.slice(0, 240);
            const looksJson = head.charAt(0) === '{' && /"ok"|error|not\s*found|404/i.test(head);
            const looks404 = /404|Cannot GET|Not Found/i.test(head) && body.length < 2000;
            if ((!body && !title) || looksJson || looks404) ok = false;
          }
        } catch (_) { ok = true; /* 跨域读不到就当成功 */ }
        if (ok) { setFrame('ready'); setFrameError(null); return; }
        void probe();
      };
      const reloadFrame = function () {
        setFrame('loading'); setFrameError(null);
        const el = frameRef.current;
        if (el) {
          try {
            if (el.contentWindow && el.contentWindow.location) { el.contentWindow.location.reload(); return; }
          } catch (_) { /* 跨不过去就换 src 重挂 */ }
          try { el.src = el.src; return; } catch (_) { /* noop */ }
        }
        setAttempt(function (n) { return n + 1; });
      };
      const openBig = function () {
        try { if (typeof window !== 'undefined' && typeof window.open === 'function') window.open(APP_URL.replace('?embed=1', ''), '_blank'); } catch (_) { /* noop */ }
      };
      // 8 秒兜底：还没 load 就判失败（并探状态码区分 404）
      useEffect(function () {
        aliveRef.current = true;
        if (frame === 'ready') return function () { aliveRef.current = false; };
        const timer = setTimeout(function () {
          if (!aliveRef.current) return;
          setFrame(function (prev) { return prev === 'ready' ? prev : 'error'; });
          void probe();
        }, FRAME_TIMEOUT_MS);
        return function () { aliveRef.current = false; clearTimeout(timer); };
      }, [frame, attempt]);
      const info = frameError || {};
      const message = info.kind === 'missing' ? t('frameMissing')
        : (info.kind === 'http' ? t('frameHttp', { status: num(info.status, 0) })
          : (info.kind === 'offline' ? t('frameOffline') : t('frameTimeout')));
      const bar = d('imgc-app-bar', { key: 'bar' }, [
        sp('imgc-app-title', { key: 'title', title: t('desc') }, t('title')),
        b('imgc-btn imgc-btn-sm', { key: 'reload', title: t('reload'), onClick: reloadFrame }, t('reload')),
        b('imgc-btn imgc-btn-sm', { key: 'full', title: t('openBig'), onClick: openBig }, t('openBig')),
      ]);
      const overlay = frame === 'loading'
        ? d('imgc-app-skeleton', { key: 'skel' }, [
          d('imgc-skel-bar', { key: 'b1', style: { width: '52%' } }),
          d('imgc-skel-bar', { key: 'b2', style: { width: '78%' } }),
          d('imgc-skel-bar', { key: 'b3', style: { width: '64%' } }),
          d('imgc-app-note', { key: 'note' }, t('frameLoading')),
        ])
        : (frame === 'error' ? d('imgc-app-error', { key: 'err' }, [
          d('imgc-app-error-title', { key: 'ttl' }, t('frameFailed')),
          d('imgc-app-error-msg', { key: 'msg' }, message),
          d('imgc-app-url', { key: 'url' }, t('frameUrl') + '：' + APP_URL),
          d('imgc-row', { key: 'act' }, [
            b('imgc-btn imgc-btn-primary imgc-btn-sm', { key: 'retry', onClick: reloadFrame }, t('retry')),
            b('imgc-btn imgc-btn-sm', { key: 'big', onClick: openBig }, t('openNewWindow')),
          ]),
          d('imgc-app-url', { key: 'node' }, [
            sp(null, { key: 'lbl' }, t('frameMissingHint') + ' '),
            h('a', { key: 'a', href: NODE_URL, target: '_blank', rel: 'noopener', className: 'imgc-link' }, t('openNodeCanvas')),
          ]),
        ]) : null);
      return d('imgc-app-root', null, [
        h('style', { key: 'imgc-css' }, CSS),
        bar,
        d('imgc-app-body', { key: 'body' }, [
          h('iframe', {
            key: 'frame', ref: frameRef, className: 'imgc-frame', src: src, title: t('title'),
            allow: 'clipboard-read; clipboard-write',
            onLoad: onFrameLoad, onError: function () { void probe(); },
          }),
          overlay,
        ]),
      ]);
    }

    // ============================================================ 渲染兜底（异常不白屏）
    let CachedBoundary = null;
    function getBoundary() {
      if (CachedBoundary) return CachedBoundary;
      CachedBoundary = class ImgCanvasBoundary extends React.Component {
        constructor(boundaryProps) {
          super(boundaryProps);
          this.state = { failed: false, message: '' };
        }
        static getDerivedStateFromError(err) {
          return { failed: true, message: err && err.message ? err.message : String(err) };
        }
        componentDidCatch(err) {
          if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
            console.error('[imgcanvas] panel crashed', err);
          }
        }
        render() {
          const t = typeof this.props.t === 'function' ? this.props.t : makeT(null);
          if (!this.state.failed) return this.props.children;
          return d('imgc-root imgc-center', null, [
            h('style', { key: 'imgc-css' }, CSS),
            d('imgc-card', { key: 'card' }, [
              d('imgc-card-title', { key: 't' }, t('crashTitle')),
              d('imgc-card-desc', { key: 'd' }, this.state.message),
              b('imgc-btn imgc-btn-primary', {
                key: 'r', onClick: () => this.setState({ failed: false, message: '' }),
              }, t('retryRender')),
            ]),
          ]);
        }
      };
      return CachedBoundary;
    }
    function PanelShell(shellProps) {
      return h(getBoundary(), { t: makeT(shellProps && shellProps.t) }, h(Panel, shellProps));
    }

    // ============================================================ 插件入口
    const t = makeT(null);
    function apply(ctx) {
      ctx.effect(function () {
        return ctx.locale.register('imgcanvas', { zh: zh, en: en });
      }, 'imgcanvas:copy');
      ctx.effect(function () {
        return ctx.sidebarRightTabs.register({
          id: '@local/dsh-imgcanvas',
          kind: 'imgcanvas',
          priority: 'extension',
          title: function () { return t('title'); },
          guide: [{
            id: 'canvas', order: 41,
            title: function () { return t('title'); },
            description: function () { return t('desc'); },
          }],
        });
      }, 'imgcanvas:tab');
      ctx.effect(function () {
        return ctx.slots.inject('sidebar.right.pane.tab', function () {
          return ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: '@local/dsh-imgcanvas',
            locale: 'imgcanvas',
          }, PanelShell);
        });
      }, 'imgcanvas:body');
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs'],
      apply: apply,
      __test: {
        num: num, clamp: clamp, uid: uid, listOf: listOf, emptyCanvas: emptyCanvas, portList: portList,
        screenToWorld: screenToWorld, worldToScreen: worldToScreen, zoomAt: zoomAt,
        nodeSize: nodeSize, portPosition: portPosition, collectPorts: collectPorts, hitPort: hitPort,
        bezierPath: bezierPath, nodesInRect: nodesInRect, applyOpsLocal: applyOpsLocal,
        normalizeCanvas: normalizeCanvas, fitView: fitView, newNode: newNode,
        resolveGenPrompt: resolveGenPrompt, resolveGenRefs: resolveGenRefs, jobPatch: jobPatch,
        shouldReload: shouldReload, classifySaveError: classifySaveError,
        clip: clip, cardDigest: cardDigest, libsQuery: libsQuery, libPage: libPage, mergeRefs: mergeRefs,
        hitGenNodeAt: hitGenNodeAt, REF_MIME: REF_MIME,
        createApi: createApi, makeT: makeT, msgOf: msgOf, stopEvent: stopEvent,
        NODE_DEFAULTS: NODE_DEFAULTS, PORTS: PORTS, PORT_COLORS: PORT_COLORS, TYPE_ORDER: TYPE_ORDER,
        LIB_KINDS: LIB_KINDS, CARD_SUMMARY: CARD_SUMMARY, CARD_SLOTS: CARD_SLOTS, REF_LIMIT: REF_LIMIT,
        zh: zh, en: en,
        Panel: Panel, NodeCanvas: NodeCanvas, PanelShell: PanelShell,
        NodeCard: NodeCard, TopBar: TopBar, NodeMenu: NodeMenu,
        Drawer: Drawer, CardModal: CardModal, Wires: Wires, EdgeActions: EdgeActions,
        APP_URL: APP_URL, NODE_URL: NODE_URL, FRAME_TIMEOUT_MS: FRAME_TIMEOUT_MS,
      },
    };
  },
});
