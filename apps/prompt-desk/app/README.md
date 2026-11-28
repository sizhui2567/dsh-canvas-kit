# Prompt Desk · 本地工作台

把 X 账号监控、外接提示词站和本地素材库合成一个能用的桌面工作台：**看到 → 提取 → 试跑 → 回看**。

零依赖，只需要 Node.js 18+（本机 v22 已验证）。

## 启动

```powershell
cd prompt-desk/app
node server.js
```

然后打开 http://127.0.0.1:8787

或者双击 `start.bat`（会启动服务并打开浏览器）。

## 四条命令

| 命令 | 作用 |
|---|---|
| `node server.js` | 启动工作台（默认 8787） |
| `node collect.mjs --accounts 4 --per 15` | 抓一轮 X 监控（4 个账号、每号 15 条） |
| `node crawl.mjs --max 20` | Promptsref 增量补抓（6 秒间隔、断点续爬） |
| `node import.mjs` | 重新导入 prompt_lib（分类 md + Promptsref 902 条） |

`collect.mjs` 支持 `--dry`（只看会抓到什么，不写库）。采集器会自己读 `data/db.json` 里**已开启**的账号。
**不做后台常驻、不自动定时**：所有抓取都由你手动跑一次。

## 数据

- `data/db.json`：条目、账号、源、试验、同步日志。所有界面写操作都会落在这里。
- 首次使用先跑 `node import.mjs`，会生成 1320 条（X 418 + Promptsref 902）；之后 `collect.mjs` 往上加。
- 去重键：X 用 `sourceUrl`（status 链接），导入用标题 + 文件名哈希。

### 想先空跑一遍

`data/` 里是本机抓回来的东西，**不进仓库**。仓库里给的是 `data.example/`（3 条示例 + 空配置）：

```powershell
cp -r data.example data   # 或者手动把两个 json 拷进 data/
node server.js
```

`data.example/db.json` 里的作者是 `sample_creator` / 示例账号，配图是空的——只为让你先看到界面。

## 六个界面

1. **监控收件箱**：新抓到的条目、筛选、右侧详情（摘要 + 缩略图 + 查看全文与配图）、底部一键试验条（旁边「发到画布」）。
2. **账号监控**：开关、频率、提取范围、上次采集时间；添加账号会进 `db.json`，下次跑 `collect.mjs` 生效。
3. **外接源**：三个站作为书签，卡片上直接显示完整网址，点「打开网站」即开；不后台常驻、不自动同步。
4. **提示词库**：全部条目，按用途/来源筛、搜索、收藏、复制、去试验、「发到画布」；「导入」支持粘贴 JSON 数组或 `---` 分隔的多条文本（单次最多 50 条）。
5. **画布**：内嵌 DSH 的 `dsh-imgcanvas` **主画布**（那张能出图的无限画布，见下节）；右上角选画布 / 新建画布 / 刷新 / 新窗口打开。
6. **试验记录**：试验队列、改动对照（原文 → 本次改动）、执行日志；「筛选」按 排队/进行中/已完成/失败 循环过滤。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/items?use=&source=&q=&fav=&limit=&offset=` | 条目查询 |
| GET | `/api/items/:id` | 单条 |
| PATCH | `/api/items/:id` | `{fav}` / `{use}` |
| POST | `/api/items` | 手动新建 |
| GET/POST | `/api/accounts` | 列表 / 新增 |
| PATCH | `/api/accounts/:id` | `{on}` / `{freq}` / `{scope}` |
| GET | `/api/sources` | 源列表（带实时条目数） |
| POST | `/api/sources/:id/sync` | 记一次同步意图（实际抓取由采集器做） |
| GET/POST | `/api/trials` | 试验列表 / 新建 |
| PATCH | `/api/trials/:id` | 改状态、进度 |
| GET | `/api/stats` | 总数、今日新增、用途分布、来源分布 |
| GET | `/api/logs` | 最近 30 条采集/同步日志 |
| GET | `/api/imgcanvas` | 画布桥状态：`{ok, baseUrl, legacyCanvasId, legacy{rev,canvases,picked}, version, error}` |
| PATCH | `/api/imgcanvas` | `{baseUrl}`（改画布服务地址，改的时候当前画布一起清空）或 `{legacyCanvasId}`（选画布） |
| POST | `/api/imgcanvas/push` | `{itemIds[], canvasId?, maxImages?, force?}` 把条目推成主画布里的卡片 |

## 画布（接 DSH 的 dsh-imgcanvas）

「画布」页把本项目里已有的 **dsh-imgcanvas 插件**的主画布（`/imgcanvas/app`，那张能出图的无限画布）直接嵌进来用，条目可以一键推过去变成**一张张图片卡片**：图 + 提示词，按 `画布 1 / 画布 2 / 暂存` 分栏存放。

**前置条件**：DSH 的 web 接口开着（默认 `http://127.0.0.1:50104`，即 `dsh web` 起的那份），插件在跑。验证：打开 `http://127.0.0.1:50104/imgcanvas/api/health` 有 JSON。

**地址与当前画布存在** `data/config.json`：

```json
{ "canvas": { "legacyCanvasId": "kmujkl2q227on" } }
```

也可以不写文件，用环境变量兜底：`DSH_WEB_BASE=http://127.0.0.1:50104 node server.js`。

**推送做了什么**（`POST /api/imgcanvas/push`）：

