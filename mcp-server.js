#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const readline = require('node:readline');

const DEFAULT_OUTPUT_DIR = process.env.TWB_DEFAULT_OUTPUT_DIR || 'd:\\agy相关资料\\worldbooks';

const HONORIFIC_SUFFIXES = [
  '先生', '小姐', '夫人', '女士', '大人', '殿下', '陛下', '少爷', '公子', '姑娘',
  '师兄', '师姐', '师弟', '师妹', '师父', '师傅', '师尊', '长老', '掌门', '宗主',
  '队长', '副队', '组长', '主任', '经理', '老板', '总裁', '书记', '校长', '老师',
  '医生', '大夫', '博士', '教授', '警官', '法官', '将军', '大人', '老爷', '太爷',
];

const HONORIFIC_PREFIXES = ['老', '小', '阿', '大'];

const CATEGORY_ORDER = {
  '文风': 10,
  '设定': 100,
  '势力': 200,
  '地点': 300,
  '人物': 400,
  '物品': 500,
  '事件': 600,
  'NPC生成器': 900,
};

function sanitizeSlug(name) {
  return String(name || 'worldbook')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'worldbook';
}

function toHalfWidth(str) {
  return String(str || '').replace(/[\uff01-\uff5e]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  ).replace(/\u3000/g, ' ');
}

function normalizeName(name) {
  return toHalfWidth(name)
    .toLowerCase()
    .replace(/[\s·•・"'“”‘’「」『』（）()【】\[\]]+/g, '')
    .trim();
}

function normalizeStem(name) {
  let s = normalizeName(name);
  for (const suf of HONORIFIC_SUFFIXES) {
    if (s.length > suf.length + 1 && s.endsWith(suf)) {
      s = s.slice(0, -suf.length);
      break;
    }
  }
  for (const pre of HONORIFIC_PREFIXES) {
    if (s.length >= 2 && s.startsWith(pre)) {
      s = s.slice(pre.length);
      break;
    }
  }
  return s;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function decodeXmlEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function extractZipEntry(buffer, targetName) {
  // Locate End of Central Directory (EOCD)
  const minOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('无效的 DOCX 文件：未找到 ZIP 目录尾记录');
  }
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const cdEntries = buffer.readUInt16LE(eocdOffset + 10);

  let pos = cdOffset;
  for (let i = 0; i < cdEntries; i++) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);
    const entryName = buffer.toString('utf8', pos + 46, pos + 46 + nameLen);

    if (entryName === targetName) {
      if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        throw new Error('无效的 DOCX 文件：本地文件头损坏');
      }
      const lNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const compressedData = buffer.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return compressedData;
      if (method === 8) return zlib.inflateRawSync(compressedData);
      throw new Error(`不支持的 DOCX 压缩方式: ${method}`);
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

function readDocxText(filePath) {
  const buf = fs.readFileSync(filePath);
  const xmlBuf = extractZipEntry(buf, 'word/document.xml');
  if (!xmlBuf) {
    throw new Error('DOCX 中未找到 word/document.xml');
  }
  const xml = xmlBuf.toString('utf8');
  const paragraphs = [];
  const pRegex = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  let pm;
  while ((pm = pRegex.exec(xml)) !== null) {
    const pContent = pm[1];
    const tokenRegex = /<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br(?:\s+[^>]*)?\/>/g;
    let line = '';
    let tm;
    while ((tm = tokenRegex.exec(pContent)) !== null) {
      if (tm[1] !== undefined) {
        line += decodeXmlEntities(tm[1]);
      } else if (tm[0].startsWith('<w:tab')) {
        line += '\t';
      } else {
        line += '\n';
      }
    }
    if (line.trim().length > 0) {
      paragraphs.push(line.replace(/\r/g, '').trimEnd());
    } else {
      paragraphs.push('');
    }
  }
  return {
    text: paragraphs.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    encoding: 'docx(utf-8)',
  };
}

function readTxtWithAutoEncoding(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf-8-bom' };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le' };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be' };
  }
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text: utf8, encoding: 'utf-8' };
  } catch {
    try {
      const gb = new TextDecoder('gb18030', { fatal: false }).decode(buf);
      return { text: gb, encoding: 'gb18030' };
    } catch {
      return { text: buf.toString('utf8'), encoding: 'utf-8-lossy' };
    }
  }
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
}

const CHAPTER_REGEX = /^(?:\s{0,4})(?:第[0-9一二三四五六七八九十百千万零两〇]+[章节回卷集部篇幕].{0,40}|Chapter\s+\d+[^\n]{0,40}|CHAPTER\s+\d+[^\n]{0,40}|序章.{0,30}|楔子.{0,30}|尾声.{0,30}|番外.{0,30}|引子.{0,30})$/gm;

function chooseProcessingStrategy(totalChars) {
  if (totalChars < 20000) {
    return {
      tier: 'direct',
      max_chunk_chars: 20000,
      use_subagents: false,
      recommended_model: 'inherit',
      batch_size: 1,
      reason: '短篇（< 2 万字），可直接 1～2 轮完成，最省 Token。',
    };
  }
  if (totalChars <= 100000) {
    return {
      tier: 'medium',
      max_chunk_chars: 12000,
      use_subagents: false,
      recommended_model: 'inherit',
      batch_size: 3,
      reason: '中篇（2～10 万字），自动放大单片至 12000 字以减少工具调用轮数。',
    };
  }
  if (totalChars <= 350000) {
    return {
      tier: 'long',
      max_chunk_chars: 16000,
      use_subagents: true,
      recommended_model: 'flash',
      batch_size: 4,
      reason: '长篇（10～35 万字），自动放大单片至 16000 字并建议派发 flash 子智能体分批抽取，释放上下文。',
    };
  }
  return {
    tier: 'epic',
    max_chunk_chars: 20000,
    use_subagents: true,
    recommended_model: 'flash',
    batch_size: 5,
    reason: '超长篇（> 35 万字），自动放大单片至 20000 字并强烈建议派发 flash 子智能体分批抽取。',
  };
}

