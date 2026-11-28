# 生图画布（dsh-imgcanvas）· 架构契约 v1

> 本文件是所有并行工作的**唯一事实来源**。字段名、路由、op 名、返回形状一律照这里，不得自创。
> 运行环境：Node 20+（本机 v22.18），ESM（`.mjs` / `import`），**零第三方依赖**，只用 `node:` 内置模块。

## 0. 目标

把「网页端 0 积分通道 + yunfei 中转」的生图能力，做成 DSH 插件里的**无限画布**，并且把本项目已积累的资料
**沉淀成角色卡和技能**：

- **Host 插件**：在 DSH 自己的 web server 上挂 `/imgcanvas/api/*`（画布存档 / 生图 / 素材库 / 角色卡 / 技能 / 姿势服装脸库 / 提示词库），
  并注册 12 个 agent 工具。
- **Client 插件**：右侧栏一个「生图画布」tab（kind `imgcanvas`），原生 React 画布，同源 `fetch('/imgcanvas/api/...')`。
- **独立形态**：同一份 `server/` 可被 `node server/standalone.mjs` 单独拉起，证明不绑死 DSH。

## 1. 目录与归属（写作作用域严格分离）

```
dsh-imgcanvas/
  package.json            # Lead
  cordis.patch.yml        # Lead
  index.js                # Lead：Host 插件（路由 + 12 个工具）
  client.js               # client-dev：DSH UI 插件（单文件，React.createElement，无 JSX、无构建）
  locale/{en,zh}.json     # Lead
  icon.svg                # Lead
  README.md               # Lead
  CONTRACT.md             # Lead
  server/
    store.mjs             # server-dev：画布项目存取 + rev + ops 应用
    cards.mjs             # server-dev：角色卡库
    skills.mjs            # server-dev：技能库 + 导出 SKILL.md
    libs.mjs              # server-dev：姿势 / 服装 / 脸 / 深度 库索引与检索
    prompts.mjs           # server-dev：提示词库索引 + 配方拼装（compose）
    service.mjs           # server-dev：createImgCanvas({dataDir, config}) → {handle, api}
    http.mjs              # server-dev：路由分发（node:http 风格，零依赖）
    standalone.mjs        # server-dev：node server/standalone.mjs 单独跑
    gen/
      index.mjs           # gen-dev：通道选择 + 队列 + 降级 + job 生命周期
      jimeng.mjs          # gen-dev：即梦网页端 0 积分通道（CDP，默认 127.0.0.1:9333）
      yunfei.mjs          # gen-dev：yunfei 中转 API 通道（OpenAI 兼容 /v1/images/generations）
  tools/
    distill.mjs           # distill-dev：沉淀管线（aigc 存档抽取 + prompt_lib/loop 蒸馏）
    jimeng-probe.mjs      # gen-dev：通道体检 CLI（不产生副作用）
  tests/
    server.test.mjs       # server-dev
    gen.test.mjs          # gen-dev
    client.test.mjs       # client-dev
    distill.test.mjs      # distill-dev
  data/                   # 运行时数据（插件自动创建，不进 git）
  docs/
    生图画布-功能文档.md    # Lead
```

## 2. 数据模型

### 2.1 画布 Project

```json
{
  "id": "p_20261113_2330_ab12",
  "name": "未命名画布",
  "createdAt": 1763050000000,
  "updatedAt": 1763050000000,
  "rev": 12,
  "canvas": {
    "version": 1,
    "view": { "x": 0, "y": 0, "k": 1 },
    "nodes": [],
    "edges": [],
    "groups": []
  }
}
```

### 2.2 节点（5 类）

```json
{
  "id": "n_01",
  "type": "prompt",           // prompt | image | card | gen | note
  "title": "提示词",
  "x": 100, "y": 80,
  "w": 320, "h": 180,
  "text": "",                 // prompt / note / gen 用；card 节点里存「展开后的提示词」快照
  "cardId": "c_xxx",          // card 节点：引用角色卡
  "image": { "url": "/imgcanvas/api/assets/file?path=p_xxx/a_1.png", "width": 1024, "height": 1365 },
  "params": { "channel": "auto", "ratio": "3:4", "model": "", "count": 1, "refs": [] },
  "job": { "jobId": "j_xxx", "status": "running", "progress": 42 },
  "ui": {}                    // 前端私有字段，服务端原样保存
}
```