1. 读画布清单（`GET /imgcanvas/api/legacy/canvases`），按 `legacyCanvasId` 或第一张非「暂存」的画布定目标。
2. 每条 item 取前 N 张图（默认 2，`maxImages` 可改）下载，再 `POST /imgcanvas/api/legacy/card-asset` 落成内容寻址的素材文件（`assets/card-<sha12>.<ext>`，同一张图不会存两份）。
3. `POST /imgcanvas/api/legacy/push` 由插件整份合并写回存档：新卡片接在现有卡片**右侧**（`maxX + 380`）往下竖排，宽 340，高度按图片比例。
4. 去重靠卡片上的 `origin = pd:<itemId>`：同一条再推会跳过，`force: true` 强制再来一份。

**它为什么不冲掉你手头的改动**：主画布是整份存档 + 几秒自动保存，外部写很容易被下一次自动保存盖掉。插件侧为此加了一层**推送台账**（`legacy/pushed.json`）：推送记下「推之前/推之后的 rev + 还没被页面读到的卡片」；之后任何页面保存时，服务端先把这些**页面还没读到过的卡片并回去**再写盘，并且只对「这次 rev 变化正是推送造成」的那次保存放行冲突。页面只要正常刷新过一次（能读到新卡片），台账就清空。所以推完建议**刷新一下已经开着的主画布页**（本页推送成功后会自动重载 iframe）。如果你在 DSH 里另开着一个主画布标签页，两边同时改还是会各弹一次「覆盖/取消」的确认——那是插件原本的多标签页保护，不是这次加的。

**没连上时**：页面给出地址输入框和排错步骤；推送会提示「连不上画布服务（DSH 开着吗？）」，不会静默失败。

**选画布 / 新建画布**：右上下拉切的是「推送目标」和「iframe 里正显示的那张」——插件页面认 `?canvas=<id>`，会把画布内部切到同一张（URL 带 `?canvas=new` 就让页面自己点一次「+ 画布」新建）。新建画布之所以让页面自己建、而不是服务端直接写存档：主画布是整份存档 + 自动保存，服务端插一张进去很容易被页面下一次保存覆盖。新建后本页会等画布清单里出现新 id，再把目标切过去。

**配色对齐**：画布页用 `/imgcanvas/app?theme=paper` 打开，插件那边认这个参数就把画布换成本工作台的纸面配色（暖白底、墨蓝 2px 描边、橙色点缀、硬投影）。不带参数时（比如在 DSH 里直接打开）还是插件原来的冷白皮，互不影响。

**一条栏**：同一个参数下，顶部的「生图画布 / 分组 / 模型」那栏会并进下面的工具条，整页只剩一条横栏；画布标签也收进「画布 1 ▾」下拉里，画布再多也不会被「＋ 画布」挡住。在 DSH 里打开时还是原来的两栏 + 标签条。

## 已知边界

- **X 采集**：走 fxtwitter 公开接口，不需要登录；会 404 限流，采集器已加 2.5 秒重试。只抓公开时间线，不碰私信或受保护账号。
- **WebToMind**：正文在登录墙后，目前只存预览与槽位结构，不自动补写。要全文得你打开浏览器登录，由你复制或另存后导入。
- **YOOAI**：目录可访问，分页与正文字段还没验证，入库数为 0。
- **一键试验**：现在只创建队列记录（`queued`），**没有真正调用生图接口、不扣费**。接生图通道时在 `/api/trials` 里接你的模型服务，再把状态改成 `running → done/fail`。
- **画布**：能力由 DSH 的 `dsh-imgcanvas` 插件提供，本项目只做桥接；DSH 关掉时页面会提示怎么重连，推送会明确报错而不是假装成功。主画布是整份存档，多开标签页仍会各自提示「覆盖 / 取消」（插件原有行为）。
- 采集与预览都在本机；不向外部上传你的库。

## 目录

```
app/
  server.js      本地服务 + API
  import.mjs     prompt_lib → db.json
  collect.mjs    X 监控采集
  data/db.json   数据
  public/        六屏前端（home / accounts / sources / library / canvas / trials）
../              静态设计稿（同款，供对照）
```

## 帖子全文与配图（2026-11-16 追加）

- 采集时会一并保存：`text` 全文（未截断）、`media.all` 里的图片 URL / 尺寸 / Alt、作者显示名（`authorName`）。
- 收件箱列表：来源下方标出「N 图」。
- 收件箱详情：正文摘要 + 缩略图条 + 「查看全文 与 N 张图」；点正文框或按钮都会打开阅读器。
- 阅读器：整篇原文（保留换行）+ 图片九宫格（点开原图）+ 来源与时间 + 「打开原帖」。
- 提示词库详情：同样有缩略图与阅读器。
- 已入库的老条目会在下次采集时自动补图（同一 `sourceUrl` 合并，不重复入库）。

## 外接源处理方式（2026-11-16）

| 源 | 判定依据 | 处理方式 | 现状 |
|---|---|---|---|
| Promptsref | robots 允许 `/`，只禁 `/api/`、`/_next/`；详情页正文服务端渲染在 `#prompt-full-text` | **自动增量**：每轮扫库页拿 share_id → 逐页取正文，6 秒间隔、断点续爬，只走允许的路径 | 已实现 `crawl.mjs`；916 条入库，队列还能继续 |
| YOOAI | 列表与正文都在 `/api/` 后面，robots 明确 `Disallow: /api/` | **只做目录 + 手动导入**：不自动抓；需要时你复制正文/另存页面，从「提示词库 → 新建」进入 | 已标注策略；0 条入库 |
| WebToMind | 登录墙 + SPA 客户端渲染；Content-Signal `ai-train=no, use=reference` | **只读预览 + 手动导入**：只存预览与槽位结构；全文靠你粘贴或另存 HTML 导入，工具不代登录 | 已标注策略；0 条入库 |

通用规则：原文优先不补写；来源链完整（站名/URL/作者/时间/抓取方式）；同源按 id、跨源按正文指纹去重；任何同步可停可回滚；删除只删本地副本。