function splitIntoChunks(text, maxChunkChars = 12000, overlapChars = 250) {
  const matches = [];
  let m;
  CHAPTER_REGEX.lastIndex = 0;
  while ((m = CHAPTER_REGEX.exec(text)) !== null) {
    const title = m[0].trim();
    if (title.length <= 60) {
      matches.push({ index: m.index, title });
    }
  }

  const sections = [];
  if (matches.length >= 2) {
    if (matches[0].index > 80) {
      sections.push({
        title: '开篇',
        text: text.slice(0, matches[0].index).trim(),
      });
    }
    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index;
      const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
      const body = text.slice(start, end).trim();
      if (body.length > 0) {
        sections.push({ title: matches[i].title, text: body });
      }
    }
  } else {
    sections.push({ title: '正文', text });
  }

  // Group short chapters or split long chapters
  const chunks = [];
  let bufferTitle = '';
  let bufferText = '';

  const flushBuffer = () => {
    if (bufferText.trim().length > 0) {
      chunks.push({
        index: chunks.length + 1,
        title: bufferTitle || `片段 ${chunks.length + 1}`,
        text: bufferText.trim(),
        char_count: bufferText.trim().length,
      });
    }
    bufferTitle = '';
    bufferText = '';
  };

  for (const sec of sections) {
    if (sec.text.length > maxChunkChars) {
      flushBuffer();
      let start = 0;
      let part = 1;
      while (start < sec.text.length) {
        let end = Math.min(start + maxChunkChars, sec.text.length);
        if (end < sec.text.length) {
          const nl = sec.text.lastIndexOf('\n', end);
          if (nl > start + Math.floor(maxChunkChars * 0.6)) {
            end = nl;
          }
        }
        const slice = sec.text.slice(start, end).trim();
        chunks.push({
          index: chunks.length + 1,
          title: `${sec.title} (${part})`,
          text: slice,
          char_count: slice.length,
        });
        part++;
        if (end >= sec.text.length) break;
        start = Math.max(end - overlapChars, start + 1);
      }
    } else if (bufferText.length > 0 && bufferText.length + sec.text.length + 2 > maxChunkChars) {
      flushBuffer();
      bufferTitle = sec.title;
      bufferText = sec.text;
    } else {
      if (!bufferTitle) bufferTitle = sec.title;
      else if (bufferTitle !== sec.title && !bufferTitle.includes('~')) {
        bufferTitle = `${bufferTitle} ~ ${sec.title}`;
      } else if (bufferTitle.includes('~')) {
        bufferTitle = `${bufferTitle.split(' ~ ')[0]} ~ ${sec.title}`;
      }
      bufferText = bufferText ? `${bufferText}\n\n${sec.text}` : sec.text;
    }
  }
  flushBuffer();
  return chunks;
}

function loadProject(projectDir) {
  const manifestPath = path.join(projectDir, 'manifest.json');
  const registryPath = path.join(projectDir, 'registry.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`项目目录无效，缺少 manifest.json: ${projectDir}`);
  }
  const manifest = readJson(manifestPath);
  const registry = fs.existsSync(registryPath)
    ? readJson(registryPath)
    : { next_id: 1, entities: [], style_entry: null, merge_log: [] };
  return { manifest, registry, manifestPath, registryPath };
}

function saveRegistry(registryPath, registry) {
  writeJson(registryPath, registry);
}

function buildCompactRegistrySummary(registry) {
  return registry.entities.map((e) => ({
    id: e.id,
    canonical_name: e.canonical_name,
    aliases: e.aliases,
    category: e.category,
    role_tier: e.role_tier || 'supporting',
    plot_critical: Boolean(e.plot_critical),
    appearance_count: e.appearance_count,
    chapters: e.chapters,
    one_line_hint: e.one_line_hint || '',
    conflict_count: (e.conflicts || []).length,
  }));
}

function uniqueStrings(arr) {
  const seen = new Set();
  const out = [];
  for (const raw of arr || []) {
    const val = String(raw || '').trim();
    if (!val) continue;
    const key = normalizeName(val);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(val);
  }
  return out;
}

function mergeTextField(existing, incoming, chapterLabel) {
  const a = String(existing || '').trim();
  const b = String(incoming || '').trim();
  if (!b) return a;
  if (!a) return b;
  const normA = normalizeName(a);
  const normB = normalizeName(b);
  if (normA.includes(normB)) return a;
  if (normB.includes(normA)) return b;
  return `${a}\n${chapterLabel ? `[${chapterLabel}] ` : ''}${b}`;
}

function roleTierRank(tier) {
  if (tier === 'core') return 3;
  if (tier === 'supporting') return 2;
  return 1;
}

function findMatchingEntity(registry, incoming) {
  const category = String(incoming.category || '设定').trim();
  const candidates = [incoming.name, ...(incoming.aliases || [])].filter(Boolean);
  const candNorms = new Set(candidates.map(normalizeName).filter(Boolean));
  const candStems = new Set(
    candidates.map(normalizeStem).filter((s) => s.length >= 2)
  );

  // Pass 1: exact normalized name or alias match (prefer same category)
  for (const ent of registry.entities) {
    if (ent.category !== category) continue;
    const entNames = [ent.canonical_name, ...(ent.aliases || [])];
    if (entNames.some((n) => candNorms.has(normalizeName(n)))) {
      return { entity: ent, matchType: 'exact' };
    }
  }
  // Pass 2: cross-category exact match (rarely happens for people/orgs)
  for (const ent of registry.entities) {
    const entNames = [ent.canonical_name, ...(ent.aliases || [])];
    if (entNames.some((n) => candNorms.has(normalizeName(n)))) {
      return { entity: ent, matchType: 'cross_category_exact' };
    }
  }
  // Pass 3: stem match within same category (honorific stripped, >=2 chars)
  if (category === '人物') {
    for (const ent of registry.entities) {
      if (ent.category !== '人物') continue;
      const entStems = [ent.canonical_name, ...(ent.aliases || [])]
        .map(normalizeStem)
        .filter((s) => s.length >= 2);
      if (entStems.some((s) => candStems.has(s))) {
        return { entity: ent, matchType: 'stem' };
      }
    }
  }
  return null;
}

function detectDuplicateCandidates(registry) {
  const pairs = [];
  const list = registry.entities;
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      const aNames = [a.canonical_name, ...(a.aliases || [])];
      const bNames = [b.canonical_name, ...(b.aliases || [])];
      const aNorms = new Set(aNames.map(normalizeName).filter(Boolean));
      const bNorms = new Set(bNames.map(normalizeName).filter(Boolean));
      let reason = '';
      for (const n of aNorms) {
        if (bNorms.has(n)) {
          reason = `名称/别名完全重合: ${n}`;
          break;
        }
      }
      if (!reason && a.category === b.category && a.category === '人物') {
        const aStems = new Set(aNames.map(normalizeStem).filter((s) => s.length >= 2));
        const bStems = new Set(bNames.map(normalizeStem).filter((s) => s.length >= 2));
        for (const s of aStems) {
          if (bStems.has(s)) {
            reason = `去掉称谓后词干重合: ${s}`;
            break;
          }
        }
      }
      if (!reason && a.category === b.category) {
        const na = normalizeName(a.canonical_name);
        const nb = normalizeName(b.canonical_name);
        if (na.length >= 2 && nb.length >= 2 && (na.includes(nb) || nb.includes(na))) {
          reason = `标准名存在包含关系: ${a.canonical_name} / ${b.canonical_name}`;
        }
      }
      if (reason) {
        pairs.push({
          a: { id: a.id, name: a.canonical_name, category: a.category, aliases: a.aliases },
          b: { id: b.id, name: b.canonical_name, category: b.category, aliases: b.aliases },
          reason,
        });
      }
    }
  }
  return pairs;
}

function isMinorNpc(entity, threshold = 2) {
  if (entity.category !== '人物') return false;
  if (entity.plot_critical) return false;
  if (entity.role_tier === 'core') return false;
  const distinctChapters = (entity.chapters || []).length;
  const count = Math.max(entity.appearance_count || 0, distinctChapters);
  return count <= threshold && (entity.role_tier === 'minor' || count <= 1 || (count <= threshold && entity.role_tier !== 'core'));
}

function formatEntityContent(entity) {
  const s = entity.slots || {};
  const lines = [];
  if (entity.aliases && entity.aliases.length > 0) {
    lines.push(`别名/称呼：${entity.aliases.join('、')}`);
  }
  const slotLabels = [
    ['identity', '身份与背景'],
    ['appearance', '外貌特征'],
    ['personality', '性格核心'],
    ['abilities_items', '能力与物品'],
    ['relationships', '人际关系'],
    ['progression', '剧情与阶段变化'],
  ];
  for (const [key, label] of slotLabels) {
    if (s[key] && String(s[key]).trim()) {
      lines.push(`${label}：\n${String(s[key]).trim()}`);
    }
  }
  if (lines.length === 0 && entity.one_line_hint) {
    lines.push(entity.one_line_hint);
  }
  return lines.join('\n\n').trim();
}

