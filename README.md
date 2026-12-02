# 生图画布套件 · Prompt Desk + dsh-imgcanvas

把「看到一句好提示词」到「出一张图」之间的活儿串成一条流水线：

- **Prompt Desk**（`apps/prompt-desk`）—— 本地跑的提示词工作台：监控 X 账号、抓外接提示词站、把提示词整理成**带槽位**的条目、一键试验、留档，然后把条目**推进画布**。
- **dsh-imgcanvas**（`plugins/dsh-imgcanvas`）—— [DeepSeek Harness](https://github.com/deepseek-ai)（下称 DSH）的插件「生图画布」：一张真正的**无限画布**，带角色卡、技能、姿势/服装/脸/深度四类素材库，生图走「即梦网页端 0 积分通道」与「yunfei 中转 API」两条路。

两者可以**各自单独用**，也可以连起来：工作台里点一下「发到画布」，条目就变成画布上的一张图片卡片（图 + 提示词），接着就能在那个画布上改槽位、重新生成。

![画布：无限画布 + 底部生成条](docs/screens/canvas-plugin.png)

```bash
git clone https://github.com/sizhui2567/dsh-canvas-kit && cd dsh-canvas-kit
node start.mjs        # Windows 双击 start.bat；macOS / Linux 用 ./start.sh
```

跑起来只有一条命令，只需要 Node 18+（没有任何 npm 依赖）。画布插件那半边要先装进 DSH，见[快速开始](#快速开始)。

---

## 目录

- [一分钟了解它是什么](#一分钟了解它是什么)
- [仓库结构](#仓库结构)
- [快速开始](#快速开始)
- [第一部分 · Prompt Desk 逐屏详解](#第一部分--prompt-desk-逐屏详解)
- [第二部分 · dsh-imgcanvas 逐功能详解](#第二部分--dsh-imgcanvas-逐功能详解)
- [第三部分 · 两者如何联动](#第三部分--两者如何联动)
- [配置速查](#配置速查)
- [常见问题](#常见问题)
- [开发、测试与发布](#开发测试与发布)
- [安全边界](#安全边界)
- [许可证](#许可证)

---

## 一分钟了解它是什么

| | Prompt Desk | dsh-imgcanvas |
|---|---|---|
| 形态 | 本地网页应用（`node server.js` → `127.0.0.1:8787`） | DSH 插件 bundle（右侧栏面板 + 全屏页面） |
| 依赖 | 只要 Node 18+，**零依赖** | DSH 本体；生图另需浏览器登录态或中转 key |
| 数据 | `app/data/db.json` + `app/data/images/` | `~/.dsh-imgcanvas/`（画布、角色卡、技能、素材、任务） |
| 擅长 | 收集、筛选、整理、留档、把条目推走 | 出图、拼卡、管理素材、给 agent 改画布 |
| 单独可用 | ✅ | ✅ |

```
收集（X 账号 / 外接站）
   ↓  Prompt Desk：提取成条目（正文 + Negative + 槽位 + 配图）
筛选（用途 / 来源 / 收藏）
   ↓
试验（改一个槽位，生成对比）
   ↓
画布（发到 dsh-imgcanvas 主画布 → 变成图片卡片 → 继续出图）
```

---

## 仓库结构

```
start.mjs                    一键启动器（双击 start.bat / ./start.sh 也行）
apps/prompt-desk/            提示词工作台
  app/
    server.js                本地服务 + REST API（Node 原生 http）
    collect.mjs              X 账号采集（fxtwitter 公开接口）
    crawl.mjs                外接站增量补抓（断点续爬）
    import.mjs               批量导入
    public/                  九个页面 + tokens.css / app.css / app.js
    data.example/            3 条示例数据 + 空配置（仓库里给的就是这个）
plugins/dsh-imgcanvas/       生图画布插件
  index.js                   Host 插件：/imgcanvas/api/* 路由 + 12 个 agent 工具
  client.js                  Client 插件：DSH 右侧栏面板
  server/                    零依赖核心（画布存档 / 角色卡 / 技能 / 库 / 生图）
  app/legacy.html            主画布页面（生成物，不要手改，见「开发」一节）
  app/index.html             节点画布页面
  seed/                      首次启动的种子库（24 张角色卡 + 技能）
  tests/                     node:test 回归
tools/sync.mjs               从两个源仓库导出快照到本仓库
scripts/                     README 截图用的演示服务与示意卡生成器
docs/screens/                README 里的截图
```

---

## 快速开始

### 1. 工作台（一条命令）

```powershell
node start.mjs                     # → http://127.0.0.1:8787，会自动开浏览器
```

Windows 直接双击 `start.bat`，macOS / Linux 跑 `./start.sh`，效果一样。启动器干这四件事：

1. 检查 Node（要 18+）；
2. 没有 `data/` 就从 `data.example` 复制一份（首次跑也能直接看到界面）；
3. 起 `apps/prompt-desk/app/server.js`，等 `/api/health` 通了再开浏览器；端口被占就直接复用已经在跑的那个；
4. 探一下画布服务：先试配置里的地址，不通就在本机监听的端口里找一个真在跑 `/imgcanvas/api/health` 的（DSH 的 web 端口每次启动都会变），找到就写回 `config.json`；实在找不到才提示「画布页会是连不上的状态，其他页面不受影响」。

```powershell
node start.mjs --port 9000        # 换端口
node start.mjs --no-open          # 不自动开浏览器
node start.mjs --demo             # 换成示例数据看效果（原 data/ 会挪成 data.bak-<时间>）
node start.mjs --canvas http://127.0.0.1:50104   # 指定画布地址（不填就自动找）
node start.mjs --app "D:\path\to\prompt-workbench\app"   # 跑另一份 checkout（带自己的真实数据）
```

Ctrl+C 一起退出。

不想用启动器也可以手动来：

```powershell
cd apps/prompt-desk/app
cp -r data.example data      # 3 条示例数据 + 空配置
node server.js               # → http://127.0.0.1:8787
```

`data/` 是你的本机数据，已在 `.gitignore` 里。

### 2. 画布插件

插件按 DSH 的 bundle 约定写（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`），装法有两种：

**A. 目录链接（开发用，改完即生效）**

1. DSH 左侧栏 → **插件** → **添加插件** → 「安装第三方插件」；
2. 包名填本仓库里 `plugins/dsh-imgcanvas` 的**绝对路径**，点安装；
3. 装完点「立即启用」，展开右侧栏 → 起始页出现「生图画布」。

**B. 自己打包**：仓库里不带 `dist/`，需要的话自己打成 `tgz` 再按同样方式安装（快照安装，改代码要重打包）。本 bundle 没有构建步骤、没有依赖安装。

装好后两个入口：

- `/imgcanvas/app` —— 主画布（无限画布，日常就在这上面干活）
- `/imgcanvas/node` —— 节点画布（提示词/角色卡/生成/图片/便签 五类节点 + 连线）

### 3. 把两者接起来

工作台的「画布」页连的是 DSH 的 web 地址。**用启动器的话不用管这件事**：它探不到配置里的地址时，会在本机扫一遍正在监听的端口、找到 `/imgcanvas/api/health` 就把地址写回 `app/data/config.json`（DSH 的 web 端口每次启动会变，`dsh web` 默认 50104，桌面端可能换成别的）。

手动改也行，地址存在 `app/data/config.json`：

```json
{ "canvas": { "baseUrl": "http://127.0.0.1:50104", "legacyCanvasId": "kmujkl2q227on" } }
```

也可以用环境变量兜底：`DSH_WEB_BASE=http://127.0.0.1:50104 node server.js`。

验证连通：浏览器打开 `http://127.0.0.1:50104/imgcanvas/api/health`，能看到 JSON 就通了。

---

## 第一部分 · Prompt Desk 逐屏详解

工作台一共九个页面：首页概览、监控收件箱、账号监控、提示词库、画布、试验记录、数据体检、外接源、设置。

### 1. 首页概览

![首页概览](docs/screens/overview.png)

一屏回答「我的库现在什么状态」：

- **四步流程条**：收集 → 筛选 → 试验 → 留存，点任意一步跳到对应页面。
- **五个指标卡**：提示词总数（含今日新增）、X 账号采集数（来自几个账号）、Promptsref 条数、已验证版本数、待体检问题数（重复 / 过短 / 无图 / 来源失效之和）。
- **最近条目表**：默认列最近 8 条，点一行右边就是详情（来源、用途、槽位、画幅、采集时间、提示词全文、缩略图）。
- **右下两张快捷卡**：「一键试验」把当前条目送去试验页；「数据体检」直接给重复/过短条数并跳转。

数据来自 `GET /api/stats` 与 `GET /api/health`，页面上的分页条显示的是**真实条数**（「共 N 条 · 这里显示最近 M 条」）。

### 2. 监控收件箱

![监控收件箱](docs/screens/inbox.png)

这是「今天抓到什么」的流水线视图：

- 左列卡片流：头像、作者、时间、标题、正文摘要、标签（`@作者` / `已提取` / 用途 / `N 图`）。
- 顶部筛选：`全部来源` / `仅 X` / `已提取提示词` / `需处理`，配合搜索框按提示词、账号、标签搜。
- 右列详情：原文摘要 + 缩略图条 + 「查看全文 与 N 张图」（打开阅读器：整篇原文保留换行 + 图片九宫格，点开原图）+ **可直接替换的槽位**（角色 / 场景 / 光线…每个槽位一个输入框）。
- 底部试验条：**生图通道**下拉（如 `GPT Image 2.5`）、**画幅**下拉（如 `9:16`）、`一键试验`、花费估算（`预计 1 张 · 约 ¥0.12`），旁边就是 **`发到画布`**。

这里的关键设计是「槽位」：抓回来的提示词会被拆成 `{角色}{场景}{光线}{画幅}` 这类占位，试跑时只改一个，便于对比。

### 3. 账号监控

![账号监控](docs/screens/accounts.png)

管「去哪儿抓」：

- 每个账号一行：`@handle`、显示名、**开关**（关掉的账号采集器不会碰）、**频率**（每天/每几小时）、**提取范围**（只抓图片帖 / 只要带提示词的）、上次采集时间与累计条数。
- 「添加账号」写进 `db.json`，下次跑 `node collect.mjs` 才生效（不做后台常驻、不自动定时、不碰私信与受保护账号）。
- 页面底部会汇总每个源的健康状况（X 监控 / Promptsref / WebToMind / YOOAI）。

采集命令：

```powershell
node collect.mjs --accounts 4 --per 15   # 抓 4 个账号 × 每号 15 条
node collect.mjs --dry                   # 只看会抓到什么，不写库
```

### 4. 提示词库

![提示词库](docs/screens/library.png)

全库视图，一行一条：

- **筛选**：用途（抓拍写实 / 影棚画报 / 二次元 COS / 机制实验 / 国风古装…）、来源（X / Promptsref / YOOAI / 手动 / 仅已收藏）、搜索（标题 / 正文 / 槽位 / 作者）。
- **表格列**：勾选框、收藏星、提示词标题 + 摘要 + 作者、来源、用途、槽位数、状态（有全文 / 仅目录）。
- **批量操作**：勾选后底部出现操作条 —— 收藏、改用途、导出、**发送到画布**、删除、取消选择。
- **右侧详情**：标题、标签、提示词正文（截断，可「查看全文 与 N 张图」）、槽位卡片、来源信息（含「打开原页 ↗」）、统计（试验次数 / 已收藏版本 / 最后使用）。
- **详情底部动作**：`去试验`、`发到画布`、`复制`、`已收藏`、`删除`。
- **导入**：支持粘贴 JSON 数组或 `---` 分隔的多条纯文本，单次最多 50 条。
- **导出**：按当前筛选导出 JSON。

> 批量发送时有个小规则：选中超过 5 条就不带配图（避免一次下载上百张图），只推提示词卡片。

### 5. 画布

![画布页](docs/screens/canvas.png)

把 dsh-imgcanvas 的**主画布**整个嵌进来用：

- 顶栏：连接状态胶囊（`● 已连接 v0.1.0`）、**画布下拉**（`画布 1 (3)`，括号里是卡片数）、`+ 新建画布`、`刷新`、`新窗口 ↗`。
- 主区域就是插件的主画布本体（iframe），配色走 `?theme=paper`，和工作台同一套纸面风格。
- 画布加载要拉全部卡片，2~4 秒，中间是「正在打开画布…」胶囊；连不上时给一张离线卡，带地址输入框和排错三步。
- 侧栏底部固定显示「画布服务 v0.1.0 / 当前画布 XXX」。

细节（选画布、新建画布、跟随页面当前画布、推送台账）见 [第三部分](#第三部分--两者如何联动)。

### 6. 试验记录

![试验记录](docs/screens/trials.png)

- 四张统计卡：今日试验、进行中、已完成、失败。
- 右上 `筛选: 全部` 循环切状态（全部 / 排队 / 进行中 / 已完成 / 失败），`从提示词库新建` 直接起一条。
- 列表里每条试验带状态、通道、画幅、张数；点开右栏看**改动对照**（原文 vs 本次改动，只高亮被替换的那个槽位）与执行日志 —— 页面上的原话是「只替换一个变量，结果与原始提示词对照查看」。
- 空状态会告诉你下一步：「还没有试验。去「提示词库」选一条，点「去试验」。」

> 现状：`一键试验` 只创建队列记录（`queued`），**不会真去调用生图接口、不扣费**。接自己的模型服务时，在 `POST /api/trials` 之后把状态推成 `running → done/fail` 即可。

### 7. 数据体检

![数据体检](docs/screens/health.png)

扫全库找问题，四类，每类一张卡 + 一句人话解释 + 两个动作按钮：

| 检查 | 判定口径 | 能做什么 |
|---|---|---|
| **重复条目**（按组） | 跨源按「正文指纹前 80 字 + 标题」合并，同源按 status id 去重 | 逐组查看 / 合并（保留最早入库的一条，其余进回收站） |
| **正文过短** | 少于 200 字符（中文按字计），且没标「仅目录」 | 只看这批 / 批量标记为「仅目录」 |
| **没有配图** | `images` 为空（X 条目可回补，外接源只保留缓存） | 只看这批 / 忽略此项 |
| **来源已失效** | 连续 2 次回源 404 或命中登录墙 | 逐条查看 / 标记失效 |

页脚会写「上次检查时间 · 用时 · 共检查 N 条」，右栏「检查口径」把上面四条规则原样摊开。两条安全原则：**体检只看本地数据、不改原件**；删掉的条目进回收站保留 30 天，「标记」只是加标签，随时能改回来。检查是**手动**的（进这一屏不会自动跑，不后台常驻）。

### 8. 外接源

![外接源](docs/screens/sources.png)

三个站作为**书签卡**排在这里，卡片上直接印完整网址，点「打开网站」即开：

| 源 | 判定依据 | 处理方式 | 现状 |
|---|---|---|---|
| **Promptsref** | robots 允许 `/`，只禁 `/api/`、`/_next/`；详情页正文服务端渲染在 `#prompt-full-text` | **自动增量**：每轮扫库页拿 share_id → 逐页取正文，6 秒间隔、断点续爬 | 已实现 `crawl.mjs` |
| **YOOAI** | 列表与正文都在 `/api/` 后面，robots 明确 `Disallow: /api/` | **只做目录 + 手动导入**，不自动抓 | 已标注策略，0 条入库 |
| **WebToMind** | 登录墙 + SPA 客户端渲染；`Content-Signal: ai-train=no` | **只读预览 + 手动导入**，工具不代登录 | 已标注策略，0 条入库 |

通用规则：原文不补写、来源链完整（站名 / URL / 作者 / 时间 / 抓取方式）、同源按 id 跨源按正文指纹去重、任何同步可停可回滚、删除只删本地副本。

### 9. 设置

![设置](docs/screens/settings.png)

这一屏管的是**自动采集**（注意：生图通道和画布服务地址不在这里，见 [配置速查](#配置速查) 与画布页的离线卡）：

- **启用自动采集**：打开后服务会按间隔在后台跑 `collect.mjs`，跑完写进「最近同步」；关掉也能在账号页手动点「采集一轮」。
- **间隔（分钟）**：默认 60，X 侧限流时调到 120 / 240。
- **每次抓几个账号**、**每个账号取几条**：默认 4 个 × 15 条，按「监控中的账号」顺序轮询。
- **上次运行** + `立即采集一次`。
- 右侧「采集规则」写死了边界：只读公开时间线（fxtwitter 接口）、不登录不模拟点击；带提示词标记且含画幅/镜头/光线描述的帖子才入库；同账号同 status id 只留第一次；账号间隔 ≥ 5 秒、失败重试 2 次；正文缺失就标「仅目录」，不猜写。

> 自动采集依赖这个服务一直开着；关掉服务就停，重开按设置的间隔重新计时。

---

## 第二部分 · dsh-imgcanvas 逐功能详解

插件分两层：**Host 插件**（把 `/imgcanvas/api/*` 挂到 DSH 自己的 web server 上，并把能力注册成 12 个 agent 工具）和 **Client 插件**（右侧栏一个「生图画布」tab）。核心服务 `server/` 只用 `node:` 内置模块，所以也能单独跑。

### 1. 主画布（无限画布 `/imgcanvas/app`）

![主画布](docs/screens/canvas-plugin.png)

**工具条从左到右**：

| 控件 | 作用 |
|---|---|
| `生图画布` | 标识 + 缩放/复位入口 |
| `分组` | 切分组视图（`01`、`02`…），分组内卡片一起整理 |
| `模型` | **实时模型下拉**（读 yunfei `/v1/models`），旁边「刷新模型」 |
| `画布 1 ▾` | 画布切换（纸面主题下标签条收进这个下拉，画布再多也不会被挡住） |
| `+ 画布` | 新建一张画布 |
| `保存` | 手动存盘（改动后几秒也会自动存） |
| `批量下载` | 把选中/整张画布的卡片打包下载 |
| `提示词库` | 画布内的提示词模板库 |
| `素材库` | 出过的图，点一张就插进画布 |
| `资产` | 素材文件管理（上传/改名/删除） |
| `整理` | 一键排布卡片 |
| `暂存` | 把卡片丢进「📥 暂存」画布 |
| `撤销 / 重做` | 操作历史（按钮会显示可用状态） |
| `导出工程 / 导入工程` | 整份工程 JSON 导出与导入 |
| `已保存 / 未保存` | 存盘状态 |
| `API 设置` | 密钥管理（yunfei key 等） |
| `收起 / 展开` | 工具条收起成一条，腾出画布高度（状态记在 localStorage） |

**底部生成条**：

- 模式：`文生图` / `图生图`。
- 输入框占位「描述你想生成的画面…（Ctrl + Enter 快速生成）」；右上角是展开编辑，右下角是当前模式角标。
- 参数：`尺寸`（自动 / 具体比例）、`画质`（medium / high…）、`张数`、`格式`（静态图 / **SVG** / **GIF**）。
- 开关：`自动下载`、`AI 扩写`；`优化 Skill` 下拉（如「通用扩写」「造梦师·电影写实」）+ `管理`。
- 右下角缩放：`- 100% +` 与 `适应`。

**卡片**：每张卡 = 图 + 提示词 + 模型 + 创建时间。选中后可以拖动、缩放、双击改提示词、`Delete` 删除；右键/工具条可「以此图生图」「加入参考」「暂存」。

**快捷键**：滚轮缩放、空白拖平移、`0` 复位、`F` 适应、`Shift+拖` 框选、`Delete` 删除、`Ctrl+S` 保存。

### 2. 节点画布（`/imgcanvas/node`）

给「人和 agent 一起改」准备的形态：

- **五类节点**：`prompt`（提示词）、`card`（角色卡）、`gen`（生成器）、`image`（图片）、`note`（便签）。
- **连线**决定数据怎么流：`prompt --text--> gen`、`image --image--> gen`（参考图）、`card --text/image--> gen`。
- **端口**：`prompt` 入 `any` / 出 `text`；`card` 出 `text` + `image`；`gen` 入 `text,image` / 出 `image`；`image` 入 `any` / 出 `image`。
- **乐观锁 rev**：每张画布一个 `rev`，写入带 `baseRev`；对不上就 409（`{stale:true,rev}`）。页面每 4 秒拉一次 meta，别的端改过就自动重载并提示「已被其他地方更新，已重新载入」。
- **视图**：`view.set {x,y,k}` 控制平移与缩放，可让外部脚本把视线挪到新内容上。
- 双击空白加节点，拖标题移动，`Shift+拖` 框选，`Delete` 删除。

### 3. 角色卡库

- 卡片字段：`face / hair / makeup / outfit / pose / scene / light / camera / styleAnchors / negative / promptText`，外加 `name`、`tags`、`refs`、`source`。
- 仓库自带 **24 张种子卡**（`seed/cards/char_*.json`：2B、阿刻戎、王阿姨、黑天鹅、女帝、火萤、芙宁娜、甘雨、姬子、琴、卡芙卡、不知火舞、娜美、娜维娅、妮露、雷电将军、罗宾、阮·梅、申鹤、蒂法、托帕、八重神子、夜兰、约尔）。
- **拼提示词**：按「长相 → 姿势 → 服装 → 构图/深度 → 风格锚点 → 负面」的顺序把字段拼成完整提示词，可叠加姿势库 / 服装库 / 脸库条目，也可以套模板（A 手机抓拍 / B 影棚画报 / C 二次元转译）。
- 右侧栏面板里点一张卡就建一个卡节点，点「展开提示词」看拼出来的结果，再连线到生成节点。

### 4. 技能库

- 技能 = `systemPrompt` + `steps` + `rules` + `refs`，就是一段可复用的「怎么把某类图画好」的说明书。
- 内置 12 个，可以一键**导出成 `~/.agents/skills/<id>/SKILL.md`**，之后 DSH 里的 agent 和你自己都能直接调用。
- 底部生成条的 `优化 Skill` 下拉就是在用技能做扩写。

### 5. 四类素材库

| 库 | 内容 | 用法 |
|---|---|---|
| `pose` | 姿势库（千级条目，含分组） | 作为参考图喂给生成节点 |
| `costume` | 服装库（套） | 同上 |
| `face` | 脸与造型 | 同上 |
| `depth` | 深度图 | 控制构图/景深的参考 |

检索入口：面板抽屉，或 agent 工具 `imgcanvas_libs`。库根目录来自 `server/local-roots.json`（**不进仓库**）；缺了就降级成空列表，不会崩。

### 6. 两条生图通道

**即梦网页端 0 积分通道（默认优先）**
走本机 Chrome 的 CDP（`--remote-debugging-port=9333`，且已登录 `jimeng.jianying.com`）：打开生成页 → 打开「0 积分畅用」开关（必须读到 `0/张` 才继续）→ 填词 → 提交 → 轮询新图 hash → **在页面内**取原图字节回传落盘。超时 7 分钟，期间自动保活（合成鼠标活动防挂起）。

**yunfei 中转（兜底）**
`POST /v1/images/generations`，Bearer key，兼容 `b64_json` 与 `url` 两种返回。即梦闸门不过或超时，`auto` 自动降级到这里。

**SVG / GIF**
SVG 只走文生图、不带参考图，产物是 `.svg` 原文件；GIF 可指定 2–16 帧、每帧 20–2000 ms，且支持「帧批注重绘」（在帧上点位置写意见 → 连同原帧整理成分镜图重新生成，保留原图）。两种都要模型与中转支持，不支持就直接报错，不会偷偷退回静态图。

两条通道都不通也能开画布、写提示词、管角色卡、整理素材，只是不能出图。

### 7. 沉淀：从旧资料变角色卡与技能

`imgcanvas_distill` 或面板里的「沉淀扫描」会把三处资料变成结构化产物：

- `<aigc>\data\workspace.json` —— 旧画布里的卡片与技能（流式解析，不整份读进内存）
- `prompt_lib/` —— 提示词库、画布技能、造梦师、配方式拼装模板
- `loop/` —— 迭代日志、MASTER_PROMPT、反 AI 味规则

产物是角色卡与技能，每条都带 `source` 可追溯；先 `scan` 出候选，确认后再 `apply` 落库。

### 8. 给 agent 的 12 个工具

| 工具 | 作用 |
|---|---|
| `imgcanvas_status` | 服务 / 两条通道 / 数据目录状态；动手前先看 |
| `imgcanvas_projects` | 列画布、建画布 |
| `imgcanvas_canvas` | 读画布（节点、连线、rev） |
| `imgcanvas_canvas_op` | 改画布的唯一入口：加/改/移/删节点、连线、分组、视图，单事务 |
| `imgcanvas_cards` | 角色卡库增删查改 |
| `imgcanvas_compose` | 拼提示词 |
| `imgcanvas_skills` | 技能库增删查改 + 导出 SKILL.md |
| `imgcanvas_libs` | 姿势 / 服装 / 脸 / 深度 库检索 |
| `imgcanvas_gen` | 出图；`waitMs` 可直接等到产物并回写节点 |
| `imgcanvas_job` | 查任务状态与产物 |
| `imgcanvas_assets` | 素材检索 |
| `imgcanvas_distill` | 沉淀：扫描候选 / 落库 |

所以在 DSH 里可以直接说「在这张画布上按这张角色卡加一个生成节点，3:4，出两张」，agent 会用 `imgcanvas_canvas_op` + `imgcanvas_gen` 干活。

### 9. 纸面主题与嵌入参数

主画布页面认两个 query 参数（都在 `tools/legacy-patch.mjs` 里以补丁形式生成，**不手改生成物**）：

| 参数 | 作用 |
|---|---|
| `?theme=paper` | 换成 Prompt Desk 的纸面皮肤：暖白底 `#F8F1E3` + 暖色网格、墨蓝 2px 描边、橙色点缀、`2px 2px 0` 硬投影；同时把顶栏并进工具条（只剩一条栏）、标签条收进「画布 ▾」下拉 |
| `?canvas=<id>` | 打开后自动切到指定画布（等标签渲染出来再点，最多 15 秒） |
| `?canvas=new` | 让页面自己点一次「＋ 画布」新建 |

不带参数时（在 DSH 里正常打开）就是插件原来的冷白皮，两套皮肤互不影响。

### 10. 主要 API

Host 插件挂在 DSH web server 的 `/imgcanvas/api` 下：

| 分组 | 端点 |
|---|---|
| 状态 | `GET /health`、`GET /settings`、`POST /settings` |
| 节点画布 | `GET/POST /projects`、`GET/DELETE /projects/{id}`、`GET /projects/{id}/meta`、`POST /projects/{id}/ops` |
| **主画布** | `GET /legacy/load`、`GET /legacy/meta`、`POST /legacy/save`、`GET /legacy/canvases`、`POST /legacy/card-asset`、`POST /legacy/push`、`GET /legacy/card-asset/{file}` |
| 角色卡 / 技能 | `/cards`（含 `/cards/compose`）、`/skills`、`/distill` |
| 素材与库 | `/assets`、`/assets/file`、`/libs/{pose\|costume\|face\|depth}` |
| 生图 | `/gen`、`/job`、`/cancel`、`/prompts` |

单独跑（不开 DSH）：

```bash
node plugins/dsh-imgcanvas/server/standalone.mjs --port 8789 --data ./data
# → http://127.0.0.1:8789/imgcanvas/api/health
```

注意 standalone 只挂 `/imgcanvas/api/*` 的**服务层**（画布项目、角色卡、技能、库），不提供主画布页面与 `/legacy/*` 路由；要在浏览器里用完整画布，还是得装进 DSH。

---

## 第三部分 · 两者如何联动

### 推送做了什么

工作台里点「发到画布」（收件箱、提示词库详情、批量操作条都有），走 `POST /api/imgcanvas/push`：

1. **定目标画布**：`body.canvasId` → 配置里的 `legacyCanvasId` → 页面当前画布（`GET /legacy/canvases` 返回的 `active`）→ 第一张非「暂存」的画布。
2. **下载配图**：每条取前 N 张（默认 2，`maxImages` 可调，批量超过 5 条时自动不带图）。
3. **落素材**：`POST /imgcanvas/api/legacy/card-asset` 按内容哈希存成 `assets/card-<sha12>.<ext>`，同一张图不会存两份。
4. **写存档**：`POST /imgcanvas/api/legacy/push` 由插件整份合并写回——新卡片接在已有卡片**右侧**（`maxX + 380`）往下竖排，宽 340，高度按图片比例。
5. **去重**：卡片上记 `origin = pd:<itemId>`，同一条再推会跳过；`force: true` 强制再来一份。

### 为什么加了「推送台账」

主画布是**整份存档 + 秒级自动保存**，外部写入极容易被页面下一次自动保存盖掉。所以插件侧有一层台账 `legacy/pushed.json`：

- 推送时记下「推之前 / 推之后的 rev」和「还没被页面读到的卡片」；
- 之后任何页面保存时，服务端先把这些**页面还没读到过的卡片并回去**再写盘；
- 并且只对「这次 rev 变化正是推送造成」的那一次保存放行冲突（不会顺手放行真的并发冲突）；
- 页面只要正常刷新过一次（读到新卡片），台账就清空。

所以推完**刷新一下已经开着的主画布页**最稳（工作台推送成功会自动重载 iframe）。

### 选画布 / 新建画布

- 顶栏下拉切的是**推送目标** + **iframe 里显示的那张**：插件页面认 `?canvas=<id>`，会把内部切到同一张。
- 「+ 新建画布」让**页面自己**点它的「＋ 画布」新建（`?canvas=new`），而不是服务端直接往存档里塞一张——后者很容易被页面下一次自动保存覆盖。建完工作台会等清单里出现新 id，再把目标切过去，并提示「新建了「画布 3」，之后的推送都进这一张」。
- 你在插件页面内部切的画布会被写进存档（`activeId`），工作台 12 秒轮询时读到就自动跟随，两边的「当前画布」不会打岔。

---

## 配置速查

### 工作台 `apps/prompt-desk/app/data/config.json`

```json
{
  "image":  { "baseUrl": "https://img.yunfei.best", "key": "sk-...", "model": "gpt-image-2" },
  "canvas": { "legacyCanvasId": "kmujkl2q227on" }
}
```

- `image`：一键试验用的生图通道（不填则兜底读 `~/.dsh-imgcanvas/settings.json` 的 yunfei）。
- `canvas.legacyCanvasId`：画布页当前选中的画布；地址本身不写在这里，默认 `http://127.0.0.1:50104`，可用 `DSH_WEB_BASE` 覆盖。

### 插件 `~/.dsh-imgcanvas/settings.json`

```json
{
  "channel": "auto",
  "ratio": "3:4",
  "yunfei": { "baseUrl": "https://img.yunfei.best", "key": "sk-..." },
  "jimeng": { "cdpPort": 9333, "genUrl": "https://jimeng.jianying.com/ai-tool/generate?type=image" },
  "libRoots": { "pose": "...", "costume": "...", "face": "...", "depth": "..." }
}
```

环境变量覆盖：`IMGCANVAS_DATA`（默认 `~/.dsh-imgcanvas`）、`IMGCANVAS_CDP_PORT`（默认 9333）、`IMGCANVAS_JIMENG_URL`、`YUNFEI_BASE`、`YUNFEI_KEY`。

### 本机路径到素材库（不进仓库）

`plugins/dsh-imgcanvas/server/local-roots.json`：

```json
{
  "costume": "D:\\path\\to\\costume",
  "face": "D:\\path\\to\\faces",
  "depth": "D:\\path\\to\\pose-depth-gallery",
  "aigc": "D:\\path\\to\\aigc",
  "zySkillRoot": "D:\\path\\to\\skills\\zy-cinematic-realism"
}
```

缺文件/缺字段时一律降级成「库为空」，不影响其他功能。同理 `tools/legacy-patch.mjs` 找源文件用 `AIGC_SRC` 环境变量优先。

---

## 常见问题

**Q：画布页显示「还没连上画布服务」？**
DSH 的 web 没开或换了端口。先确认 `http://127.0.0.1:50104/imgcanvas/api/health` 有 JSON；端口不同就在页面输入框里改一次。

**Q：点「发到画布」提示没反应 / 报错？**
它不会静默失败：连不上会提示「连不上画布服务（DSH 开着吗？）」，连上了但没画布会提示并把你带到画布页。推送成功会 toast「已送到「画布 1」· N 条 · 配图 M 张（跳过 K 条已存在）」。

**Q：在 DSH 里另开着一个画布页，两边都弹「覆盖 / 取消」？**
这是插件原本的多标签页保护（主画布整份存档，谁后存谁覆盖）。推送台账能保证「刚推的卡不被冲掉」，但两边同时编辑同一张画布仍会互相打断 —— 建议同一时间只开一个画布页。

**Q：一条图都不出？**
看 `imgcanvas_status`：`channels.jimeng.reachable=false` 说明本机 Chrome 没带 `--remote-debugging-port=9333` 启动，或没登录即梦；`channels.yunfei.configured=false` 说明没配 key。两条都通不了，画布仍然可用，只是不能出图。

**Q：画布打开是空的？**
多半是视角问题，不是丢图：点右下角「适应」。卡片都存在 `<数据目录>/legacy/workspace.json` 里。

**Q：工作台的示例数据只有 3 条？**
`data.example` 只用来先看界面。要真实数据，跑 `node import.mjs`（导入 prompt_lib）与 `node collect.mjs`（抓 X）。

---

## 开发、测试与发布

### 测试

```bash
# 插件（Node 22）
cd plugins/dsh-imgcanvas
node --test tests/*.test.mjs        # 183 pass / 1 known fail
```

> 唯一失败的那条是图集命名断言（`图集名-序号-HHMM.png`），改动之前就已失败，与本套件无关。
> 注意 `node --test tests/`（传目录）在 Node 22 会被当成模块加载而报错，要写 `tests/*.test.mjs`。

```bash
# 工作台
node --check apps/prompt-desk/app/server.js
node --check apps/prompt-desk/app/public/app.js
```

### 主画布页面是生成物

`plugins/dsh-imgcanvas/app/legacy.html`（约 600KB / 13k 行）由 `tools/legacy-patch.mjs` 从上游 `<aigc>\infinite-canvas.html` 加一组补丁生成：

```bash
node plugins/dsh-imgcanvas/tools/legacy-patch.mjs     # AIGC_SRC 可指定源文件
```

要改主画布，**改补丁而不是改生成物**。目前与本套件相关的是这几条：

| 补丁 | 作用 |
|---|---|
| `P47-paper-theme` | 纸面皮肤 CSS + `?theme=paper` 开关 |
| `P48-canvas-param` | 画布标签带 `data-id`，支持 `?canvas=<id>` / `?canvas=new` |
| `P49-canvas-picker` | 纸面主题下把标签条换成「画布 ▾」下拉 |
| `P50-active-canvas` | 存档里记 `activeId`，读档时恢复 |
| `P51-one-bar` | 顶栏并进工具条，整页只剩一条栏 |
| `P52-bar-collapse` | 工具条「收起 / 展开」，状态存 localStorage |

### 发布快照

本仓库是从两个本机开发目录导出的快照，不是直接编辑的：

```powershell
node tools/sync.mjs            # 从 ../prompt-workbench 与 ../dsh-imgcanvas 导出
git add -A && git commit -m "sync: 重新导出快照"
```

`tools/sync.mjs` 用 `git archive` 只导出被跟踪的内容，所以 `data/`、`local-roots.json` 这类本机文件天然进不来。加 `--dry` 可先看会导出什么。

### README 截图怎么来的

`scripts/` 里两个脚本可以复现本文所有截图（**用的是假数据，不含任何真实画布内容**）：

```bash
python scripts/make-demo-cards.py                  # 画 3 张示意卡
node scripts/demo-canvas-server.mjs --port 8790    # 起一个只有 3 张卡的假画布
# 工作台用 data.example 起在 8801，把画布服务地址指到 8790，然后截图
```

---

## 安全边界

- 画布路由挂在 DSH 自己的 web server 上，不额外监听端口；素材与库的文件接口都做相对路径校验（拒绝 `..` 与绝对路径）。
- 画布存档**不写任何 API Key**；key 只留在 `<数据目录>/settings.json`（已被 `.gitignore` 挡在仓库外）。
- 即梦通道操作的是你本机已登录的浏览器会话，**不会**把账号信息传出本机。
- 工作台的采集只抓公开时间线，不做登录、不碰私信与受保护账号；所有数据都在本机，不上传。
- 仓库里没有任何真实凭据；测试里的 `sk-test-*` 一类都是夹具。

## 已知限制

- **一键试验不真出图**（只建队列记录）；要接自己的模型服务。
- **主画布多标签页**仍会各自弹「覆盖 / 取消」确认。
- **即梦通道**依赖浏览器里的「0 积分畅用」开关，官方改版要更新选择器；免费额度同时只允许 1 个任务，多张只能排队；卡住时需要手动处理（不会自动刷新页面）。
- **YOOAI / WebToMind** 只登记目录，不自动抓正文。
- `pose` 库原图目录在本机缺失时只有缩略图；`refs` 字段默认空，需要在面板里手工挂。
- 节点画布的素材上传/改名/删除、角色卡编辑等只到 API 与 agent 工具层，右侧栏面板 UI 未全接。

## 许可证

MIT，见 [LICENSE](LICENSE)。