端口（硬约定）：

| type | 入端口 | 出端口 |
|---|---|---|
| prompt | `any` | `text` |
| card | `any` | `text`、`image`（参考图） |
| gen | `text`、`image`（可多连） | `image` |
| image | `any` | `image` |
| note | — | — |

### 2.3 连线 / 分组

```json
{ "id": "e_01", "from": { "node": "n_01", "port": "text" },
                "to":   { "node": "n_02", "port": "text" } }
```

```json
{ "id": "g_01", "title": "组 1", "color": "blue", "nodeIds": ["n_01", "n_02"] }
```

`color` ∈ `blue|purple|green|orange|pink|gray`。

### 2.4 角色卡 Card

```json
{
  "id": "c_xxx",
  "name": "兔耳扑克牌少女",
  "tags": ["COS", "9:16", "手机抓拍"],
  "face": "冷白皮、鹅蛋脸、单眼皮、眼尾微挑",
  "hair": "黑色长发及腰、齐刘海",
  "makeup": "伪素颜、水光唇",
  "outfit": "黑白女仆装、蕾丝袖口、兔耳发箍",
  "pose": "半身、手抬至脸侧、头微低",
  "scene": "卧室、窗边、午后",
  "light": "直闪、硬阴影、过曝脸颊",
  "camera": "手机广角、平视略高、失焦背景",
  "styleAnchors": ["CCD 直闪", "Y2K 拼贴"],      // ≤2，硬约束
  "negative": ["手指畸形", "塑料皮肤"],
  "refs": [{ "kind": "face", "id": "faces/0123" }],   // kind ∈ face|pose|costume|depth|asset
  "template": "A",            // A 手机抓拍 / B 影棚画报 / C 二次元转译
  "promptText": "拼好的完整提示词正文",
  "source": "aigc",           // aigc|prompt_lib|loop|manual|distill
  "uses": 0,
  "createdAt": 1763050000000,
  "updatedAt": 1763050000000
}
```

### 2.5 技能 Skill

```json
{
  "id": "s_xxx",
  "name": "造梦师",
  "summary": "一句话说明",
  "systemPrompt": "角色提示词正文（可多段）",
  "steps": ["1. …", "2. …"],
  "rules": ["铁律 1 …"],
  "refs": ["26-canvas-compose-spec.md"],
  "source": "prompt_lib",
  "exportedPath": "",         // 导出成功后的 SKILL.md 绝对路径
  "createdAt": 1763050000000,
  "updatedAt": 1763050000000
}
```

### 2.6 素材 / 库条目 / 预设

```json
{ "key": "p_xxx/a_1.png", "name": "a_1.png", "source": "output", "url": "/imgcanvas/api/assets/file?path=p_xxx/a_1.png", "mtime": 0, "size": 0 }
```

`source` ∈ `output`（本项目出图）| `upload`（上传参考）| `lib`（外部库）。

```json
{ "key": "pose/0042", "name": "站姿 · 侧身", "group": "站姿", "thumb": "/imgcanvas/api/libs/pose/thumb?id=0042", "img": "/imgcanvas/api/libs/pose/img?id=0042" }
```

```json
{ "id": "pr_01", "name": "赛博女生", "text": "cyberpunk girl, neon", "createdAt": 0 }
```

## 3. HTTP API（全部挂在 `/imgcanvas/api` 前缀，JSON 进 JSON 出）