function buildAutoNpcPoolContent(minorNpcs) {
  const names = minorNpcs.map((e) => e.canonical_name).slice(0, 40);
  const hints = minorNpcs
    .map((e) => {
      const hint = e.one_line_hint || (e.slots && e.slots.identity) || '';
      return hint ? `- ${e.canonical_name}：${hint.replace(/\s+/g, ' ').slice(0, 80)}` : `- ${e.canonical_name}`;
    })
    .slice(0, 30);

  return [
    '当剧情需要临时龙套/路人 NPC 时，参考本池的命名风格与社会生态随机组合生成，避免生硬或脱离原书质感；生成后无需单独新建永久人物卡。',
    '',
    `已收敛路人样本（共 ${minorNpcs.length} 人）：${names.join('、')}`,
    '',
    '常见路人画像参考：',
    ...hints,
    '',
    '生成规则：',
    '1. 姓名与称呼贴合原书时代背景与上述样本风格；',
    '2. 赋予 1 个清晰职业/社会位置 + 1 个鲜明口头禅或小动作；',
    '3. 与主角/主线保持功能性互动，退场即止，除非用户明确要求扶正为常驻角色。',
  ].join('\n');
}

function makeNativeEntry({ uid, keys, comment, content, constant = false, order = 100, position = 0 }) {
  return {
    uid,
    key: keys,
    keysecondary: [],
    comment,
    content,
    constant: Boolean(constant),
    selective: !constant,
    selectiveLogic: 0,
    addMemo: true,
    order,
    position,
    disable: false,
    excludeRecursion: true,
    preventRecursion: true,
    delayUntilRecursion: false,
    probability: 100,
    depth: 4,
    group: '',
    groupOverride: false,
    groupWeight: 100,
    useGroupScoring: null,
    scanDepth: null,
    caseSensitive: false,
    matchWholeWords: false,
    automationId: '',
    role: 0,
    vectorized: false,
    sticky: null,
    cooldown: null,
    delay: null,
  };
}

function nativeEntryToCardEntry(entry, id) {
  return {
    id,
    keys: Array.isArray(entry.key) ? entry.key : [],
    secondary_keys: Array.isArray(entry.keysecondary) ? entry.keysecondary : [],
    comment: entry.comment || '',
    content: entry.content || '',
    constant: Boolean(entry.constant),
    selective: Boolean(entry.selective),
    insertion_order: entry.order !== undefined ? entry.order : 100,
    enabled: !entry.disable,
    position: entry.position === 1 ? 'after_char' : 'before_char',
    case_sensitive: Boolean(entry.caseSensitive),
    name: entry.comment || `条目_${id}`,
    priority: 10,
    extensions: {
      position: entry.position !== undefined ? entry.position : 0,
      exclude_recursion: Boolean(entry.excludeRecursion),
      prevent_recursion: Boolean(entry.preventRecursion),
      delay_until_recursion: Boolean(entry.delayUntilRecursion),
      depth: entry.depth !== undefined ? entry.depth : 4,
      selectiveLogic: entry.selectiveLogic !== undefined ? entry.selectiveLogic : 0,
      group: entry.group || '',
      group_override: Boolean(entry.groupOverride),
      group_weight: entry.groupWeight !== undefined ? entry.groupWeight : 100,
      use_group_scoring: entry.useGroupScoring !== undefined ? entry.useGroupScoring : null,
      automation_id: entry.automationId || '',
      role: entry.role !== undefined ? entry.role : 0,
      vectorized: Boolean(entry.vectorized),
      display_index: id,
      probability: entry.probability !== undefined ? entry.probability : 100,
      sticky: entry.sticky !== undefined ? entry.sticky : null,
      cooldown: entry.cooldown !== undefined ? entry.cooldown : null,
      delay: entry.delay !== undefined ? entry.delay : null,
      addMemo: entry.addMemo !== undefined ? entry.addMemo : true,
      scan_depth: entry.scanDepth !== undefined ? entry.scanDepth : null,
      match_whole_words: Boolean(entry.matchWholeWords),
    },
  };
}

// ---------- Minimal Zero-Dependency PNG + chara tEXt Chunk Writer ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function generateDefaultCoverPng(width = 256, height = 384) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const t = y / (height - 1);
    const r = Math.round(18 + 20 * t);
    const g = Math.round(28 + 38 * t);
    const b = Math.round(48 + 52 * t);
    const rowStart = y * rowSize;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const border = x < 8 || x >= width - 8 || y < 8 || y >= height - 8;
      const innerLine = (x === 18 || x === width - 19 || y === 18 || y === height - 19) &&
        x >= 18 && x <= width - 19 && y >= 18 && y <= height - 19;
      const p = rowStart + 1 + x * 3;
      if (border) {
        raw[p] = 12; raw[p + 1] = 19; raw[p + 2] = 32;
      } else if (innerLine) {
        raw[p] = 56; raw[p + 1] = 189; raw[p + 2] = 248;
      } else {
        raw[p] = r; raw[p + 1] = g; raw[p + 2] = b;
      }
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function embedCharaInPng(pngBuf, cardJsonObj) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (pngBuf.length < 8 || !pngBuf.subarray(0, 8).equals(sig)) {
    throw new Error('封面图片不是有效的 PNG 格式');
  }
  const payloadB64 = Buffer.from(JSON.stringify(cardJsonObj), 'utf8').toString('base64');
  const charaChunk = makePngChunk('tEXt', Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(payloadB64, 'latin1')]));

  const outChunks = [sig];
  let offset = 8;
  let inserted = false;
  while (offset + 8 <= pngBuf.length) {
    const length = pngBuf.readUInt32BE(offset);
    const type = pngBuf.toString('ascii', offset + 4, offset + 8);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > pngBuf.length) break;
    const chunkSlice = pngBuf.subarray(offset, chunkEnd);
    if (type === 'tEXt') {
      const dataSlice = pngBuf.subarray(offset + 8, offset + 8 + length);
      const nulIdx = dataSlice.indexOf(0);
      const keyword = nulIdx >= 0 ? dataSlice.subarray(0, nulIdx).toString('latin1') : '';
      if (keyword === 'chara' || keyword === 'ccv3') {
        offset = chunkEnd;
        continue; // replace existing metadata
      }
    }
    if (type === 'IEND' && !inserted) {
      outChunks.push(charaChunk);
      inserted = true;
    }
    outChunks.push(chunkSlice);
    offset = chunkEnd;
  }
  if (!inserted) {
    outChunks.push(charaChunk);
    outChunks.push(makePngChunk('IEND', Buffer.alloc(0)));
  }
  return Buffer.concat(outChunks);
}

// ---------- Lightweight MVU & Fallback Beautified Status Bar Builders ----------

