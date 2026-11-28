# 生图画布 for DSH

> **v3 架构（2026-11-14）**：主界面已换成 **aigc 那套「资产画布 + 底部生成条」**（`app/legacy.html`，
> 由 `tools/legacy-patch.mjs` 从 `<aigc>\infinite-canvas.html` 生成，**不要手改**）。
> 它自带撤销/重做、批量下载、提示词库、素材库、分组、卡片、技能、导出导入工程、AI 扩写、生成队列与并发控制；
> 插件在此基础上补了 **实时模型下拉（yunfei `/v1/models`）** 与 **即梦 0 积分通道**。
> 历史存档已迁移到 `<数据目录>/legacy/workspace.json`（实测 85 张卡片 / 2 个画布 / 7 个技能 / 造梦师生效中）。
>
> 两个入口：`/imgcanvas/app` 主界面（aigc 版）· `/imgcanvas/node` 备用节点画布（插件原创）。
>
> 下面这段是节点画布时代的说明，仍然有效——它描述的是 `/imgcanvas/node` 与 agent 工具那一层。

把「即梦网页端 0 积分通道」和「yunfei 中转 API」两条生图能力，做成 DSH 里的**一张无限画布**：
节点是提示词、角色卡、生成器和图片，连线决定数据怎么流，点「生成」就出图；
同一张画布**人和 agent 都能改**。项目里攒下来的资料，可以一键**沉淀成角色卡和技能**。

这不是一个独立网页，而是 DSH 的一个插件 bundle：

- **Host 插件**：在 DSH 自己的 web server 上挂 `/imgcanvas/api/*`（画布存档 / 生图双通道 / 素材库 / 角色卡 / 技能 / 姿势服装脸深度库 / 提示词库），并把能力注册成 12 个 agent 工具。
- **Client 插件**：右侧栏一个「生图画布」tab，原生 React 画布，同源 fetch 上面那套 API。
- **核心服务零依赖**：`server/` 只用 `node:` 内置模块，可被 `node server/standalone.mjs` 单独拉起，不绑死 DSH。

```
dsh-imgcanvas/
├── package.json          bundle 清单（dsh.bundle.patch + dsh.client）
├── cordis.patch.yml      插入 Host 插件行
├── index.js              Host 插件：/imgcanvas/api 路由 + 12 个工具
├── client.js             Client 插件：右侧栏无限画布面板
├── server/               零依赖核心：画布存档 / 角色卡 / 技能 / 库 / 提示词 / 生图
│   └── gen/              两条生图通道 + 队列与降级
├── tools/                沉淀管线（distill）+ 即梦通道体检（jimeng-probe）
├── seed/                 首次启动的种子库（角色卡 / 技能）
├── tests/                node:test 回归
├── locale/               插件标题与描述
├── INCIDENTS.md          出过的问题：现象 / 根因 / 修复 / 教训
└── icon.svg              插件图标
```

## 环境要求

- DSH（桌面端或 `dsh web`）
- Node 20+（DSH 自带运行时即可）
- **即梦通道**：本机 Chrome 以 `--remote-debugging-port=9333` 启动，并已登录 `jimeng.jianying.com`
  （本机现成配置：用户数据目录 `<chrome-user-data-dir>`）
- **yunfei 通道**：`https://img.yunfei.best` 的 key（可选，即梦不可用时兜底）

两条都不通也能开画布、写提示词、管角色卡、整理素材，只是不能出图。

## SVG 与 GIF

- **SVG**：在主画布底部选择 SVG 输出，输入文字提示词，不带参考图。结果以 `.svg` 原文件保存，可预览并下载。构图要求可以写在提示词里，不发送像素尺寸。
- **GIF**：选择 GIF 输出，可指定 2–16 帧和每帧 20–2000 毫秒；实际帧数和时长由生成结果决定。对已有 GIF 打开帧批注，选择帧，在图上点位置写意见，然后提交。画布会把原帧和批注整理为分镜图发送，重新生成整个 GIF，并保留原图。
- 两种格式均使用已配置的 yunfei，要求模型与中转支持所选格式；GIF 带参考或按帧批注重绘还需要 `/v1/images/edits`。预览、批注和下载在本地画布内，AI 生成不离线。不支持时直接反馈，不会悄悄改成静态图或忽略参考图。
- 对话可调用 `imgcanvas_gen`，传 `output_format: "svg"` 或 `"gif"`；后者另支持 `frame_count` 和 `frame_duration_ms`。

## 安装

### 已安装状态（2026-11-14）

本机已按「目录链接」方式装进 `desktop` profile：

- `D:\其他\dsh data\profiles\desktop\node_modules\@local\dsh-imgcanvas` → junction 指向本目录
- `profiles\desktop\package.json`：`dependencies` 加了 `"@local/dsh-imgcanvas": "link:<plugin-dir>"`，`dsh.profile.bundles` 加了 `@local/dsh-imgcanvas`（原文件已备份为 `package.json.bak-20261114-012522`）
- 配置已预置到 `~/.dsh-imgcanvas\settings.json`（含 yunfei key，UTF-8 无 BOM）