Host 负责把前缀路由交给 `service.handle(req,res)`；`service.handle` 内部按 `req.method + pathname` 分发。
`POST` 收 JSON body（上限 32MB，图片走 `/assets/upload` 的 base64）。响应 `Content-Type: application/json; charset=utf-8`。同源，不需要 CORS。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/health` | — | `{ok, version, dataDir, channels:{jimeng:{reachable, freeGate, balance, detail}, yunfei:{configured, ok}}, counts:{projects,cards,skills,assets}}` |
| GET | `/settings` | — | `{channel, ratio, assetRoot, libRoots, promptLib, jimeng:{cdpPort, genUrl}, yunfei:{baseUrl, hasKey, model}}` |
| POST | `/settings` | `{channel?, ratio?, yunfeiKey?, yunfeiBaseUrl?, jimengGenUrl?, cdpPort?}` | `{saved, settings}` |
| GET | `/projects` | — | `{items:[{id,name,updatedAt,rev,cover}]}` |
| POST | `/projects` | `{name?, from?}` | `{project}` |
| GET | `/projects/{id}` | — | `{project}` |
| GET | `/projects/{id}/meta` | — | `{rev, updatedAt}` |
| DELETE | `/projects/{id}` | — | `{ok}` |
| POST | `/projects/{id}/ops` | `{baseRev?, ops:[...]}` | `{ok, rev, canvas}`；`baseRev != 当前 rev` → 409 `{stale:true, rev}` |
| GET | `/cards` | `?q=&tag=&source=` | `{items:[card]}` |
| GET | `/cards/{id}` | — | `{card}` |
| POST | `/cards` | `{action:"save"\|"remove"\|"dup", card}` | `{ok, items}` |
| POST | `/cards/compose` | `{cardId?, fields?, template?, poseId?, costumeId?, faceId?}` | `{text, parts:[{slot, value}]}` |
| GET | `/skills` | — | `{items:[skill]}` |
| POST | `/skills` | `{action:"save"\|"remove", skill}` | `{ok, items}` |
| POST | `/skills/{id}/export` | `{dir?}` | `{ok, path}`（写 `<dir>/<id>/SKILL.md`，默认 `~/.agents/skills`） |
| GET | `/libs/{kind}` | `?q=&group=&limit=&offset=`（kind=pose\|costume\|face\|depth） | `{kind, total, groups:[], items:[libItem]}` |
| GET | `/libs/{kind}/thumb` | `?id=` | 图片字节流 |
| GET | `/libs/{kind}/img` | `?id=` | 图片字节流 |
| GET | `/prompts` | `?q=&kind=` | `{files:[{file, title, kind, count}], presets:[preset]}` |
| POST | `/prompts` | `{op:"save"\|"remove", preset}` | `{ok, presets}` |
| POST | `/gen` | `{projectId?, nodeId?, prompt, channel?, ratio?, model?, count?, refs?[]}` | `{jobId, channel}` |
| GET | `/job` | `?jid=` | `{status:"queued"\|"running"\|"done"\|"error"\|"unknown", progress, channel, outputs:[{url,width,height,path}], error?}` |
| POST | `/cancel` | `{jid}` | `{ok}` |
| GET | `/assets` | `?q=&source=&projectId=` | `{root, items:[asset]}` |
| POST | `/assets` | `{op:"rename"\|"delete"\|"upload", ...}` | `{ok, items}` |
| GET | `/assets/file` | `?path=相对路径` | 图片字节流（拒绝 `..` 与绝对路径） |
| POST | `/distill/scan` | `{source:"aigc"\|"prompt_lib"\|"loop"\|"all"}` | `{candidates:{cards:[], skills:[]}, notes:[]}` |
| POST | `/distill/apply` | `{cards?:[], skills?:[], overwrite?:bool}` | `{ok, added:{cards,skills}, skipped}` |

### 3.1 `/projects/{id}/ops` 的 op 词表（服务端唯一变更入口）

```json
[
  { "op": "node.add",    "node": { "...": "完整节点" } },
  { "op": "node.update", "id": "n_01", "patch": { "text": "..." } },
  { "op": "node.move",   "id": "n_01", "x": 10, "y": 20 },
  { "op": "node.remove", "id": "n_01" },
  { "op": "edge.add",    "edge": { "...": "完整连线" } },
  { "op": "edge.remove", "id": "e_01" },
  { "op": "group.add",   "group": { "...": "完整分组" } },
  { "op": "group.update","id": "g_01", "patch": { "title": "x" } },
  { "op": "group.remove","id": "g_01" },
  { "op": "view.set",    "view": { "x": 0, "y": 0, "k": 1 } }
]
```

约束：
- `node.add`：`id` 缺省由服务端生成 `n_<8hex>`；`type` 必须是 5 类之一；缺省坐标 `0,0`。
- `node.remove`：同时删除相关 edge、从 group.nodeIds 移除、`to` 指向它的 edge 一并删除。
- `edge.add`：`from.node`/`to.node` 必须存在；同方向重复连线幂等（返回已有 id，不报错）。
- 所有 op 在一个事务里应用，任一 op 非法 → HTTP 400 `{ok:false, error}`，画布不变。
- 成功后 `rev += 1`、`updatedAt = now`，原子写盘（tmp + rename），返回整份 canvas。

## 4. Server 模块 API（Host 插件直接用，不经 HTTP）

`server/service.mjs`：

```js
export function createImgCanvas(options) // options: {dataDir, config?, gen?}
// 返回：
{
  handle(req, res),                        // node:http 风格路由入口
  api: {
    // 全部 async，返回上面 HTTP 表里的响应体对象（不含 HTTP 状态码）
    health(), settings(patch?), 
    listProjects(), createProject({name, from}), getProject(id), getProjectMeta(id), deleteProject(id),
    applyOps(id, {baseRev, ops}),
    listCards(q), getCard(id), cardOp(payload), compose(payload),
    listSkills(), skillOp(payload), exportSkill(id, {dir}),
    libs(kind, query), libFile(kind, which, id),   // which: 'thumb'|'img' → {status, headers, body}
    prompts(q), promptOp(payload),
    gen(payload), job(jid), cancel(jid),
    listAssets(query), assetOp(payload), assetFile(path),
    distillScan(payload), distillApply(payload)
  }
}
```

`dataDir` 目录结构（服务自行创建）：

```
<dataDir>/
  settings.json          { channel, ratio, yunfei:{baseUrl,key}, jimeng:{cdpPort,genUrl}, libRoots, promptLib, assetRoot }
  projects/<id>.json     整份 project
  cards/<id>.json
  skills/<id>.json
  presets.json
  assets/<projectId>/<jobId>_<n>.png
  jobs/<jobId>.json
  cache/libs-<kind>.json 库索引缓存（按 mtime 失效）
