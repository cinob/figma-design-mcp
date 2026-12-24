// Deterministic frame classification for the .figma-mcp catalog.
//
// Frame names in real design files usually encode platform / state / theme,
// e.g. "PC / Identity Verification", "H5 / Both sides uploaded / Dark".
// This module parses that naming (plus frame size as a fallback) into
// purpose / platform / theme / state / group so agents can tell
// implementation pages apart from spec pages, style guides, PC/mobile and
// light/dark variants before requesting any Figma tree data.
//
// Classification is a guess with a confidence level, never a fact:
// low-confidence entries are meant to be confirmed by a human, and manual
// corrections stored in the catalog survive re-sync (see server.js).

export const PURPOSES = ['实现页', '说明', '纯样式', '组件', '状态变体', '流程图', '素材', '废弃', '页面', '文件'];
export const PLATFORMS = ['PC', '移动', '通用'];
export const THEMES = ['亮', '暗'];
// Purposes that should not be treated as pages to implement.
export const NON_IMPLEMENTATION_PURPOSES = ['说明', '纯样式', '废弃'];

const PLATFORM_TOKENS = new Map([
  ['pc', 'PC'], ['desktop', 'PC'], ['web', 'PC'], ['桌面', 'PC'], ['电脑', 'PC'],
  ['h5', '移动'], ['mobile', '移动'], ['app', '移动'], ['移动', '移动'],
  ['小程序', '移动'], ['ios', '移动'], ['android', '移动'], ['安卓', '移动'],
]);

const THEME_TOKENS = new Map([
  ['dark', '暗'], ['暗黑', '暗'], ['暗色', '暗'], ['夜间', '暗'], ['night', '暗'],
  ['light', '亮'], ['亮色', '亮'], ['白天', '亮'],
]);

// Ordered: first match wins. 纯样式 before 说明 so "样式规范" is a style
// guide, not a spec page; 废弃 first so archived copies of anything lose.
const PURPOSE_KEYWORDS = [
  ['废弃', ['废弃', '归档', 'archive', 'archived', 'deprecated', '备份', '旧版', 'old version']],
  ['纯样式', ['纯样式', '样式规范', 'style guide', 'styleguide', 'design token', 'tokens', '色板', '字体规范', '颜色规范', '间距规范']],
  ['说明', ['说明', '规范', '文档', '标注', '备注', 'guide', 'spec', 'readme', 'notes', 'annotation']],
  ['流程图', ['流程', 'flow', '交互图', '时序']],
  ['素材', ['素材', '切图', 'assets', 'icons', '图标库', '图片库']],
  ['组件', ['组件', 'component', 'components']],
];