**⚠️ 改动 profile 后需要重启 DSH 才会加载新 bundle。** 重启后打开右侧栏，起始页工具卡片里应出现「生图画布」。

验证（在 DSH 里任意会话问一句即可，或看工具列表）：

```
imgcanvas_status   → 应返回 ok:true、channels.jimeng.reachable、channels.yunfei.configured:true
```

如果重启后右栏仍没有入口：确认 `profiles\desktop\package.json` 的 `dsh.profile.bundles` 里有 `@local/dsh-imgcanvas`，并检查 `node_modules\@local\dsh-imgcanvas\index.js` 是否存在。

### 全新安装（换机器时）

1. 打开 DSH 左侧栏的 **插件** 页 → **添加插件**（箭头菜单里选「安装第三方插件」）。
2. 包名输入框里粘贴本目录的**绝对路径**：`<plugin-dir>`，点 **安装**。
3. 安装会把它登记进 profile 的 bundle 列表；完成界面点 **立即启用**。
4. 启用后打开右侧栏，起始页工具卡片里出现「生图画布」。点它进入画布（没有右侧栏时先展开右栏）。
5. 改代码时：安装的是**目录链接**（link），改完直接生效；浏览器没刷新就重开面板或刷新页面。
6. 若本地目录安装被 pnpm 的 workspace 规则挡住，改用打好的包：`dist/local-dsh-imgcanvas-0.1.0.tgz`。
   **注意**：tgz 安装是快照，改代码后要重新打包再重装。

> 本 bundle 没有构建步骤、没有依赖安装、没有 `postinstall`：纯 JS 直接加载。

## 配置

环境变量（安装后可在 profile 的 `cordis.patch.yml` 里给插件行加 `config:` 覆盖同名项）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `IMGCANVAS_DATA` | `~/.dsh-imgcanvas` | 数据目录：画布、角色卡、技能、素材、任务 |
| `IMGCANVAS_CDP_PORT` | `9333` | 即梦通道用的 Chrome 调试端口 |
| `IMGCANVAS_JIMENG_URL` | `https://jimeng.jianying.com/ai-tool/generate?type=image&workspace=24514758677260` | 即梦生成页 |
| `YUNFEI_BASE` | `https://img.yunfei.best` | yunfei 中转地址 |
| `YUNFEI_KEY` | — | yunfei key（也可在面板「设置」里填，落到 `<数据目录>/settings.json`） |

数据布局：

```
<数据目录>/
├── settings.json        { channel, ratio, yunfei:{baseUrl,key}, jimeng:{cdpPort,genUrl}, libRoots, promptLib }
├── projects/<id>.json   一张画布一个文件（含 rev 乐观锁）
├── cards/<id>.json      角色卡
├── skills/<id>.json     技能
├── assets/<项目>/…      出图与上传的素材
├── jobs/<id>.json       出图任务
└── cache/               库索引缓存
```

## 用起来

1. 右侧栏 →「生图画布」→ 新建画布。
2. 双击空白：加 **提示词 / 角色卡 / 生成 / 图片 / 便签** 节点。
3. 角色卡节点选一张卡 → 「展开提示词」把卡字段拼成完整提示词 → 连线到生成节点。
4. 生成节点选通道（auto / 即梦 / yunfei）与画幅 → 点「生成」→ 进度与产物回到节点上。
5. 素材抽屉里点一张图就插进画布；角色卡抽屉点一张卡就建卡节点。
6. 技能抽屉里可以「导出 SKILL.md」，把技能装进 DSH 技能库。

快捷键：滚轮缩放、空白拖平移、`0` 复位视图、`Delete` 删除选中、双击提示词节点编辑。

## 两条生图通道

**即梦网页端 0 积分通道（默认优先）**
走本机 Chrome 的 CDP，模拟一次真实操作：打开生成页 → 打开「0 积分畅用」开关（必须读到 `0/张` 才继续）→ 填词 → 提交 →
轮询新图 hash → **在页面内**取原图字节回传落盘。因为取字节在浏览器里做，宿主进程没有外网也能出图。
超时 7 分钟，期间自动保活（合成鼠标活动，防挂起）。

**yunfei 中转（兜底）**
`POST /v1/images/generations`，Bearer key，兼容 `b64_json` 与 `url` 两种返回。即梦闸门不过或超时，`auto` 会自动降级到这里。

## 给 agent 的 12 个工具