```

## 5. 生图通道（gen/）

### 5.1 统一接口

```js
// gen/index.mjs
export function createGen({dataDir, config, log}) // 返回 {submit(payload) → {jobId, channel}, job(jid), cancel(jid), health()}
```

- 内部**串行队列**（即梦通道有状态，并发=1）；`count>1` 排队依次跑。
- 通道：`auto`（默认，先即梦后 yunfei）、`jimeng`、`yunfei`。失败自动降级，`job.channel` 记实际通道，`job.fallbackFrom` 记降级来源。
- 普通静态图仍使用 `.png` 产物命名；SVG / GIF 原字节分别写入 `<dataDir>/assets/<projectId|_adhoc>/<jobId>_<n>.svg` / `.gif`，`url` 返回 `/imgcanvas/api/assets/file?path=...`。
- `submit(payload)` 可附 `output_format: "svg" | "gif"`。这两种只走 yunfei，不重试静态模型；SVG 只接受文生图且不发送像素尺寸，GIF 接受 `frame_count`（2–16）与 `frame_duration_ms`（20–2000），有参考图走 `/v1/images/edits`，不丢弃参考图退回文生图。
- `/job` 的媒体产物附 `mediaType`，GIF 另附按实际字节读出的 `frameCount` 和 `frameDurationsMs`；SVG 的 `width` / `height` 为 `0`，表示未提供像素尺寸。

### 5.2 即梦网页端 0 积分通道（`jimeng.mjs`）

协议来自 `<cdp-dir>\`（cdp.mjs + gate.js + click_submit.js + scroll_scan.js）：

1. 连 `http://127.0.0.1:<cdpPort>/json/list`，选 `url` 含 `jimeng` 的 page（没有就 `Target.createTarget` 开 `genUrl`）。
2. `Page.navigate` 到 `genUrl`，等 `.tiptap.ProseMirror` 可见、页面无「生成中」。
3. **0 积分闸门**：点掉未选中的 `.lv-switch`，再读 `[class*=actual-credits]`；只有 `switchOn === true && price === '0/张'` 才放行（等价 `gate.js` 的 `safe`）。
   闸门不过 → 记 `gateFailed`，抛可降级错误（交给 yunfei）。
