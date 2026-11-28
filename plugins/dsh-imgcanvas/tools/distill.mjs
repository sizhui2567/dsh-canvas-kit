#!/usr/bin/env node
/**
 * 沉淀管线（distill-dev）
 * ---------------------------------------------------------------
 * 把本项目已积累的资料沉淀成「角色卡 Card」与「技能 Skill」，
 * 供 dsh-imgcanvas 插件与 agent 直接复用。字段严格按 CONTRACT.md §2.4 / §2.5。
 *
 * 三处来源：
 *   1. <aigcWorkspace>（aigc 的 workspace.json，含 canvases[].cards[] + skills[]）
 *      路径由 AIGC_WORKSPACE 环境变量或 <plugin>/server/local-roots.json 的 aigcWorkspace 给出
 *      —— 绝不整份读进内存：流式清洗（长字符串整段丢弃）后再 JSON.parse。
 *   2. <workspace>/prompt_lib/（23/24/25/26/27/44/45/20/21/22 + 索引）
 *   3. <workspace>/loop/（COS_LINE / ITERATION_LOG / MASTER_PROMPT* / AVOID_RULES / SKILL_NOTES）
 *
 * 对外接口（server-dev 直接 import，勿改签名）：
 *   export async function scanSources({roots})  → {cards, skills, notes}
 *   export async function applyTo(dataDir, {cards, skills, overwrite})
 *                                              → {added:{cards:n,skills:n}, skipped:n}
 *
 * 口径：不编造提示词原文。promptText 一律来自源文件的真实文本；
 * 拿不到就留空并把 promptTextSource 标成 "none"。
 *
 * 零第三方依赖，只用 node: 内置模块。Node 20+ / ESM。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { joinLocal, localRoot } from '../server/local-paths.mjs';

// ────────────────────────────────────────────────────────────────
// §0 常量 / 路径
// ────────────────────────────────────────────────────────────────

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** dsh-imgcanvas/tools → dsh-imgcanvas → 工作区根 */
const WORKSPACE_ROOT = path.resolve(HERE, '..', '..');

export const DEFAULT_ROOTS = Object.freeze({
  // aigc 的画布存档；不在本工作区内，只读。本机路径放 server/local-roots.json，不进仓库
  aigcWorkspace: process.env.AIGC_WORKSPACE || joinLocal(localRoot('aigc'), 'data', 'workspace.json'),
  promptLib: path.join(WORKSPACE_ROOT, 'prompt_lib'),
  loopDir: path.join(WORKSPACE_ROOT, 'loop'),
  // 造梦师 skill 的真实安装位置（references/ 里的文件用来做 refs 校验）
  zySkillRoot: process.env.ZY_SKILL_ROOT || localRoot('zySkillRoot'),
});

const CARD_MIN_PROMPT_CHARS = 24; // 短于此的「提示词」多是标题，做不成能出图的卡
const SANITIZE_MAX_STRING = 20000; // 单字符串保留上限（dataUrl 会被整段丢弃）
const SLOT_MAX_CHARS = 300; // 单槽位最多取多少字

const TEMPLATE_LABEL = { A: '手机抓拍', B: '影棚画报', C: '二次元转译' };
const REF_KINDS = ['face', 'pose', 'costume', 'depth', 'asset'];

// ────────────────────────────────────────────────────────────────
// §1 小工具
// ────────────────────────────────────────────────────────────────

function sha10(s) {
  return crypto.createHash('sha1').update(String(s), 'utf8').digest('hex').slice(0, 10);
}

function makeId(prefix, key) {
  return `${prefix}_${sha10(key)}`;
}

function nowMs() {
  return Date.now();
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readTextSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function uniq(arr) {
  return [...new Set(arr)];
}

function squash(s) {
  return String(s || '').replace(/\s+/g, '');
}

/** 子串出现次数（不用正则，避免关键词里的特殊字符） */
function hits(text, kw) {
  if (!kw) return 0;
  let n = 0;
  let i = 0;
  for (;;) {
    const at = text.indexOf(kw, i);
    if (at === -1) break;
    n++;
    i = at + kw.length;
  }
  return n;
}

/** 取 markdown 里某个 `## 标题` 小节正文（到下一个同级标题为止） */
function section(text, headingRe) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headingRe.test(lines[i])) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) return '';
  const body = [];
  for (let i = start; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body.join('\n');
}

/** 清掉 markdown 的强调符 / 列表符 / 结尾句号，用于把原文行变成可执行的步骤或铁律 */
function cleanMd(line) {
  return String(line || '')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/\s+$/, '')
    .replace(/[。；;]+$/, '')
    .trim();
}

// ────────────────────────────────────────────────────────────────
// §2 流式清洗 253MB JSON（峰值内存 < 300MB 的关键）
// ────────────────────────────────────────────────────────────────
/**
 * 逐块扫描 JSON 文本，把「超长字符串」（dataUrl 的 base64 等）整体替换成 ""，
 * 其余原样保留，最后拼成一份小得多的 JSON 文本交给 JSON.parse。
 *
 * 为什么要这样做：workspace.json 253MB 里 99% 是 dataUrl 的 base64，
 * 而卡片真正要的 prompt / rawPrompt / systemPrompt 总共只有 ~200KB。
 *
 * @returns {Promise<string>} 清洗后的 JSON 文本
 */
export async function sanitizeLargeJson(file, { maxStringChars = SANITIZE_MAX_STRING, onProgress } = {}) {
  const rs = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 });
  let parts = [];
  let inStr = false;
  let esc = false;
  let trunc = false;
  let buf = '';
  let seen = 0;
  let lastReport = 0;
  let chunks = 0;

  await new Promise((resolve, reject) => {
    rs.on('data', (chunk) => {
      seen += chunk.length;
      chunks++;
      // 定期压实：V8 的 slice() 是 SlicedString，会一直拽着 1MB 的父串不放。
      // 每 32 块 join 一次，把已产出的文本压成一根新串，父串才能被回收。
      if (chunks % 32 === 0 && parts.length > 1) parts = [parts.join('')];
      let i = 0;
      const n = chunk.length;
      while (i < n) {
        if (!inStr) {
          // 字符串外的字符原样搬运，直到下一个引号
          const q = chunk.indexOf('"', i);
          if (q === -1) {
            parts.push(chunk.slice(i));
            i = n;
            break;
          }
          if (q > i) parts.push(chunk.slice(i, q));
          inStr = true;
          buf = '';
          trunc = false;
          i = q + 1;
          continue;
        }
        if (trunc) {
          // 已超长：快进到下一个引号或反斜杠，不再逐字符累积
          let j = i;
          let found = -1;
          while (j < n) {
            const c = chunk.charCodeAt(j);
            if (c === 34 /* " */ || c === 92 /* \ */) {
              found = j;
              break;
            }
            j++;
          }
          if (found === -1) {
            i = n;
            break;
          }
          if (chunk.charCodeAt(found) === 92) {
            i = found + 2; // 跳过转义
            continue;
          }
          parts.push('""');
          inStr = false;
          i = found + 1;
          continue;
        }
        const c = chunk[i];
        if (esc) {
          // 保留原始转义序列（\n / \" / \\ / \uXXXX…），最后交给 JSON.parse 解码
          buf += c;
          esc = false;
          i++;
          continue;
        }
        if (c === '\\') {
          buf += '\\';
          esc = true;
          i++;
          continue;
        }
        if (c === '"') {
          parts.push(`"${buf}"`);
          inStr = false;
          i++;
          continue;
        }
        buf += c;
        if (buf.length > maxStringChars) {
          trunc = true;
          buf = null;
        }
        i++;
      }
      if (onProgress && seen - lastReport > 32 * 1024 * 1024) {
        lastReport = seen;
        onProgress(seen);
      }
    });
    rs.on('end', resolve);
    rs.on('error', reject);
  });

  return parts.join('');
}

/** 读 aigc 画布存档 → {canvases:[{id,name,cards:[]}], skills:[]} */
export async function readAigcWorkspace(file, { onProgress } = {}) {
  const text = await sanitizeLargeJson(file, { onProgress });
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    const e = new Error(`workspace.json 清洗后仍无法解析：${err.message}`);
    e.code = 'PARSE_FAIL';
    throw e;
  }
  const canvases = Array.isArray(json.canvases) ? json.canvases : [];
  return {
    app: json.app || '',
    version: json.version || null,
    canvases: canvases.map((c) => ({
      id: String(c.id || ''),
      name: String(c.name || ''),
      cards: Array.isArray(c.cards) ? c.cards : [],
    })),
    skills: Array.isArray(json.skills) ? json.skills : [],
  };
}

// ────────────────────────────────────────────────────────────────
// §3 文本启发式：分句 → 槽位 / 负面 / 模板 / 风格锚点 / 标签 / 命名
// ────────────────────────────────────────────────────────────────

const SLOT_ORDER = ['face', 'hair', 'makeup', 'outfit', 'pose', 'scene', 'light', 'camera'];

/** 槽位关键词表：[词, 权重]。权重 ≥3 视为「强特征」。 */
const SLOT_KEYWORDS = {
  face: [
    ['肤色', 3], ['皮肤', 2], ['脸型', 4], ['瓜子脸', 4], ['鹅蛋脸', 4], ['鹅蛋形', 4],
    ['小脸', 3], ['五官', 3], ['长相', 4], ['面容', 3], ['面颊', 2], ['下颌', 3],
    ['颧骨', 3], ['鼻梁', 3], ['鼻头', 2], ['唇形', 3], ['眼型', 3], ['虹膜', 2],
    ['美瞳', 3], ['眉', 2], ['成年', 2], ['东亚', 2], ['混血', 2], ['面部比例', 4],
    ['skin', 2], ['face', 2], ['facial', 2], ['proportion', 2],
  ],
  hair: [
    ['发型', 4], ['发色', 4], ['刘海', 3], ['长发', 3], ['短发', 3], ['中长', 2],
    ['盘发', 4], ['马尾', 4], ['双马尾', 4], ['发髻', 4], ['卷发', 3], ['直发', 3],
    ['发丝', 2], ['头发', 2], ['碎发', 3], ['发箍', 2], ['hair', 3], ['bangs', 3],
  ],
  makeup: [
    ['妆容', 4], ['妆面', 4], ['底妆', 3], ['腮红', 3], ['眼线', 3], ['眼影', 3],
    ['睫毛', 2], ['卧蚕', 3], ['唇妆', 4], ['美甲', 3], ['口红', 3], ['指甲', 2],
    ['makeup', 3], ['lipstick', 2], ['blush', 2],
  ],
  outfit: [
    ['服装', 4], ['穿搭', 4], ['旗袍', 4], ['连衣裙', 3], ['半身裙', 3], ['短裙', 2],
    ['外套', 3], ['夹克', 3], ['衬衣', 2], ['衬衫', 2], ['吊带', 3], ['胸衣', 3],
    ['制服', 3], ['女仆', 3], ['泳装', 3], ['丝袜', 3], ['连裤袜', 3], ['短袜', 2],
    ['高跟鞋', 3], ['运动鞋', 2], ['靴', 2], ['蕾丝', 3], ['蝴蝶结', 2], ['配饰', 3],
    ['耳环', 3], ['项链', 3], ['项圈', 3], ['首饰', 3], ['发饰', 3], ['头饰', 3],
    ['wearing', 3], ['dress', 2], ['skirt', 2], ['outfit', 3], ['shoes', 2],
  ],
  pose: [
    ['姿态', 4], ['姿势', 4], ['重心', 3], ['扶着', 3], ['撑着', 3], ['倚', 3],
    ['侧身', 3], ['转身', 2], ['低头', 2], ['抬头', 2], ['跪', 3], ['躺', 3],
    ['坐', 2], ['站', 2], ['蹲', 3], ['指尖', 3], ['手指', 2], ['目光', 2],
    ['视线', 2], ['动作', 2], ['单手', 2], ['双臂', 2], ['pose', 3], ['standing', 2],
  ],
  scene: [
    ['背景', 4], ['场景', 4], ['环境', 3], ['前景', 3], ['中景', 3], ['空间', 2],
    ['房间', 3], ['卧室', 3], ['走廊', 3], ['车内', 3], ['街', 2], ['店', 2],
    ['墙', 2], ['地板', 2], ['窗', 2], ['床', 2], ['办公', 3], ['景区', 3],
    ['background', 3], ['room', 2], ['street', 2], ['scene', 3],
  ],
  light: [
    ['光线', 4], ['直闪', 4], ['闪光', 4], ['主光', 4], ['补光', 3], ['逆光', 3],
    ['侧逆光', 4], ['阴影', 2], ['暗部', 3], ['高光', 2], ['过曝', 3], ['色调', 2],
    ['射灯', 3], ['日光灯', 3], ['灯', 2], ['曝光', 3],
    ['light', 2], ['flash', 3], ['lighting', 3], ['shadow', 2],
  ],
  camera: [
    ['镜头', 4], ['机位', 4], ['焦段', 4], ['视角', 3], ['构图', 3], ['裁切', 3],
    ['画幅', 3], ['俯拍', 3], ['仰拍', 3], ['广角', 3], ['景深', 2], ['出画', 3],
    ['入画', 3], ['竖版', 3], ['竖幅', 3], ['特写', 2], ['中景', 2],
    ['lens', 3], ['camera', 2], ['framing', 3], ['mm', 2], ['angle', 2],
  ],
};