function buildDefaultMvuEntries(bookName, coreChars, startUid, startOrder) {
  const relObj = {};
  for (const c of coreChars.slice(0, 4)) {
    relObj[c.canonical_name] = { 好感: 0, 印象: '初识' };
  }
  const initJson = JSON.stringify({
    时间: '故事开篇',
    地点: '待定',
    主线阶段: '序章',
    状态: '正常',
    关键物品: [],
    关系: relObj,
  }, null, 2);

  const initEntry = makeNativeEntry({
    uid: startUid,
    keys: ['MVU初始化', '变量初始化'],
    comment: 'MVU - 初始化变量',
    content: `[InitVar]\n${initJson}`,
    constant: false,
    order: startOrder,
    position: 0,
  });

  const ruleEntry = makeNativeEntry({
    uid: startUid + 1,
    keys: ['MVU', '变量更新', '状态栏'],
    comment: 'MVU - 变量更新规则（轻量通用模板）',
    content: [
      `本世界（${bookName}）使用轻量 MVU 变量追踪关键状态。每次回复末尾请仅在状态确实变化时输出 \`<UpdateVariable>\` 更新块：`,
      '1. `时间`：当前时间/日期或昼夜推进；',
      '2. `地点`：主角当前所处的具体场景；',
      '3. `主线阶段`：一句话概括当前剧情节点；',
      '4. `状态`：主角健康、情绪、伤势或异常状态；',
      '5. `关键物品`：增减随身的重要道具/线索；',
      '6. `关系.<角色名>.好感 / 印象`：仅当互动明显改变态度时更新（好感变化单次一般 -5～+5）。',
      '未发生变化的字段不要重复改写，保持简洁准确。',
    ].join('\n'),
    constant: true,
    order: startOrder + 1,
    position: 0,
  });

  return [initEntry, ruleEntry];
}

function buildFallbackStatusBarEntry(bookName, coreChars, uid, order) {
  const relLines = coreChars.slice(0, 3).map((c) => `  - ${c.canonical_name}：初识（态度中立）`).join('\n') || '  - （随剧情动态添加）';
  return makeNativeEntry({
    uid,
    keys: ['状态栏', '当前状态'],
    comment: '状态栏 - 基础美化状态栏（非MVU）',
    content: [
      `每次回复末尾，请附带一段简洁美观的「${bookName}」实时状态栏（使用以下格式，随剧情真实更新，不要编造未发生的变化）：`,
      '',
      '```markdown',
      '╭─ 📜 实时档案 ─────────────────────',
      '│ 🕒 时间：<当前时间/昼夜>',
      '│ 📍 地点：<当前具体地点>',
      '│ 🧭 阶段：<一句话主线进度>',
      '│ 💓 状态：<健康/情绪/异常状态>',
      '│ 🎒 物品：<关键道具/线索，无则填“无”>',
      '│ 🤝 关系：',
      relLines,
      '╰───────────────────────────────────',
      '```',
    ].join('\n'),
    constant: true,
    order,
    position: 0,
  });
}

function buildWorldbookEntriesObject({ registry, mode = 'pool', threshold = 2, npcPoolContent, npcPoolConstant = false, styleConstant, extraEntries = [] }) {
  const entriesObj = {};
  let uid = 0;
  const categoryCounts = {};
  const minorNpcs = [];
  const formalEntities = [];

  for (const ent of registry.entities) {
    if (mode !== 'keep' && isMinorNpc(ent, threshold)) {
      minorNpcs.push(ent);
    } else {
      formalEntities.push(ent);
    }
  }

  let hasStyle = false;
  let effectiveStyleConstant = false;
  if (registry.style_entry && registry.style_entry.content) {
    hasStyle = true;
    effectiveStyleConstant = styleConstant !== undefined ? Boolean(styleConstant) : Boolean(registry.style_entry.constant);
    entriesObj[String(uid)] = makeNativeEntry({
      uid,
      keys: registry.style_entry.keys || ['文风', '写作风格'],
      comment: `文风 - ${registry.style_entry.title || '文风规范（提取自原文）'}`,
      content: registry.style_entry.content,
      constant: effectiveStyleConstant,
      order: registry.style_entry.order || 10,
      position: 0,
    });
    uid++;
    categoryCounts['文风'] = 1;
  }

  const sortedEntities = [...formalEntities].sort((a, b) => {
    const oa = CATEGORY_ORDER[a.category] ?? 700;
    const ob = CATEGORY_ORDER[b.category] ?? 700;
    if (oa !== ob) return oa - ob;
    return (b.appearance_count || 0) - (a.appearance_count || 0);
  });

  const orderCounters = {};
  for (const ent of sortedEntities) {
    const cat = ent.category || '设定';
    const base = CATEGORY_ORDER[cat] ?? 700;
    orderCounters[cat] = orderCounters[cat] || 0;
    const order = base + orderCounters[cat]++;
    const keys = uniqueStrings([ent.canonical_name, ...(ent.aliases || []), ...(ent.keywords || [])]);
    entriesObj[String(uid)] = makeNativeEntry({
      uid,
      keys: keys.length > 0 ? keys : [ent.canonical_name],
      comment: `${cat} - ${ent.canonical_name}`,
      content: formatEntityContent(ent),
      constant: false,
      order,
      position: 0,
    });
    uid++;
    categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
  }

  if (mode === 'pool' && minorNpcs.length > 0) {
    const poolContent = npcPoolContent && String(npcPoolContent).trim()
      ? String(npcPoolContent).trim()
      : buildAutoNpcPoolContent(minorNpcs);
    entriesObj[String(uid)] = makeNativeEntry({
      uid,
      keys: ['路人', 'NPC', '龙套', 'NPC生成器', '新角色'],
      comment: 'NPC生成器 - 路人池与生成规则',
      content: poolContent,
      constant: Boolean(npcPoolConstant),
      order: CATEGORY_ORDER['NPC生成器'],
      position: 0,
    });
    uid++;
    categoryCounts['NPC生成器'] = 1;
  }

  for (const extra of extraEntries) {
    entriesObj[String(uid)] = { ...extra, uid };
    uid++;
    const cat = String(extra.comment || '').split(' - ')[0] || '附加';
    categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
  }

  return { entriesObj, totalEntries: uid, categoryCounts, minorNpcs, hasStyle, effectiveStyleConstant };
}

function mergeTwoEntities(target, source, note = 'audit_merge') {
  const aliasSet = uniqueStrings([
    ...(target.aliases || []),
    source.canonical_name,
    ...(source.aliases || []),
  ]).filter((a) => normalizeName(a) !== normalizeName(target.canonical_name));
  target.aliases = aliasSet;
  target.keywords = uniqueStrings([...(target.keywords || []), target.canonical_name, ...(source.keywords || []), source.canonical_name, ...aliasSet]);
  target.chapters = [...new Set([...(target.chapters || []), ...(source.chapters || [])])].sort((a, b) => a - b);
  target.appearance_count = (target.appearance_count || 0) + (source.appearance_count || 0);
  target.plot_critical = Boolean(target.plot_critical || source.plot_critical);
  if (roleTierRank(source.role_tier) > roleTierRank(target.role_tier)) {
    target.role_tier = source.role_tier;
  }
  if (!target.one_line_hint && source.one_line_hint) {
    target.one_line_hint = source.one_line_hint;
  }
  target.slots = target.slots || {};
  const srcSlots = source.slots || {};
  for (const field of ['identity', 'appearance', 'personality', 'abilities_items', 'relationships', 'progression']) {
    if (srcSlots[field]) {
      target.slots[field] = mergeTextField(target.slots[field], srcSlots[field], '');
    }
  }
  target.conflicts = [...(target.conflicts || []), ...(source.conflicts || [])];
  return { merged_from: source.id, merged_from_name: source.canonical_name, into: target.id, into_name: target.canonical_name, note };
}