4. 填词：`ed.focus()` + `getSelection()` 全选 + `document.execCommand('insertText', false, text)`，等 2.7s。
5. 提交：`button[data-testid="dreamina.generator.submit"]` 的 `.click()`。
6. 轮询：每 8s 跑一次 `scroll_scan`（滚动收集 `img.src` 里 `tos-cn-i-tb4s082cfz/<32hex>` 的 hash），与提交前快照求差；新 hash 即新图。
7. 取原图：**在页面内** `fetch('/mweb/v1/get_image_by_uri', {credentials:'include'})` 拿 `image_url`，再 `fetch(image_url)` → `arrayBuffer` → base64 回传。
   ⚠️ 必须走页面内取字节：宿主进程可能没有外网，浏览器有。
8. 超时 **15 分钟**（`timeoutMs`，默认 900000；旧条款「7 分钟」作废——真机实测拥堵时要 14 分钟）；期间每 30s 跑一次 `keepalive`（合成鼠标移动 + 轻微滚动 + 重新聚焦输入框）。
   `reloadOnStuck` **默认 false**：检测到疑似卡死只记日志（「检测到疑似卡死…但未刷新」）、**绝不刷新页面**——刷新会杀掉用户正在跑的任务。
   忙闲判定不能用页面上的「N/M 生成中」文案（那是计数/额度显示，会出现 `0/2`），要数 record 卡片里带「生成中」的条目。
   带 refs 时即梦会把参考图转存成 TOS 图并渲染进 record，产生「新 hash」——必须逐字节比对把回显图剔掉。
   取图：页面内 `fetch` 签名 URL 会因跨域失败（`p9-dreamina-sign.byteimg.com`），失败时改由**宿主直接下载**签名 URL，两条都失败才抛 `IMAGE_FETCH_FAILED`。

### 5.3 yunfei 中转（`yunfei.mjs`）

- `POST <baseUrl>/v1/images/generations`，`Authorization: Bearer <key>`，body `{model, prompt, size, n}`；
  兼容返回 `data[0].b64_json` 或 `data[0].url`。
- 默认 `baseUrl=https://img.yunfei.best`，模型默认 `gpt-image-2`（可选 `nano-banana`）；`size` 由 `ratio` 映射（3:4→`1024x1365` 之类，按后端支持的档位）。
- 宿主无外网时快速失败并给出可读错误（不要静默重试）。

## 6. Host 插件（Lead 写）

```js
export const inject = ['tools', 'webServer']
export function apply(ctx, config) { ... }
```

- 路由：`ctx.webServer.register({kind:'prefix', path:'/imgcanvas/api', handler:(req,res)=>svc.handle(req,res)})`，用 `ctx.effect` 包住。
- 注册 12 个工具（原始 ToolDefinition，不依赖 `@deepseek-ai/dsh-tools` 导入）：

| 工具 | 参数 | 作用 |
|---|---|---|
| `imgcanvas_status` | 无 | 健康 + 数据目录 + 两条生图通道状态 |
| `imgcanvas_projects` | `{action:"list"\|"create", name?}` | 列 / 建画布 |
| `imgcanvas_canvas` | `{projectId?, includeNodes?}` | 读画布（缺省取最近项目） |
| `imgcanvas_canvas_op` | `{projectId?, ops:[]}` | 应用画布 op（自动取最新 rev） |
| `imgcanvas_cards` | `{action:"list"\|"get"\|"save"\|"remove", q?, id?, card?}` | 角色卡库 |
| `imgcanvas_compose` | `{cardId?, fields?, template?, poseId?, costumeId?, faceId?}` | 拼提示词（长相→姿势→服装→深度） |
| `imgcanvas_skills` | `{action:"list"\|"get"\|"save"\|"remove"\|"export", id?, skill?}` | 技能库 / 导出 SKILL.md |
| `imgcanvas_libs` | `{kind, q?, group?, limit?}` | 姿势 / 服装 / 脸 / 深度 库检索 |
| `imgcanvas_gen` | `{projectId?, nodeId?, prompt, channel?, ratio?, count?, refs?, waitMs?}` | 出图；`waitMs>0` 时轮询到结束并回产物 |
| `imgcanvas_job` | `{jid?}` | 查任务（缺省最近一次） |
| `imgcanvas_assets` | `{q?, source?}` | 素材库检索 |
| `imgcanvas_distill` | `{action:"scan"\|"apply", source?, cards?, skills?}` | 沉淀：扫描候选 / 落库 |

