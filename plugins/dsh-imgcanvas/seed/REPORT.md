# 沉淀报告 · 角色卡 & 技能种子库（seed/）

> 生成器：`dsh-imgcanvas/tools/distill.mjs`（零依赖，只用 `node:` 内置模块）
> 生成时间：2026-11-13　|　Node v22.18　|　工作区 `<workspace>`
> 复现：`node dsh-imgcanvas/tools/distill.mjs --apply dsh-imgcanvas/seed --overwrite`
> 本目录是**插件首次启动的种子库**：`seed/cards/*.json`（71 张卡）、`seed/skills/*.json`（12 个技能）。

---

## 一、结论速览

| 项 | 数量 | 说明 |
|---|---|---|
| 角色卡 | **71 张** | 要求 ≥60 ✅ |
| 技能 | **12 个** | 要求 ≥8 ✅（aigc 原始 7 个 + 提炼 5 个） |
| 卡片来源 | aigc 69 / loop 2 | `prompt_lib/24-canvas-prompts.md` 的 75 张与 aigc **完全重叠**，已合并（记在 `mergedFrom`） |
| 技能来源 | aigc 7 / distill 5 | 其中「造梦师」由 aigc 的 `sk_zy_cine` 与 `prompt_lib/25` 合并而成 |
| 卡名 | 71/71 无画幅碎片、无重名 | 命名单独一层，`nameSource` 分布见 §2.5 |
| promptText | 71/71 有原文 | 中位 756 字，最长 9488 字，**没有一条是编的** |
| 卡片 id | `c_` + sha1(提示词正文) | **与名字无关**：改名不会让画布上已引用的卡片失联 |
| 带 negative 的卡 | 27/71 | 另外 44 张的原文里本来就没有负面区（不是没抽到） |
| 峰值内存 | RSS 166MB / maxRSS 170MB | 上限 300MB ✅（253MB 源文件全程流式） |

---

## 二、抽取口径（可复查）

### 2.1 253MB 的 `workspace.json` 怎么读的

`fs.createReadStream` 逐块扫描 JSON 文本，把**超长字符串整段替换成 `""`**（dataUrl 的 base64 占全文件 99%），
短字符串保留**原始转义序列**（不重新编码，交给 `JSON.parse` 解码，所以 `\n` 不会被写成字面量），
每 32 块 `join` 压实一次以免 V8 的 `SlicedString` 一直拽着 1MB 父串不放。
清洗后文本约 300KB，再 `JSON.parse`。

实测：扫描 253MB 全程 **RSS 155MB / 进程峰值 maxRSS 166MB**，耗时约 0.8s。

### 2.2 卡片准入闸门（`rejectReason`）

宁可少收，也不往种子库里塞不能出图的东西。四条剔除规则：

| 规则 | aigc 剔除 | prompt_lib 剔除 |
|---|---|---|
| 空 prompt | 2 | 0 |
| 过短（< 24 字，多是标题） | 3 | 3 |
| 不是提示词（开头是「未收到 / 告诉他 / 帮我…」这类对话或口语指令） | 2 | 2 |
| 含未成年描述且**没有**成年锚点 | 1 | 1 |

⚠️ 最后一条是**安全闸**：`A seventeen-year-old Chinese girl…` 这条原文没有「成年」锚点，被挡在外面；
其余 12 张出现「未成年 / minor」字样的卡因为同时写了「成年 / adult」，且这些词都在**负面清单里**，判定为安全、保留。

### 2.3 槽位怎么来的（只搬运，不改写）

- 提示词按 `。！？；` 与换行切句，超长句再按逗号切（约 140 字一段）。
- 八个槽位各有一张关键词权重表（`SLOT_KEYWORDS`，中英混编），每句打分，**每槽最多取 2 句、单槽 ≤300 字**。
- 「重点锁定 / 避免 / 不出现 / 排除」开头的句子，以及用 `＋` 串起来的回顾句，**不参与槽位抽取**（它们是摘要和负面清单）。
- 「不看镜头 / 看向镜头」先中和掉再给 camera 槽打分，避免眼神句抢机位槽。
- 抽出来的永远是**原文整句**，不做任何改写、不补词。

### 2.4 其他字段