// ---------- Tool Definitions ----------

const TOOLS = [
  {
    name: 'twb_ingest_document',
    description: '读取 .txt（自动识别 UTF-8/UTF-16/GB18030）或 .docx 文件，按章节与字数切分为分片，创建断点续传项目目录与初始实体花名册 registry.json。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'TXT 或 DOCX 文件的绝对路径' },
        book_name: { type: 'string', description: '可选，书名/世界书名称，默认取文件名' },
        output_dir: { type: 'string', description: `可选，工作与导出根目录，默认 ${DEFAULT_OUTPUT_DIR}` },
        max_chunk_chars: { type: 'number', description: '可选，单片最大字符数；留空则按文件实际总字数自动计算最优值' },
        overlap_chars: { type: 'number', description: '可选，超长章节切分时的重叠字符数，默认 250' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'twb_get_style_samples',
    description: '跨章节抽取开头、对话密集、中段描写与后段的代表性样片，供文风提取使用。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string', description: 'twb_ingest_document 返回的 project_dir' },
        sample_count: { type: 'number', description: '可选，样片数量，默认 4' },
        chars_per_sample: { type: 'number', description: '可选，每段样片最大字数，默认 1800' },
      },
      required: ['project_dir'],
    },
  },
  {
    name: 'twb_save_style_entry',
    description: '保存从 TXT/DOCX 提取出的文风规范词条（默认常驻 constant: true）。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string' },
        title: { type: 'string', description: '词条标题，默认 "文风规范（提取自原文）"' },
        content: { type: 'string', description: '结构化文风规范正文' },
        keys: { type: 'array', items: { type: 'string' }, description: '触发关键词（即使常驻也可填）' },
        constant: { type: 'boolean', description: '是否常驻触发，默认 true' },
        order: { type: 'number', description: '插入顺序，默认 10' },
      },
      required: ['project_dir', 'content'],
    },
  },
  {
    name: 'twb_get_chunk',
    description: '读取指定分片正文，同时返回当前紧凑实体花名册（供模型优先复用 canonical_name，防止同人多条）。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string' },
        chunk_index: { type: 'number', description: '分片编号（从 1 开始）' },
      },
      required: ['project_dir', 'chunk_index'],
    },
  },
  {
    name: 'twb_commit_chunk',
    description: '提交某分片抽取的实体列表。工具层自动做归一化、别名交集匹配、结构化槽位融合、出场次数统计、矛盾标注与断点保存。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string' },
        chunk_index: { type: 'number' },
        entities: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              aliases: { type: 'array', items: { type: 'string' } },
              category: { type: 'string', description: '人物 / 地点 / 势力 / 物品 / 设定 / 事件' },
              role_tier: { type: 'string', enum: ['core', 'supporting', 'minor'] },
              plot_critical: { type: 'boolean' },
              one_line_hint: { type: 'string' },
              keywords: { type: 'array', items: { type: 'string' } },
              slots: {
                type: 'object',
                properties: {
                  identity: { type: 'string' },
                  appearance: { type: 'string' },
                  personality: { type: 'string' },
                  abilities_items: { type: 'string' },
                  relationships: { type: 'string' },
                  progression: { type: 'string' },
                },
              },
              conflicts: { type: 'array', items: { type: 'string' } },
            },
            required: ['name', 'category'],
          },
        },
      },
      required: ['project_dir', 'chunk_index', 'entities'],
    },
  },
  {
    name: 'twb_get_registry',
    description: '获取全局实体紧凑索引、疑似重复候选组与路人 NPC 预览，供导出前总复核使用。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string' },
        minor_npc_threshold: { type: 'number', description: '路人 NPC 判定阈值（出场次数 <= 该值），默认 2' },
      },
      required: ['project_dir'],
    },
  },
  {
    name: 'twb_merge_entities',
    description: '将一个或多个重复/马甲实体合并到目标主实体中。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string' },
        target_id: { type: 'number', description: '保留的主实体 ID' },
        source_ids: { type: 'array', items: { type: 'number' }, description: '要并入主实体的源实体 ID 列表' },
      },
      required: ['project_dir', 'target_id', 'source_ids'],
    },
  },
  {
    name: 'twb_export_worldbook',
    description: '导出标准 SillyTavern / TavernInAGY World Info JSON（entries 为按 UID 字符串索引的对象）及审阅报告 .report.md。支持将路人 NPC 丢弃、保留或收敛到 NPC 生成器词条。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string' },
        output_path: { type: 'string', description: '可选，输出 JSON 文件路径' },
        minor_npc_mode: { type: 'string', enum: ['pool', 'drop', 'keep'], description: '默认 pool（收敛到 NPC 生成器词条）' },
        minor_npc_threshold: { type: 'number', description: '默认 2' },
        npc_pool_content: { type: 'string', description: '可选，自定义的 NPC 生成器词条内容；不填则自动汇总生成' },
        npc_pool_constant: { type: 'boolean', description: 'NPC 生成器词条是否常驻，默认 false（关键词触发）' },
        style_constant: { type: 'boolean', description: '可选，覆盖文风词条的常驻状态，默认沿用保存时的设置（true）' },
      },
      required: ['project_dir'],
    },
  },
  {
    name: 'twb_export_character_card',
    description: '一次导出三份文件：独立世界书 .worldbook.json、内嵌世界书的 V2 角色卡 .card.json，以及打包好 chara 元数据的 .card.png。支持每本小说单独切换 GM 模拟器卡或单人角色卡、默认开启轻量 MVU 变量模板（关闭时自动改挂基础美化状态栏）。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string' },
        card_mode: { type: 'string', enum: ['gm', 'character'], description: '角色卡定位：gm（群像/世界模拟器，默认）或 character（指定核心角色单人卡）' },
        focus_character: { type: 'string', description: '当 card_mode="character" 时指定的核心角色名（可选，默认取登场最多者）' },
        card_name: { type: 'string', description: '可选，角色卡显示名称' },
        description: { type: 'string', description: '可选，角色/世界观描述' },
        personality: { type: 'string', description: '可选，性格或叙事基调' },
        scenario: { type: 'string', description: '可选，初始场景设定' },
        first_mes: { type: 'string', description: '可选，开场白正文' },
        mes_example: { type: 'string', description: '可选，对话示例' },
        enable_mvu: { type: 'boolean', description: '是否启用轻量 MVU 变量模板，默认 true；设为 false 时自动注入基础美化状态栏条目' },
        minor_npc_mode: { type: 'string', enum: ['pool', 'drop', 'keep'], description: '默认 pool' },
        minor_npc_threshold: { type: 'number', description: '默认 2' },
        npc_pool_content: { type: 'string', description: '可选，自定义 NPC 生成器词条正文' },
        npc_pool_constant: { type: 'boolean', description: '默认 false' },
        style_constant: { type: 'boolean', description: '默认沿用文风词条设置（true）' },
        cover_image_path: { type: 'string', description: '可选，自定义 PNG 封面路径；不填则自动生成简约深蓝封面 PNG' },
        output_dir: { type: 'string', description: '可选，输出目录，默认沿用项目 output_dir' },
      },
      required: ['project_dir'],
    },
  },
];