工具返回的 `output.schema` 用 `{type:'object', properties:{...}, additionalProperties:true}`，`render` 返回 `[{type:'text', text: JSON.stringify(value,null,2)}]`。

## 7. Client 插件（client-dev 写）

单文件 `client.js`：

```js
window.__ModuleLoader__.load({
  id: '@local/dsh-imgcanvas',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    return {
      inject: ['slots', 'locale', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('imgcanvas', { zh, en }), 'imgcanvas:copy');
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: '@local/dsh-imgcanvas', kind: 'imgcanvas', priority: 'extension',
          title: () => t('title'),
          guide: [{ id: 'canvas', order: 41, title: () => t('title'), description: () => t('desc') }],
        }), 'imgcanvas:tab');
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab', key: '@local/dsh-imgcanvas', locale: 'imgcanvas',
        }, Panel)), 'imgcanvas:body');
      },
    };
  },
});
```

要求：
- 同源 `fetch('/imgcanvas/api' + path)`；所有请求 try/catch，失败显示可重试的错误条，不白屏。
- 颜色只用主题 token（`var(--dsw-alias-*)`）；自绘图形可用固定色。
- 画布能力（V1）：
  1. 平移（空白拖）、缩放（滚轮 0.15–3，以光标为中心）、`0` 键复位
  2. 双击空白 → 节点菜单（提示词 / 角色卡 / 生成 / 图片 / 便签），就地创建
  3. 拖标题移动、`Delete` 删除、框选或点击选中
  4. 端口拖线连接（出→入），点线中点小钮删除
  5. prompt 节点：双击进编辑，失焦保存（`node.update`）
  6. card 节点：显示角色卡名 + 「展开」按钮（`/cards/compose` 回填 `text`）+ 「生成」
  7. gen 节点：选通道/比例/张数 → 「生成」→ `POST /gen` → 轮询 `/job`（2s）→ 结果写回节点 `image`
  8. 顶部条：项目下拉（`/projects`）、通道状态灯（`/health`）、素材 / 角色卡 / 技能 三个抽屉、适配视图
  9. 角色卡抽屉：网格 + 搜索 + 标签，点一张插入 card 节点或填入选中 gen 节点
  10. 技能抽屉：列表 + 详情 + 「导出 SKILL.md」+ 「沉淀扫描」
  11. 自动保存：所有变更走 `POST /projects/{id}/ops`，本地维护 `rev`；每 4s 轮询 `/projects/{id}/meta`，rev 不同则重载
- 首次打开无项目时显示「新建画布」空态卡片。
- 代码规模目标 ≤ 1400 行；不引第三方库；不用 JSX。

## 8. 质量闸

- `node --check` 通过每个 `.js/.mjs`。
- 四个测试文件全绿：`node tests/server.test.mjs`、`node tests/gen.test.mjs`、`node tests/client.test.mjs`、`node tests/distill.test.mjs`（用临时数据目录；网络/浏览器相关一律打桩）。
- 服务端不 import 任何非 `node:` 模块。
- 所有用户可见文案中文（locale zh 为默认）。
- 画布存档**不写任何 API Key**；密钥只存在 `<dataDir>/settings.json`。

## 9. 沉淀口径（distill）