| 字段 | 口径 |
|---|---|
| `negative` | 只从「不出现 / 避免 / 负面 / 禁止 / 排除 / Avoid」标签后切；标签后必须紧跟冒号，或标签在行首、或后面是顿号清单；≤12 条 |
| `styleAnchors` | 按固定锚点表匹配，**硬截到 2 条**（契约硬约束）；一条都没匹配到就用模板标签兜底 |
| `template` | A/B/C 按信号计数（C 类信号 ≥2 处直接判 C） |
| `tags` | 模板标签 + 画幅（9:16 / 3:4 / 4:5 / 2:3 / 16:9 / 1:1）+ 题材标签，≤6 条 |
| `id` | **`c_` + sha1(整段提示词) 前 10 位** —— 只跟提示词正文有关，**与名字无关**。改名 / 重新命名不会改 id，画布上的 card 节点和别人的收藏不会失联；空白与换行差异也不影响（先 squash 再哈希） |
| `sourceFile` / `sourceRef` / `promptTextSource` | 每条都带，能定位到「哪个文件、第几个画布第几张卡」 |

### 2.5 命名层（`deriveNameInfo`）

卡名不能直接拿提示词开头——那全是「竖构图」「主体」「16:9 横向画幅」。命名是单独一层：

1. **剥画幅 / 格式前缀**：`竖构图｜竖幅｜竖版｜竖屏｜横版｜画面比例｜画幅｜构图｜比例｜主体｜提示词` + `9:16 / 3:4 / 16:9 …` + 开头括号补充，**循环剥**到开头不再是这类词为止。
2. **按优先级抓锚点**：JSON 槽位字段 → 书名号角色名（`X｜《作品》`、`X《作品》`）→ 方括号（`【原神甘雨】`，太短就带上后面那一格公式）→ `X cosplay/COS` → 身份短语（瑜伽教练 / 旗袍符纸少女）→ **场景 + 动作/主体**（`竹林·单腿站立`、`办公区·保洁员`）→ `A × B` 公式前两格 → 英文 Title Case → 首句短语 → 泛称主体。
3. **长度 6–16 字**（纯英文放宽到 20，英文按词走，16 字只够两个词），超长在词边界截、去首尾标点、不留「、，（）」残尾。
4. **可追溯**：`nameRaw` = 原始首句（截 60 字，JSON 卡用描述首句），`nameSource` ∈ `role|scene|book|english|fallback`。
5. **兜底**：实在抽不出就用 `模板字母 + 序号`，如 `A-48 手机抓拍人物`，不再用「主体」。
6. **同名消歧**：重名的按出现顺序加 `·2 / ·3`，抽屉里不会出现两个一模一样的名字。
7. 两个防误判：负面小句（「不要未成年学生感」）里的「学生」不参与命名；「白领制服」里的「白领」也不算身份。

本轮 `nameSource` 分布：**scene 32 / english 15 / role 12 / fallback 9 / book 3**（71 张，无重名，长度 6–16 的 67 张）。

---

## 三、来源明细（取到什么、丢了什么）

### 3.1 `<aigc>\data\workspace.json`（253MB）

| 项 | 数字 |
|---|---|
| 画布 | 2 个（画布 1 / 画布 2） |
| 原始卡片 | 85 张 |
| 通过闸门 | 77 张 |
| 去重后并入种子库 | **69 张**（另有 8 张是 aigc 内部重复，已合并） |
| 技能 | 7 个，`systemPrompt` **全部原文照抄**：`sk_default` 通用扩写 / `sk_cine` 电影感扩写 / `sk_retro` 怀旧胶片风 / `sk_minimal` 极简插画 / `sk_zy_cine` 造梦师·电影写实 / `sk_candid` 偷拍感角色摄影 / `sk_turnaround` 角色三视图 |

### 3.2 `prompt_lib/`

