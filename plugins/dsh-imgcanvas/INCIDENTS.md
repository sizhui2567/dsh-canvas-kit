# 问题记录（INCIDENTS）

这份文档记**每一次真出过的问题**：现象长什么样、为什么会这样、怎么修的、怎么防止再犯。
写给自己和下一个接手的人看——出问题时先来这里查有没有相似的，改完代码往这里补一条。

- 插件根目录：`<plugin-dir>`
- 主界面 `app/legacy.html` 是**生成物**（源 `<aigc>\infinite-canvas.html` + `tools/legacy-patch.mjs`），
  **永远别手改**，见 [INC-005](#inc-005-手改-legacyhtml-被重生成覆盖补丁丢了一条)。
- 本文里出现的行号是**当时那一版生成物**的行号，补丁一增删就会漂。
  稳的定位方式是：搜**函数名**（`addRecoveredCard` / `postSave` / `runCaption` …）或**补丁 id**（`P38`–`P43`）。

---

## 索引

| 编号 | 首次出现 | 一句话 | 严重度 | 落到的补丁 |
|---|---|---|---|---|
| [INC-001](#inc-001-角色卡弹窗在窗口不高时塌成一条线) | 2026-11-18 前 | 角色卡弹窗内容塌成一条线 / 叠在一起 | 中 | 手改 `client.js` 的 `CSS` 常量（本次仅复核） |
| [INC-002](#inc-002-画布上凭空多出图片) | 2026-11-18 00:4x | 画布上凭空多出重复的图 | 中 | `P39-queue-recover-dedupe` |
| [INC-003](#inc-003-批量下载看都不看选中一按就全量还弹一串保存窗口) | 2026-11-18 00:4x | 批量下载无视选中、全量下载、开一堆保存窗口 | 中 | `P38-download-selected`、`P41-bind-once` |
| [INC-004](#inc-004-imageid-只活在内存里存档一存就丢) | 2026-11-18 00:4x | 图片 ID 只活在内存，存盘即丢，服务端迁移是死代码 | 中 | `P40-image-id` |
| [INC-005](#inc-005-手改-legacyhtml-被重生成覆盖补丁丢了一条) | 2026-11-18 00:5x | 手改生成物的结果被重跑覆盖，守卫静默消失 | 中 | `P41-bind-once` 转正 |
| [INC-006](#inc-006-一次读档异常把整块工作区存档覆盖了) | 2026-11-18 02:1x | **138 张卡 / 11 个图集 / 3 个画布被覆盖成 50 张 0 图集** | **高** | 修 `P40` + 新增 `P42-save-guard` |
| [INC-007](#inc-007-选角色图的缩略图被压成-7px-横条) | 2026-11-18 02:19 | 「挑一张喜欢的角色图」里图全被裁成横条 | 中 | `P43-aw-pick-thumbs` |

---

## INC-001 角色卡弹窗在窗口不高时塌成一条线

**现象**：DSH 右侧栏点角色卡详情，弹窗内容缩成一条线（或几块文字叠在一起），
窗口拉高就正常，窗口矮（约 420px 高）时最明显。

**位置**：`client.js` 顶部的 `const CSS = \`...\`` 常量（约 568–589 行那种连成一片的写法）。

**根因**：弹窗是 `display:flex; flex-direction:column` 的纵向弹性布局：

```css
.imgc-modal { display:flex; flex-direction:column; width:min(680px,94vw); max-height:86vh; overflow:hidden; }
.imgc-modal-body { display:flex; flex-direction:column; gap:8px; padding:12px; overflow:auto; min-height:0; flex:1; contain:layout style paint; }
.imgc-rows { display:grid; grid-template-columns:repeat(auto-fit,minmax(290px,1fr)); align-content:start; gap:6px; flex:1; min-height:0; overflow:auto; padding:6px; contain:layout style paint; }
```

关键就是 `min-height:0` + `flex:1` + `contain` 这三样**缺一不可**：

- flex 子项默认 `min-height:auto`，内容再高就把父项顶开，`overflow:auto` 永远不触发 → 弹窗被撑破、内容互相压；
- 给了 `flex:1` 但没有 `min-height:0`，`flex` 收缩会被内容的下限挡住；
- `contain:layout style paint` 让滚动容器内的布局 / 绘制不外溢，长列表滚动时不会牵连弹窗其它部分。

**修复**：把上面三条写进 `CSS` 常量（`.imgc-modal-body` 与 `.imgc-rows` 都有）。

**验证**：用复刻弹窗 DOM 的探针页在无头浏览器里量过——
680×800 正常撑开、body 是独立滚动区、无截断；680×420 时检查器仍报
「参考图 / 来源」与 `.imgc-prompt` 文字重叠，但去掉 `contain`、把 `.imgc-prompt` 的 `max-height` 改成 `38vh`
两个对照变体结果一模一样，**说明不是这两个属性引起的**，那条重叠仍未定性（需要 F12 把窗口压到 420px 高看真实 DOM）。

**顺带记下的可访问性问题**（没改，属于"看到了但没动"）：`.imgc-btn-sm` / `.imgc-tag` 字号 11px、
复制按钮 34×20、关闭按钮 20×20，都低于常见的 44×44 点击区建议。

**教训**：这类"拉高就好、拉矮就叠"的 bug，先怀疑 `min-height:auto`；
用探针页 + 无头浏览器量数字比截图肉眼对靠谱。

---

## INC-002 画布上凭空多出图片

**现象**：生成任务完成并且已经落卡之后，某个时刻画布上同一张图变成两张（位置可能错开几十像素），
或者页面上看着是一张、实际 DOM 里两个 `.card` 节点。用户描述是"莫名其妙多出一部分图片"。

**位置**：生成队列恢复逻辑 `addRecoveredCard(it)`（约 10791–10816 行，在 `queue-boot` 那段 `<script>` 里）。

**根因**：三个独立的小错叠在一起：

1. **重复渲染**：`createCard()` 内部已经调过一次 `renderCard()`（新卡分支和 `missing` 占位卡分支各一处），
   `addRecoveredCard` 拿回 `card` 之后又 `renderCard(card)` 一次。
   `renderCard` 每调一次就 `createElement` 一个 `.card`，**从不查重**，于是同一张卡有了两个 DOM 节点。
2. **去重只认 cardIds**：`restoreQueue()` 判断"这张图是不是已经在画布上"用的是
   `(it.cardIds || []).some(cid => state.cards.some(c => String(c.id) === String(cid)))`，
   只要 `queuePatchItem` 那次回写没落到磁盘（页面被关、接口失败），下次启动 `cardIds` 还是空的 → 再恢复一张。
3. **落错画布**：`createCard` 永远 push 到当前活动画布；任务记录的 `params` 里根本没有 `canvasId`，
   所以本来属于「📥 暂存」的图会被塞进你正在看的那张画布上。

发起点：`window.queuePatchItem = function (id, patch) {...}` **返回 `undefined` 不是 Promise**，
所以 `await` 它没意义，只能靠内部防抖 flush——慢关页面就丢。

**修复**（`P39-queue-recover-dedupe`，3 处）：

- `queueItemFor()` 的 `params` 补上 `canvasId: state.activeId`；
- `addRecoveredCard` 改成按**图**去重：拿 `sameSrc(cd.dataUrl) === key` 在整个工作区里找，
  已经有一模一样的图就只把 `it.cardIds` 指过去（`queuePatchItem(it.id, { cardIds: [String(dup.id)] })`），不再新建；
- 删掉那次多余的 `renderCard(card)`；位置是 `createCard` 之后才算出来的，所以只挪已有节点：
  `world.querySelector('.card[data-id="..."]')` 改 `style.left/top`；
- `restoreQueue()` 那条 `already` 判断同步收紧。

**验证**：`tests/legacy.test.mjs` 48 项全绿；手工在页面上重放"任务完成 → 刷新 → 恢复"，
同一个 URL 只落一张卡。

**教训**：谁渲染、渲染几次，要在函数注释里写死；**去重必须按内容（图 URL / imageId）而不是按 ID**，
因为 ID 是可以被重新分配的。

---

## INC-003 批量下载看都不看选中，一按就全量还弹一串保存窗口

**现象**：在画布上选了图，点工具栏「批量下载」，结果把整张画布都下了；
而且浏览器同时弹出很多个"另存为"窗口，或者除了第一个都被拦掉。

**位置**：`downloadAllCards()`（约 4953 行）、工具栏按钮绑定（`#downloadAllBtn`）、
`downloadCard(card)`、`downloadDataUrl(dataUrl, filename)`。

**根因**：两个问题。

1. **函数里根本没读选中**：

```js
function downloadAllCards() {
  const cur = getActive();
  if (!cur || cur.cards.length === 0) { toast('当前画布为空', true); return; }
  cur.cards.forEach(c => downloadCard(c));          // ← 全量
  toast(`已触发下载 ${cur.cards.length} 张（如浏览器拦截请允许）`);
}
```

画布的选中状态只是 `state.selectedId`（`selectCard` / `clearSelection` 维护），**单选**，
而下载路径从来没读它。真正正确的写法在同页的图集查看器里（`selCards()` + `setTimeout(..., i*300)`）。

2. **同步连发** `forEach` 一串 `downloadCard`：每个都 `createElement('a')` + `a.click()` +
   `a.download = 'canvas-image-' + card.id + '.png'`。浏览器对同一页面连续的 download 有节流，
   第二个起被拦或逐个弹窗。

还有第三个隐藏问题（见 INC-005）：`$('downloadAllBtn').addEventListener` 是裸绑，
脚本二次执行（热重载 / 内嵌页再注入）时会**叠加多个监听器**，点一次跑两遍下载。

**修复**：

- `P38-download-selected`：`downloadAllCards` 改成"选中了就只下选中的，没选中才全量"，
  并且一张一张排队：`list.forEach((c, i) => setTimeout(() => downloadCard(c), i * 300))`；
- `P41-bind-once`：`exportBtn` / `downloadAllBtn` 的绑定包进
  `if (!$('x')._listener) { $('x').addEventListener(...); $('x')._listener = true; }`。

**验证**：`tests/legacy.test.mjs` 48/48；页面上选 3 张 → 只下 3 张、间隔 300ms。

**教训**：同一功能在这个页面里有**三条下载路径**（工具栏批量、图集查看器底部批量、图集查看器头部全部下载），
改一条必须回头看看另外两条是不是同一套逻辑。

---

## INC-004 imageId 只活在内存里，存档一存就丢

**现象**：给旧图补的 `imageId`（`img_时间戳_序号_随机6位`）在页面上有，一刷新就没了，下次存盘又换一批。
服务端那段"给旧图补 ID"的迁移代码也从不生效。

**位置**：页面 `buildProjectData()` / `persist()` / `createCard()` / `placeCard()` / `applyProjectData()`；
服务端 `server/legacy.mjs` 的 `ensureImageIds()`。

**根因**：ID 只在读档那一条路上补，其它路全漏：

| 环节 | 症状 |
|---|---|
| `buildProjectData()` 的 cards map | 只写 `id,x,y,w,h,dataUrl,prompt,...`，**没有 imageId** |
| `persist()` 的 slim 分支（只留最近 30 张） | 同上，也没有 |
| `createCard()` 新生图 / `missing` 占位卡 | 建卡对象里没有 imageId |
| `placeCard()` 落到别的画布那支 | 同上 |
| `applyProjectData()` 读档 | 有（手改加的），但见 INC-006 那行写错了 |

服务端 `ensureImageIds(doc)` 是**死代码**：它遍历 `canvas.cards` 后先
`if (!Array.isArray(card.imageUrls)) continue`，再要求 `typeof img === 'object'`；
可存档里的卡片字段是 `cards[].dataUrl`（**字符串**），`imageUrls` 只属于生成队列的 item → 一次都命中不了。

**修复**（`P40-image-id`，7 处）：

- 主脚本 `createCard` 前加 `var imageIdSeq = 0; function newImageId(seq){...}`，格式 `img_<Date.now()>_<序号>_<随机6位>`；
- 新卡、`missing` 占位卡、`placeCard` 落别张画布、`buildProjectData`、`persist` 的 slim 分支、`applyProjectData` 全部带上；
- 服务端**不做**迁移了（见下）：`/load` 约定原样返回，ID 补齐统一放页面读档时做。

**为什么服务端方案被回退**：试过把 `ensureImageIds` 改成按 `cards[].dataUrl` 迁移，
`tests/legacy.test.mjs` 第 2 组「`/save` 之后 `/load` 原样读回」立刻红（实际多出了 imageId 字段）；
而且为了跑迁移，`sendLoadFile` 被迫整份 `JSON.parse` 240MB 级的存档，
和原来"只校验首尾花括号、其余流式转发"的设计冲突。所以回到 `fs.createReadStream` + pre/post 分片、
`Content-Length: pre.length + st.size + post.length`，只留注释说明"ID 补齐在页面的 applyProjectData / P40"。

**教训**：**同一份数据只允许一个权威写入点**。ID 这种东西，服务端加、客户端加、两边都加，
最后必然不一致；而且"顺手迁移"会把只读接口变成写接口，测试第一个不答应。

---

## INC-005 手改 legacy.html 被重生成覆盖，补丁丢了一条

**现象**：本地改了 `app/legacy.html`（给按钮绑定加 `_listener` 守卫），跑了一次
`node tools/legacy-patch.mjs` 之后守卫整段消失，按钮又变成裸绑。

**根因**：`legacy.html` 是**生成物**——脚本每次从 `<aigc>\infinite-canvas.html` 重新生成一遍再逐条打补丁。
手改的内容不在源里、也不在补丁里，重跑就没了。当时手改的内容有两项：
`_listener` 守卫、`applyProjectData` 里的 imageId——后者因为已经写进 `P40` 活下来了，前者没有。

**修复**：把守卫正式写成补丁 `P41-bind-once`（锚点是源里那两行裸绑定），
重跑后 `✓ P41-bind-once 命中 1 处`，`node tools/legacy-patch.mjs --check` 输出"产物已是最新"。

**怎么避免**：

1. 改主界面只改 `tools/legacy-patch.mjs`，然后 `node tools/legacy-patch.mjs`；
2. 改完一定 `node tools/legacy-patch.mjs --check`，它会用同样的输入重算一遍并和磁盘产物比对；
3. `tests/gen.test.mjs` 里有一条断言"`buildLegacyHtml({})` 的产物 === `app/legacy.html`"，
   手改产物但不重跑，这条会红。

**教训**：生成物上做的任何改动，**在重跑一次之前都不算数**。

---

## INC-006 一次读档异常把整块工作区存档覆盖了

> 最严重的一次，也是唯一一次真的丢数据。留了完整复盘，因为这条的每一步都值得复现一遍。

**现象**（用户原话）：「有部分图丢失，以及所有图集，以及暂存种的图片图集也没有了」——
刷新后画布只剩 1 个，图集全空，`📥 暂存` 整个消失。

**影响范围**：3 个画布 / 138 张卡 / 11 个图集 → 被覆盖成 1 个画布 / 50 张卡 / 0 图集。

**定位过程**（这套动作以后照做）：

1. 真实存档在 `~/.dsh-imgcanvas\legacy\`：
   `workspace.json`（当前）、`queue.json`、`versions/workspace-YYYYMMDD-HHMMSS.json`（自动版本）、`llm-log.jsonl`；
2. 写个小脚本，把 `workspace.json` 和 `versions/` 下每个快照都统计一遍
   （几个画布 / 几张卡 / 几个图集 / 有没有 staging）：

| 快照 | 画布 | 卡片 | 图集 | 说明 |
|---|---|---|---|---|
| `workspace.json`（事故后） | 1 | 50 | 0 | 被写坏 |
| `workspace-20261118-022004.json` | 1 | 50 | 0 | 坏档也被存成了版本 |
| `workspace-20261118-021448.json` | 1 | 49 | 0 | 已经开始坏 |
| `workspace-20261118-002359.json` | 3 | 138 | 11 | **最后一次好状态** |
| `workspace-20261118-001605.json` | 3 | 138 | 11 | 好 |
| `workspace-20261117-235013.json` | 3 | 138 | 11 | 好 |
| `workspace-20261117-231018.json` | 3 | 138 | 11 | 好 |

→ 00:23 之后、02:14 之前，一次加载异常把整个工作区写坏了。所有卡片的 `dataUrl` 都是外链
（`inline=0`），存档本身很小，恢复没有体积问题。

**根因**：`P40` 第 6 步往 `applyProjectData` 里插的那行写错了变量：

```js
imageId: cd.imageId || ('img_' + Date.now() + '_' + idx + '_' + Math.random().toString(36).slice(2, 8)),
```

它所在的位置是 `cards: (...).filter(cd => cd.dataUrl).map(cd => ({ ... }))`——**回调只有 `cd`，没有 `idx`**。
于是每次读档都在 map 阶段抛 `ReferenceError: idx is not defined`：

1. `state.canvases` 没被赋值，页面留在"半截状态"；
2. 之后的自动存档照常触发，`buildProjectData()` 把这份半截状态序列化 → 覆盖磁盘；
3. 版本机制忠实地把坏档也存成了新版本 → 好档只剩 00:23 那一份。

**关键点：这不是"补丁写错一行"的问题，是"读档失败还允许存档"的问题。**
只要那条闸门在，同样写错一行最多让你看到一次报错，不会丢数据。

**修复**：

1. 那行改成 `imageId: cd.imageId || newImageId()`（同脚本里的函数声明，已提升）；
2. 新增 `P42-save-guard`（5 处）——自动存档闸门：
   - `var __loadPending = false;`（进了 `applyProjectData` 还没成功出来）；
   - `var __goodSave = JSON.parse(localStorage.getItem("ic_lastgood") || "null")`，记录历史上"多大"（卡片数 / 图集数）；
   - `__countCardsOf / __countSetsOf / __markGoodSave(d, allowShrink)`；
   - `postSave` 开头：`mode !== "force"` 且（`__loadPending` 或 **卡片数 < 历史基准 × 60%**）时，
     `toast` 报错 + `setSaveStatus("dirty","已拦住一次可疑保存")` + 直接 `return { status:0, r:{ ok:false, blocked:true } }`，**不写盘**；
   - `runServerSave` 成功后 `__markGoodSave(state, mode === "force")`；
   - `applyProjectData` 首行 `__loadPending = true`，正常走到末尾 `__loadPending = false; __markGoodSave({ canvases })`。
   基准只在"手动保存（force）"时才允许下降，所以真的删一堆卡片也能存——点一次保存按钮即可。

**数据恢复**（照这套做）：

1. 先把坏档复制进 `versions/` 存一份：`workspace-<ts>-before-restore.json`；
2. 以 `versions/workspace-20261118-002359.json` 为底；
3. 把"最后那份坏档里有、好快照里没有"的图找出来——按 `dataUrl` 比对；
   这次是 4 张（丢档之后新生成的），补到画布 1 右侧空白处（`x = 最大右边界 + 60`），行距 = 卡高 + 40；
4. 原子写回（写 `.tmp` 再 `rename`）；
5. 复核：`3 个画布 / 143 张 / 11 个图集`（画布1 91、画布2 10、暂存 42）。
6. **提醒用户刷新页面**（否则内存里的坏状态还会再存一次）。

**教训**：

- 自动存档必须能识别"我这份状态是残的"——`try/catch` 包住读档，失败就置脏、停止自动写盘；
- 写补丁时**锚点周围的变量作用域要读清楚**，`replaceOnce` 只保证"命中一次"，不保证"回调里真有这个变量"；
  补丁跑完至少要在真实页面上走一遍读档；
- 版本快照会连带被写坏，所以"最后一份好档"可能已经隔了很久，恢复时要想清楚新旧并集怎么做。

---

## INC-007 选角色图的缩略图被压成 7px 横条

**现象**：角色面板点「◆ 抽象成角色卡」，弹出的「挑一张喜欢的角色图 · 只抽象服装 / 头发 / 妆容」
里每张图只剩一条横着的窄条，两列、看不清；用户要求"高度能展示出来，或者在卡片上加一个按钮可以抽象"。

**位置**：`.aw-pick` / `.aw-pcard` / `.aw-pcard img` / `.aw-pcard .cap` 四条 CSS，
以及 `#awCapBtn` 的 click 里那段建网格的 JS（约 11642 行 `all.slice(0, 120).forEach(...)`）。

**实测数字**（无头 Chrome 打开真实页面，把资产弹窗打开再点按钮，量 `getBoundingClientRect`）：

| | 格子 | 图片 | 说明 |
|---|---|---|---|
| 修前 | 181 × **7** | 179 × 120 | 120px 的图被 `overflow:hidden` 裁成 7px |
| 修后 | 181 × 275 | 179 × 239 | 3:4 竖图，脸和衣服都看得全 |

**根因**：不是图片、也不是 `object-fit`，是**网格行高塌了**。
`.aw-pick` 是 `display:grid`，行高 `grid-auto-rows: auto`，而它是 `.aw-ecard`（flex 列）里
`flex:1; overflow:auto` 的**高度确定**项目。在这种容器里 `auto` 行被算成了 ~7px
（`cell.scrollHeight` 是 132，但 `getBoundingClientRect().height` 只有 6.97，图溢出被父级 `overflow:hidden` 裁掉）。

对照实验（都能证明不是别的因素）：

- `body.embed` 加不加，格子都 7px（不是内嵌模式导致）；
- 给 `img` 内联 `height:120px`：没用；
- 给格子 `min-height:132px`：有效，说明是"行"在压，不是图；
- 给网格 `grid-auto-rows: max-content`：**正常**（格子 156px）→ 定位到行高计算。

**修复**（`P43-aw-pick-thumbs`，5 处）：

- `.aw-pick` 加 `grid-auto-rows: max-content; align-items: start;`（列宽下限 140 → 150）；
- `.aw-pcard` 加 `position: relative`；
- `.aw-pcard img`：`height: auto; aspect-ratio: 3 / 4; min-height: 96px;`（原来写死 `height:120px`）；
- `.aw-pcard .cap`：两行截断 `-webkit-line-clamp: 2` + `min-height:34px`（格子高度整齐，实测全部 275）；
- 新增 `.aw-pcard .aw-go`（每张卡右下角的「◆ 抽象」按钮，`stopPropagation` 后直接 `runCaption(cd)`），
  列表上限 120 → 240，超出时在末尾提示"这里只列最近 240 张（画布上共 N 张）"。

**验证**：无头 Chrome 实测 143 个格子全部 181×275、图 179×239、按钮 57×26、无横向滚动；
`tests/legacy.test.mjs` 48/48、`tests/gen.test.mjs` 44/44。

**教训**：`grid-auto-rows: auto` 在**高度确定**的网格里不可靠，列表型网格一律给 `max-content`；
量 UI 别只看截图，`getBoundingClientRect` + `scrollHeight` 一比就知道是元素被压还是内容溢出。

---

## 机制与守卫（现在都有什么在兜底）

| 守卫 | 位置 | 拦什么 |
|---|---|---|
| 只用补丁改主界面 | `tools/legacy-patch.mjs` + `--check` + `tests/gen.test.mjs` | 手改生成物被覆盖（INC-005） |
| 绑定幂等 | `P41-bind-once`（`_listener` 标记） | 脚本二次执行时监听器叠加（INC-003） |
| 按图去重 | `P39`（`sameSrc` 比 `dataUrl`） | 恢复队列重复落卡（INC-002） |
| 单一 ID 来源 | `P40`（页面 `newImageId()`，服务端不迁移） | ID 两套、存盘消失（INC-004） |
| 存档闸门 | `P42-save-guard`（`__loadPending` + 60% 缩水线 + `force` 放行） | 读档失败 / 状态残了还去覆盖存档（INC-006） |
| 网格行高 | `P43`（`grid-auto-rows: max-content`） | 列表缩略图被压扁（INC-007） |

## 改这个插件的三条铁律

1. **主界面只改补丁**：`tools/legacy-patch.mjs` → `node tools/legacy-patch.mjs` → `node tools/legacy-patch.mjs --check`。
   补丁里用 `replaceOnce(text, from, to, label)`，它保证"命中恰好一次"，**不保证**锚点里的变量在你插入的代码里存在（INC-006 就栽在这）。
2. **改完跑测试**（全部直接 `node`，不要用 `node --test`，沙箱下会 `spawn EPERM`）：

```bash
cd "<plugin-dir>"
node tests/legacy.test.mjs     # 48 项，主界面文本契约
node tests/gen.test.mjs        # 44 项，含"产物 === 生成结果"
node tests/page.test.mjs       # 30 项
node tests/server.test.mjs     # 37 项
node tests/distill.test.mjs    # 27 项
```

3. **动数据之前先备份**：任何要写 `~/.dsh-imgcanvas/legacy/workspace.json` 的操作，
   先把当前文件复制成 `versions/workspace-<ts>-before-<原因>.json`，再动。

## 再丢一次档怎么救（速查）

```bash
# 1) 统计当前档和所有版本快照
#    每份打印：画布数 / 卡片数 / 图集数 / 有没有 staging
# 2) 挑最后一份"卡片数明显更多"的快照当底
# 3) 把坏档里多出来、好快照里没有的图按 dataUrl 找出来，并进去
# 4) 原子写回（.tmp → rename），复核计数
# 5) 让用户强刷页面（Ctrl+Shift+R），别先点保存
```

数据目录：`~/.dsh-imgcanvas\legacy\`（`workspace.json` / `queue.json` / `versions/` / `llm-log.jsonl`）。

## 追加模板

```markdown
## INC-00N 一句话现象

**现象**：用户看到什么。
**影响范围**：多少数据 / 哪些功能。
**位置**：函数名 + 补丁 id（行号会漂，别只写行号）。
**根因**：为什么会这样，带上"如果只是这样就没事，但因为…所以出问题"的那一层。
**修复**：补丁 id / 文件 / 关键代码。
**验证**：跑了什么命令、量了什么数字。
**教训**：下次怎么一眼看出这种问题。
```