- **来源**：`<aigc>\data\workspace.json`（253MB，含 `canvases[].cards[]` 81 张 + `skills[]` 7 个）、
  本工作区 `prompt_lib/`（`23-canvas-skills`、`24-canvas-prompts`、`25-造梦师`、`26-compose-spec`、`27-配方式模板`、`20/21/22` 库）、
  `loop/`（`COS_LINE.md`、`ITERATION_LOG.md`、`MASTER_PROMPT*.txt`、`AVOID_RULES.md`、`SKILL_NOTES.md`）。
- **大文件不许整份读进内存**：`workspace.json` 用流式解析（按 `canvases` 边界切块）或按需 `slice` 抽取，峰值内存 < 300MB。
- **产物**：角色卡 `<dataDir>/cards/*.json`；技能 `<dataDir>/skills/*.json`；导出技能 = `~/.agents/skills/<id>/SKILL.md`（YAML frontmatter：`name`、`description`，正文含触发词、步骤、铁律、参考文件）。
- 每条沉淀产物必须带 `source` 与来源文件名，可追溯；不编造提示词原文（抓不到就留空并标注）。

## 10. 实施偏差记录（v1 实装后回填，以此为准）

以下是实现时对上面条款的**有意调整**，均已落地并有测试覆盖：

| # | 位置 | 原条款 | 实装 | 原因 |
|---|---|---|---|---|
| 1 | `service.api` 层 | 返回 `{project}` / `{card}` 包壳 | `api.getProject/createProject/getCard` 返回**对象本体**；HTTP 层仍包壳 | Host 工具直接读 `project.canvas`，少一层解包 |
| 2 | `/gen` 未接线 | 501 风格 | HTTP 200 + `{ok:false, error:'generation channel not wired', notWired:true}`；`config.notWiredStatus` 可切 501 | 前端按错误条显示，不当崩溃 |
| 3 | `depth` 默认路径 | `<workspace>\pose-depth-gallery` | 该目录本机不存在，实际指向 `<aigc>\pose-depth-gallery`（1439 条） | 数据在本机真实位置 |
| 4 | 删除类 op | 非法即 400 | `node.remove / edge.remove / group.remove` 对不存在 id 幂等 no-op；`group.add` 非法 color 归一 `gray` | 前端重复删除不该报错 |
| 5 | `job.error` | 未定义形状 | `{code, message}` 对象（HTTP 层归一成字符串给前端） | 通道需要带错误码做降级判断 |
| 6 | `job` 附加字段 | 只有 status/progress/outputs | 另带 `jobId/nodeId/projectId/requestedChannel/fallbackFrom/model/modelUsed/modelRequested/size/ratio/count/refs/cancelled/createdAt/startedAt/finishedAt/attempts[]` | 排障与前端展示需要 |
| 7 | `gen.refs` | `refs?[]` 未定义元素 | `string[]`，元素可为：本机绝对路径 / 相对 `<dataDir>/assets` 的路径（如 `p_xxx/j_yyy_1.png`）/ `/imgcanvas/api/assets/file?path=...` 形式的素材 URL。统一由 `server/gen/index.mjs` 导出的 `resolveRefs(refs, dataDir)` 解析，非法抛 `BAD_REFS`（错误信息只带文件名）。即梦单次 ≤4 张（超出截断并记 `refsTruncated`），yunfei 单张 ≤20MB（超出跳过并记 `refsSkipped`）；yunfei 有 refs 时走 `/v1/images/edits`，后端不支持则降级 generations 并记 `refsIgnored` | 三种来源（库、素材、上游节点）统一 |
| 8 | `cancel` | 新增状态 | 不改 5 状态枚举：落成 `status:'error'` + `error.code:'CANCELLED'` + `cancelled:true` | 保持枚举稳定 |
| 9 | 客户端规模 | ≤1400 行 | 实装 1766 行（5 类节点 + 11 条画布能力 + 3 抽屉） | 再压会伤可读性 |
| 10 | settings 读取 | 未要求 | **必须 strip UTF-8 BOM**（`store.readJson` / `libs` / `prompts` / `service` 已统一收口） | PowerShell 写出的 JSON 常带 BOM，会让 `JSON.parse` 静默失败 |