// ---------- Tool Handlers ----------

function handleToolCall(name, args) {
  switch (name) {
    case 'twb_ingest_document': {
      const filePath = String(args.file_path || '');
      if (!filePath || !fs.existsSync(filePath)) {
        throw new Error(`找不到文件: ${filePath}`);
      }
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.doc') {
        throw new Error('暂不支持老式二进制 .doc 格式，请先用 Word/WPS 另存为 .docx 或 .txt');
      }
      let readRes;
      if (ext === '.docx') {
        readRes = readDocxText(filePath);
      } else if (ext === '.txt' || ext === '.md') {
        readRes = readTxtWithAutoEncoding(filePath);
      } else {
        throw new Error(`不支持的文件格式: ${ext}（支持 .txt / .docx / .md）`);
      }
      const cleanText = normalizeLineEndings(readRes.text);
      if (!cleanText) {
        throw new Error('文件内容为空');
      }
      const bookName = String(args.book_name || path.basename(filePath, ext)).trim();
      const slug = sanitizeSlug(bookName);
      const outputDir = String(args.output_dir || DEFAULT_OUTPUT_DIR);
      const projectDir = path.join(outputDir, `${slug}_work`);
      const chunksDir = path.join(projectDir, 'chunks');
      ensureDir(chunksDir);

      const strategy = chooseProcessingStrategy(cleanText.length);
      const maxChunkChars = Number(args.max_chunk_chars) > 500 ? Number(args.max_chunk_chars) : strategy.max_chunk_chars;
      const overlapChars = Number(args.overlap_chars) >= 0 ? Number(args.overlap_chars) : 250;
      const chunks = splitIntoChunks(cleanText, maxChunkChars, overlapChars);

      const chunkMeta = chunks.map((ch) => {
        const fileName = `chunk_${String(ch.index).padStart(4, '0')}.txt`;
        fs.writeFileSync(path.join(chunksDir, fileName), ch.text, 'utf8');
        return {
          index: ch.index,
          title: ch.title,
          char_count: ch.char_count,
          file: fileName,
          processed: false,
        };
      });

      const manifest = {
        book_name: bookName,
        slug,
        source_file: filePath,
        encoding: readRes.encoding,
        output_dir: outputDir,
        total_chars: cleanText.length,
        total_chunks: chunkMeta.length,
        max_chunk_chars: maxChunkChars,
        strategy,
        created_at: new Date().toISOString(),
        chunks: chunkMeta,
      };
      writeJson(path.join(projectDir, 'manifest.json'), manifest);
      const registryPath = path.join(projectDir, 'registry.json');
      if (!fs.existsSync(registryPath)) {
        writeJson(registryPath, { next_id: 1, entities: [], style_entry: null, merge_log: [] });
      }
      return {
        project_dir: projectDir,
        book_name: bookName,
        encoding: readRes.encoding,
        total_chars: cleanText.length,
        total_chunks: chunkMeta.length,
        max_chunk_chars: maxChunkChars,
        strategy,
        chapter_preview: chunkMeta.slice(0, 10).map((c) => ({ index: c.index, title: c.title, char_count: c.char_count })),
      };
    }

    case 'twb_get_style_samples': {
      const { manifest } = loadProject(args.project_dir);
      const count = Math.max(1, Math.min(8, Number(args.sample_count) || 4));
      const maxLen = Math.max(400, Number(args.chars_per_sample) || 1800);
      const n = manifest.chunks.length;
      const pickedIndices = [];
      if (n <= count) {
        for (let i = 0; i < n; i++) pickedIndices.push(i);
      } else {
        for (let k = 0; k < count; k++) {
          const idx = Math.round((k * (n - 1)) / (count - 1));
          if (!pickedIndices.includes(idx)) pickedIndices.push(idx);
        }
      }
      const samples = pickedIndices.map((i) => {
        const meta = manifest.chunks[i];
        const raw = fs.readFileSync(path.join(args.project_dir, 'chunks', meta.file), 'utf8');
        return {
          chunk_index: meta.index,
          title: meta.title,
          excerpt: raw.slice(0, maxLen),
        };
      });
      return { book_name: manifest.book_name, samples };
    }

    case 'twb_save_style_entry': {
      const { registry, registryPath } = loadProject(args.project_dir);
      registry.style_entry = {
        title: String(args.title || '文风规范（提取自原文）').trim(),
        content: String(args.content || '').trim(),
        keys: uniqueStrings(args.keys && args.keys.length > 0 ? args.keys : ['文风', '写作风格']),
        constant: args.constant !== undefined ? Boolean(args.constant) : true,
        order: Number.isFinite(Number(args.order)) ? Number(args.order) : 10,
      };
      saveRegistry(registryPath, registry);
      return { saved: true, style_entry: registry.style_entry };
    }

    case 'twb_get_chunk': {
      const { manifest, registry } = loadProject(args.project_dir);
      const idx = Number(args.chunk_index);
      const meta = manifest.chunks.find((c) => c.index === idx);
      if (!meta) {
        throw new Error(`未找到分片 #${idx}（有效范围 1..${manifest.total_chunks}）`);
      }
      const text = fs.readFileSync(path.join(args.project_dir, 'chunks', meta.file), 'utf8');
      return {
        chunk_index: meta.index,
        total_chunks: manifest.total_chunks,
        title: meta.title,
        processed: Boolean(meta.processed),
        registry_summary: buildCompactRegistrySummary(registry),
        text,
      };
    }

    case 'twb_commit_chunk': {
      const { manifest, registry, manifestPath, registryPath } = loadProject(args.project_dir);
      const idx = Number(args.chunk_index);
      const meta = manifest.chunks.find((c) => c.index === idx);
      if (!meta) {
        throw new Error(`未找到分片 #${idx}`);
      }
      const chapterLabel = meta.title || `片${idx}`;
      const stats = { created: [], merged: [], conflicts_added: [] };

      for (const raw of args.entities || []) {
        const name = String(raw.name || '').trim();
        const category = String(raw.category || '设定').trim();
        if (!name) continue;
        const match = findMatchingEntity(registry, raw);
        if (match) {
          const ent = match.entity;
          const allAliases = uniqueStrings([...(ent.aliases || []), name, ...(raw.aliases || [])])
            .filter((a) => normalizeName(a) !== normalizeName(ent.canonical_name));
          ent.aliases = allAliases;
          ent.keywords = uniqueStrings([...(ent.keywords || []), ent.canonical_name, ...(raw.keywords || []), ...allAliases]);
          if (!ent.chapters.includes(idx)) {
            ent.chapters.push(idx);
            ent.chapters.sort((a, b) => a - b);
          }
          ent.appearance_count = (ent.appearance_count || 0) + 1;
          ent.plot_critical = Boolean(ent.plot_critical || raw.plot_critical);
          if (raw.role_tier && roleTierRank(raw.role_tier) > roleTierRank(ent.role_tier)) {
            ent.role_tier = raw.role_tier;
          }
          if (!ent.one_line_hint && raw.one_line_hint) {
            ent.one_line_hint = String(raw.one_line_hint).trim();
          }
          ent.slots = ent.slots || {};
          const incomingSlots = raw.slots || {};
          for (const field of ['identity', 'appearance', 'personality', 'abilities_items', 'relationships', 'progression']) {
            if (incomingSlots[field]) {
              ent.slots[field] = mergeTextField(ent.slots[field], incomingSlots[field], chapterLabel);
            }
          }
          if (Array.isArray(raw.conflicts) && raw.conflicts.length > 0) {
            ent.conflicts = ent.conflicts || [];
            for (const c of raw.conflicts) {
              const entry = `[${chapterLabel}] ${String(c).trim()}`;
              ent.conflicts.push(entry);
              stats.conflicts_added.push({ entity: ent.canonical_name, conflict: entry });
            }
          }
          stats.merged.push({ incoming: name, into: ent.canonical_name, match_type: match.matchType });
        } else {
          const aliases = uniqueStrings(raw.aliases || []).filter((a) => normalizeName(a) !== normalizeName(name));
          const ent = {
            id: registry.next_id++,
            canonical_name: name,
            aliases,
            category,
            role_tier: raw.role_tier || (category === '人物' ? 'supporting' : 'core'),
            plot_critical: Boolean(raw.plot_critical),
            one_line_hint: String(raw.one_line_hint || '').trim(),
            keywords: uniqueStrings([name, ...aliases, ...(raw.keywords || [])]),
            chapters: [idx],
            appearance_count: 1,
            slots: {
              identity: raw.slots?.identity || '',
              appearance: raw.slots?.appearance || '',
              personality: raw.slots?.personality || '',
              abilities_items: raw.slots?.abilities_items || '',
              relationships: raw.slots?.relationships || '',
              progression: raw.slots?.progression || '',
            },
            conflicts: Array.isArray(raw.conflicts)
              ? raw.conflicts.map((c) => `[${chapterLabel}] ${String(c).trim()}`)
              : [],
          };
          registry.entities.push(ent);
          stats.created.push({ id: ent.id, name: ent.canonical_name, category });
          for (const c of ent.conflicts) {
            stats.conflicts_added.push({ entity: ent.canonical_name, conflict: c });
          }
        }
      }

      meta.processed = true;
      meta.processed_at = new Date().toISOString();
      writeJson(manifestPath, manifest);
      saveRegistry(registryPath, registry);

      const processedCount = manifest.chunks.filter((c) => c.processed).length;
      return {
        chunk_index: idx,
        progress: `${processedCount}/${manifest.total_chunks}`,
        total_entities: registry.entities.length,
        ...stats,
      };
    }

    case 'twb_get_registry': {
      const { manifest, registry } = loadProject(args.project_dir);
      const threshold = Number.isFinite(Number(args.minor_npc_threshold)) ? Number(args.minor_npc_threshold) : 2;
      const minorNpcs = registry.entities.filter((e) => isMinorNpc(e, threshold));
      return {
        book_name: manifest.book_name,
        progress: `${manifest.chunks.filter((c) => c.processed).length}/${manifest.total_chunks}`,
        has_style_entry: Boolean(registry.style_entry),
        total_entities: registry.entities.length,
        entities: buildCompactRegistrySummary(registry),
        duplicate_candidates: detectDuplicateCandidates(registry),
        minor_npc_preview: minorNpcs.map((e) => ({
          id: e.id,
          name: e.canonical_name,
          appearance_count: e.appearance_count,
          chapters: e.chapters,
          role_tier: e.role_tier,
          one_line_hint: e.one_line_hint,
        })),
      };
    }

    case 'twb_merge_entities': {
      const { registry, registryPath } = loadProject(args.project_dir);
      const targetId = Number(args.target_id);
      const sourceIds = (args.source_ids || []).map(Number).filter((id) => id !== targetId);
      const target = registry.entities.find((e) => e.id === targetId);
      if (!target) {
        throw new Error(`找不到目标实体 ID: ${targetId}`);
      }
      const merged = [];
      for (const sid of sourceIds) {
        const idx = registry.entities.findIndex((e) => e.id === sid);
        if (idx === -1) continue;
        const [source] = registry.entities.splice(idx, 1);
        const rec = mergeTwoEntities(target, source, 'audit_merge');
        merged.push(rec);
        registry.merge_log = registry.merge_log || [];
        registry.merge_log.push(rec);
      }
      saveRegistry(registryPath, registry);
      return {
        target: { id: target.id, canonical_name: target.canonical_name, aliases: target.aliases, appearance_count: target.appearance_count },
        merged,
        remaining_entities: registry.entities.length,
      };
    }

    case 'twb_export_worldbook': {
      const { manifest, registry } = loadProject(args.project_dir);
      const mode = ['pool', 'drop', 'keep'].includes(args.minor_npc_mode) ? args.minor_npc_mode : 'pool';
      const threshold = Number.isFinite(Number(args.minor_npc_threshold)) ? Number(args.minor_npc_threshold) : 2;
      const defaultOut = path.join(manifest.output_dir || DEFAULT_OUTPUT_DIR, `${manifest.slug}.json`);
      const outputPath = String(args.output_path || defaultOut);
      const reportPath = outputPath.replace(/\.json$/i, '') + '.report.md';

      const built = buildWorldbookEntriesObject({
        registry,
        mode,
        threshold,
        npcPoolContent: args.npc_pool_content,
        npcPoolConstant: args.npc_pool_constant,
        styleConstant: args.style_constant,
      });

      const worldbookJson = {
        name: manifest.book_name,
        description: `由 txt-to-worldbook 从 ${path.basename(manifest.source_file)} 转换生成`,
        scan_depth: 4,
        token_budget: 2048,
        recursive_scanning: false,
        entries: built.entriesObj,
      };
      writeJson(outputPath, worldbookJson);

      const conflicts = [];
      for (const ent of registry.entities) {
        for (const c of ent.conflicts || []) {
          conflicts.push(`- **${ent.canonical_name}**：${c}`);
        }
      }
      const reportLines = [
        `# 世界书转换报告：${manifest.book_name}`,
        '',
        `- 源文件：\`${manifest.source_file}\`（编码：${manifest.encoding}，总字数：${manifest.total_chars}）`,
        `- 导出文件：\`${outputPath}\``,
        `- 总条目数：**${built.totalEntries}**`,
        `- 分类统计：${Object.entries(built.categoryCounts).map(([k, v]) => `${k} ${v}`).join('，') || '无'}`,
        `- 文风词条：${built.hasStyle ? `已导出（${built.effectiveStyleConstant ? '常驻' : '关键词触发'}）` : '未生成'}`,
        `- 路人 NPC 处理（阈值 ≤ ${threshold}）：模式 \`${mode}\`，命中 ${built.minorNpcs.length} 人${built.minorNpcs.length > 0 ? `（${built.minorNpcs.map((e) => e.canonical_name).slice(0, 20).join('、')}${built.minorNpcs.length > 20 ? '…' : ''}）` : ''}`,
        `- 审计合并次数：${(registry.merge_log || []).length}`,
        '',
        '## 待复核冲突',
        ...(conflicts.length > 0 ? conflicts : ['无显著冲突。']),
      ];
      fs.writeFileSync(reportPath, reportLines.join('\n'), 'utf8');

      return {
        output_path: outputPath,
        report_path: reportPath,
        total_entries: built.totalEntries,
        category_counts: built.categoryCounts,
        folded_minor_npcs: built.minorNpcs.length,
        minor_npc_mode: mode,
        conflicts_count: conflicts.length,
      };
    }

    case 'twb_export_character_card': {
      const { manifest, registry } = loadProject(args.project_dir);
      const outDir = String(args.output_dir || manifest.output_dir || DEFAULT_OUTPUT_DIR);
      ensureDir(outDir);
      const cardMode = args.card_mode === 'character' ? 'character' : 'gm';
      const enableMvu = args.enable_mvu !== undefined ? Boolean(args.enable_mvu) : true;
      const mode = ['pool', 'drop', 'keep'].includes(args.minor_npc_mode) ? args.minor_npc_mode : 'pool';
      const threshold = Number.isFinite(Number(args.minor_npc_threshold)) ? Number(args.minor_npc_threshold) : 2;

      const coreChars = registry.entities
        .filter((e) => e.category === '人物' && !isMinorNpc(e, threshold))
        .sort((a, b) => (b.appearance_count || 0) - (a.appearance_count || 0));

      let focusEnt = null;
      if (cardMode === 'character') {
        if (args.focus_character) {
          const normFocus = normalizeName(args.focus_character);
          focusEnt = registry.entities.find(
            (e) => normalizeName(e.canonical_name) === normFocus ||
              (e.aliases || []).some((a) => normalizeName(a) === normFocus)
          ) || null;
        }
        if (!focusEnt) focusEnt = coreChars[0] || null;
      }

      const cardName = String(
        args.card_name ||
        (cardMode === 'character' && focusEnt ? focusEnt.canonical_name : `${manifest.book_name}（世界模拟器）`)
      ).trim();

      const extraEntries = enableMvu
        ? buildDefaultMvuEntries(manifest.book_name, coreChars, 0, 950)
        : [buildFallbackStatusBarEntry(manifest.book_name, coreChars, 0, 950)];

      const built = buildWorldbookEntriesObject({
        registry,
        mode,
        threshold,
        npcPoolContent: args.npc_pool_content,
        npcPoolConstant: args.npc_pool_constant,
        styleConstant: args.style_constant,
        extraEntries,
      });

      // 1. Standalone worldbook JSON
      const worldbookPath = path.join(outDir, `${manifest.slug}.worldbook.json`);
      writeJson(worldbookPath, {
        name: manifest.book_name,
        description: `由 txt-to-worldbook 从 ${path.basename(manifest.source_file)} 转换生成`,
        scan_depth: 4,
        token_budget: 2048,
        recursive_scanning: false,
        entries: built.entriesObj,
      });

      // 2. Character card V2 JSON with embedded character_book
      const cardEntries = Object.values(built.entriesObj).map((entry, i) => nativeEntryToCardEntry(entry, i));
      const defaultDesc = cardMode === 'character' && focusEnt
        ? formatEntityContent(focusEnt)
        : [
            `《${manifest.book_name}》群像互动世界模拟器（GM 卡）。`,
            `核心人物：${coreChars.slice(0, 8).map((c) => c.canonical_name).join('、') || '见世界书'}`,
            '职责：遵循内嵌世界书中的人物设定、势力关系与常驻文风规范，自然推进群像剧情，不越权替代 {{user}} 做决定。',
          ].join('\n');

      const defaultPersonality = cardMode === 'character' && focusEnt
        ? (focusEnt.slots?.personality || focusEnt.one_line_hint || '严格贴合原著性格与处事逻辑。')
        : '客观冷静、细节丰富、严守原著世界观与文风规范。';

      const defaultScenario = cardMode === 'character'
        ? `你身处《${manifest.book_name}》的世界，正与 ${cardName} 展开互动。`
        : `你进入《${manifest.book_name}》的世界，当前时间与地点可由开场白或你的第一条行动决定。`;

      const defaultFirstMes = cardMode === 'character'
        ? `（${cardName} 在《${manifest.book_name}》的故事节点中抬眼看向你，等待你的回应。）`
        : `欢迎进入《${manifest.book_name}》的世界。请告诉我想从哪个时间点或身份开始这段旅程。`;

      const cardJson = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: cardName,
          description: String(args.description || defaultDesc).trim(),
          personality: String(args.personality || defaultPersonality).trim(),
          scenario: String(args.scenario || defaultScenario).trim(),
          first_mes: String(args.first_mes || defaultFirstMes).trim(),
          mes_example: String(args.mes_example || '').trim(),
          creator_notes: `由 txt-to-worldbook 生成 | 模式: ${cardMode} | 状态系统: ${enableMvu ? 'MVU 轻量通用模板' : '基础美化状态栏'}`,
          system_prompt: '严格遵循内嵌世界书中的设定、人物关系与常驻文风规范，不替代 {{user}} 行动或说话。',
          post_history_instructions: enableMvu
            ? '若本轮发生状态变化，请在末尾按 MVU 规则输出简洁的 <UpdateVariable> 更新块。'
            : '请在回复末尾按「基础美化状态栏」格式输出当前最新状态栏。',
          alternate_greetings: [],
          tags: ['txt-to-worldbook', cardMode === 'character' ? '单人角色卡' : '世界模拟器', enableMvu ? 'MVU' : '美化状态栏'],
          creator: 'txt-to-worldbook',
          character_version: '1.0',
          character_book: {
            name: manifest.book_name,
            description: `由 txt-to-worldbook 从 ${path.basename(manifest.source_file)} 转换生成`,
            scan_depth: 4,
            token_budget: 2048,
            recursive_scanning: false,
            extensions: {},
            entries: cardEntries,
          },
          extensions: {
            txt_to_worldbook: {
              card_mode: cardMode,
              enable_mvu: enableMvu,
              status_system: enableMvu ? 'mvu_light' : 'beautified_status_bar',
              minor_npc_mode: mode,
            },
          },
        },
      };

      const cardJsonPath = path.join(outDir, `${manifest.slug}.card.json`);
      writeJson(cardJsonPath, cardJson);

      // 3. PNG character card with embedded base64 chara tEXt chunk
      const basePng = args.cover_image_path && fs.existsSync(args.cover_image_path)
        ? fs.readFileSync(args.cover_image_path)
        : generateDefaultCoverPng();
      const cardPngPath = path.join(outDir, `${manifest.slug}.card.png`);
      fs.writeFileSync(cardPngPath, embedCharaInPng(basePng, cardJson));

      return {
        worldbook_path: worldbookPath,
        card_json_path: cardJsonPath,
        card_png_path: cardPngPath,
        card_name: cardName,
        card_mode: cardMode,
        status_system: enableMvu ? 'mvu_light' : 'beautified_status_bar',
        total_entries: built.totalEntries,
        category_counts: built.categoryCounts,
        folded_minor_npcs: built.minorNpcs.length,
        used_custom_cover: Boolean(args.cover_image_path && fs.existsSync(args.cover_image_path)),
      };
    }

    default:
      throw new Error(`未知工具: ${name}`);
  }
}

// ---------- Minimal Stdio MCP JSON-RPC 2.0 Server ----------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: {
          name: 'txt-to-worldbook',
          version: '0.1.0',
        },
      },
    });
    return;
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return;
  }

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: { tools: TOOLS },
    });
    return;
  }

  if (method === 'tools/call') {
    try {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const result = handleToolCall(toolName, toolArgs);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false,
        },
      });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${err.message || String(err)}` }],
          isError: true,
        },
      });
    }
    return;
  }

  if (id !== undefined) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handleMessage(JSON.parse(trimmed));
  } catch (err) {
    process.stderr.write(`[txt-to-worldbook] JSON parse error: ${err.message}\n`);
  }
});
