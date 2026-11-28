# 生图画布套件 · Prompt Desk + dsh-imgcanvas

两件事放在一个仓库里，因为它们是同一条流水线的两头：

- **`apps/prompt-desk`** —— 提示词工作台。本地跑，零依赖 Node：抓 X 账号、抓提示词站、把提示词整理成有槽位的条目、一键试验，然后把条目**推进画布**。
- **`plugins/dsh-imgcanvas`** —— [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）的插件「生图画布」：一个真正的无限画布，带角色卡、技能、四类素材库（姿势 / 服装 / 脸 / 深度），通道走即梦网页端与中转 API。

```
apps/prompt-desk/        工作台（Node 原生 http + 零依赖前端）
plugins/dsh-imgcanvas/   画布插件（DSH bundle：index.js + client.js + server/）
tools/sync.mjs           从两个源仓库导出快照到这里
```

## 它长什么样

工作台是六个界面：监控收件箱、账号监控、外接源、提示词库、试验记录、数据体检，外加一个**画布**页——把提示词库里的条目整条（正文 + Negative + 槽位 + 配图）推进画布，画布那边落成一张卡片，可以继续拿去生成。

画布插件在 DSH 里以两种形态出现：右侧栏面板，以及全屏的 `/imgcanvas/app`。嵌入工作台时走 `?theme=paper`，换成工作台那套纸面配色（暖白底、墨蓝 2px 描边、橙色点缀、硬投影），在 DSH 里直接打开则是插件原样。

## 快速开始

### 工作台

```powershell
cd apps/prompt-desk/app
cp -r data.example data     # 3 条示例数据 + 空配置
node server.js              # → http://127.0.0.1:8787
```

需要 Node.js 18+（在 v22 上验证）。`data/` 是你的本机数据（抓回来的提示词、截图、配置），已在 `.gitignore` 里。

### 画布插件

画布插件按 DSH 的 bundle 约定写：`package.json` 里 `dsh.bundle.patch` 指向 `./cordis.patch.yml`，宿主把 `server/` 挂到 `/imgcanvas/api`。装进自己的 DSH 之后：

- 右侧栏面板：画布 + 角色卡 + 技能
- 全屏：`/imgcanvas/app`（无限画布）/ `/imgcanvas/node`（节点画布）

本机绝对路径（素材库、aigc 存档）不进仓库：`server/local-roots.json` 被 gitignore 掉了，缺了就把对应功能降级成「库为空」，不会崩。

## 两者怎么接起来

工作台的画布页把条目推进画布插件的**主画布**（无限画布那一张）：

1. `POST /imgcanvas/api/legacy/card-asset` 把配图按内容哈希落到画布素材目录；
2. `POST /imgcanvas/api/legacy/push` 在存档里追加卡片（接在已有卡片右侧、按 `origin: pd:<itemId>` 去重）；
3. 主画布是「整份存档 + 秒级自动保存」，所以插件侧还有一个推送台账：页面下一次保存时把推送的卡片合并回去，不会把刚推的卡冲掉。

画布页支持优先选画布、新建画布（用插件自己的「＋ 画布」建，避免服务端写存档被页面覆盖），并跟随页面当前所在的画布。

## 发布方式

这里的代码是从两个本机开发目录导出的快照，不是直接编辑的：

```powershell
node tools/sync.mjs          # 从 ../prompt-workbench 和 ../dsh-imgcanvas 导出
git add -A && git commit -m "sync: 重新导出快照"
```

`tools/sync.mjs` 用 `git archive` 导出被跟踪的内容，`data/`、`local-roots.json` 这类本机文件天然不会进来。

## 许可证

MIT，见 [LICENSE](LICENSE)。
