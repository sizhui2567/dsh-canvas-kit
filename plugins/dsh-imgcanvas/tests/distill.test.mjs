/**
 * distill.mjs 的测试（零依赖，node:test + node:assert）
 * 运行：node dsh-imgcanvas/tests/distill.test.mjs
 *
 * 覆盖：流式清洗大字符串 / 抽取 / 槽位归一 / 去重 / 字段约束 / applyTo 写盘 /
 *       refs 校验 / 缺失来源降级 / id 稳定。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  scanSources,
  applyTo,
  sanitizeLargeJson,
  extractSlots,
  extractNegative,
  guessTemplate,
  guessStyleAnchors,
  deriveName,
  deriveNameInfo,
  parseCanvasPromptsMd,
  normalizeCard,
  normalizeSkill,
  dedupeCards,
  dedupeSkills,
  slotFillStats,
} from '../tools/distill.mjs';

// ────────────────────────────────────────────────────────────────
// 测试夹具
// ────────────────────────────────────────────────────────────────

const PROMPT_A = [
  '竖版 3:4 手机抓拍，一名明确成年的东亚女性，25+，冷白细腻肤色、瓜子脸，眼睛大小接近真人。',
  '深棕黑色长发，齐刘海，发尾微卷。',
  '妆容为伪素颜，淡粉腮红，水光唇。',
  '上身穿象牙白荷叶边针织上衣，配短袜与白色运动鞋。',
  '她侧身靠在窗台边，重心落在后腿，右手扶着窗框。',
  '场景是卧室窗边，前景有半开的窗帘。',
  '主光是手机直闪，硬阴影，窗外冷光作为副光。',
  '机位为 28mm 手机广角，略俯，膝上中景，只到小腿中段出画。',
  '重点锁定：成年女性＋长发＋针织上衣＋直闪＋卧室。',
  '不出现：手指畸形、塑料皮肤、水印文字。',
].join('\n');

const PROMPT_B = [
  '约尔·福杰｜《间谍过家家》夜间车内手机自拍感幻想 COS 摄影，成年女性，近距离头肩半身特写。',
  '妆容精致，冷白肤色，豆沙粉唇。',
  '光线为手机直闪，背景压暗。',
  '避免：动漫脸、玩偶脸、塑料皮肤。',
].join('\n');

const BIG_BASE64 = `data:image/png;base64,${'A'.repeat(30000)}`;

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-distill-'));

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function makeFakeWorkspace(dir) {
  const file = path.join(dir, 'workspace.json');
  const ws = {
    app: 'infinite-canvas',
    version: 2,
    exportedAt: '2026-11-13T06:10:25.169Z',
    canvases: [
      {
        id: 'cv1',
        name: '画布 1',
        cam: { x: 0, y: 0, scale: 1 },
        cards: [
          { id: 1, x: 0, y: 0, w: 1, h: 1, dataUrl: BIG_BASE64, prompt: PROMPT_A, rawPrompt: '', skillName: '', origin: '' },
          // 与 1 同名同前 40 字 → 应被去重合并
          { id: 2, x: 0, y: 0, w: 1, h: 1, dataUrl: BIG_BASE64, prompt: PROMPT_A, rawPrompt: 'raw', skillName: '造梦师·电影写实', origin: '' },
          // 太短（标题）→ 跳过
          { id: 3, x: 0, y: 0, w: 1, h: 1, dataUrl: BIG_BASE64, prompt: '约尔·福杰', rawPrompt: '', skillName: '', origin: '' },
          // 空 → 跳过
          { id: 4, x: 0, y: 0, w: 1, h: 1, dataUrl: BIG_BASE64, prompt: '', rawPrompt: '', skillName: '', origin: '' },
          // 转义字符：确认 \n / \" / \\ 能正确解码
          { id: 5, x: 0, y: 0, w: 1, h: 1, dataUrl: '', prompt: '第二张卡：室内影棚画报，一名成年女性站在灰背景前，主光从左上打来。', rawPrompt: '', skillName: '', origin: '' },
        ],
      },
    ],
    skills: [
      {
        id: 'sk_zy_cine',
        name: '造梦师·电影写实',
        desc: 'zy-cinematic-realism 克制写实的电影级编译',
        systemPrompt: '你是「造梦师」——一名克制、物理可信的电影级写实视觉导演。',
        temperature: 0.8,
        builtin: true,
      },
    ],
    activeSkillId: 'sk_zy_cine',
    deletedBuiltin: [],
  };
  writeFile(file, JSON.stringify(ws));
  return file;
}

function makeFakePromptLib(dir) {
  // 24：两个卡片块，一个 LF、一个 CRLF，验证两种换行都能解析
  const md24 = [
    '# 画布上已跑过的提示词',
    '',
    '## 卡片 1',
    '',
    '**最终提示词**',
    '```',
    PROMPT_A,
    '```',
    '',
    '**原始输入**',
    '```',
    '原始输入内容',
    '```',
    '',
    '## 卡片 2',
    '- 技能: 造梦师·电影写实',
    '',
    '**最终提示词**',
    '```',
    PROMPT_B,
    '```',
    '',
  ].join('\n').replace(/\n/g, '\r\n');
  writeFile(path.join(dir, '24-canvas-prompts.md'), md24);

  const md25 = [
    '# 造梦师',
    '',
    '## 9 步 Create 工作流（这是最该背下来的部分）',
    '',
    '1. 解析固定事实：年代、地点、人物、事件、情绪、时间、天气、画幅、目标模型、参考图、限制。',
    '2. 选一个具体的**故事拍点**（之前有因、当下有动作、之后有果），不要一上来就高潮。',
    '3. 给每个人物**物理站位 + 小动作**，**不要摆拍**。',
    '',
    '## 铁律（Non-Negotiable）',
    '',
    '- 画面在去掉 `cinematic`、相机品牌、胶片型号之后**仍然成立**。',
    '- 用具体名词、物理动作、因果痕迹、有来源的光，替代 `masterpiece / 8K`。',
    '',
    '## 参考文件地图（按需加载，别全读）',
    '',
    '| 要用的时候 | 读这个 |',
    '|---|---|',
    '| Create 主体流程 | `references/cinematic-principles.md` |',
    '',
    '## 三张最值钱的卡片（建议先读这三份）',
    '',
    '1. `references/models/gpt-image-2.md` —— GPT Image 2.5 的原生写法。',
    '',
  ].join('\n');
  writeFile(path.join(dir, '25-local-skill-zy-cinematic-realism.md'), md25);

  writeFile(path.join(dir, '23-canvas-skills.md'), '# 画布技能\n');
  writeFile(path.join(dir, '26-canvas-compose-spec.md'), '# 拼提示词公式\n');
  writeFile(path.join(dir, '27-配方式拼装模板.md'), '# 配方式拼装模板\n');
  writeFile(path.join(dir, '20-pose-library.md'), '# 姿态库\n');
  writeFile(path.join(dir, '21-costume-library.md'), '# 服装库\n');
  writeFile(path.join(dir, '22-face-library.md'), '# 脸部库\n');
  writeFile(path.join(dir, '44-反差配方.md'), '# 反差配方\n');
  writeFile(path.join(dir, '45-提示词优化流程.md'), '# 优化流程\n');
  writeFile(path.join(dir, '42-学习笔记-不良-五个审美抓手.md'), '# 五个审美抓手\n');
  return dir;
}

function makeFakeLoop(dir) {
  writeFile(path.join(dir, 'MASTER_PROMPT.txt'), PROMPT_A);
  writeFile(path.join(dir, 'MASTER_PROMPT_14FIELD.txt'), '人物：二十三四岁、明确成年的东亚女生，小脸、眼尾平直略上挑。\n镜头：手机斜着举在腰侧，35mm 自然透视。\n');
  writeFile(path.join(dir, 'AVOID_RULES.md'), '# 规避规则\n');
  writeFile(path.join(dir, 'SKILL_NOTES.md'), '# 即梦技巧\n');
  writeFile(path.join(dir, 'COS_LINE.md'), '# COS 线\n');
  writeFile(path.join(dir, 'ITERATION_LOG.md'), '# 迭代记录\n');
  return dir;
}

const FAKE = {
  aigcDir: fs.mkdtempSync(path.join(TMP_ROOT, 'aigc-')),
  libDir: fs.mkdtempSync(path.join(TMP_ROOT, 'lib-')),
  loopDir: fs.mkdtempSync(path.join(TMP_ROOT, 'loop-')),
};
FAKE.aigcWorkspace = makeFakeWorkspace(FAKE.aigcDir);
makeFakePromptLib(FAKE.libDir);
makeFakeLoop(FAKE.loopDir);

const ROOTS = {
  aigcWorkspace: FAKE.aigcWorkspace,
  promptLib: FAKE.libDir,
  loopDir: FAKE.loopDir,
  zySkillRoot: path.join(TMP_ROOT, 'no-such-zy-skill'),
};

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

// ────────────────────────────────────────────────────────────────
// 1. 流式清洗
// ────────────────────────────────────────────────────────────────

test('sanitizeLargeJson：超长字符串被丢弃，短字符串与转义保持原样', async () => {
  const file = path.join(TMP_ROOT, 'sanitize.json');
  writeFile(
    file,
    JSON.stringify({
      big: 'B'.repeat(50000),
      small: '你好 "世界" \\ 换行\n结束',
      nested: { arr: [{ p: '短' }, { p: 'C'.repeat(30000) }] },
    }),
  );
  const text = await sanitizeLargeJson(file, { maxStringChars: 1000 });
  assert.ok(text.length < 2000, `清洗后应远小于原文件，实际 ${text.length}`);
  const json = JSON.parse(text);
  assert.equal(json.big, '');
  assert.equal(json.small, '你好 "世界" \\ 换行\n结束');
  assert.equal(json.nested.arr[0].p, '短');
  assert.equal(json.nested.arr[1].p, '');
});

// ────────────────────────────────────────────────────────────────
// 2. 槽位 / 负面 / 模板 / 锚点 / 命名
// ────────────────────────────────────────────────────────────────

test('extractSlots：八个槽位都从原文整句里搬运，不编造', () => {
  const s = extractSlots(PROMPT_A);
  assert.match(s.face, /冷白细腻肤色/);
  assert.match(s.hair, /深棕黑色长发/);
  assert.match(s.makeup, /伪素颜/);
  assert.match(s.outfit, /针织上衣/);
  assert.match(s.pose, /重心落在后腿/);
  assert.match(s.scene, /卧室窗边/);
  assert.match(s.light, /手机直闪/);
  assert.match(s.camera, /28mm/);
  // 「重点锁定 / 不出现」这类回顾句与负面清单不参与槽位抽取
  for (const v of Object.values(s)) {
    assert.ok(!v.includes('重点锁定'), `槽位不应包含回顾句：${v.slice(0, 40)}`);
    assert.ok(!v.includes('手指畸形'), `槽位不应包含负面清单：${v.slice(0, 40)}`);
  }
});

test('extractSlots：没有对应句子时留空，不猜', () => {
  const s = extractSlots('一只橘猫趴在沙发上。');
  assert.equal(s.face, '');
  assert.equal(s.outfit, '');
  assert.equal(s.camera, '');
  assert.equal(s.makeup, '');
});

test('extractNegative：只从「不出现 / 避免」那一段切', () => {
  assert.deepEqual(extractNegative(PROMPT_A), ['手指畸形', '塑料皮肤', '水印文字']);
  assert.deepEqual(extractNegative(PROMPT_B), ['动漫脸', '玩偶脸', '塑料皮肤']);
  assert.deepEqual(extractNegative('没有任何负面区的一句话。'), []);
});

test('guessTemplate：A/B/C 三套按信号判定', () => {
  assert.equal(guessTemplate(PROMPT_A), 'A');
  assert.equal(guessTemplate(PROMPT_B), 'C');
  assert.equal(guessTemplate('影棚画报商业大片，棚拍，灰背景'), 'B');
  assert.equal(guessTemplate(''), 'A');
});

test('guessStyleAnchors：硬约束 ≤2 条', () => {
  const anchors = guessStyleAnchors('CCD 直闪 + Y2K 拼贴 + 胶片颗粒 + 低饱和冷调 + 旗袍国风', 'A');
  assert.ok(anchors.length <= 2, `styleAnchors 不能超过 2 条，实际 ${anchors.length}`);
  assert.deepEqual(guessStyleAnchors('一句没有任何锚点的描述', 'B'), ['影棚画报']);
});

test('deriveName：书名号角色名优先，并跳过 Prompt： 前缀', () => {
  const a = deriveNameInfo(PROMPT_B);
  assert.equal(a.name, '约尔·福杰｜《间谍过家家》');
  assert.equal(a.nameSource, 'book');
  // 前面有口头语、正文从「Prompt：」开始 → 名字不能是那句口头语
  const b = deriveNameInfo('床单可以乱，衣服可以堆。\n\nPrompt ：超写实卧室全身镜自拍摄影，竖版 3:4。一名明确成年的东亚女性站在镜前。');
  assert.ok(!b.name.includes('床单'), `不该用口头语当名字：${b.name}`);
  assert.ok(b.name.length >= 6 && b.name.length <= 16, `名字长度应在 6–16：${b.name}`);
  assert.ok(b.nameRaw.startsWith('床单'), 'nameRaw 应是原始首句');
});

// ────────────────────────────────────────────────────────────────
// 3.5 命名层（卡名不能是「竖构图」「主体」这种画幅碎片）
// ────────────────────────────────────────────────────────────────

test('命名：剥掉画幅/格式前缀，不许拿「竖构图」「主体」当名字', () => {
  const cases = [
    '竖构图，画面比例9:16。一名明确成年的东亚女性坐在卧室床边，双手撑在身后。',
    '竖屏9:16写实纪录照片。中国当代互联网公司办公区走廊，窗外阴天，一名员工走过。',
    '竖幅 9:16 构图。夜晚，合欢宗内殿，一名成年女性站在帷幔前。',
    '16:9 横向画幅。纯白影棚内，一位成年女性站立。',
  ];
  for (const text of cases) {
    const info = deriveNameInfo(text, { template: 'A' });
    assert.ok(info.name.length >= 6 && info.name.length <= 16, `长度不合规：${info.name}`);
    assert.ok(
      !/^(竖构图|竖幅|竖版|竖屏|横版|横幅|画面比例|画幅|构图|主体|提示词)/.test(info.name),
      `名字不能是画幅碎片：${info.name}`,
    );
    assert.ok(!/[、，,。（）]$/.test(info.name), `名字不能留标点残尾：${info.name}`);
  }
  // 「主体」「角色」这类占位词不能当名字
  for (const text of ['主体', '主体：', '提示词（需配合图1、图2参考图使用）']) {
    const info = deriveNameInfo(text, { template: 'B', index: 6 });
    assert.equal(info.nameSource, 'fallback', `占位词应落到兜底：${text} → ${info.name}`);
    assert.match(info.name, /^[ABC]-\d{2} /, `兜底名应是「模板字母-序号」形态：${info.name}`);
  }
});

test('命名：书名号 / 方括号角色名', () => {
  const a = deriveNameInfo(PROMPT_B);
  assert.equal(a.name, '约尔·福杰｜《间谍过家家》');
  assert.equal(a.nameSource, 'book');

  const b = deriveNameInfo('甘雨《原神》主题 cosplay 快照，成年女性 cosplayer，柔光 CCD 直闪。');
  assert.ok(b.name.includes('原神') || b.name.includes('甘雨'), `应抓到角色/作品名：${b.name}`);
  assert.ok(['book', 'role'].includes(b.nameSource));

  const c = deriveNameInfo('【原神甘雨】× Pixel Art Collision × Digital Material，一名成年女性。');
  assert.ok(c.name.startsWith('原神甘雨'), `方括号角色名应优先：${c.name}`);
  assert.equal(c.nameSource, 'book');
});

test('命名：年龄+身份短语 与 场景+主体', () => {
  const a = deriveNameInfo('成年女性瑜伽教练，在卧室白色床铺上进行一个受控的瑜伽核心训练动作。');
  assert.ok(a.name.includes('瑜伽教练'), `应抓到身份短语：${a.name}`);
  assert.ok(a.name.length >= 6 && a.name.length <= 16);

  const b = deriveNameInfo('写实真人摄影，一位东方成年年轻女子在青翠竹林里单腿站立，做一个武打亮相的姿势。');
  assert.ok(b.name.includes('竹林'), `应抓到场景：${b.name}`);
  assert.equal(b.nameSource, 'scene');

  // 负面清单里的「学生」不能被当成身份
  const c = deriveNameInfo('超写实户外草原人像摄影，一名明确成年的东亚女性。成年女性的学院风时尚穿搭，不要未成年学生感。');
  assert.ok(!c.name.includes('学生'), `负面清单里的词不能进名字：${c.name}`);
});

test('命名：英文卡取 Title Case 短语', () => {
  const a = deriveNameInfo('After-hours nail studio at night, empty of people, the lights are still on.');
  assert.equal(a.nameSource, 'english');
  assert.match(a.name, /^[A-Z][A-Za-z-]*( [A-Z][A-Za-z-]*)*$/, `应是 Title Case：${a.name}`);
  assert.ok(a.name.includes('Nail') || a.name.includes('Studio'), `应抓到场景名词：${a.name}`);

  const b = deriveNameInfo('A young adult woman with straight chin-length black bob hair, standing in a seamless light gray studio.');
  assert.equal(b.nameSource, 'english');
  assert.ok(/[A-Z][a-z]/.test(b.name) && b.name.length >= 6 && b.name.length <= 22);
});

test('命名：nameSource 分布与可追溯字段', async () => {
  const { cards } = await scanSources({ roots: ROOTS });
  const allowed = new Set(['role', 'scene', 'book', 'english', 'fallback']);
  for (const c of cards) {
    assert.ok(allowed.has(c.nameSource), `nameSource 非法：${c.nameSource}`);
    assert.ok(typeof c.nameRaw === 'string' && c.nameRaw.length > 0, '每张卡都要有 nameRaw');
    assert.ok(c.name.length >= 6, `名字太短：${c.name}（${c.nameSource}）`);
    assert.ok(!/^(竖构图|主体|提示词|画面比例)/.test(c.name), `名字是画幅碎片：${c.name}`);
  }
  // 同名必须被消歧（抽屉里不能出现两个一模一样的名字）
  const names = cards.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, '出现重名卡');
});

test('id 与名字无关：只由提示词正文决定', async () => {
  const prompt = PROMPT_A;
  const a = normalizeCard({ name: '名字甲', promptText: prompt, source: 'aigc' });
  const b = normalizeCard({ name: '名字乙（改过的名字）', promptText: prompt, source: 'aigc' });
  assert.equal(a.id, b.id, '同一段提示词，改名字不能改 id');

  const c = normalizeCard({ name: '名字甲', promptText: `${prompt}多一个字`, source: 'aigc' });
  assert.notEqual(a.id, c.id, '提示词变了 id 才应该变');

  // 空白 / 换行差异不该改 id
  const d = normalizeCard({ name: '名字丙', promptText: prompt.replace(/\n/g, '\r\n'), source: 'aigc' });
  assert.equal(a.id, d.id, '换行符差异不能改 id');
});

// ────────────────────────────────────────────────────────────────
// 3. 字段约束
// ────────────────────────────────────────────────────────────────

test('normalizeCard：styleAnchors 截到 2 条、类型对齐契约', () => {
  const c = normalizeCard({
    name: '测试卡',
    promptText: PROMPT_A,
    styleAnchors: ['a', 'b', 'c', 'd'],
    negative: ['x', 'x', ' y '],
    refs: [{ kind: 'face', id: 'faces/1' }, { kind: 'bogus' }, null],
    source: 'nope',
  });
  assert.equal(c.styleAnchors.length, 2);
  assert.deepEqual(c.negative, ['x', 'y']);
  assert.deepEqual(c.refs, [{ kind: 'face', id: 'faces/1' }]);
  assert.equal(c.source, 'distill');
  assert.equal(c.uses, 0);
  for (const k of ['id', 'name', 'tags', 'face', 'hair', 'makeup', 'outfit', 'pose', 'scene', 'light', 'camera', 'promptText', 'template', 'createdAt', 'updatedAt']) {
    assert.ok(k in c, `缺少契约字段 ${k}`);
  }
});

test('normalizeSkill：字段齐全，refs 去重', () => {
  const s = normalizeSkill({ name: 'x', systemPrompt: 'y', refs: ['a.md', 'a.md', ' '], steps: [' 1 ', ''] });
  assert.deepEqual(s.refs, ['a.md']);
  assert.deepEqual(s.steps, ['1']);
  for (const k of ['id', 'name', 'summary', 'systemPrompt', 'steps', 'rules', 'refs', 'source', 'exportedPath']) {
    assert.ok(k in s, `缺少契约字段 ${k}`);
  }
});

test('parseCanvasPromptsMd：LF 与 CRLF 都能解析，带技能名', () => {
  const md = fs.readFileSync(path.join(FAKE.libDir, '24-canvas-prompts.md'), 'utf8');
  const parsed = parseCanvasPromptsMd(md);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].promptText, PROMPT_A);
  assert.equal(parsed[1].skillName, '造梦师·电影写实');
});

// ────────────────────────────────────────────────────────────────
// 4. scanSources（小样本端到端）
// ────────────────────────────────────────────────────────────────

test('scanSources：抽出卡片与技能，promptText 逐字保留原文', async () => {
  const { cards, skills, notes } = await scanSources({ roots: ROOTS });
  assert.ok(cards.length >= 3, `应抽到至少 3 张卡，实际 ${cards.length}`);
  assert.ok(Array.isArray(notes) && notes.length > 0);

  const a = cards.find((c) => c.promptText === PROMPT_A);
  assert.ok(a, '应保留 PROMPT_A 那张卡');
  assert.equal(a.promptText, PROMPT_A, 'promptText 必须逐字等于原文（\\n 不能被转义成字面量）');
  assert.equal(a.template, 'A');
  assert.ok(a.styleAnchors.length <= 2);
  assert.deepEqual(a.negative, ['手指畸形', '塑料皮肤', '水印文字']);
  assert.equal(a.source, 'aigc');
  assert.match(a.sourceFile, /workspace\.json$/);
  assert.match(a.sourceRef, /canvases\[0\]/);
  assert.match(a.promptTextSource, /workspace\.json#canvases\[0\]/);

  // 造梦师：aigc 的 systemPrompt + prompt_lib/25 的步骤，合并成一个技能
  const zy = skills.find((s) => s.name === '造梦师·电影写实');
  assert.ok(zy, '应有造梦师技能');
  assert.match(zy.systemPrompt, /克制、物理可信的电影级写实视觉导演/);
  assert.ok(zy.steps.length >= 3, '应合并到 25 里的可执行步骤');
  assert.ok(zy.rules.length >= 2, '应合并到 25 里的铁律');
  assert.ok(Array.isArray(zy.mergedFrom) && zy.mergedFrom.length >= 1, '合并后应记 mergedFrom');

  // 提炼型技能：反 AI 味 / 配方拼装 / 优化流程 / 反差配方 / 即梦运维
  for (const name of ['反 AI 味清单', '配方拼装 · 六段骨架', '提示词优化流程 · 三层诊断', '反差配方 · 四层对冲', '即梦出图运维 · 参数与踩坑']) {
    const s = skills.find((x) => x.name === name);
    assert.ok(s, `缺少提炼型技能：${name}`);
    assert.ok(s.steps.length > 0 && s.rules.length > 0, `${name} 必须有 steps 与 rules`);
  }
});

test('scanSources：refs 只保留真实存在的文件', async () => {
  const { skills } = await scanSources({ roots: ROOTS });
  const compose = skills.find((s) => s.name === '配方拼装 · 六段骨架');
  assert.ok(compose.refs.includes('27-配方式拼装模板.md'));
  // 假 promptLib 里没有 pose-index.csv → 必须被剔除
  assert.ok(!compose.refs.includes('pose-index.csv'), '不存在的文件不能出现在 refs 里');
  for (const s of skills) {
    for (const ref of s.refs) {
      const candidates = [
        path.join(ROOTS.promptLib, ref),
        path.join(ROOTS.loopDir, ref),
        path.join(ROOTS.zySkillRoot, ref),
      ];
      assert.ok(candidates.some((p) => fs.existsSync(p)), `ref 指向的文件不存在：${ref}`);
    }
  }
});

test('scanSources：id 稳定（两次扫描结果一致）', async () => {
  const one = await scanSources({ roots: ROOTS });
  const two = await scanSources({ roots: ROOTS });
  assert.deepEqual(one.cards.map((c) => c.id).sort(), two.cards.map((c) => c.id).sort());
  assert.deepEqual(one.skills.map((s) => s.id).sort(), two.skills.map((s) => s.id).sort());
});

test('scanSources：来源缺失时降级，不抛错', async () => {
  const missing = path.join(TMP_ROOT, 'definitely-missing');
  const res = await scanSources({
    roots: { aigcWorkspace: path.join(missing, 'workspace.json'), promptLib: missing, loopDir: missing, zySkillRoot: missing },
  });
  assert.equal(res.cards.length, 0);
  assert.ok(res.notes.some((n) => n.includes('缺失')), 'notes 里要说明来源缺失');
  // 提炼型技能仍然产出，但 refs 全被剔除
  assert.ok(res.skills.length >= 5);
  for (const s of res.skills) assert.deepEqual(s.refs, []);
});

test('scanSources：workspace.json 坏掉也不抛错', async () => {
  const bad = path.join(TMP_ROOT, 'bad');
  writeFile(path.join(bad, 'workspace.json'), '{"canvases":[{"id":1,,,');
  const res = await scanSources({ roots: { ...ROOTS, aigcWorkspace: path.join(bad, 'workspace.json') } });
  assert.ok(res.notes.some((n) => n.includes('解析失败')));
  assert.ok(res.cards.length > 0, '其他来源仍应产出卡片');
});

// ────────────────────────────────────────────────────────────────
// 5. 去重
// ────────────────────────────────────────────────────────────────

test('dedupeCards：同一段提示词只留一张（与名字无关），并记 mergedFrom', () => {
  const base = normalizeCard({ name: '卡甲', promptText: PROMPT_A, source: 'aigc', sourceFile: 'a.json' });
  // 同一段提示词、不同名字（模拟 prompt_lib 那边算出了别的名字）→ 必须合并
  const dup = normalizeCard({ name: '完全不同的名字', promptText: PROMPT_A, source: 'prompt_lib', sourceFile: 'b.md' });
  const other = normalizeCard({ name: '卡乙', promptText: PROMPT_B, source: 'aigc', sourceFile: 'a.json' });
  const out = dedupeCards([base, dup, other]);
  assert.equal(out.length, 2);
  const merged = out.find((c) => c.name === '卡甲');
  assert.equal(merged.source, 'aigc', '保留先到的（aigc 优先）');
  assert.equal(merged.mergedFrom.length, 1);
  assert.equal(merged.mergedFrom[0].source, 'prompt_lib');
});

test('dedupeSkills：同名技能合并，保留最长的 systemPrompt', () => {
  const a = normalizeSkill({ name: '造梦师', systemPrompt: '短', steps: ['s1'], source: 'aigc' });
  const b = normalizeSkill({ name: '造梦师', systemPrompt: '长得多的一份原文', steps: ['s2'], rules: ['r1'], source: 'prompt_lib' });
  const out = dedupeSkills([a, b]);
  assert.equal(out.length, 1);
  assert.equal(out[0].systemPrompt, '长得多的一份原文');
  assert.deepEqual(out[0].steps.sort(), ['s1', 's2']);
  assert.deepEqual(out[0].rules, ['r1']);
  assert.equal(out[0].mergedFrom.length, 1);
});

// ────────────────────────────────────────────────────────────────
// 6. applyTo 写盘
// ────────────────────────────────────────────────────────────────

test('applyTo：写 cards/ 与 skills/，计数正确，已存在的跳过', async () => {
  const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'data-'));
  const { cards, skills } = await scanSources({ roots: ROOTS });

  const first = await applyTo(dataDir, { cards, skills });
  assert.equal(first.added.cards, cards.length);
  assert.equal(first.added.skills, skills.length);
  assert.equal(first.skipped, 0);

  for (const c of cards) {
    const f = path.join(dataDir, 'cards', `${c.id}.json`);
    assert.ok(fs.existsSync(f), `卡片没落盘：${f}`);
    const back = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.equal(back.id, c.id);
    assert.equal(back.promptText, c.promptText);
    assert.ok(back.styleAnchors.length <= 2);
  }
  for (const s of skills) {
    assert.ok(fs.existsSync(path.join(dataDir, 'skills', `${s.id}.json`)));
  }

  // 第二次：全部跳过
  const second = await applyTo(dataDir, { cards, skills });
  assert.equal(second.added.cards, 0);
  assert.equal(second.added.skills, 0);
  assert.equal(second.skipped, cards.length + skills.length);

  // 第三次：overwrite
  const third = await applyTo(dataDir, { cards, skills, overwrite: true });
  assert.equal(third.added.cards, cards.length);
  assert.equal(third.skipped, 0);
});

test('applyTo：非法 / 缺 id 的条目计入 skipped，不抛错', async () => {
  const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'data2-'));
  const res = await applyTo(dataDir, { cards: [{ name: '非法 id 的卡', id: '###' }], skills: [] });
  assert.equal(res.added.cards, 0);
  assert.equal(res.skipped, 1);
});

test('applyTo：dataDir 必填', async () => {
  await assert.rejects(() => applyTo('', { cards: [] }), /dataDir/);
});

// ────────────────────────────────────────────────────────────────
// 7. 统计
// ────────────────────────────────────────────────────────────────

test('slotFillStats：填充率口径正确', async () => {
  const { cards } = await scanSources({ roots: ROOTS });
  const st = slotFillStats(cards);
  assert.equal(st.face.total, cards.length);
  assert.ok(st.scene.pct >= 0 && st.scene.pct <= 100);
  assert.ok(st.scene.filled >= st.makeup.filled, '场景比妆容更容易被写进提示词');
});