function segmentsOf(name) {
  return String(name ?? '')
    .split(/[/|｜·]/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function tokenKey(segment) {
  return segment.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
}

function matchKeyword(nameLower) {
  for (const [purpose, keywords] of PURPOSE_KEYWORDS) {
    const hit = keywords.find((keyword) => nameLower.includes(keyword));
    if (hit) return { purpose, keyword: hit };
  }
  return null;
}

function platformFromWidth(width) {
  if (!Number.isFinite(width) || width <= 0) return null;
  if (width >= 1024) return 'PC';
  if (width >= 320 && width <= 600) return '移动';
  return null;
}

/**
 * Classify one catalog entry.
 * @param {{name?: string, type?: string, width?: number, height?: number}} entry
 * @returns {{purpose: string, platform: string, theme: string, state: string,
 *   group: string, confidence: 'high'|'medium'|'low', reason: string}}
 */
export function classifyDesign(entry = {}) {
  const name = String(entry.name ?? '').trim();
  const type = String(entry.type ?? 'frame').toLowerCase();
  const width = Number(entry.width);
  const reasons = [];

  if (type === 'file') {
    return { purpose: '文件', platform: '通用', theme: '亮', state: '', group: name, confidence: 'high', reason: 'type=file' };
  }
  if (type === 'page') {
    return { purpose: '页面', platform: '通用', theme: '亮', state: '', group: name, confidence: 'high', reason: 'type=page' };
  }

  const segments = segmentsOf(name);
  let platform = null;
  let theme = null;
  const rest = [];
  for (const segment of segments) {
    const key = tokenKey(segment);
    if (!platform && PLATFORM_TOKENS.has(key)) {
      platform = PLATFORM_TOKENS.get(key);
      reasons.push(`name platform "${segment}"`);
      continue;
    }
    if (!theme && THEME_TOKENS.has(key)) {
      theme = THEME_TOKENS.get(key);
      reasons.push(`name theme "${segment}"`);
      continue;
    }
    rest.push(segment);
  }
  // Theme/platform words may also trail inside a segment, e.g. "Login Dark".
  if (!theme) {
    const tail = tokenKey(rest[rest.length - 1] ?? '').split(' ').pop();
    if (THEME_TOKENS.has(tail) && rest.length > 0) {
      theme = THEME_TOKENS.get(tail);
      reasons.push(`name theme suffix "${tail}"`);
      rest[rest.length - 1] = rest[rest.length - 1].replace(new RegExp(`[\\s_-]*${tail}$`, 'i'), '').trim() || rest[rest.length - 1];
    }
  }

  if (!platform) {
    platform = platformFromWidth(width);
    if (platform) reasons.push(`width ${Math.round(width)} -> ${platform}`);
  }
  if (!platform) {
    platform = '通用';
    reasons.push('no platform signal');
  }
  if (!theme) theme = '亮';

  const group = rest[0] ?? name;
  const state = rest.slice(1).join(' / ');

  let purpose;
  let purposeCertain = false;
  if (type === 'component') {
    purpose = '组件';
    purposeCertain = true;
    reasons.push('type=component');
  } else {
    const hit = matchKeyword(name.toLowerCase());
    if (hit) {
      purpose = hit.purpose;
      purposeCertain = true;
      reasons.push(`keyword "${hit.keyword}" -> ${hit.purpose}`);
    } else if (state) {
      purpose = '状态变体';
      reasons.push('extra name segment treated as state');
    } else {
      purpose = '实现页';
      reasons.push('default implementation page');
    }
  }

  const platformCertain = reasons.some((reason) => reason.startsWith('name platform'));
  const confidence = purposeCertain && platformCertain
    ? 'high'
    : purposeCertain || platformCertain || platform !== '通用'
      ? 'medium'
      : 'low';

  return { purpose, platform, theme, state, group, confidence, reason: reasons.join('; ') };
}

/**
 * Apply a manual correction stored in the catalog. A previous entry whose
 * classificationSource is "manual" (or which carries an `override` object)
 * keeps its corrected fields across re-sync.
 */
export function applyClassificationOverride(classification, previous) {
  if (!previous) return { ...classification, classificationSource: 'auto' };
  const override = previous.override && typeof previous.override === 'object' ? previous.override : null;
  const manual = previous.classificationSource === 'manual' ? previous : null;
  const source = override ?? manual;
  if (!source) return { ...classification, classificationSource: 'auto' };
  const merged = { ...classification };
  for (const field of ['purpose', 'platform', 'theme', 'state', 'group']) {
    if (typeof source[field] === 'string' && source[field].trim()) merged[field] = source[field].trim();
  }
  return { ...merged, confidence: 'high', reason: 'manual override', classificationSource: 'manual' };
}

function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/**
 * Render the human/agent-readable index (.figma-mcp/index.md) from catalog
 * designs. Grouped by business group so PC/mobile/light/dark/state variants
 * of one page sit together.
 */
export function renderIndexMarkdown(catalog) {
  const designs = Array.isArray(catalog?.designs) ? catalog.designs : [];
  const frames = designs.filter((design) => design.type !== 'page' && design.type !== 'file');
  const byGroup = new Map();
  for (const design of frames) {
    const group = design.group || design.name;
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(design);
  }

  const lines = [
    '# Figma 设计稿索引',
    '',
    `更新时间：${catalog?.updatedAt ?? '未知'} · 共 ${frames.length} 个画板 / ${byGroup.size} 组`,
    '',
    '分类由画板命名与尺寸自动推断（confidence=low 的先人工确认）；在 catalog.json 里把某条的',
    '`classificationSource` 改为 `manual` 并修正字段，重新 sync 时不会被覆盖。',
    '',
    '| 画板 | 用途 | 平台 | 主题 | 状态 | 尺寸 | 置信度 | node-id |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const [group, items] of [...byGroup.entries()].sort(([a], [b]) => a.localeCompare(b, 'zh-Hans-CN'))) {
    lines.push(`| **${escapeCell(group)}** | | | | | | | |`);
    for (const design of items) {
      const size = design.width && design.height ? `${Math.round(design.width)}×${Math.round(design.height)}` : '—';
      lines.push(`| ${escapeCell(design.name)} | ${escapeCell(design.purpose ?? '—')} | ${escapeCell(design.platform ?? '—')} | ${escapeCell(design.theme ?? '—')} | ${escapeCell(design.state || '—')} | ${size} | ${escapeCell(design.confidence ?? '—')} | \`${escapeCell(design.id)}\` |`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