| 工具 | 作用 |
|---|---|
| `imgcanvas_status` | 服务 / 两条通道 / 数据目录状态；动手前先看 |
| `imgcanvas_projects` | 列画布、建画布 |
| `imgcanvas_canvas` | 读画布（节点、连线、rev） |
| `imgcanvas_canvas_op` | 改画布的唯一入口：加/改/移/删节点、连线、分组、视图，单事务 |
| `imgcanvas_cards` | 角色卡库增删查改 |
| `imgcanvas_compose` | 拼提示词（长相→姿势→服装→构图→风格锚点→负面） |
| `imgcanvas_skills` | 技能库增删查改 + 导出 SKILL.md |
| `imgcanvas_libs` | 姿势 / 服装 / 脸 / 深度 库检索 |
| `imgcanvas_gen` | 出图；`waitMs` 可直接等到产物并回写节点 |
| `imgcanvas_job` | 查任务状态与产物 |
| `imgcanvas_assets` | 素材检索 |
| `imgcanvas_distill` | 沉淀：扫描候选 / 落库 |

## 沉淀（角色卡与技能）

`imgcanvas_distill` 或面板里的「沉淀扫描」会把三处资料变成结构化产物：

- `<aigc>\data\workspace.json` —— 旧画布里的卡片与技能（流式解析，不整份读进内存）
- `prompt_lib/` —— 提示词库、7 个画布技能、造梦师、配方式拼装模板
- `loop/` —— 迭代日志、MASTER_PROMPT、反 AI 味规则

产物：角色卡（`face/hair/makeup/outfit/pose/scene/light/camera/styleAnchors/negative/promptText`）与
技能（`systemPrompt/steps/rules/refs`），每条都带 `source` 可追溯。技能可一键导出成
`~/.agents/skills/<id>/SKILL.md`，之后你和 agent 都能直接调用。

## 单独跑（不开 DSH）

```bash
node dsh-imgcanvas/server/standalone.mjs --port 8789 --data ./data
# 接口：http://127.0.0.1:8789/imgcanvas/api/health
```

## 体检与测试

```bash
node dsh-imgcanvas/tools/jimeng-probe.mjs          # 只读体检：CDP 可达 / 闸门状态 / 余额
node dsh-imgcanvas/tools/smoke-live.mjs            # 端到端联调（28 项，不花钱）
node dsh-imgcanvas/tools/smoke-live.mjs --gen      # 多跑一次真实出图（花 yunfei 额度）
node dsh-imgcanvas/tests/server.test.mjs           # 31 项
node dsh-imgcanvas/tests/gen.test.mjs              # 26 项
node dsh-imgcanvas/tests/client.test.mjs           # 模块契约 + 纯函数 + 渲染冒烟
node dsh-imgcanvas/tests/distill.test.mjs          # 21 项
```

## 出过的问题

[`INCIDENTS.md`](INCIDENTS.md) 逐条记了真出过的问题：现象、根因、修复补丁、验证方式、教训。
改这个插件之前先翻一遍——里面有几条是"改了生成物 / 读档失败还去存档"这类会丢数据的坑。

## 安全边界

- 路由挂在 DSH 自己的 web server 上，天然只对本机 GUI 生效；不额外监听端口、不开 CORS。
- `/assets/file`、`/libs/*/img` 都做相对路径校验，拒绝 `..` 与绝对路径。
- 画布存档**不写任何 API Key**；key 只留在 `<数据目录>/settings.json`。
- 即梦通道操作的是你本机已登录的浏览器会话，**不会**把账号信息传出本机。

## V1 已知限制

- 即梦通道依赖浏览器里的「0 积分畅用」开关；官方收紧或页面改版时需要更新选择器（已用「文案锚点」做宽，真实 DOM 上验过）。
- **免费额度同时只允许 1 个任务**，多张图只能排队；页面上有卡住的任务时提交会被拒（`BUSY`）。
- 即梦通道**不会自动刷新页面**（`reloadOnStuck=false`）——刷新会杀掉正在跑的任务，卡住时需要手动处理。
- 即梦「等新图 → 取图 → 落盘」这一段目前只在假 CDP 上全绿，真机联调走到了「点提交」就被 1 并发槽位挡住，还没完整跑通一次。
- 参考图：即梦走**拖拽投放**（页面没有 `input[type=file]`），单次 ≤4 张；yunfei 走 `/v1/images/edits`，单张 ≤20MB。
- 面板端：素材上传/改名/删除、角色卡编辑、技能编辑、分组 UI、撤销重做、节点缩放尚未做（API 与 agent 工具都已支持，只是 UI 未接）。
- 小地图、缩略图分级、SSE 实时推送、图片工具条（裁剪/遮罩/扩图）尚未实现；同步靠 4 秒轮询。
- 生成进度只有状态（排队 / 运行 / 完成 / 失败），没有百分比。
- `pose` 库原图目录本机缺失（`costume\repo\img`），只有缩略图。
- 角色卡 `refs` 字段目前为空（源资料没有逐卡参考图绑定），可在面板里手工挂。
- 画布面板宽度受右侧栏约束，窄面板下工具栏会换行。