| 文件 | 用途 | 结果 |
|---|---|---|
| `00-INDEX.md` | 建立地图（五个来源的六条共识、三套模板用法） | 结论进了「配方拼装」技能的 rules |
| `24-canvas-prompts.md` | 81 个卡片块（含 `- 技能:` 与 `原始输入`） | 解析出 81 块 → 取用 75 → **全部与 aigc 重叠**，75 张都记进 `mergedFrom` |
| `25-local-skill-zy-cinematic-realism.md` | 造梦师 9 步工作流 + 5 条铁律 | 逐字抽成 steps/rules，与 aigc 的同名技能合并 |
| `23-canvas-skills.md` | 7 个技能原文 | 作为 4 个内置技能的 `refs` |
| `26-canvas-compose-spec.md` | 拼提示词公式（长相→姿势→服装→深度） | 进了「配方拼装」的 systemPrompt 与 rules |
| `27-配方式拼装模板.md` | 六段骨架 + 三套模板 + 反 AI 味清单 + 崩坏改法表 | 「配方拼装」主体、「反 AI 味清单」的一部分 |
| `20/21/22` 库说明 + `pose-index.csv` / `costume-index.csv` | 姿态 1439 / 服装 1407 / 脸 1499 | 只作为 refs 与「配方拼装」步骤里的检索指引 |
| `44-反差配方.md` | 四层对冲 + 填空模板 + 三条红线 | 「反差配方 · 四层对冲」技能 |
| `45-提示词优化流程.md` | 三层诊断 + 收敛式迭代 | 「提示词优化流程 · 三层诊断」技能 |
| `42-学习笔记-不良-五个审美抓手.md` | 审美层五条抓手 | 进了「提示词优化流程」的 steps/rules |

### 3.3 `loop/`

| 文件 | 用途 | 结果 |
|---|---|---|
| `MASTER_PROMPT.txt` | 旗袍符纸少女母版（r16） | **1 张卡**（1201 字，原文） |
| `MASTER_PROMPT_14FIELD.txt` | 14 字段母版 | **1 张卡**（751 字，原文） |
| `AVOID_RULES.md` | 七条硬性规避 + 通用负面块 + 五问自检 | 「反 AI 味清单」主体 |
| `SKILL_NOTES.md` | 画幅/积分/提交/去重的实战坑 | 「即梦出图运维 · 参数与踩坑」主体 |
| `COS_LINE.md` | 四色公式、内容去重、队列纪律 | 进「即梦出图运维」的 steps/rules |
| `ITERATION_LOG.md` | 17 轮迭代的「有效词/有害词」 | 作为 refs（未逐条结构化） |

---

## 四、卡片字段完整度（八槽位填充率）

| 槽位 | 填充 | 比例 | 平均字数 | 判读 |
|---|---|---|---|---|
| `scene` | 64/71 | 90% | 108 | 原文几乎都会写背景，最稳 |
| `light` | 64/71 | 90% | 105 | 直闪 / 窗光 / 主辅光写得很足 |
| `camera` | 60/71 | 85% | 108 | 焦段、机位高度、裁切边界普遍齐全 |
| `hair` | 51/71 | 72% | 81 | 好 |
| `pose` | 49/71 | 69% | 93 | 好 |
| `face` | 45/71 | 63% | 100 | 偏中：不少卡把长相交给参考图，正文只写「保持一致」 |
| `outfit` | 45/71 | 63% | 94 | 同上 |
| `makeup` | 26/71 | **37%** | 77 | 最低：原文本来就不写妆容（写「素颜」或干脆不提） |

其他：`tags` 71/71 非空；`styleAnchors` 71/71 非空且都 ≤2；`negative` 28/71；`refs` **0/71**（见缺口）。
语言分布：中文卡 53 张（平均填 6.1/8 槽）、英文卡 18 张（平均填 4.4/8 槽）——英文卡填充率明显低，因为关键词表以中文为主。

风格锚点分布（含兜底）：低饱和冷调 23、手机抓拍 22、影棚画报 18、胶片颗粒 9、纪实抓拍 9、手机直闪 4、二次元转译 4、CCD 直闪 3、梦核 1、国风旗袍 1。
模板分布：A 手机抓拍 52 / B 影棚画报 12 / C 二次元转译 7。

---

## 五、技能清单（12 个）