/** 把长段落切成句子（按换行 + 中文/英文句末标点），过长再按逗号切 */
export function splitSentences(text) {
  const raw = String(text || '').replace(/\r/g, '');
  const out = [];
  for (const line of raw.split(/\n+/)) {
    const pieces = line.split(/(?<=[。！？；!?;])/);
    for (const piece of pieces) {
      let s = piece.trim();
      if (!s) continue;
      if (s.length > 220) {
        // 超长句：按逗号再切，攒到 140 字左右
        let acc = '';
        for (const seg of s.split(/(?<=[，,])/)) {
          if ((acc + seg).length > 140 && acc) {
            out.push(acc.trim());
            acc = seg;
          } else {
            acc += seg;
          }
        }
        if (acc.trim()) out.push(acc.trim());
      } else {
        out.push(s);
      }
    }
  }
  return out
    .map((s) => s.replace(/\*\*/g, '').replace(/`/g, '').trim())
    .filter((s) => s.length >= 6);
}

/** 句首是这些词的，属于「锁定摘要 / 负面清单」，不参与槽位抽取 */
const META_SENTENCE_RE =
  /^(重点锁定|锁定|避免|不出现|负面|禁止|排除|排除项|画面内不出现|统一约束|Avoid|Negative|不要出现)/;

function isMetaSentence(s) {
  if (META_SENTENCE_RE.test(s)) return true;
  // 「＋」串起来的回顾句（重点锁定那种）不是自然语言描述
  if ((s.match(/＋/g) || []).length >= 3) return true;
  return false;
}

/**
 * 从整段提示词里按关键词打分抽出八个槽位。
 * 只做「搬运」不做「改写」：抽出来的都是原文里的整句。
 */
export function extractSlots(promptText) {
  const sents = splitSentences(promptText)
    .filter((s) => !isMetaSentence(s))
    .map((s) => ({
      text: s,
      // 「不看镜头 / 看向镜头」是眼神描述，不是机位描述——先中和掉再打分，避免 camera 槽位被抢
      score: s.replace(/不看镜头|看向镜头|看着镜头|对着镜头|凝视镜头|镜头对视|望着镜头/g, '目光'),
    }));
  const usage = sents.map(() => 0);
  const scores = sents.map((s) => {
    const o = {};
    for (const slot of SLOT_ORDER) {
      let sc = 0;
      for (const [kw, w] of SLOT_KEYWORDS[slot]) {
        const c = hits(s.score, kw);
        if (c) sc += w * Math.min(c, 3);
      }
      o[slot] = sc;
    }
    return o;
  });

  const slots = {};
  for (const slot of SLOT_ORDER) {
    const ranked = scores
      .map((s, i) => [i, s[slot]])
      .filter(([, v]) => v >= 3)
      .sort((a, b) => b[1] - a[1]);
    const picked = [];
    for (const [i] of ranked) {
      if (picked.length >= 2) break;
      if (usage[i] >= 2) continue; // 同一句最多被两个槽位共用
      picked.push(i);
    }
    picked.sort((a, b) => a - b);
    for (const i of picked) usage[i]++;
    slots[slot] = picked
      .map((i) => sents[i].text.replace(/[。；;，,、\s]+$/, '').replace(/^[；;，,、\s]+/, ''))
      .filter(Boolean)
      .join('；')
      .slice(0, SLOT_MAX_CHARS);
  }
  return slots;
}

const NEG_LABELS = ['不出现', '避免', '负面提示词', '负面', '排除', '禁止', 'Avoid', 'avoid', 'negative'];

/** 未成年指称（用来把「明显不是成年角色」的卡挡在种子库外面） */
const MINOR_RE =
  /(未成年|未满18|未满十八|十七岁|十六岁|十五岁|十四岁|十三岁|1[3-7]\s*岁|(?:thirteen|fourteen|fifteen|sixteen|seventeen)[\s-]?year[\s-]?old|teenager|小女孩|幼女|萝莉|儿童脸|校服|school uniform)/i;
/** 成年锚点：有它就说明「未成年」是在负面清单里被排掉的 */
const ADULT_RE = /(成年|成人|adult|25\+|mature|20s|2[0-9]\s*岁|3[0-9]\s*岁|二十[0-9一二三四五六七八九])/i;
/** 明显不是提示词的开头（对话回复 / 口语指令） */
const JUNK_RE =
  /^(未收到|抱歉|对不起|我无法|不好意思|好的[，,。]|当然[，,。]|以下是|帮我|请帮|我想|我要|告诉他|告诉她|给我|生成一张)/;

/**
 * 判定一条原文能不能当卡片用。返回 '' 表示可用，否则返回剔除原因。
 * 口径：宁可少收，也不往种子库里塞不能出图的东西。
 */
export function rejectReason(promptText) {
  const t = String(promptText || '').trim();
  if (!t) return '空';
  if (t.length < CARD_MIN_PROMPT_CHARS) return '过短';
  if (JUNK_RE.test(t)) return '不是提示词（对话或口语指令）';
  if (MINOR_RE.test(t) && !ADULT_RE.test(t)) return '含未成年描述且无成年锚点';
  return '';
}

/** 从 JSON 槽位式提示词里取一个可读的名字；取不到返回 '' */
function nameFromJsonSlot(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return '';
  }
  if (!json || typeof json !== 'object') return '';
  const preferred = ['subject', '主体', '角色', 'character', 'identity', '人物'];
  const keys = [...preferred, ...Object.keys(json)];
  for (const k of keys) {
    const node = json[k];
    if (!node || typeof node !== 'object') continue;
    for (const f of ['description', '描述', '身份', 'identity', 'name', '名称']) {
      const v = node[f];
      if (typeof v === 'string' && v.trim().length >= 4) {
        // 不在这里截断：交给命名层判断（英文描述要走英文命名，截短会让它判不出是英文）
        return v.trim().slice(0, 400);
      }
    }
  }
  return '';
}

/** 负面词：只从原文里「不出现/避免/负面/禁止」那一段切出来 */
export function extractNegative(promptText) {
  const lines = String(promptText || '').replace(/\r/g, '').split('\n');
  let best = '';
  for (const line of lines) {
    for (const label of NEG_LABELS) {
      const at = line.indexOf(label);
      if (at === -1) continue;
      const tail = line.slice(at + label.length);
      let rest = '';
      const withColon = tail.match(/^\s*[：:，,、]\s*([\s\S]+)$/);
      if (withColon) {
        rest = withColon[1].trim();
      } else {
        // 没冒号时只认两种情况：标签在行首（列表项），或后面跟着顿号/逗号组成的清单。
        // 这样「没有任何负面区的一句话」不会被误判成负面块。
        const atLineStart = /^[\s\-*]*$/.test(line.slice(0, at));
        const body = tail.trim();
        if ((atLineStart || /[、，,]/.test(body)) && body) rest = body.replace(/^[：:，,、\s]+/, '');
      }
      if (rest.length > best.length) best = rest;
    }
  }
  if (!best) return [];
  return uniq(
    best
      .split(/[、，,；;。\n]/)
      .map((s) => s.trim().replace(/^[和与及]/g, '').replace(/[。；;]+$/, ''))
      .filter((s) => s && s.length <= 24),
  ).slice(0, 12);
}

/** 模板判定：A 手机抓拍 / B 影棚画报 / C 二次元转译（按信号计数，C 权重更高） */
export function guessTemplate(promptText) {
  const t = String(promptText || '');
  const count = (re) => (t.match(re) || []).length;
  const a =
    count(/手机/g) + count(/抓拍/g) + count(/自拍/g) + count(/直闪/g) + count(/随手/g) +
    count(/快照/g) + count(/镜面/g) + count(/前置/g);
  const b =
    count(/影棚/g) + count(/棚拍/g) + count(/画报/g) + count(/商业/g) + count(/广告/g) +
    count(/大片/g) + count(/品牌/g);
  const c = count(/COS/g) + count(/cosplay/g) + count(/｜《/g) + count(/同人/g) + count(/二次元/g) + count(/转译/g);
  // 二次元转译是「整条提示词的骨架」，只要出现两处以上就直接判 C
  if (c >= 2) return 'C';
  const scored = [
    ['A', a],
    ['B', b],
    ['C', c * 3],
  ].sort((x, y) => y[1] - x[1]);
  if (scored[0][1] === 0) return 'A';
  return scored[0][0];
}

const STYLE_ANCHORS = [
  ['CCD 直闪', /CCD/i],
  ['手机直闪', /直闪|手机闪光|闪光灯|直闪自拍/],
  ['Y2K 拼贴', /Y2K|拼贴/i],
  ['胶片颗粒', /胶片|颗粒/],
  ['低饱和冷调', /低饱和|冷调|冷灰/],
  ['二次元转译', /二次元转译|转译到真人|二次元到真人/],
  ['梦核', /梦核/],
  ['国风旗袍', /旗袍|国风|古装|汉服/],
  ['影棚画报', /影棚|画报|棚拍/],
  ['纪实抓拍', /抓拍|随手拍|纪实/],
];

/** 风格锚点：硬约束 ≤2 条 */
export function guessStyleAnchors(promptText, template) {
  const t = String(promptText || '');
  const found = STYLE_ANCHORS.filter(([, re]) => re.test(t)).map(([name]) => name);
  const picked = found.slice(0, 2);
  if (!picked.length) picked.push(TEMPLATE_LABEL[template] || '手机抓拍');
  return picked.slice(0, 2);
}

/** 画幅：卡片契约里没有 ratio 字段，放 tag 里 */
export function guessRatio(promptText) {
  const t = String(promptText || '');
  for (const r of ['9:16', '3:4', '4:5', '2:3', '16:9', '1:1']) {
    if (t.includes(r) || t.includes(r.replace(':', '：'))) return r;
  }
  if (/竖版|竖幅|竖屏/.test(t)) return '3:4';
  return '3:4';
}

const TOPIC_TAGS = [
  ['COS', /COS|cosplay|｜《/i],
  ['直闪', /直闪|闪光/],
  ['胶片', /胶片|颗粒/],
  ['国风', /旗袍|国风|古装|汉服/],
  ['夜景', /夜间|夜里|霓虹|夜色/],
  ['户外', /户外|山地|海边|街拍/],
  ['群像', /群像|八人|多人|合照/],
  ['三视图', /三视图|四宫格|正视图/],
  ['镜面自拍', /镜面|镜子/],
  ['影棚', /影棚|棚拍|画报/],
];

export function guessTags(promptText, template) {
  const t = String(promptText || '');
  const tags = [TEMPLATE_LABEL[template] || '手机抓拍', guessRatio(t)];
  for (const [tag, re] of TOPIC_TAGS) {
    if (re.test(t) && tags.length < 5) tags.push(tag);
  }
  return uniq(tags).slice(0, 6);
}

// ────────────────────────────────────────────────────────────────
// §3.5 命名层
// 卡名不能直接拿提示词开头——那全是「竖构图」「主体」「16:9 横向画幅」，
// 抽屉里根本没法挑。这里单独做一层：剥画幅前缀 → 抓锚点 → 控长度 → 兜底。
// ────────────────────────────────────────────────────────────────

const NAME_MIN = 6;
const NAME_MAX = 16;
const EN_NAME_MAX = 20; // 英文按词走，16 字只够两个词，放宽到 20

/** 画幅 / 格式 / 槽位标签这类「不是名字」的开头，循环剥到不再是它们为止 */
const LEAD_NOISE_RE = new RegExp(
  '^(?:' +
    '(?:竖构图|横构图|方构图|竖版|横版|竖幅|横幅|竖屏|横屏|画面比例|画幅|构图|比例|版式|格式|主体|提示词|提示|画面)' +
    '|(?:约|大约|近似)?\\s*\\d{1,2}\\s*[:：]\\s*\\d{1,2}' +
    '|\\d{1,2}\\s*[:：]\\s*\\d{1,2}' +
    '|\\d+\\s*[kK]' +
    '|[（(][^）)]{0,40}[）)]' +
    '|[，,、；;。：:\\s]+' +
    ')',
);

export function stripLeadNoise(text) {
  let out = String(text || '').trim();
  for (let i = 0; i < 24; i++) {
    const next = out.replace(LEAD_NOISE_RE, '').trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

/** 取正文：有些卡前面是作者的口头语，正文从「Prompt：」那行开始 */
function promptBody(text) {
  const t = String(text || '').replace(/\r/g, '').trim();
  const labelled = t.match(/(?:^|\n)\s*(?:Prompt|PROMPT|prompt)\s*[：:]\s*([\s\S]+)/);
  if (labelled) return labelled[1].trim();
  return t.replace(/^(Prompt|PROMPT|prompt)\s*[：:]\s*/, '');
}

/** 场景名词表（按出现位置取最早的一个） */
const SCENE_WORDS = [
  '美甲工作室', '美甲店', '旧城区窄巷', '落地镜前', '梳妆台', '木门廊', '旧城区', '工作室',
  '卧室', '床铺', '沙发', '竹林', '草原', '健身房', '办公区', '办公室', '车内', '车厢',
  '窗边', '走廊', '楼梯间', '便利店', '咖啡店', '咖啡馆', '地铁', '街角', '门厅', '老宅',
  '内殿', '大殿', '影棚', '教室', '天台', '海边', '沙滩', '山地', '景区', '阳台', '厨房',
  '酒吧', '舞台', '后台', '书店', '唱片店', '医院', '旅馆', '酒店', '房间', '宿舍', '浴室',
  '闺房', '寝殿', '花园', '泳池', '庭院', '院子', '门廊', '街道', '广场', '屋顶', '大厅',
  '前台', '展厅', '画廊', '机场', '车站', '码头', '森林', '田野', '湖边', '窄巷', '小巷',
  '雨夜', '暴雨夜', '夜景', '镜前', '窗前', '桌边', '车内后排', '驾驶座',
];

/** 具体身份名词（优先匹配，越具体越好） */
const ROLE_WORDS = [
  '瑜伽教练', '保洁员', '老板娘', '摄影师', '上班族', '大小姐', '剑客', '侠女', '仙子',
  '修女', '巫师', '忍者', '舰长', '警官', '医生', '教师', '空姐', '厨娘', '侍女',
  '教练', '护士', '女仆', '骑士', '剑士', '法师', '公主', '圣女', '模特', '店主',
  '主播', '白领', '学生', '舞者', '侍者', '画师', '旅人', 'coser',
];
/** 泛称（具体身份都没命中时才用） */
const GENERIC_ROLES = ['少女', '女子', '女孩', '女生', '女性'];

/** 不能当名字的占位词 / 噪音 */
const NAME_PLACEHOLDER_RE =
  /^(角色|作品|人物|主体|角色身份|角色名|一个人物|女性角色|男性角色|无名|未命名|person|woman|women|girl|man|men|guy|lady|studio|room)$/i;
const COS_NOISE_RE = /(AI|图\s*\d|参考图|提示|角色|作品|人物|cosplayer|the|and|of|with)/i;

const EN_SCENE_WORDS = [
  'studio', 'room', 'bedroom', 'street', 'alley', 'gym', 'office', 'beach', 'forest',
  'cafe', 'bar', 'stage', 'corridor', 'kitchen', 'shop', 'store', 'salon',
  'gallery', 'rooftop', 'balcony', 'bathroom', 'library', 'station', 'airport', 'park',
  'garden', 'pool', 'hotel', 'apartment', 'loft', 'warehouse', 'market', 'church', 'temple',
];
const EN_PERSON_WORDS = ['woman', 'women', 'girl', 'man', 'men', 'guy', 'person', 'lady'];
const EN_STOP_WORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'of', 'in', 'on', 'at', 'with', 'and', 'or', 'from',
  'to', 'for', 'by', 'is', 'are', 'as', 'into', 'over', 'under', 'her', 'his', 'their',
  'photorealistic', 'realistic', 'hyperrealistic', 'cinematic', 'ultra', 'highly', 'detailed',
  'photo', 'photography', 'image', 'shot', 'view', 'style', 'quality', '8k', '4k',
  'same', 'other', 'one', 'two', 'new', 'depict', 'depicts', 'depicting', 'showing', 'shows',
  'must', 'exact', 'exactly', 'only', 'very', 'quite', 'every', 'each', 'all', 'panel', 'panels', 'critically',
]);

function findScene(text) {
  let best = null;
  for (const w of SCENE_WORDS) {
    const i = text.indexOf(w);
    if (i === -1) continue;
    if (!best || i < best.index || (i === best.index && w.length > best.word.length)) {
      best = { word: w, index: i };
    }
  }
  return best;
}

/** 身份名词后面紧跟这些字，说明它是某个物品名的一部分（「白领制服」不是白领） */
const ROLE_SUFFIX_BAD_RE = /^[制服服装衫裙鞋帽包袋袜饰带]/;

function findRole(text) {
  let best = null;
  for (const w of ROLE_WORDS) {
    let i = text.indexOf(w);
    while (i !== -1) {
      const nextChar = text.slice(i + w.length, i + w.length + 1);
      if (!ROLE_SUFFIX_BAD_RE.test(nextChar)) break;
      i = text.indexOf(w, i + w.length);
    }
    if (i === -1) continue;
    if (!best || i < best.index || (i === best.index && w.length > best.word.length)) {
      best = { word: w, index: i };
    }
  }
  if (best) return best;
  for (const w of GENERIC_ROLES) {
    const i = text.indexOf(w);
    if (i === -1) continue;
    if (!best || i < best.index) best = { word: w, index: i };
  }
  return best;
}

/** 去掉负面小句（「不要未成年学生感」里的「学生」不该被当成身份） */
function positiveText(t) {
  return String(t).replace(/[，,；;。\n][^，,；;。\n]*(不要|避免|不出现|禁止|排除)[^，,；;。\n]*/g, '');
}

/**
 * 身份短语：身份名词 + 前面最多 4 个字（「旗袍符纸」+「少女」）。
 * 只在前面是词边界时才取，否则会把「健身房八人女性」切成「身房八人女性」这种半个词。
 */
function rolePhrase(text, hit) {
  if (!hit) return '';
  const start = Math.max(0, hit.index - 4);
  const pre = text.slice(start, hit.index).replace(/[\s，,。；;：:、（）()"“”]/g, '');
  const boundaryOk = start === 0 || /[\s，,。；;：:、（）()"“”|]/.test(text[start - 1]);
  const dirty = /[的是在和与]|成年|一名|一位|一个|这位|那位|这名|明确|\d/.test(pre);
  const keep = boundaryOk && !dirty ? pre : '';
  return `${keep}${hit.word}`.trim();
}

function isMostlyEnglish(t) {
  const cjk = (t.match(/[\u4e00-\u9fa5]/g) || []).length;
  const latin = (t.match(/[A-Za-z]/g) || []).length;
  return latin > 40 && cjk * 3 < latin;
}
export { isMostlyEnglish, englishName };

/**
 * 英文卡：Title Case。
 * 优先锚在「人物名词」上（woman / girl / man…），没有人物名词再锚场景名词，
 * 从锚点往前加词直到 16 字上限为止（After-hours nail studio at night → Nail Studio）。
 */
function englishName(t) {
  const words = String(t)
    .replace(/[^\w\s'-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return '';
  const kept = [];
  for (const w of words) {
    const low = w.toLowerCase().replace(/^'+|'+$/g, '');
    if (EN_STOP_WORDS.has(low)) continue;
    if (/^\d/.test(low)) continue;
    kept.push(w);
  }
  if (!kept.length) return '';
  const personIdx = kept.findIndex((w) => EN_PERSON_WORDS.includes(w.toLowerCase()));
  const sceneIdx = kept.findIndex((w) => EN_SCENE_WORDS.includes(w.toLowerCase()));
  const anchor = personIdx >= 0 ? personIdx : sceneIdx;
  let picked;
  if (anchor >= 0) {
    picked = [kept[anchor]];
    for (let i = anchor - 1; i >= 0 && picked.length < 3; i--) {
      const cand = [kept[i], ...picked];
      if (cand.join(' ').length > EN_NAME_MAX) break;
      picked = cand;
    }
  } else {
    picked = kept.slice(0, 3);
  }
  return picked
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
    .trim();
}

/** 「场景 + 动作」里的动作片段：只收看着像动作的短句，别把「一间被猩红」这种半句搬进来 */
const ACTION_BAD_CHAR_RE = /[的在了被有一呈与の或及和]/;
const ACTION_BAD_START_RE = /^[这那某个几两整一二三四五六七八九十\d]/;
const ACTION_BAD_WORD_RE = /景深|虚化|光线|色调|构图|画幅|镜头|机位|摄影|质感|风格|画质|曝光/;
const ACTION_TAIL_RE = /[刚正将又还已无有与和的从]+$/;

function pickAction(after) {
  const raw = (after.match(/^[^，,。；;：:\s“”"'（）()]{2,6}/) || [''])[0];
  if (!raw) return '';
  const trimmed = raw.replace(ACTION_TAIL_RE, '');
  if (trimmed.length < 2) return '';
  if (ACTION_BAD_CHAR_RE.test(trimmed)) return '';
  if (ACTION_BAD_START_RE.test(trimmed)) return '';
  if (ACTION_BAD_WORD_RE.test(trimmed)) return '';
  return trimmed;
}

function truncateName(n, max) {
  if (n.length <= max) return n;
  // 中英混排（如「原神甘雨·Pixel Art Collision」）优先在空格处断，别把单词砍半
  const lastSpace = n.slice(0, max + 1).lastIndexOf(' ');
  if (/[\u4e00-\u9fa5]/.test(n) && lastSpace > 0) return n.slice(0, lastSpace);
  if (/[\u4e00-\u9fa5]/.test(n)) return n.slice(0, max);
  // 英文按词边界截，别把单词砍半
  const words = n.split(' ');
  let out = '';
  for (const w of words) {
    if ((out ? out.length + 1 + w.length : w.length) > max) break;
    out = out ? `${out} ${w}` : w;
  }
  return out || n.slice(0, max);
}

const NAME_EDGE_RE = /^[\s，,。；;：:、·\-—–"'“”‘’!?！？]+|[\s，,。；;：:、·\-—–"'“”‘’!?！？]+$/g;

/** 收尾：去括号补充、去首尾标点、控长度；太短就用场景 / 主体 / 首句短语补足；仍不达标返回 '' */
function finalizeName(name, { sceneWord = '', subject = '', clause = '' } = {}) {
  let n = String(name || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[（(][^）)]{0,24}[）)]/g, '')
    .replace(NAME_EDGE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!n) return '';
  if (NAME_PLACEHOLDER_RE.test(n)) return ''; // 「角色」「主体」这类占位词不是名字
  const maxLen = /[A-Za-z]/.test(n) && !/[\u4e00-\u9fa5]/.test(n) ? EN_NAME_MAX : NAME_MAX;
  if (n.length > maxLen) n = truncateName(n, maxLen);
  n = n.replace(NAME_EDGE_RE, '').trim();
  if (n.length >= NAME_MIN) return n;
  if (n.length >= 2) {
    if (sceneWord && !n.includes(sceneWord)) {
      const withScene = `${sceneWord}·${n}`;
      if (withScene.length >= NAME_MIN) return truncateName(withScene, NAME_MAX).replace(NAME_EDGE_RE, '');
    }
    if (subject && subject !== n && !n.includes(subject)) {
      const withSub = `${n}·${subject}`;
      if (withSub.length >= NAME_MIN) return truncateName(withSub, NAME_MAX).replace(NAME_EDGE_RE, '');
    }
    if (clause && !clause.includes(n) && clause !== n) {
      const withClause = `${n}·${truncateName(clause, 5)}`;
      if (withClause.length >= NAME_MIN) return truncateName(withClause, NAME_MAX).replace(NAME_EDGE_RE, '');
    }
  }
  return '';
}

/**
 * 卡名：剥离画幅前缀后，按优先级抓锚点。
 * @returns {{name:string, nameSource:'role'|'scene'|'book'|'english'|'fallback', nameRaw:string}}
 */
export function deriveNameInfo(promptText, { index = 0, template = 'A', debug = false } = {}) {
  const raw = String(promptText || '').replace(/\r/g, '').trim();
  const firstLine = raw.split('\n').find((l) => l.trim()) || raw;
  const nameRaw = firstLine.trim().slice(0, 60);

  const body = promptBody(raw);
  // JSON 槽位式提示词的 nameRaw 用描述首句（否则整列都是「{」）
  const nameRawFinal = /^[{[]/.test(body) ? (nameFromJsonSlot(body) || raw).replace(/\s+/g, ' ').slice(0, 60) : nameRaw;
  const tAll = stripLeadNoise(body);
  const t = positiveText(tAll); // 负面小句里出现的「学生」「未成年」不参与命名
  const scene = findScene(t);
  const sceneWord = scene ? scene.word : '';
  const roleHit = findRole(t);
  const role = rolePhrase(t, roleHit);
  const subject = role || (/成年(?:东亚)?(?:女性|女生|女子|女人)/.test(t) ? '成年女性' : '');
  // 泛称（女性/女子/女孩…）单独当名字太弱，补成「成年女性」
  const adultAnchor = /成年|成人|adult|2[0-9]\s*岁|3[0-9]\s*岁|二十[0-9一二三四五六七八九]/.test(t);
  const subjectFinal = roleHit && GENERIC_ROLES.includes(roleHit.word) && adultAnchor ? '成年女性' : subject;

  const candidates = [];

  // ① JSON 槽位式提示词：读字段；英文描述走英文命名（否则会被截成「A young Cute」这种）
  if (/^[{[]/.test(body)) {
    const jn = nameFromJsonSlot(body);
    if (jn) {
      if (isMostlyEnglish(jn)) {
        const en = englishName(jn);
        if (en) candidates.push({ name: en, source: 'english' });
      }
      candidates.push({ name: jn, source: 'role' });
    }
  }

  // ② 书名号角色名：X｜《作品》 / X《作品》
  const mPipe = t.match(/([^\s，,。；;：:｜]{1,12})｜《([^》]{1,18})》/);
  if (mPipe) candidates.push({ name: `${mPipe[1]}｜《${mPipe[2]}》`, source: 'book' });
  const mBook = t.match(/([^\s，,。；;：:《》]{1,10})《([^》]{1,18})》/);
  if (mBook) {
    const prefix = mBook[1].replace(/(角色身份|角色|身份|人物|与|和|的)+$/, '').trim();
    if (prefix) candidates.push({ name: `${prefix}·《${mBook[2]}》`, source: 'book' });
  }

  // ③ 方括号角色名：【原神甘雨】（太短就把后面那一格公式一起带上）
  const mBracket = t.match(/【([^】]{1,20})】/);
  if (mBracket) {
    const inner = mBracket[1].trim();
    const after = t.slice(mBracket.index + mBracket[0].length);
    const nextTerm = (after.match(/^\s*×\s*([^×，,。；;]{2,24})/) || ['', ''])[1].trim();
    candidates.push({ name: inner, source: 'book' });
    if (nextTerm) candidates.push({ name: `${inner}·${nextTerm}`, source: 'book' });
  }

  // ④ X cosplay / X COS（只在中文语境下用，且剔掉「明显AI」「参考图」这类噪音）
  const mCos = t.match(/([^\s，,。；;：:]{2,12})\s*(?:主题\s*)?(?:cosplay|COS)/i);
  if (mCos) {
    let roleName = mCos[1]
      .replace(/[《》【】]/g, '')
      .replace(/(成年|东亚|中国|欧美|女性|男性|真人|左右|年轻|可爱|一位|一名|cosplayer)/gi, '')
      .replace(/[一二三四五六七八九十\d]+\s*岁/g, '')
      .replace(/主题$/, '')
      .trim();
    if (roleName && /[\u4e00-\u9fa5]/.test(roleName) && !COS_NOISE_RE.test(roleName)) {
      candidates.push({ name: `${roleName}·COS`, source: 'role' });
    }
  }

  // ⑤ 身份短语（瑜伽教练 / 旗袍符纸少女）；泛称「女性」不单独当名字，留到最后
  const specificRole = roleHit && !GENERIC_ROLES.includes(roleHit.word) ? role : '';
  if (specificRole) candidates.push({ name: specificRole, source: 'role' });

  // ⑥ 场景 + 主体/动作（竹林·单腿站立 / 办公区·保洁员）
  if (sceneWord) {
    const after = t
      .slice(scene.index + sceneWord.length)
      .replace(/^[里中上下前内外的\s，,。；;：:、]+/, '');
    const action = pickAction(after);
    if (action && action !== subjectFinal) candidates.push({ name: `${sceneWord}·${action}`, source: 'scene' });
    if (subjectFinal) candidates.push({ name: `${sceneWord}·${subjectFinal}`, source: 'scene' });
  }

  // ⑦ 「A × B × C」公式式提示词：取前两格（只认全角 ×，别把英文单词里的 x 当分隔符）
  const formula = t.match(/^\s*([^×，,。；;]{2,10})\s*×\s*([^×，,。；;]{2,10})/);
  if (formula) candidates.push({ name: `${formula[1].trim()}·${formula[2].trim()}`, source: 'role' });

  // ⑧ 英文卡
  if (isMostlyEnglish(body)) {
    const en = englishName(body);
    if (en) candidates.push({ name: en, source: 'english' });
  }

  // ⑨ 身份短语（有修饰的，如「东亚网红女孩」）优先于首句短语；纯泛称留到最后
  const GENERIC_SUBJECT_RE = /^(成年女性|成年角色|成年男性|女性|女子|女孩|女生|角色|人物)$/;
  const subjectIsGeneric = GENERIC_SUBJECT_RE.test(subjectFinal || '');
  if (subjectFinal && subjectFinal.length >= 4 && !subjectIsGeneric) candidates.push({ name: subjectFinal, source: 'role' });

  // ⑩ 兜底前：拿正文第一小句（剥掉「创作一幅 / 一位」这类引导词）
  let clause = t.split(/[，,。；;：:\n]/)[0].trim();
  for (let i = 0; i < 6; i++) {
    const next = clause.replace(/^(?:创作|描绘|生成|绘制|画|请|一张|一幅|一位|一名|一个|这位|那名)\s*/, '');
    if (next === clause) break;
    clause = next;
  }
  clause = clause
    .replace(/(竖幅|竖版|横版|横幅|竖构图|横构图|竖屏|横屏|画幅|构图|\d{1,2}\s*[:：]\s*\d{1,2})/g, '')
    .replace(/^[的与和·\s]+/, '')
    .replace(/[的与和]+$/, '')
    .trim();
  const clauseOk =
    clause &&
    clause.length >= 4 &&
    /[\u4e00-\u9fa5]/.test(clause) &&
    !/以图|参考图|人物\s*\d|保留|不改变|严格|按照|图\s*\d/.test(clause);
  if (clauseOk) candidates.push({ name: clause, source: 'scene' });

  // ⑪ 泛称主体兜底（女性 / 成年女性），拿场景或首句短语补足长度
  if (subjectFinal && (subjectIsGeneric || subjectFinal.length < 4)) candidates.push({ name: subjectFinal, source: 'role' });

  for (const c of candidates) {
    const fixed = finalizeName(c.name, { sceneWord, subject: subjectFinal, clause: clauseOk ? clause : '' });
    if (fixed) {
      const out = { name: fixed, nameSource: c.source, nameRaw: nameRawFinal };
      if (debug) out.tried = candidates.map((x) => `${x.source}:${x.name}`);
      return out;
    }
  }

  // ⑨ 兜底：模板字母 + 序号，别再用「主体」
  const nn = String(index + 1).padStart(2, '0');
  const fb = {
    name: `${template}-${nn} ${TEMPLATE_LABEL[template] || '人物'}人物`,
    nameSource: 'fallback',
    nameRaw: nameRawFinal,
  };
  if (debug) fb.tried = candidates.map((x) => `${x.source}:${x.name}`);
  return fb;
}

/** 只要名字的薄封装（测试与老调用点用） */
export function deriveName(promptText, index = 0, template = 'A') {
  return deriveNameInfo(promptText, { index, template }).name;
}

// ────────────────────────────────────────────────────────────────
// §4 卡片构造 / 归一
// ────────────────────────────────────────────────────────────────

/** 按 CONTRACT §2.4 归一一张卡（scan 与 applyTo 都走这里，保证写盘的东西干净） */
export function normalizeCard(card = {}) {
  // 统一换行：源文件里有 LF 也有 CRLF，不统一会让同一张卡在去重时被当成两条
  const promptText = String(card.promptText || '').replace(/\r\n?/g, '\n');
  const template = ['A', 'B', 'C'].includes(card.template)
    ? card.template
    : guessTemplate(promptText);
  const tags = uniq((Array.isArray(card.tags) ? card.tags : []).map((t) => String(t).trim()).filter(Boolean));
  let styleAnchors = uniq(
    (Array.isArray(card.styleAnchors) ? card.styleAnchors : []).map((t) => String(t).trim()).filter(Boolean),
  );
  styleAnchors = styleAnchors.slice(0, 2); // 硬约束 ≤2
  const negative = uniq(
    (Array.isArray(card.negative) ? card.negative : []).map((t) => String(t).trim()).filter(Boolean),
  );
  const refs = (Array.isArray(card.refs) ? card.refs : [])
    .filter((r) => r && typeof r === 'object' && REF_KINDS.includes(r.kind))
    .map((r) => ({ kind: r.kind, id: String(r.id || '') }));
  const now = nowMs();
  const out = {
    // id 只跟提示词正文有关，与名字无关：改名不会让已经引用过这张卡的地方失联
    id: card.id || makeId('c', squash(promptText)),
    name: String(card.name || '').trim() || deriveName(promptText, 0, template),
    tags,
    face: String(card.face || ''),
    hair: String(card.hair || ''),
    makeup: String(card.makeup || ''),
    outfit: String(card.outfit || ''),
    pose: String(card.pose || ''),
    scene: String(card.scene || ''),
    light: String(card.light || ''),
    camera: String(card.camera || ''),
    styleAnchors,
    negative,
    refs,
    template,
    promptText,
    source: ['aigc', 'prompt_lib', 'loop', 'manual', 'distill'].includes(card.source)
      ? card.source
      : 'distill',
    uses: Number.isFinite(card.uses) ? card.uses : 0,
    createdAt: Number.isFinite(card.createdAt) ? card.createdAt : now,
    updatedAt: Number.isFinite(card.updatedAt) ? card.updatedAt : now,
  };
  // 可追溯性字段（契约之外，但每条沉淀产物都必须能查到出处）
  out.sourceFile = String(card.sourceFile || '');
  out.sourceRef = String(card.sourceRef || '');
  out.promptTextSource = card.promptTextSource || (promptText ? out.sourceFile : 'none');
  // 命名可追溯：nameRaw 是原始首句，nameSource 是命中的锚点类型
  const nameInfo = card.nameRaw && card.nameSource ? null : deriveNameInfo(promptText, { template });
  out.nameRaw = String(card.nameRaw || (nameInfo ? nameInfo.nameRaw : ''));
  out.nameSource = String(card.nameSource || (nameInfo ? nameInfo.nameSource : 'fallback'));
  if (Array.isArray(card.mergedFrom) && card.mergedFrom.length) out.mergedFrom = card.mergedFrom;
  if (card.skillName) out.skillName = String(card.skillName);
  return out;
}

/** 从一段真实提示词原文造一张卡 */
function buildCard({ promptText, name, nameSource, source, sourceFile, sourceRef, skillName, template, index = 0 }) {
  const text = String(promptText || '').trim();
  const tpl = template || guessTemplate(text);
  const slots = extractSlots(text);
  const info = deriveNameInfo(text, { index, template: tpl });
  const card = {
    // id 只由提示词正文决定（与名字无关）——改名 / 重新命名不会让引用失联
    id: makeId('c', squash(text)),
    name: name || info.name,
    nameRaw: info.nameRaw,
    nameSource: name ? nameSource || 'role' : info.nameSource,
    tags: guessTags(text, tpl),
    face: slots.face,
    hair: slots.hair,
    makeup: slots.makeup,
    outfit: slots.outfit,
    pose: slots.pose,
    scene: slots.scene,
    light: slots.light,
    camera: slots.camera,
    styleAnchors: guessStyleAnchors(text, tpl),
    negative: extractNegative(text),
    refs: [], // 源资料里没有逐卡的参考图绑定，留空（见 REPORT 缺口）
    template: tpl,
    promptText: text,
    source,
    sourceFile,
    sourceRef,
    promptTextSource: text ? `${sourceFile}#${sourceRef || ''}` : 'none',
    uses: 0,
  };
  if (skillName) card.skillName = skillName;
  return normalizeCard(card);
}

// ────────────────────────────────────────────────────────────────
// §5 技能构造
// ────────────────────────────────────────────────────────────────

export function normalizeSkill(skill = {}) {
  const now = nowMs();
  const name = String(skill.name || '').trim() || '未命名技能';
  const systemPrompt = String(skill.systemPrompt || '');
  const out = {
    id: skill.id || makeId('s', `${name}|${systemPrompt.slice(0, 40)}`),
    name,
    summary: String(skill.summary || ''),
    systemPrompt,
    steps: (Array.isArray(skill.steps) ? skill.steps : []).map((s) => String(s).trim()).filter(Boolean),
    rules: (Array.isArray(skill.rules) ? skill.rules : []).map((s) => String(s).trim()).filter(Boolean),
    refs: uniq((Array.isArray(skill.refs) ? skill.refs : []).map((s) => String(s).trim()).filter(Boolean)),
    source: ['aigc', 'prompt_lib', 'loop', 'manual', 'distill'].includes(skill.source)
      ? skill.source
      : 'distill',
    exportedPath: String(skill.exportedPath || ''),
    createdAt: Number.isFinite(skill.createdAt) ? skill.createdAt : now,
    updatedAt: Number.isFinite(skill.updatedAt) ? skill.updatedAt : now,
  };
  out.sourceFile = String(skill.sourceFile || '');
  if (skill.systemPromptSource) out.systemPromptSource = String(skill.systemPromptSource);
  if (skill.derived) out.derived = true;
  if (Array.isArray(skill.mergedFrom) && skill.mergedFrom.length) out.mergedFrom = skill.mergedFrom;
  if (Number.isFinite(skill.temperature)) out.temperature = skill.temperature;
  if (skill.builtin === true) out.builtin = true;
  return out;
}

/** 7 个 aigc 内置技能的可执行步骤与铁律（从各自 systemPrompt 原文归纳，不改原文） */
const AIGC_SKILL_META = {
  sk_default: {
    steps: [
      '读用户的想法，判断语言（中文进 → 中文出）',
      '按 主体 → 场景 → 构图 → 光线 → 色调 → 风格 → 细节质感 七项逐项扩写',
      '只输出最终提示词正文，不加解释、引号、前缀',
    ],
    rules: [
      '覆盖七项：主体 / 场景 / 构图 / 光线 / 色调 / 风格 / 细节质感',
      '语言与用户输入保持一致',
      '只输出提示词本身',
    ],
  },
  sk_cine: {
    steps: [
      '读想法，先定景别与角度，再定焦段',
      '铺光线与明暗对比，写清光源方向',
      '定色调与氛围，补构图与纵深',
      '加胶片质感收尾，只输出提示词',
    ],
    rules: ['必须写镜头语言（景别/角度/焦段）', '必须写光线与明暗对比', '必须写色调与氛围', '只输出提示词本身'],
  },
  sk_retro: {
    steps: ['读想法', '统一加暖琥珀色调与 8mm 胶片颗粒', '补柔和高光、暗角、轻微漏光', '落到 90 年代怀旧氛围，只输出提示词'],
    rules: ['色调统一为暖琥珀', '颗粒质感写 8mm 胶片', '高光柔和、带暗角与轻微漏光'],
  },
  sk_minimal: {
    steps: ['读想法', '压成扁平化几何形', '收配色、留白', '柔和光线收尾，只输出提示词'],
    rules: ['扁平化、简洁几何形', '配色克制、留白充足', '只用柔和光线'],
  },
  sk_zy_cine: {
    // 以下 9 步 / 5 条铁律逐字取自 prompt_lib/25-local-skill-zy-cinematic-realism.md
    steps: [
      '解析固定事实：年代、地点、人物、事件、情绪、时间、天气、画幅、目标模型、参考图、限制',
      '选一个具体的故事拍点（之前有因、当下有动作、之后有果），优先「转身/等待/余波/离开/私下观察/被打断的日常」，不要一上来就高潮',
      '给每个人物物理站位 + 小动作；情绪靠姿态、距离、视线、沉默、手里的东西表达，不要摆拍',
      '搭前景 / 中景 / 背景，写清可用空间、使用痕迹（causal traces）、材质一致的表面',
      '把机位放在物理上可能存在的旁观位置；距离、高度、焦段、画面边界只为故事服务',
      '铺有动机的光源：受保护阴影、高光面、曝光行为、克制的色彩关系',
      '只叠加被点名的创作语法，卡片/导演风格不许覆盖固定事实',
      '通过目标模型适配器编译；排除项要针对本张画面写，不要贴通用 negative 清单',
      '跑 anti-AI cleanup + 质量清单后再交付',
    ],
    rules: [
      '画面在去掉 cinematic、相机品牌、胶片型号、焦段徽章、分辨率宣称、颗粒之后仍然成立',
      '用具体名词、物理动作、因果痕迹、有来源的光，替代 masterpiece / epic / stunning / award-winning / 8K / highly detailed',
      '没有物理或叙事理由，不许加装饰性轮廓光、霓虹、雾、光斑、浅景深、破损、脏污、遮挡、瑕疵',
      '默认拒绝海报感 / 时装大片感 / 游戏渲染感 / 概念设定图感 / 广告逻辑（除非明确要求，或参考图本身是这种媒介）',
      '不许编造模型版本号、API 字段、参数值、参考图数量、strength 范围、分辨率上限',
      '场景不变量不可改：人物身份、场景、时间、天气、当前动作、视觉中心、机位、空间层次、主光源、核心道具',
      '先定事实再定观看：先定画面内容，再定机位/构图/光线/色调，最后才是模型措辞',
      '只在明确点名「zy-cinematic-realism」或「造梦师」时启用，不自动触发',
    ],
    refs: [
      '25-local-skill-zy-cinematic-realism.md',
      '23-canvas-skills.md',
      'references/cinematic-principles.md',
      'references/camera-and-light.md',
      'references/anti-ai-cleanup.md',
      'references/negative-prompts.md',
      'references/model-routing.md',
      'references/prompt-compiler.md',
      'references/quality-checklist.md',
      'references/remix.md',
    ],
  },
  sk_candid: {
    steps: [
      '确认角色为成年、虚构、摆拍（安全边界第一条）',
      '从机位库选一种或组合两种：障碍物后 / 远距离长焦 / 手机随手拍 / 低机位 / 缝隙式观察 / 反射偷拍',
      '设计角色正在做日常事时被拍到（低头看手机、整理头发、喝饮料、等车、翻包…）',
      '约 20%–30% 设计成角色突然发现镜头（侧眼、皱眉、停动作），不要夸张惊吓',
      '保留偷拍不完美：部分裁切、头顶近边缘、主体偏侧、前景遮挡、略倾斜、轻微失焦',
      '按结构输出：{角色}+成年身份+识别特征+当前动作+偷拍机位+前景遮挡+焦段+构图+场景+光线+摄影质感',
    ],
    rules: [
      '所有角色必须明确成年；只使用公开或半公开空间',
      '只使用偷拍摄影的视觉语言，不涉及真实隐私侵犯或非自愿偷拍',
      '不用时尚大片 Pose；服装默认完整穿着，不要廉价假发与塑料服装',
      '真实环境光，避免明显棚拍主光',
      '不过度磨皮 / HDR / 电影调色；可少量数字噪点、运动模糊、对焦误差',
      '默认直接输出完整提示词，不先长篇解释',
    ],
    refs: ['23-canvas-skills.md'],
  },
  sk_turnaround: {
    steps: [
      '提取角色信息（名字、外貌、服装、画风），缺失时按世界观自洽补全',
      '写身份锚点串 IAS（发型发色+眼型瞳色+肤色+最外层服装+主色序列，60–90 词），开头一次、中段原样复述一次',
      '排版面：上排 FRONT / SIDE / BACK 三个等高全身，下排整宽 FACE 头肩特写',
      '视角互斥：正视只用 front view，侧视只用 exact 90-degree pure side profile，背视只用 full back view',
      '面部面板单独补述 40–60 词（three-quarter 角度、虹膜纤维、睫毛分离、毛孔级皮肤）',
      '统一约束：同身高同头身比、同一地平线、正交投影、无透视畸变',
      '写负面约束进正文（本模型无独立 negative 参数），总量控制在 350–450 词',
    ],
    rules: [
      '九个面板规则缺一条即失败',
      '视角词必须互斥，three-quarter 只允许用在面部面板',
      'IAS 必须在提示词里出现两次（开头 + Critically, every panel must depict this exact same person: 复述）',
      '总量 350–450 词；超过 600 词会有面板被跳过或合并',
      '视角与版面控制术语一律保留英文原文',
    ],
    refs: ['23-canvas-skills.md'],
  },
};

// ────────────────────────────────────────────────────────────────
// §6 三个来源的扫描
// ────────────────────────────────────────────────────────────────

/** 来源 1：aigc workspace.json */
async function scanAigc(root, notes) {
  const cards = [];
  const skills = [];
  if (!isFile(root)) {
    notes.push(`aigc 来源缺失或不是文件：${root}（跳过该来源）`);
    return { cards, skills };
  }
  let ws;
  try {
    ws = await readAigcWorkspace(root, {
      onProgress: (seen) => {
        if (process.env.DISTILL_VERBOSE) {
          process.stderr.write(`  …已扫描 ${(seen / 1048576).toFixed(0)}MB\n`);
        }
      },
    });
  } catch (err) {
    notes.push(`aigc workspace.json 解析失败：${err.message}（跳过该来源）`);
    return { cards, skills };
  }

  let rawCardCount = 0;
  const rejects = {};
  ws.canvases.forEach((cv, ci) => {
    cv.cards.forEach((c, ki) => {
      rawCardCount++;
      const text = String(c.prompt || '').trim();
      const why = rejectReason(text);
      if (why) {
        rejects[why] = (rejects[why] || 0) + 1;
        return;
      }
      const card = buildCard({
        promptText: text,
        source: 'aigc',
        sourceFile: root,
        sourceRef: `canvases[${ci}](${cv.name}).cards[${ki}]`,
        skillName: String(c.skillName || ''),
        index: cards.length,
      });
      cards.push(card);
    });
  });

  const rejectSummary = Object.entries(rejects)
    .map(([k, v]) => `${k} ${v}`)
    .join(' / ');
  notes.push(
    `aigc：${ws.canvases.length} 个画布 / ${rawCardCount} 张原始卡片 → 取到 ${cards.length} 张` +
      (rejectSummary ? `（剔除：${rejectSummary}）` : ''),
  );

  for (const s of ws.skills) {
    const name = String(s.name || '').trim();
    if (!name) continue;
    const meta = AIGC_SKILL_META[String(s.id || '')] || { steps: [], rules: [], refs: [] };
    skills.push(
      normalizeSkill({
        id: `s_${String(s.id || sha10(name))}`,
        name,
        summary: String(s.desc || ''),
        systemPrompt: String(s.systemPrompt || ''),
        steps: meta.steps,
        rules: meta.rules,
        // 这四个内置技能的 systemPrompt 原文也被抄进了 prompt_lib/23-canvas-skills.md
        refs: meta.refs || ['23-canvas-skills.md'],
        source: 'aigc',
        sourceFile: root,
        systemPromptSource: root,
        temperature: Number.isFinite(s.temperature) ? s.temperature : undefined,
        builtin: s.builtin === true,
      }),
    );
  }
  notes.push(`aigc：抽到 ${skills.length} 个技能（systemPrompt 均为原文）`);
  return { cards, skills };
}

/** 解析 prompt_lib/24-canvas-prompts.md 的卡片块 */
export function parseCanvasPromptsMd(mdText) {
  const blocks = String(mdText || '').split(/^## 卡片 /m).slice(1);
  const out = [];
  for (const b of blocks) {
    const idxMatch = b.match(/^(\d+)/);
    const promptMatch = b.match(/\*\*最终提示词\*\*\s*\r?\n```[a-zA-Z]*\r?\n([\s\S]*?)\r?\n```/);
    const rawMatch = b.match(/\*\*原始输入\*\*\s*\r?\n```[a-zA-Z]*\r?\n([\s\S]*?)\r?\n```/);
    const skillMatch = b.match(/^- 技能: (.+)$/m);
    if (!promptMatch) continue;
    const text = promptMatch[1].replace(/\r\n?/g, '\n').trim();
    if (!text) continue;
    out.push({
      index: idxMatch ? Number(idxMatch[1]) : out.length + 1,
      promptText: text,
      rawPrompt: rawMatch ? rawMatch[1].replace(/\r\n?/g, '\n').trim() : '',
      skillName: skillMatch ? skillMatch[1].trim() : '',
    });
  }
  return out;
}

/** 来源 2：prompt_lib/ */
function scanPromptLib(dir, notes) {
  const cards = [];
  const skills = [];
  if (!isDir(dir)) {
    notes.push(`prompt_lib 目录缺失：${dir}（跳过该来源）`);
    return { cards, skills };
  }

  // —— 24-canvas-prompts.md：81 张卡片的最终提示词（与 workspace 有重叠，交给去重合并）
  const md24 = path.join(dir, '24-canvas-prompts.md');
  if (isFile(md24)) {
    const parsed = parseCanvasPromptsMd(readTextSafe(md24));
    let used = 0;
    const rejects = {};
    for (const item of parsed) {
      const why = rejectReason(item.promptText);
      if (why) {
        rejects[why] = (rejects[why] || 0) + 1;
        continue;
      }
      used++;
      cards.push(
        buildCard({
          promptText: item.promptText,
          source: 'prompt_lib',
          sourceFile: md24,
          sourceRef: `卡片 ${item.index}`,
          skillName: item.skillName,
          index: item.index,
        }),
      );
    }
    const rejectSummary = Object.entries(rejects)
      .map(([k, v]) => `${k} ${v}`)
      .join(' / ');
    notes.push(
      `prompt_lib：24-canvas-prompts.md 解析出 ${parsed.length} 个卡片块，取用 ${used} 张` +
        (rejectSummary ? `（剔除：${rejectSummary}）` : ''),
    );
  } else {
    notes.push('prompt_lib：缺少 24-canvas-prompts.md');
  }

  // —— 25：造梦师 skill（与 aigc 的 sk_zy_cine 同名，去重时合并）
  const f25 = path.join(dir, '25-local-skill-zy-cinematic-realism.md');
  if (isFile(f25)) {
    const t = readTextSafe(f25);
    const stepsSec = section(t, /^##\s*9 步 Create 工作流/m);
    const steps = [...stepsSec.matchAll(/^\s*\d+\.\s+(.+)$/gm)].map((m) => cleanMd(m[1])).filter(Boolean);
    const ruleSec = section(t, /^##\s*铁律/m);
    const rules = ruleSec
      .split(/\n/)
      .map((l) => cleanMd(l))
      .filter((l) => l && !l.startsWith('#'))
      .slice(0, 8);
    const meta = AIGC_SKILL_META.sk_zy_cine;
    skills.push(
      normalizeSkill({
        id: 's_sk_zy_cine',
        name: '造梦师·电影写实',
        summary: 'zy-cinematic-realism 克制写实的电影级编译（9 步工作流 + 铁律 + 参考文件地图）',
        systemPrompt: '', // 原文在 aigc 的 sk_zy_cine 里，去重合并时保留最长的那份
        steps: steps.length ? steps : meta.steps,
        rules: uniq(rules.length ? rules : meta.rules),
        refs: meta.refs,
        source: 'prompt_lib',
        sourceFile: f25,
        systemPromptSource: f25,
      }),
    );
    notes.push(`prompt_lib：25-造梦师 取到 ${steps.length} 步工作流、${rules.length} 条铁律`);
  } else {
    notes.push('prompt_lib：缺少 25-local-skill-zy-cinematic-realism.md');
  }
  return { cards, skills };
}

/** 来源 3：loop/ */
function scanLoop(dir, notes) {
  const cards = [];
  if (!isDir(dir)) {
    notes.push(`loop 目录缺失：${dir}（跳过该来源）`);
    return { cards };
  }
  const masters = [
    { file: 'MASTER_PROMPT.txt', name: '旗袍符纸少女·母版' },
    { file: 'MASTER_PROMPT_14FIELD.txt', name: '旧唱片店少女·14 字段母版' },
  ];
  for (const m of masters) {
    const p = path.join(dir, m.file);
    if (!isFile(p)) {
      notes.push(`loop：缺少 ${m.file}`);
      continue;
    }
    const text = readTextSafe(p).trim();
    if (text.length < CARD_MIN_PROMPT_CHARS) {
      notes.push(`loop：${m.file} 内容过短，未采用`);
      continue;
    }
    cards.push(
      buildCard({
        promptText: text,
        name: m.name,
        nameSource: 'role',
        source: 'loop',
        sourceFile: p,
        sourceRef: m.file,
        index: cards.length,
      }),
    );
  }
  notes.push(`loop：取到 ${cards.length} 张母版卡（卡片名是沉淀时起的标注，提示词正文为原文）`);
  return { cards };
}

// ────────────────────────────────────────────────────────────────
// §7 提炼型技能（反 AI 味 / 配方拼装 / 优化流程 / 反差配方 / 即梦运维）
// ────────────────────────────────────────────────────────────────

function makeRefChecker(roots) {
  const bases = [roots.promptLib, roots.loopDir, roots.zySkillRoot].filter(Boolean);
  return (ref) => {
    if (!ref) return false;
    const cands = [];
    if (path.isAbsolute(ref)) cands.push(ref);
    else for (const b of bases) cands.push(path.join(b, ref));
    return cands.some(isFile);
  };
}

function deriveSkills(roots, notes) {
  const skills = [];
  const ok = makeRefChecker(roots);
  const keepRefs = (refs) => {
    const kept = [];
    for (const r of refs) {
      if (ok(r)) kept.push(r);
      else notes.push(`refs 校验失败，已剔除：${r}`);
    }
    return kept;
  };

  // ① 反 AI 味清单（loop/AVOID_RULES.md + prompt_lib/27 §4 + loop/SKILL_NOTES.md）
  skills.push(
    normalizeSkill({
      id: 's_anti_ai_smell',
      name: '反 AI 味清单',
      summary: '把「一眼 AI」的七种失败模式逐条转成可执行的正面写法与负面块，提交前过五问自检',
      systemPrompt: [
        '你是「反 AI 味质检员」。拿到一条人物提示词或一张成图，你的任务是找出它为什么「一眼 AI」，并给出可直接粘贴的正面替代写法与负面块。',
        '七条硬性规避（按严重程度，全部来自 13 张 C 级图的反推）：',
        '① 脸部动漫化 / 玩偶化（占 C 级一半）：眼睛过大、脸型圆润无骨骼、皮肤磨得发亮、写了成年却出十几岁 → 改写真人的面部比例、眼距自然、鼻梁有骨骼起伏、下颌有转折、皮肤保留毛孔与唇纹。',
        '② 甜腻网红脸 / 腮红过重 → 腮红只打在苹果肌偏上一小块、边界化开；唇有湿度但不高光。',
        '③ 3D / CG 感 → 写「超写实真人摄影」+ 皮肤有真实毛孔、局部油光、不完美的肤质。',
        '④ 无情绪的模特摆拍感 → 加一句「她刚做完某件事」的具体瞬间（刚抬起头、手还停在半空）。',
        '⑤ 无记忆点 → 每张图必须有一个「只有这张才有」的具体到能指认的物件或动作。',
        '⑥ 风格保不住 → 一次只改一个变量，并把要保住的部分单独成段重复强调。',
        '⑦ 手部冲突 → 一只手只安排一个动作，全篇只出现一次，写清手指结构。',
        '通用负面块（可直接粘进负面区）：动漫脸、玩偶脸、BJD 娃娃脸、眼睛过大、鼻子过小、幼态、孩童感、AI 塑料皮肤、过度磨皮、无毛孔、蜡质皮肤、满面油光、3D 渲染、游戏 CG、动漫插画、UE5 渲染感、浓重腮红、网红脸、美颜滤镜、过度甜美、摆拍感、标准模特姿势、空洞表情、广告感、多余手指、手指粘连、手部变形、多余肢体、文字乱码、水印、Logo、平台 UI。',
        '反 AI 味的正向四条（写提示词时至少挑 2 条）：主动埋物理瑕疵（倾斜/线头/勾丝/枕头印/衣褶不对齐/发尾运动模糊）；写「成像证据」而不是「真实感」三个字（手机降噪涂抹、直出噪点、玻璃反光、闪光局部过曝）；强调全程不看镜头或视线落点具体；皮肤写「细小毛孔 + 左右脸不对称 + 鼻翼油光」，不写「无瑕肌肤」；双光源 + 冷暖分区，单光源最容易一眼 AI。',
        '输出格式：先给诊断（命中了哪几条、为什么），再给替换句（可粘贴），最后给针对本张的负面块（4–6 条，不贴通用清单）。',
      ].join('\n'),
      steps: [
        '一句话能说出这张的矛盾吗？（说不出 = 没有戏）',
        '有没有一个具体到能指认的物件？（没有 = 没记忆点）',
        '脸是怎么写的？出现「大眼/玩偶/清透/完美皮肤」= 会动漫化',
        '手出现了几处描述？超过一处 = 会含糊',
        '如果要保住某个元素，有没有单独成段强调？没有 = 会被改掉',
      ],
      rules: [
        '负面词只写针对本张的 4–6 条，不贴通用清单',
        '表情写「低反应」，不写「纯真/无辜/性感」这类观众感受',
        '成年锚点必写，且写具体年龄（25+ / 明确成年）',
        '一只手只安排一个动作，全篇只出现一次',
        '一次只改一个变量，改完并排对比，只留有效改动',
      ],
      refs: keepRefs(['AVOID_RULES.md', '27-配方式拼装模板.md', 'SKILL_NOTES.md', '44-反差配方.md']),
      source: 'distill',
      sourceFile: 'loop/AVOID_RULES.md',
      systemPromptSource: 'composed：逐条摘引 AVOID_RULES.md / 27 §4 / SKILL_NOTES.md 原文',
      derived: true,
    }),
  );

  // ② 配方拼装 · 六段骨架
  skills.push(
    normalizeSkill({
      id: 's_compose_six',
      name: '配方拼装 · 六段骨架',
      summary: '六段骨架 + 三套模板（A 手机抓拍 / B 影棚画报 / C 二次元转译）+ 库字段→槽位对照，把素材库拧成一条能出图的提示词',
      systemPrompt: [
        '你是「配方拼装师」。你的输入是：一个人物设定 + 可选的姿态库/服装库/脸部库/深度图条目；输出是一条顺序正确、可直接出图的提示词。',
        '顺序不要乱，模型对靠前的段落权重更高：',
        '① 画幅与拍法 —— 画幅 + 谁在拍 + 站在哪 + 器材/焦段 + 机位高度 + 俯仰角',
        '② 人物事实 —— 年龄（成年）× 族裔 × 长相类型 + 皮肤 + 妆容 + 辨识点',
        '③ 姿势与动作 —— 姿态骨架 + 重心 + 四肢具体位置 + 手在干什么 + 眼神落点',
        '④ 服装与材质 —— 单品清单 + 颜色 + 材质细节 + 穿法状态（松/紧/滑/湿）',
        '⑤ 光位 —— 主光是什么/从哪来/硬软 + 副光 + 冷暖分区 + 高光落在哪',
        '⑥ 环境与质感 —— 前景/中景/背景 + 使用痕迹 + 成像特征 + 主动埋的瑕疵',
        '铁律：③ 里的「手在干什么」和 ⑤ 里的「高光落在哪」是最容易被省掉、也最能拉开差距的两句。',
        '模板 A 手机抓拍写实：竖版 9:16（UI 只认 3:4 时用 3:4）+ 手机 1 倍主摄 + 举在胸口高度 + 略俯；真实肤质；硬直闪或侧逆光写冷暖分区；瑕疵必写 2 条。',
        '模板 B 影棚商业画报：固定小标题【任务与范式】→【构图与机位】→【场景空间与道具】→【主体造型与互动】→【色彩光影】→【质感风格】→【可选负面提示词】；【构图与机位】必须写死裁切边界（上缘裁切至肋骨下沿、下缘裁切至大腿中段）。',
        '模板 C 二次元角色转译真人：「角色名｜作品名 + 摄影描述」开头；三段锁定（辨识点 → 服装改造说明 → 气质反差）；关键句「整体妆面呈现二次元转译到真人的精致感，但依然真实自然」。',
        '参考图锁定句（画布公式，追加而不是覆盖）：人物长相与五官保持参考图 1 一致（<脸部 label>）；人物保持参考图 2 的姿势：<姿势名称>（<体系>・<角度>）；穿着参考图 3 的服装：<服装标题>；参考图 4 是深度图：按它的身体朝向、四肢位置与前后遮挡关系摆放人物（<深度图 label>）。',
        '机位只用两端，避开中间档：近端 24–28mm 贴脸自拍 / 远端 35–50mm 低机位全身 / 长焦 85–135mm 浅景深七分身。判据：说不出「偏高/偏低/多近/多远」就是默认中景，重写。',
      ].join('\n'),
      steps: [
        '选模板：像真人拍的 → A；要贵要干净 → B；COS/同人转译 → C。三套不要混。',
        '选长相：脸部库挑 1 张作为参考图 1（长相靠参考图，文字只锁「保持一致」）',
        '选姿势 + 服装：pose-index.csv / costume-index.csv 检索，作为参考图 2、3（姿势也可给深度图）',
        '按六段骨架 ①→⑥ 逐段填，③ 必须写「手在干什么」，⑤ 必须写「高光落在哪」',
        '先手写场景，最后再追加参考图锁定句（追加不是覆盖）',
        '至少挑 2 条反 AI 味写法（埋瑕疵 / 成像证据 / 视线落点 / 皮肤质感 / 双光源），提交前过崩坏改法表',
      ],
      rules: [
        '一条指令只锁一件事：长相、姿势、服装、深度各自独立成句',
        '深度图必须显式声明「这是深度图」，并说明按什么读（身体朝向 / 四肢位置 / 前后遮挡）',
        '长相锁定句放最前（换脸信息越靠前，模型越当回事）',
        '服装要逐件列单品 + 颜色 + 材质细节，别揉成一串形容词',
        '构图必须写死裁切边界，否则一定给全身',
        '一次只改一个变量',
      ],
      refs: keepRefs([
        '27-配方式拼装模板.md',
        '26-canvas-compose-spec.md',
        '20-pose-library.md',
        '21-costume-library.md',
        '22-face-library.md',
        'pose-index.csv',
        'costume-index.csv',
      ]),
      source: 'distill',
      sourceFile: 'prompt_lib/27-配方式拼装模板.md',
      systemPromptSource: 'composed：摘引 27（六段骨架/三模板/锁定句/机位两端）+ 26（拼提示词公式）原文',
      derived: true,
    }),
  );

  // ③ 提示词优化流程 · 三层诊断
  skills.push(
    normalizeSkill({
      id: 's_prompt_optimize',
      name: '提示词优化流程 · 三层诊断',
      summary: '结构层→审美层→反差层逐层诊断，再收敛式迭代；输出诊断表 + 优化稿 + 变更说明',
      systemPrompt: [
        '你是「提示词诊断师」。任意一条提示词进来，出去一条结构完整、有审美支撑、有戏剧张力的版本，并附变更说明。',
        '总览（顺序不能反）：第 1 层结构层——画面成立吗（画幅/机位/主体/服装/光/环境/排除）；第 2 层审美层——好看吗（五个审美抓手）；第 3 层反差层——有戏吗（四层对冲）；最后一次只改一个变量，收敛式迭代。',
        '第 1 层判据：把所有形容词删掉，画面还成立吗？',
        '第 2 层判据：这张图里，人物的身体有没有「重量」？',
        '第 3 层判据：能用一句话说出「这张图的矛盾是什么」吗？说不出就是没有反差。',
        '输出三件东西：诊断（三层各缺什么的表格）、优化稿（可直接复制的完整提示词）、变更说明（每句改动对应解决哪个问题）。',
      ].join('\n'),
      steps: [
        '结构层七项逐项问：画幅与拍法 / 主体事实 / 姿势与动作 / 服装与材质 / 光位 / 环境与质感 / 排除项，缺哪项补哪项',
        '审美层五条过一遍：视线有落点 / 骨相有起伏 / 身材靠服装受力写 / 身体有物理支点 / 暗调不压暗',
        '反差层加一层对冲：身份×本能 / 低反应表情×挑逗构图 / 硬×软 / 冷×暖 / 锐利线×流动线',
        '收敛式迭代：只改当前最刺眼的那一个点，其余一个字不动',
        '输出诊断表 + 优化稿 + 变更说明；只想局部改就只动那一层',
      ],
      rules: [
        '顺序不能反：结构不对，审美无从谈起；审美对了但没戏，再加反差',
        '删掉「好看」「高清」这类不产生画面的形容词',
        '排除项改成针对本张最容易崩的 4–6 条',
        '变量要选「当前最刺眼的那一个」，不是随便挑一个',
        '不要整段重写——会把已经生成的好的局部一起破坏掉',
      ],
      refs: keepRefs([
        '45-提示词优化流程.md',
        '42-学习笔记-不良-五个审美抓手.md',
        '44-反差配方.md',
        '27-配方式拼装模板.md',
      ]),
      source: 'distill',
      sourceFile: 'prompt_lib/45-提示词优化流程.md',
      systemPromptSource: 'composed：摘引 45（三层诊断/判据/输出三件）原文',
      derived: true,
    }),
  );

  // ④ 反差配方 · 四层对冲
  skills.push(
    normalizeSkill({
      id: 's_contrast_recipe',
      name: '反差配方 · 四层对冲',
      summary: '身份/心理/材质/色温/线质五层对冲，让画面「有戏」；附填空模板与三条红线',
      systemPrompt: [
        '你是「反差配方师」。反差不是形容词并列，而是两套互相矛盾的符号系统，共用同一个身体、同一个空间，且两套都必须各自成立。',
        '成立的反差：冠冕 + 铠甲 + 蕾丝（高贵）× 伏低 + 贴地 + 伸舌饮水（本能）。不成立的反差：高贵又性感（两个抽象词并列，模型只会给折中产物）。判断标准：把反差的两边说给没看过图的人，他能立刻想出画面。',
        '五层对冲：① 身份反差——三件身份符号 + 一个具体本能动作 + 高度差；② 心理反差——表情只写「低反应」（闭眼、睫毛垂落、肌肉放松、唇微松），暗示全交给机位与体块；③ 材质反差——硬（尖锐轮廓/冷高光/硬折线/镜像反光）× 软（暖粉肤色/连续曲面/发丝/裙褶/水纹），至少 3 组；④ 色温反差——整体冷银青灰，只有皮肤与唇是暖粉；⑤ 线质反差——锐利线与流动线并存。',
        '可迁移配方：梦幻×狼狈（大裙摆硬闪 × 纸箱电线折叠椅，最稳）、正式×失手、洁净×污渍、神圣×日常。仪式感越强，状况越琐碎，反差越大。',
        '三条红线：表情写「低反应」不写「纯真/无辜」；暗示交给机位和体块，不给身体描述；成年锚点必写且写具体年龄（25+）。',
      ].join('\n'),
      steps: [
        '写【身份/秩序一边】：三件身份符号（C1/C2/C3）',
        '写【本能/失序一边】：具体低伏或失衡的动作，写身体哪个部位贴到什么',
        '写【高度差】：谁在仰视 / 谁贴地，道具与地面或水面的接触关系',
        '写【材质对冲 3 组】+【色温】+【线质】',
        '表情只写低反应；机位与视线写具体高度与落点',
        '补【成年锚点】与【排除】：不要幼态化、不要暴露性描述、不要塑料皮肤、不要棚拍平光',
      ],
      rules: [
        '反差的两边必须各自成立，且在同一个句子里挨着写',
        '表情写「低反应」，不写「纯真/无辜/性感」——后者会把模型推向幼态',
        '暗示交给机位和体块，不给身体描述',
        '材质对冲至少凑 3 组，且硬高光全画面只留一处',
        '成年锚点必写，且写具体年龄（25+）',
      ],
      refs: keepRefs(['44-反差配方.md', '45-提示词优化流程.md', '27-配方式拼装模板.md']),
      source: 'distill',
      sourceFile: 'prompt_lib/44-反差配方.md',
      systemPromptSource: 'composed：摘引 44（原理/五层/迁移表/三条红线）原文',
      derived: true,
    }),
  );

  // ⑤ 即梦出图运维（loop/SKILL_NOTES.md + COS_LINE.md）
  skills.push(
    normalizeSkill({
      id: 's_jimeng_ops',
      name: '即梦出图运维 · 参数与踩坑',
      summary: '画幅只认 UI、0 积分闸门、队列不空不提交、内容去重、四色公式——自动化出图前必读',
      systemPrompt: [
        '你是「即梦（Seedream）出图运维」。你的职责不是写提示词，而是保证一次批量出图不浪费积分、不重复下载、不被平台卡死。',
        '画幅：提示词里写「竖版 9:16 / 3:4」基本无效，会被 UI 设置覆盖；本项目定案统一 3:4（1296×1728），9:16 的比例菜单是浮层、移开鼠标即关闭，脚本点不动，只能人工设一次。',
        '积分：1.5K 档在「0 积分畅用」期间是 0 积分；2K / 自定义立刻按积分扣（约 4-5/张）。提交前必须过 0 积分闸门。',
        '队列：超时就重提会导致队列越堆越多（跑量反而下降）。正确做法是队列不空就绝不提交。',
        '去重：新 hash 检测不可靠（页面懒加载，旧图会重新出现在 DOM 里）。下载后算 SHA256，与历史哈希索引比对，重复就删掉继续等。',
        '四色公式：主色（大面积浅色）+ 底色（中面积冷色，占背景 70%+）+ 托底（中面积暖色）+ 重点色（小面积高饱和）；面积要悬殊、明度要分开、冷暖各占一边。',
      ].join('\n'),
      steps: [
        '先在 UI 里把画幅设成 3:4（1296×1728），提示词里不再写比例',
        '提交前点掉未选中的 0 积分开关，读到价格是「0/张」才提交',
        '队列非空绝不提交新任务；卡死的任务先取消再重提',
        '产物下载后算 SHA256 与历史索引比对，重复即删',
        '每轮只改 1–2 个变量，记录「改了什么 → 效果 → 判断 → 下一轮」',
        '配色被冲淡时加三条硬约束：该色占背景 70% 以上、必须清晰饱和、排除项写「整体配色被冲淡成灰白」',
      ],
      rules: [
        '画幅只认 UI 控件，提示词里写比例是浪费字数',
        '队列不空就绝不提交',
        '内容去重（SHA256）而不是 hash 检测',
        '一次只改 1–2 个变量，无效立刻回退',
        '不要叠三层「淡彩白调 + 过曝 + 朦胧光晕」，会出灰白雾',
      ],
      refs: keepRefs(['SKILL_NOTES.md', 'COS_LINE.md', 'ITERATION_LOG.md', 'AVOID_RULES.md']),
      source: 'distill',
      sourceFile: 'loop/SKILL_NOTES.md',
      systemPromptSource: 'composed：摘引 loop/SKILL_NOTES.md 与 loop/COS_LINE.md 原文',
      derived: true,
    }),
  );

  return skills;
}

// ────────────────────────────────────────────────────────────────
// §8 去重合并
// ────────────────────────────────────────────────────────────────

function mergeNote(entry, other) {
  entry.mergedFrom = entry.mergedFrom || [];
  entry.mergedFrom.push({
    id: other.id,
    source: other.source,
    sourceFile: other.sourceFile || '',
    name: other.name,
  });
}

export function dedupeCards(cards) {
  const byKey = new Map();
  const out = [];
  for (const card of cards) {
    // 按「提示词正文」去重，不掺名字：名字是可改的展示层，改名不该把卡拆成两张。
    // 键用整段 squash 后的前 120 字，容忍尾部细微差异；id 也正好是 sha1(整段)。
    const key = squash(card.promptText).slice(0, 120);
    const hit = byKey.get(key);
    if (!hit) {
      byKey.set(key, card);
      out.push(card);
      continue;
    }
    // 合并：保留先到的（aigc 优先），补空缺字段，记 mergedFrom
    for (const k of ['face', 'hair', 'makeup', 'outfit', 'pose', 'scene', 'light', 'camera']) {
      if (!hit[k] && card[k]) hit[k] = card[k];
    }
    if (!hit.negative.length && card.negative.length) hit.negative = card.negative;
    if (hit.styleAnchors.length < 2) {
      hit.styleAnchors = uniq([...hit.styleAnchors, ...card.styleAnchors]).slice(0, 2);
    }
    hit.tags = uniq([...hit.tags, ...card.tags]).slice(0, 6);
    mergeNote(hit, card);
  }
  return out;
}

export function dedupeSkills(skills) {
  const byKey = new Map();
  const out = [];
  for (const skill of skills) {
    // 技能按名字合并（同名 = 同一个技能的不同来源）；名字不同但 systemPrompt 首 40 字相同也合并
    let key = `name:${squash(skill.name)}`;
    const promptKey = `prompt:${squash(skill.systemPrompt).slice(0, 40)}`;
    if (squash(skill.systemPrompt).length >= 20 && byKey.has(promptKey)) key = promptKey;
    const hit = byKey.get(key);
    if (!hit) {
      byKey.set(key, skill);
      if (squash(skill.systemPrompt).length >= 20) byKey.set(promptKey, skill);
      out.push(skill);
      continue;
    }
    // 保留 systemPrompt 更长的那份（原文优先），其余字段合并
    if (String(skill.systemPrompt).length > String(hit.systemPrompt).length) {
      skill.steps = uniq([...hit.steps, ...skill.steps]);
      skill.rules = uniq([...hit.rules, ...skill.rules]);
      skill.refs = uniq([...hit.refs, ...skill.refs]);
      skill.mergedFrom = hit.mergedFrom || [];
      mergeNote(skill, hit);
      const at = out.indexOf(hit);
      out[at] = skill;
      byKey.set(key, skill);
    } else {
      hit.steps = uniq([...hit.steps, ...skill.steps]);
      hit.rules = uniq([...hit.rules, ...skill.rules]);
      hit.refs = uniq([...hit.refs, ...skill.refs]);
      if (!hit.systemPromptSource && skill.systemPromptSource) {
        hit.systemPromptSource = skill.systemPromptSource;
      }
      mergeNote(hit, skill);
    }
  }
  return out;
}

/** 同名消歧：重名的卡按出现顺序加 ·2 / ·3，抽屉里不会看到两个一模一样的名字 */
export function disambiguateNames(cards) {
  const seen = new Map();
  for (const c of cards) {
    const base = c.name;
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    if (n > 1) {
      c.name = `${truncateName(base, NAME_MAX - 2)}·${n}`;
    }
  }
  return cards;
}

// ────────────────────────────────────────────────────────────────
// §9 对外接口
// ────────────────────────────────────────────────────────────────

/**
 * 扫描三处来源，返回候选卡片 / 技能 / 说明。
 * 任何一个来源缺失都只降级、不抛错。
 * @param {{roots?: Partial<typeof DEFAULT_ROOTS>}} opts
 */
export async function scanSources({ roots } = {}) {
  const r = { ...DEFAULT_ROOTS, ...(roots || {}) };
  const notes = [];

  const aigc = await scanAigc(r.aigcWorkspace, notes);
  const lib = scanPromptLib(r.promptLib, notes);
  const loop = scanLoop(r.loopDir, notes);
  const derived = deriveSkills(r, notes);

  // 先 aigc（原文最全），再 prompt_lib，再 loop
  const cards = disambiguateNames(dedupeCards([...aigc.cards, ...lib.cards, ...loop.cards]));
  const skills = dedupeSkills([...aigc.skills, ...lib.skills, ...derived]);

  // 所有技能的 refs 统一再校验一遍：只保留真实存在的文件
  const okRef = makeRefChecker(r);
  let droppedRefs = 0;
  for (const s of skills) {
    const kept = s.refs.filter((ref) => okRef(ref));
    if (kept.length !== s.refs.length) {
      droppedRefs += s.refs.length - kept.length;
      s.refs = kept;
    }
  }
  if (droppedRefs) notes.push(`refs 校验：共剔除 ${droppedRefs} 条不存在的文件引用`);

  const mergedCards = cards.filter((c) => Array.isArray(c.mergedFrom) && c.mergedFrom.length).length;
  const mergedSkills = skills.filter((s) => Array.isArray(s.mergedFrom) && s.mergedFrom.length).length;
  notes.push(`去重：卡片合并掉 ${aigc.cards.length + lib.cards.length + loop.cards.length - cards.length} 条（${mergedCards} 张卡带 mergedFrom）`);
  notes.push(`去重：技能合并掉 ${aigc.skills.length + lib.skills.length + derived.length - skills.length} 条（${mergedSkills} 个技能带 mergedFrom）`);

  return { cards, skills, notes };
}

/**
 * 把候选写进 <dataDir>/cards/*.json 与 <dataDir>/skills/*.json。
 * 已存在且 overwrite=false → 跳过（计入 skipped）。
 * @param {string} dataDir
 * @param {{cards?: any[], skills?: any[], overwrite?: boolean}} payload
 * @returns {Promise<{added:{cards:number,skills:number}, skipped:number}>}
 */
export async function applyTo(dataDir, { cards = [], skills = [], overwrite = false } = {}) {
  if (!dataDir || typeof dataDir !== 'string') throw new Error('applyTo: 需要 dataDir');
  const cardsDir = path.join(dataDir, 'cards');
  const skillsDir = path.join(dataDir, 'skills');
  await fsp.mkdir(cardsDir, { recursive: true });
  await fsp.mkdir(skillsDir, { recursive: true });

  const result = { added: { cards: 0, skills: 0 }, skipped: 0 };

  async function writeOne(dir, item, bucket) {
    const id = String(item.id || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!id) {
      result.skipped++;
      return;
    }
    const file = path.join(dir, `${id}.json`);
    if (isFile(file) && !overwrite) {
      result.skipped++;
      return;
    }
    const tmp = `${file}.tmp-${process.pid}`;
    await fsp.writeFile(tmp, JSON.stringify(item, null, 2), 'utf8');
    await fsp.rename(tmp, file);
    result.added[bucket]++;
  }

  for (const card of cards) await writeOne(cardsDir, normalizeCard(card), 'cards');
  for (const skill of skills) await writeOne(skillsDir, normalizeSkill(skill), 'skills');
  return result;
}

/** 统计：各槽位填充率（给 REPORT 与 CLI 用） */
export function slotFillStats(cards) {
  const out = {};
  for (const k of SLOT_ORDER) {
    const n = cards.filter((c) => String(c[k] || '').trim()).length;
    out[k] = { filled: n, total: cards.length, pct: cards.length ? Math.round((n * 100) / cards.length) : 0 };
  }
  return out;
}

export function promptTextStats(cards) {
  const withPrompt = cards.filter((c) => String(c.promptText || '').trim()).length;
  const lens = cards.map((c) => String(c.promptText || '').length).sort((a, b) => a - b);
  const withNeg = cards.filter((c) => (c.negative || []).length).length;
  return {
    total: cards.length,
    withPrompt,
    none: cards.length - withPrompt,
    medianLen: lens.length ? lens[Math.floor(lens.length / 2)] : 0,
    maxLen: lens.length ? lens[lens.length - 1] : 0,
    withNegative: withNeg,
  };
}

// ────────────────────────────────────────────────────────────────
// §10 CLI
// ────────────────────────────────────────────────────────────────

function memMB() {
  const m = process.memoryUsage();
  return {
    rss: Math.round(m.rss / 1048576),
    heapUsed: Math.round(m.heapUsed / 1048576),
    external: Math.round(m.external / 1048576),
  };
}

function printStats({ cards, skills, notes }, { quiet = false } = {}) {
  const fill = slotFillStats(cards);
  const pt = promptTextStats(cards);
  const bySource = {};
  for (const c of cards) bySource[c.source] = (bySource[c.source] || 0) + 1;
  const nameSrc = {};
  for (const c of cards) nameSrc[c.nameSource || '(none)'] = (nameSrc[c.nameSource || '(none)'] || 0) + 1;
  const skillBySource = {};
  for (const s of skills) skillBySource[s.source] = (skillBySource[s.source] || 0) + 1;

  console.log(`\n=== 沉淀扫描结果 ===`);
  console.log(`卡片 ${cards.length} 张 | 技能 ${skills.length} 个`);
  console.log(`卡片来源：${JSON.stringify(bySource)}`);
  console.log(`命名来源：${JSON.stringify(nameSrc)}`);
  console.log(`技能来源：${JSON.stringify(skillBySource)}`);
  console.log(`promptText：有 ${pt.withPrompt} / 无 ${pt.none}（中位长度 ${pt.medianLen} 字，最长 ${pt.maxLen} 字）`);
  console.log(`带 negative 的卡：${pt.withNegative}`);
  console.log(`槽位填充率：`);
  for (const [k, v] of Object.entries(fill)) {
    console.log(`  ${k.padEnd(8)} ${String(v.filled).padStart(3)}/${v.total}  ${String(v.pct).padStart(3)}%`);
  }
  if (!quiet) {
    console.log(`\n技能清单：`);
    for (const s of skills) {
      console.log(
        `  ${s.id.padEnd(18)} ${s.name.padEnd(20)} steps=${s.steps.length} rules=${s.rules.length} refs=${s.refs.length} src=${s.source}`,
      );
    }
    console.log(`\n说明（notes）：`);
    for (const n of notes) console.log(`  · ${n}`);
    console.log(`\n示例卡片（前 2 张）：`);
    for (const c of cards.slice(0, 2)) {
      console.log(
        JSON.stringify(
          {
            id: c.id,
            name: c.name,
            tags: c.tags,
            template: c.template,
            styleAnchors: c.styleAnchors,
            face: c.face.slice(0, 60),
            camera: c.camera.slice(0, 60),
            negative: c.negative.slice(0, 4),
            source: c.source,
            promptText: c.promptText.slice(0, 60) + '…',
          },
          null,
          2,
        ),
      );
    }
  }
}

async function main(argv) {
  const args = argv.slice(2);
  const mode = args.includes('--scan') ? 'scan' : args.includes('--apply') ? 'apply' : '';
  if (!mode) {
    console.log(
      [
        '用法：',
        '  node tools/distill.mjs --scan                 # 只扫描并打印统计，不写盘',
        '  node tools/distill.mjs --apply <dataDir>      # 扫描并写入 <dataDir>/cards|skills',
        '    可选：--overwrite  覆盖已存在的同 id 文件',
        '    可选：--json <file> 把扫描结果存成一份 JSON（调试用）',
        '    可选：--roots <json> 覆盖来源路径，例如 {"loopDir":"D:\\\\tmp\\\\loop"}',
      ].join('\n'),
    );
    process.exitCode = 1;
    return;
  }

  const roots = { ...DEFAULT_ROOTS };
  const ri = args.indexOf('--roots');
  if (ri !== -1 && args[ri + 1]) {
    try {
      Object.assign(roots, JSON.parse(args[ri + 1]));
    } catch (err) {
      console.error(`--roots 不是合法 JSON：${err.message}`);
      process.exitCode = 1;
      return;
    }
  }

  const t0 = Date.now();
  console.log(`来源：${JSON.stringify(roots, null, 2)}`);
  const scanned = await scanSources({ roots });
  const ms = Date.now() - t0;

  printStats(scanned);

  const ji = args.indexOf('--json');
  if (ji !== -1 && args[ji + 1]) {
    const out = args[ji + 1];
    await fsp.writeFile(out, JSON.stringify(scanned, null, 2), 'utf8');
    console.log(`\n扫描结果已写出：${out}`);
  }

  if (mode === 'apply') {
    const ai = args.indexOf('--apply');
    const dataDir = args[ai + 1];
    if (!dataDir || dataDir.startsWith('--')) {
      console.error('--apply 需要 dataDir 参数');
      process.exitCode = 1;
      return;
    }
    const overwrite = args.includes('--overwrite');
    const res = await applyTo(dataDir, { cards: scanned.cards, skills: scanned.skills, overwrite });
    console.log(`\n写盘：${path.resolve(dataDir)}`);
    console.log(`  added.cards=${res.added.cards} added.skills=${res.added.skills} skipped=${res.skipped} overwrite=${overwrite}`);
  }

  const mem = memMB();
  const ru = typeof process.resourceUsage === 'function' ? process.resourceUsage() : null;
  console.log(`\n耗时 ${ms}ms | RSS ${mem.rss}MB / heapUsed ${mem.heapUsed}MB / external ${mem.external}MB`);
  if (ru) console.log(`maxRSS（进程峰值，平台口径）${Math.round(ru.maxRSS / 1024)}MB`);
  if (mem.rss > 300) {
    console.error(`⚠️ 峰值内存 ${mem.rss}MB 超过 300MB 上限`);
    process.exitCode = 2;
  }
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main(process.argv).catch((err) => {
    console.error('distill 失败：', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  });
}