| id | 名称 | 来源 | systemPrompt | steps | rules | refs |
|---|---|---|---|---|---|---|
| `s_sk_default` | 通用扩写 | aigc | 原文 134 字 | 3 | 3 | 1 |
| `s_sk_cine` | 电影感扩写 | aigc | 原文 106 字 | 4 | 4 | 1 |
| `s_sk_retro` | 怀旧胶片风 | aigc | 原文 104 字 | 4 | 3 | 1 |
| `s_sk_minimal` | 极简插画 | aigc | 原文 82 字 | 4 | 3 | 1 |
| `s_sk_zy_cine` | 造梦师·电影写实 | aigc + prompt_lib/25（合并） | 原文 490 字 | **9** | **8** | **10** |
| `s_sk_candid` | 偷拍感角色摄影 | aigc | 原文 1344 字 | 6 | 6 | 1 |
| `s_sk_turnaround` | 角色三视图 | aigc | 原文 2011 字 | 7 | 5 | 1 |
| `s_anti_ai_smell` | 反 AI 味清单 | distill | 拼装（摘引 AVOID_RULES / 27 §4 / SKILL_NOTES） | 5 | 5 | 4 |
| `s_compose_six` | 配方拼装 · 六段骨架 | distill | 拼装（摘引 27 + 26） | 6 | 6 | 7 |
| `s_prompt_optimize` | 提示词优化流程 · 三层诊断 | distill | 拼装（摘引 45） | 5 | 5 | 4 |
| `s_contrast_recipe` | 反差配方 · 四层对冲 | distill | 拼装（摘引 44） | 6 | 5 | 3 |
| `s_jimeng_ops` | 即梦出图运维 · 参数与踩坑 | distill | 拼装（摘引 SKILL_NOTES + COS_LINE） | 6 | 5 | 4 |

- **7 个 aigc 技能的 `systemPrompt` 是逐字原文**，`sourceFile` 指向 `workspace.json`；steps/rules 是按各自 systemPrompt 归纳的可执行条目（字段 `systemPromptSource` 标明出处）。
- **5 个提炼型技能**的 `systemPrompt` 是**拼装**的（`derived: true` + `systemPromptSource: "composed：摘引 … 原文"`），正文里的规则句都来自对应文件，没有自造规则。
- 所有 `refs` 写盘前逐个 `statSync` 验证过，**不存在的文件一律剔除**（本轮实际剔除 0 条；测试里覆盖了剔除逻辑）。
- 「造梦师」的 refs 有 8 条指向 `<aigc>\.workbuddy\skills\zy-cinematic-realism\references\*.md`（真实存在，用 `ZY_SKILL_ROOT` 环境变量定位），另 2 条指向 `prompt_lib/25`、`23`。

---

## 六、去重与合并

- **卡片**：**按提示词正文**合并（squash 后前 120 字相同即视为同一张），**不看名字**——名字是可改的展示层，改名不该把卡拆成两张。
  保留先到的（aigc 优先），空槽位用后到的补，`mergedFrom` 记来源。
  本轮 154 条候选 → **71 张**（合并掉 83 条，67 张带 `mergedFrom`；其中 75 条来自 prompt_lib、8 条是 aigc 内部重复）。
- **技能**：同名即合并（同名 = 同一个技能的不同来源），保留 `systemPrompt` 最长的那份，steps/rules/refs 取并集。
  本轮合并 1 条：`造梦师`（aigc 原文 + prompt_lib/25 的 9 步与 5 条铁律）。

---

## 七、缺口与没拿到的东西（如实写，不粉饰）

1. **`refs` 71/71 全空**。源资料里**没有逐卡的参考图绑定**（哪张卡用了哪张脸/哪个姿势/哪张深度图，画布存档里没记）。要补只能人工回填，或在插件里做「插入卡 → 手动挂参考图」。
2. **`makeup` 只填了 37%**。不是抽取失败，是原文本来就不写妆（很多卡把妆交给参考图）。同理 `face`/`outfit` 63%。
3. **`negative` 只有 28/71**。另外 43 张卡的原文里**确实没有负面区**（`24-canvas-prompts.md` 里也一样）。要全量负面的卡，得靠「反 AI 味清单」技能在出图时按题材现补。
4. **3 张卡被安全闸剔除**，其中 1 张是真实的原文（`A seventeen-year-old Chinese girl…`，无成年锚点），2 张是对话/口语指令（`未收到「图2」和具体角色名…`、`告诉他我是瑜伽老师…`）。这三条**是画布上真实存在的内容**，要不要人工改写后补回，需要你定。
5. **5 张卡只在 `workspace.json` 里、不在 `24-canvas-prompts.md`**（`24` 是 81 张，workspace 是 85 张，两者本来就不同步）：仙侠室内直拍、合欢宗内殿、观察式角色摄影 + 2 张 loop 母版。
6. **5 张卡是 JSON 槽位式提示词**（整段就是一个 JSON），八槽位抽取对它们效果一般（只能靠英文关键词捞）。这类卡更适合当「模板」而不是「角色卡」，建议后续单独归类。
7. **18 张英文卡填充率偏低**（4.4/8 槽）。`SLOT_KEYWORDS` 以中文为主，英文只有少量词。
8. **造梦师的 refs 是相对 `ZY_SKILL_ROOT` 的路径**。换机器 / 换目录要改 `ZY_SKILL_ROOT`（默认 `<aigc>\.workbuddy\skills\zy-cinematic-realism`），否则那 8 条会被 refs 校验剔掉。
9. **`27 / 44 / 45 / 42` 里的表格与清单没有拆成结构化字段**：崩坏改法表、四层对冲表、五个审美抓手表都只进了技能正文（systemPrompt/steps/rules 的文本），插件端要按表用的话还得再解析一次。
10. **卡名是启发式抽的标注，不是原文**（原文在 `promptText` / `nameRaw` 里）。已做到：无画幅碎片、无重名、67/71 张落在 6–16 字。仍有两类偏弱：
    - **9 张 fallback**（`A-48 手机抓拍人物` 之类）：原文是「以图1人物为唯一身份参考，保留其面部特征…」这类**参考图指令**，本身没有可命名的角色信息，只能按模板字母+序号兜底；
    - **15 张英文卡名字偏泛**（`Adult Woman`、`Young Woman·2`、`Nail Studio·2`）：这些是 JSON 槽位式英文提示词，描述里只有「a young adult woman…」，没有角色名也没有独特场景，靠 `·2/·3` 消歧。4 张英文名超过 16 字（`Clearly Adult Woman` 等，英文按词放宽到 20）。
    要更好只能人工改名，或在插件里做「重命名」把人工名写回卡上（改名**不会**改 id）。
11. **30 张卡的 `styleAnchors` 是兜底值**（原文没有明确风格锚点，用模板标签「手机抓拍 / 影棚画报」顶替）。
12. **没纳入**：`30/31` 中国平台采集、`01–05` X 原始语料、`46/47` 反推、`28-提示词总清单` 等。它们量大但不是「画布上跑过的卡」，本轮按 §9 口径只取了三处来源。
13. **`ITERATION_LOG.md` 的「有效词/有害词」没有逐条结构化**，只作为 refs 挂在「即梦出图运维」下。

---

## 八、质量闸结果

| 闸 | 结果 |
|---|---|
| `node --check tools/distill.mjs` | ✅ 通过 |
| `node tests/distill.test.mjs` | ✅ **27/27 全绿**（抽取 / 去重 / 字段归一 / applyTo 写盘 / 缺失来源降级 / 坏 JSON 降级 / refs 剔除 / id 稳定 + **命名层 6 条**：画幅前缀剥离、书名号角色名、场景+主体、英文 Title Case、兜底形态、**id 与名字无关**） |
| `node tools/distill.mjs --scan`（真实来源，不写盘） | ✅ 真跑通：71 卡 / 12 技能 / 耗时约 0.8s |
| `node tools/distill.mjs --apply <dataDir>`（写盘） | ✅ `added.cards=71 added.skills=12 skipped=0` |
| 峰值内存 < 300MB | ✅ RSS 166MB / maxRSS 170MB |

CLI 用法：

```bash
node dsh-imgcanvas/tools/distill.mjs --scan                      # 只统计，不写盘
node dsh-imgcanvas/tools/distill.mjs --apply <dataDir> [--overwrite]
node dsh-imgcanvas/tools/distill.mjs --scan --json out.json      # 调试用，落一份完整扫描结果
node dsh-imgcanvas/tools/distill.mjs --scan --roots '{"loopDir":"D:\\tmp\\loop"}'
```

对外接口（server-dev 直接 import）：

```js
import { scanSources, applyTo } from './tools/distill.mjs';
const { cards, skills, notes } = await scanSources({ roots });   // roots: {aigcWorkspace, promptLib, loopDir, zySkillRoot}
const res = await applyTo(dataDir, { cards, skills, overwrite }); // → {added:{cards,skills}, skipped}
```
