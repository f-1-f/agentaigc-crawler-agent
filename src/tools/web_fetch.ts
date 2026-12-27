import axios from 'axios';
import * as cheerio from 'cheerio';
import type { Tool } from '../core/tool';
import {
  effectiveTimeout,
  getCurrentQuestion,
  getFetchOutcome,
  recordFetchOutcome,
  recordFetchDomainFailure,
  getFetchDomainFailureCount,
  recordFetchedEvidence,
  findSearchEvidence,
  findRelatedSearchEvidence,
  getRemainingMs,
  type SearchEvidence,
} from '../core/runstate';

const FETCH_TIMEOUT_MS = 8000;
const MAX_CONTENT_CHARS = 32000;
const FOCUS_EXCERPT_CHARS = 12000;
const MIN_CANDIDATE_CHARS = 100;
const MIN_VALID_BODY_CHARS = 200;
const MIRROR_TIMEOUT_MS = 2500;
const FIRECRAWL_SCRAPE_TIMEOUT_MS = 5000;
let firecrawlScrapeCalls = 0;
const CHALLENGE_PATTERN =
  /access denied|just a moment|attention required|checking your browser|enable javascript and cookies|请稍后|验证码|安全验证|人机验证|访问被拒绝|访问过于频繁|cf-browser-verification|captcha/i;

const FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7',
  'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
};

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';

const ZHIHU_COUNT_FIELDS: Record<string, string> = {
  answer_count: '回答数',
  articles_count: '文章数',
  pins_count: '想法数',
  follower_count: '关注者数',
  voteup_count: '获赞数',
};

const JUNK_SELECTOR = [
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'svg',
  'nav',
  'footer',
  'header',
  'aside',
  'form',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '.ad',
  '.ads',
  '.advert',
  '.advertisement',
  '.sponsor',
  '.sidebar',
  '.menu',
  '.navbar',
  '.footer',
  '.breadcrumb',
].join(', ');

const BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, tr';

interface FocusTarget {
  label: string;
  number: string;
  unit?: string;
}

interface FocusMatch {
  label: string;
  excerpt: string;
}

function normalizeText(input: string): string {
  return input
    .replace(/ /g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function resolveHref(baseUrl: string | undefined, href: string | undefined): string {
  if (!href) return '';
  try {
    return new URL(href, baseUrl || 'http://localhost').href;
  } catch {
    return href;
  }
}

const PAGINATION_NEXT_TEXT = /^(下一页|下页|next(?:\s+page)?|›|»)$/i;
const PAGINATION_LAST_TEXT = /^(末页|尾页|last(?:\s+page)?|»»)$/i;

function readAnchorAttribute(attributes: string, pattern: RegExp): string {
  const match = pattern.exec(attributes);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? '';
}

function paginationKind(anchorText: string, rel: string, className: string): 'next' | 'last' | undefined {
  const relTokens = rel.toLowerCase().split(/\s+/);
  const classTokens = className.toLowerCase().split(/\s+/);
  const text = anchorText.trim().toLowerCase();
  if (relTokens.includes('next') || classTokens.includes('next') || PAGINATION_NEXT_TEXT.test(text)) return 'next';
  if (relTokens.includes('last') || classTokens.includes('last') || PAGINATION_LAST_TEXT.test(text)) return 'last';
  return undefined;
}

/** 从原始 HTML 提取下一页/末页链接；这是列表统计类任务收敛分页的通用信号。 */
function extractPaginationLinks(html: string, baseUrl: string): { next?: string; last?: string } {
  const links: { next?: string; last?: string } = {};
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const hrefPattern = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
  const relPattern = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
  const classPattern = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

  let anchor: RegExpExecArray | null;
  while ((anchor = anchorPattern.exec(html)) !== null) {
    const attributes = anchor[1] ?? '';
    const href = readAnchorAttribute(attributes, hrefPattern);
    if (!href) continue;
    const text = (anchor[2] ?? '').replace(/<[^>]*>/g, ' ');
    const kind = paginationKind(text, readAnchorAttribute(attributes, relPattern), readAnchorAttribute(attributes, classPattern));
    if (!kind) continue;
    const resolved = resolveHref(baseUrl, href);
    if (/^https?:\/\//i.test(resolved) && !links[kind]) links[kind] = resolved;
  }

  const linkPattern = /<link\b([^>]*)\/?>/gi;
  let linkTag: RegExpExecArray | null;
  while ((linkTag = linkPattern.exec(html)) !== null) {
    const attributes = linkTag[1] ?? '';
    const href = readAnchorAttribute(attributes, hrefPattern);
    if (!href) continue;
    const kind = paginationKind('', readAnchorAttribute(attributes, relPattern), readAnchorAttribute(attributes, classPattern));
    if (!kind) continue;
    const resolved = resolveHref(baseUrl, href);
    if (/^https?:\/\//i.test(resolved) && !links[kind]) links[kind] = resolved;
  }

  return links;
}

function formatPaginationLinks(links: { next?: string; last?: string }): string {
  const lines: string[] = [];
  if (links.next) lines.push(`Next page: ${links.next}`);
  if (links.last) lines.push(`Last page: ${links.last}`);
  return lines.length > 0 ? `\n\n${lines.join('\n')}` : '';
}

const LINK_STOP_RE =
  /^(请问|帮我|帮忙|查询|搜索|一下|是什么|是多少|多少|哪个|哪些|谁|如何|怎么|为什么|页面|项目|说明|来源|官方|官网|新闻|资料|个人|日期|回答|问题|数量|博主|结果|公告|大学|学院|what|which|who|how|many|much|when|year|date|number|name|source|official|news|report|result|page|profile)$/i;

/** 抽取同域内与题目主题相近的站内导航/详情链接，避免正文压缩后漏掉列表页 */
function extractRelevantInternalLinks(html: string, baseUrl: string, question: string): string {
  let baseHost = '';
  try {
    baseHost = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    baseHost = '';
  }

  const tokens = [...new Set(
    (question.toLowerCase().match(/[a-z][a-z0-9-]{2,}|[一-鿿]{2,}/g) ?? []),
  )].filter((token) => token.length >= 2 && !LINK_STOP_RE.test(token));

  const $ = cheerio.load(html);
  const candidates: Array<{ text: string; url: string; score: number }> = [];
  const seen = new Set<string>();

  $('a[href]').each((_, element) => {
    const anchor = $(element);
    const href = resolveHref(baseUrl, anchor.attr('href'));
    const text = anchor.text().replace(/\s+/g, ' ').trim();
    if (!href || href.startsWith('javascript:') || !text) return;

    let host = '';
    try {
      host = new URL(href).hostname.toLowerCase();
    } catch {
      return;
    }
    if (baseHost && host !== baseHost) return;

    const lowerText = text.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (lowerText.includes(token)) score += 2;
    }
    if (/通知|公告|新闻|列表|学术报告|论文|主页|频道|简介|培养|招生|项目/.test(text)) score += 1;
    if (score < 3) return;

    const key = `${host}${href}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ text: text.slice(0, 80), url: href, score });
  });

  candidates.sort((a, b) => b.score - a.score);
  const lines = candidates.slice(0, 8).map((item) => `- ${item.text} [${item.url}]`);
  return lines.length > 0 ? `\n\n候选站内相关链接：\n${lines.join('\n')}` : '';
}

/** 保留官方链接与表格行列，避免抽取正文时丢失公告、名录详情和财务科目 */
function enhanceHtml($: cheerio.CheerioAPI, baseUrl?: string): void {
  $('a').each((_, element) => {
    const anchor = $(element);
    const href = resolveHref(baseUrl, anchor.attr('href'));
    const text = anchor.text().trim();
    if (!href || href.startsWith('javascript:')) return;
    anchor.replaceWith($(`<span>${text ? `${text} [${href}]` : `[${href}]`}</span>`));
  });

  $('tr').each((_, element) => {
    const row = $(element);
    const cells = row
      .find('th, td')
      .map((__, cell) => $(cell).text().replace(/\s+/g, ' ').trim())
      .get()
      .filter(Boolean);
    if (cells.length > 1) row.replaceWith(`<p>${cells.join(' | ')}</p>`);
  });
}

/** 优先取指定标签的正文，保留块级元素之间的换行 */
function extractBySelector($: cheerio.CheerioAPI, selector: string, baseUrl?: string): string {
  const node = $(selector).first();
  if (node.length === 0) return '';

  enhanceHtml($, baseUrl);
  node.find('br').replaceWith('\n');
  node.find(BLOCK_SELECTOR).append('\n');
  return normalizeText(node.text());
}

/** 超出上限时优先在句子末尾截断，避免把句子从中间切断 */
function truncateAtSentence(input: string, maxChars: number): string {
  if (input.length <= maxChars) return input;

  const candidate = input.slice(0, maxChars);
  const boundaries = ['。', '！', '？', '；', '.', '!', '?', ';', '\n'];

  let boundary = -1;
  for (const mark of boundaries) {
    const index = candidate.lastIndexOf(mark);
    if (index > boundary) boundary = index;
  }

  if (boundary >= maxChars * 0.5) {
    return candidate.slice(0, boundary + 1).trim();
  }

  const space = candidate.lastIndexOf(' ');
  if (space >= maxChars * 0.8) {
    return candidate.slice(0, space).trim();
  }

  return candidate.trim();
}

const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function chineseToArabic(input: string): string {
  if (/^\d+$/.test(input)) return input;
  if (!/[十百]/.test(input)) {
    let value = '';
    for (const ch of input) {
      if (CHINESE_DIGITS[ch] === undefined) return input;
      value += String(CHINESE_DIGITS[ch]);
    }
    return value || input;
  }

  let total = 0;
  let current = 0;
  for (const ch of input) {
    if (ch === '十') {
      total += (current || 1) * 10;
      current = 0;
    } else if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
    } else if (CHINESE_DIGITS[ch] !== undefined) {
      current = CHINESE_DIGITS[ch];
    } else {
      return input;
    }
  }
  return String(total + current);
}

function extractFocusTargets(text: string): FocusTarget[] {
  const targets: FocusTarget[] = [];
  const seen = new Set<string>();
  const add = (number: string, unit?: string, label?: string) => {
    const key = `${number}:${unit ?? ''}`;
    if (!number || seen.has(key)) return;
    seen.add(key);
    targets.push({ label: label ?? `第${number}${unit ?? ''}`, number, unit });
  };

  const cnPattern = /第\s*([0-9]+|[零〇一二两三四五六七八九十百]+)\s*(项|章|节|条|款|篇|部分|点|题|回|幕)/g;
  let match: RegExpExecArray | null;
  while ((match = cnPattern.exec(text)) !== null) {
    add(chineseToArabic(match[1]), match[2], match[0].replace(/\s+/g, ''));
  }

  const enPattern = /\b(item|section|chapter|article|clause|part|step|question)\s*#?\s*(\d+)\b/gi;
  while ((match = enPattern.exec(text)) !== null) {
    add(match[2], undefined, match[0].replace(/\s+/g, ' '));
  }

  return targets;
}

function lineStartsHeading(line: string, number: string): boolean {
  const trimmed = line.trim().replace(/^#+\s*/, '');
  if (!trimmed) return false;
  const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`^第\\s*${escaped}\\s*(项|章|节|条|款|篇|部分|点|题|回|幕)`).test(trimmed)) {
    return true;
  }
  if (
    new RegExp(`^(?:chapter|section|article|part|item|clause)\\s+${escaped}\\b`, 'i').test(trimmed)
  ) {
    return true;
  }
  if (new RegExp(`^${escaped}\\s*$`).test(trimmed)) return true;
  if (new RegExp(`^${escaped}\\s*[.、:：)）](?!\\d)\\s*\\S`).test(trimmed)) return true;
  if (new RegExp(`^${escaped}\\s+\\S`).test(trimmed)) return true;
  return false;
}

function isTopLevelHeading(line: string): boolean {
  const trimmed = line.trim().replace(/^#+\s*/, '');
  if (!trimmed) return false;
  if (/^第\s*[0-9零〇一二两三四五六七八九十百]+\s*(项|章|节|条|款|篇|部分)/.test(trimmed)) {
    return true;
  }
  if (/^(?:chapter|section|article|part|item|clause)\s+\d+\b/i.test(trimmed)) return true;
  if (/^\d+\s*$/.test(trimmed)) return true;
  if (/^\d+\s*[.、:：)）](?!\d)\s*\S/.test(trimmed)) return true;
  if (/^\d+\s+\S/.test(trimmed)) return true;
  return false;
}

function locateFocus(text: string, targets: FocusTarget[]): FocusMatch | undefined {
  if (targets.length === 0) return undefined;
  const lines = text.split('\n');

  for (const target of targets) {
    for (let index = 0; index < lines.length; index++) {
      if (!lineStartsHeading(lines[index], target.number)) continue;

      const collected: string[] = [];
      let chars = 0;
      for (let cursor = index; cursor < lines.length; cursor++) {
        const line = lines[cursor];
        if (cursor > index && isTopLevelHeading(line)) break;
        collected.push(line);
        chars += line.length + 1;
        if (chars >= FOCUS_EXCERPT_CHARS) break;
      }

      const excerpt = truncateAtSentence(collected.join('\n').trim(), FOCUS_EXCERPT_CHARS);
      if (excerpt) return { label: target.label, excerpt };
    }
  }

  // 标题行未命中时，退化为正文内关键词窗口定位
  for (const target of targets) {
    const needle = target.label.toLowerCase();
    const lower = text.toLowerCase();
    const index = lower.indexOf(needle);
    if (index < 0) continue;
    const start = Math.max(0, index - 300);
    const window = text.slice(start, start + FOCUS_EXCERPT_CHARS);
    return { label: target.label, excerpt: truncateAtSentence(window.trim(), FOCUS_EXCERPT_CHARS) };
  }

  return undefined;
}

function failureReason(error: any): string {
  const status = error?.response?.status;
  if (status) return `HTTP ${status}`;
  const code = error?.code;
  const message = String(error?.message ?? error);
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout/i.test(message)) {
    return '请求超时';
  }
  return message;
}

/** 404/410/认证失败等永久性错误不必再走镜像或缓存 Bing，避免浪费限时预算。 */
function isPermanentFetchError(error: any): boolean {
  const status = Number(error?.response?.status ?? 0);
  if ([400, 401, 404, 410, 413, 451].includes(status)) return true;
  const code = String(error?.code ?? '');
  return ['ENOTFOUND', 'EAI_NONAME', 'ERR_INVALID_URL'].includes(code);
}

function extractMediaRefs($: cheerio.CheerioAPI, baseUrl?: string): string {
  const refs: string[] = [];
  const seen = new Set<string>();
  const push = (value: string) => {
    const trimmed = value.replace(/\s+/g, ' ').trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      refs.push(trimmed);
    }
  };

  $('img').each((_, element) => {
    const $element = $(element);
    const src = resolveHref(baseUrl, $element.attr('src'));
    const alt = $element.attr('alt')?.trim() ?? '';
    if (src || alt) push(`[图片] ${alt ? `alt=${alt}; ` : ''}src=${src}`);
  });

  $('svg').each((_, element) => {
    const text = $(element).text().replace(/\s+/g, ' ').trim();
    if (/\d/.test(text) && text.length >= 10) push(`[SVG图表文本] ${text.slice(0, 1000)}`);
  });

  $('script').each((_, element) => {
    const text = $(element).text().replace(/\s+/g, ' ').trim();
    if (
      /vega|altair|vlSpec|"values"|mark\s*:|data\s*:|epoch|weight\s*decay/i.test(text) &&
      /\d/.test(text)
    ) {
      push(`[嵌入式图表数据] ${text.slice(0, 1500)}`);
    }
  });

  return refs.slice(0, 12).join('\n');
}

const JSON_RELEVANT_RE =
  /age|年龄|location|所在地|city|province|country|region|birthday|birth|nickname|signature|bio|简介|title|content|text|created|time|date|author|first|name|like|comment|share|image|img|pic|cover|video|url|source|frame|layout|token|ratio|percent|filter|remove|epoch|accuracy|weight|decay/i;

function extractStructuredEvidence(raw: string, question: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return '';

  let data: unknown;
  try {
    data = JSON.parse(trimmed) as unknown;
  } catch {
    return '';
  }

  const questionTokens = [
    ...new Set(
      question
        .toLowerCase()
        .match(/[a-z][a-z0-9-]{2,}|[一-鿿]{2,}/g) ?? [],
    ),
  ].filter((token) => token.length >= 2);

  const rows: string[] = [];
  const seen = new Set<string>();
  const push = (path: string, value: unknown) => {
    const scalar = String(value ?? '').trim();
    if (!scalar || scalar === 'null' || scalar === '[]' || scalar === '{}') return;
    const combined = `${path} ${scalar}`;
    const relevant =
      JSON_RELEVANT_RE.test(combined) || questionTokens.some((token) => combined.toLowerCase().includes(token));
    if (!relevant) return;
    const row = `${path}=${scalar}`.slice(0, 240);
    if (!seen.has(row)) {
      seen.add(row);
      rows.push(row);
    }
  };

  const walk = (node: unknown, path: string, depth: number): void => {
    if (depth > 6 || rows.length >= 80) return;
    if (Array.isArray(node)) {
      node.slice(0, 20).forEach((item, index) => walk(item, `${path}[${index}]`, depth + 1));
      return;
    }
    if (node && typeof node === 'object') {
      Object.entries(node as Record<string, unknown>)
        .slice(0, 50)
        .forEach(([key, value]) => walk(value, path ? `${path}.${key}` : key, depth + 1));
      return;
    }
    push(path, node);
  };

  walk(data, '', 0);
  return rows.join('\n');
}

function extractReadableText(raw: string, baseUrl?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/<html[\s>]|<body[\s>]|<article[\s>]|<main[\s>]|<div[\s>]|<p[\s>]/i.test(trimmed)) {
    const $ = cheerio.load(trimmed);
    const media = extractMediaRefs($, baseUrl);
    $(JUNK_SELECTOR).remove();

    let text = '';
    for (const selector of ['article', 'main', '[role="main"]']) {
      const extracted = extractBySelector($, selector, baseUrl);
      if (extracted.length >= MIN_CANDIDATE_CHARS) {
        text = extracted;
        break;
      }
    }
    if (!text) text = extractBySelector($, 'body', baseUrl);

    if (media) text = `${text}\n\n【页面图片/图表/SVG/嵌入式数据引用】\n${media}`.trim();
    return text;
  }
  return normalizeText(
    trimmed
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\n{3,}/g, '\n\n'),
  );
}

function isChallengePage(raw: string, text: string): boolean {
  return CHALLENGE_PATTERN.test(text) || CHALLENGE_PATTERN.test(raw);
}

/** 校验提取正文；空正文/过短/挑战页/封禁页均抛出可回退错误 */
function extractUsableText(raw: string, label: string, baseUrl?: string): string {
  const text = extractReadableText(raw, baseUrl);
  if (!text || text.length < MIN_VALID_BODY_CHARS) {
    throw new Error(`${label}正文为空或过短（${text.length}字）`);
  }
  const replacementCount = (text.match(/�/g) ?? []).length;
  if (replacementCount > Math.max(2, Math.floor(text.length / 50))) {
    throw new Error(`${label}页面编码无法识别`);
  }
  if (isChallengePage(raw, text)) {
    throw new Error(`${label}返回挑战页或封禁页`);
  }
  return text;
}

function unwrapJinaUrl(url: string): string {
  const trimmed = url.trim();
  const match = /^https?:\/\/r\.jina\.ai\/(https?:\/\/.+)$/i.exec(trimmed);
  return match ? match[1] : trimmed;
}

const KEYWORD_STOP_RE =
  /^(请问|帮我|帮忙|查询|搜索|一下|是什么|是多少|多少个|多少|哪个|哪些|谁|是谁|如何|怎么|为什么|截止到|截止|截至|目前|现在|提出者|提出|页面|项目|说明|来源|官方|官网|新闻|报道|资料|个人|毕业|财报|年度|中期|日期|回答|问题|数量|博主|网络|观点|索引|列入|决议|扩展|范围|结果|公告|港股|股票|费用|美元|业绩|大学|学历|本科|硕士|博士|回答数|问题|people|profile|source|official|news|report|result|page|project|description|year|date|number|name|what|which|who|how|many|much)$/i;

function locateKeywordWindow(text: string, question: string): FocusMatch | undefined {
  const tokens = [...new Set(
    (question.toLowerCase().match(/[a-z][a-z0-9-]{2,}|[一-鿿]{2,}/g) ?? []).filter(
      (token) => token.length >= 2 && !KEYWORD_STOP_RE.test(token),
    ),
  )];
  if (tokens.length === 0) return undefined;

  const lines = text.split(/\n+/);
  const scored = lines
    .map((line, index) => {
      const lower = line.toLowerCase();
      let score = 0;
      for (const token of tokens) {
        if (lower.includes(token)) score += 2;
      }
      if (/\d/.test(line)) score += 1;
      return { line, index, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return undefined;

  const picked: string[] = [];
  const used = new Set<number>();
  for (const entry of scored.slice(0, 6)) {
    for (let cursor = Math.max(0, entry.index - 1); cursor <= Math.min(lines.length - 1, entry.index + 1); cursor += 1) {
      if (!used.has(cursor)) {
        used.add(cursor);
        picked.push(lines[cursor]);
      }
    }
  }

  return {
    label: '题目相关字段',
    excerpt: truncateAtSentence(picked.join('\n').trim(), FOCUS_EXCERPT_CHARS),
  };
}

function buildPageEvidence(url: string, text: string, focusHint: string): string {
  const question = [focusHint, getCurrentQuestion()].filter(Boolean).join('\n');
  let recordedText = text;

  const target = locateFocus(text, extractFocusTargets(question));
  if (target) {
    recordedText = target.excerpt;
    const header = `【已定位到“${target.label}”所在段落，请优先依据此段回答】\n`;
    const restHeader = '\n\n【网页其余正文节选】\n';
    const remaining = MAX_CONTENT_CHARS - header.length - target.excerpt.length - restHeader.length;
    const rest = remaining > 500 ? truncateAtSentence(text, remaining) : '';
    recordFetchedEvidence(url, recordedText);
    return `${header}${target.excerpt}${rest ? restHeader + rest : ''}`;
  }

  const keyword = locateKeywordWindow(text, question);
  if (keyword) {
    recordedText = keyword.excerpt;
    const header = `【已按题目关键词定位到相关字段，请优先依据此段回答】\n`;
    const restHeader = '\n\n【网页其余正文节选】\n';
    const remaining = MAX_CONTENT_CHARS - header.length - keyword.excerpt.length - restHeader.length;
    const rest = remaining > 500 ? truncateAtSentence(text, remaining) : '';
    recordFetchedEvidence(url, recordedText);
    return `${header}${keyword.excerpt}${rest ? restHeader + rest : ''}`;
  }

  recordFetchedEvidence(url, recordedText);
  return truncateAtSentence(text, MAX_CONTENT_CHARS);
}

function detectCharset(buffer: Buffer, contentType: string): string {
  const headerMatch = /charset=([\w-]+)/i.exec(contentType || '');
  if (headerMatch) return headerMatch[1].toLowerCase();

  const head = buffer.subarray(0, Math.min(4096, buffer.length)).toString('latin1');
  const metaMatch =
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) ||
    /<meta[^>]+content=["'][^"']*charset=([\w-]+)/i.exec(head);
  return metaMatch ? metaMatch[1].toLowerCase() : 'utf-8';
}

function decodeResponseBody(buffer: Buffer, contentType: string): string {
  const charset = detectCharset(buffer, contentType);
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

function fetchRaw(url: string, timeoutMs: number): Promise<string> {
  return axios
    .get(url, {
      timeout: timeoutMs,
      headers: FETCH_HEADERS,
      maxRedirects: 5,
      maxContentLength: 10 * 1024 * 1024,
      responseType: 'arraybuffer',
    })
    .then((response) => {
      const buffer = Buffer.from(response.data as ArrayBuffer);
      const contentType = String(response.headers['content-type'] ?? '');
      return decodeResponseBody(buffer, contentType);
    });
}

function mobileUrlVariants(url: string): Array<{ url: string; label: string }> {
  const variants: Array<{ url: string; label: string }> = [];
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    if (/^www\./i.test(host)) {
      const mobile = new URL(url);
      mobile.hostname = host.replace(/^www\./i, 'm.');
      variants.push({ url: mobile.toString(), label: '移动版' });
    } else if (!/^m\./i.test(host)) {
      const mobile = new URL(url);
      mobile.hostname = `m.${host}`;
      variants.push({ url: mobile.toString(), label: '移动版' });
    }
  } catch {
    // 非法 URL 跳过移动版候选
  }
  return variants;
}

async function fetchBingCache(url: string): Promise<string> {
  const timeout = effectiveTimeout(MIRROR_TIMEOUT_MS, 200);
  if (timeout < 800) throw new Error('时间预算不足');
  const html = await fetchRaw(
    `https://www.bing.com/search?q=${encodeURIComponent(`cache:${url}`)}`,
    timeout,
  );
  const $ = cheerio.load(html);
  const cacheHref =
    $('a[href*="cc.bingj.com/cache.aspx"]').first().attr('href') ??
    $('a[href*="cache.aspx"]').first().attr('href') ??
    $('a[href*="webcache"]').first().attr('href');
  if (!cacheHref) throw new Error('未找到 Bing 缓存链接');
  const raw = await fetchRaw(cacheHref, effectiveTimeout(MIRROR_TIMEOUT_MS, 200));
  const text = extractReadableText(raw, cacheHref);
  if (text.length < 40) throw new Error('缓存正文为空');
  return text;
}

function firecrawlScrapeEnabled(): boolean {
  return !/^(0|false|no|off)$/i.test(process.env.FIRECRAWL_SCRAPE_ENABLED ?? '1');
}

function getFirecrawlApiKey(): string {
  return (process.env.FIRECRAWL_API_KEY ?? process.env.FIRECRAWL_KEY ?? '').trim();
}

function getFirecrawlBaseUrl(): string {
  return (
    process.env.FIRECRAWL_API_URL ??
    process.env.FIRECRAWL_BASE_URL ??
    'https://api.firecrawl.dev'
  )
    .trim()
    .replace(/\/+$/, '');
}

async function fetchViaJina(url: string): Promise<{ text: string; label: string }> {
  const timeout = effectiveTimeout(MIRROR_TIMEOUT_MS, 200);
  if (timeout < 800) throw new Error('时间预算不足');
  const raw = await fetchRaw(`https://r.jina.ai/${url}`, timeout);
  return { text: extractUsableText(raw, '文本抽取镜像'), label: '文本抽取镜像' };
}

function extractFirecrawlScrapeMarkdown(body: unknown): string {
  const record = (body as Record<string, unknown>) ?? {};
  const payload =
    ((record.data as Record<string, unknown>)?.web as Record<string, unknown> | undefined) ??
    (record.data as Record<string, unknown> | undefined) ??
    record;
  if (typeof payload === 'string') return payload;
  const web = (payload?.web as Record<string, unknown> | undefined) ?? payload;
  return String(
    web?.markdown ?? web?.content ?? web?.text ?? web?.rawContent ?? payload?.markdown ?? '',
  );
}

async function fetchViaFirecrawl(url: string): Promise<{ text: string; label: string }> {
  const apiKey = getFirecrawlApiKey();
  const baseUrl = getFirecrawlBaseUrl();
  if (!apiKey && baseUrl === 'https://api.firecrawl.dev') {
    throw new Error('未配置 FIRECRAWL_API_KEY');
  }
  if (!firecrawlScrapeEnabled()) throw new Error('Firecrawl Scrape 已通过 FIRECRAWL_SCRAPE_ENABLED=0 关闭');
  const scrapeBudget = Math.max(1, Number(process.env.FIRECRAWL_SCRAPE_LIMIT ?? 2));
  if (firecrawlScrapeCalls >= scrapeBudget) {
    throw new Error(`Firecrawl scrape 本次运行预算已用完（${scrapeBudget} 次）`);
  }
  firecrawlScrapeCalls += 1;
  const timeout = effectiveTimeout(FIRECRAWL_SCRAPE_TIMEOUT_MS, 200);
  if (timeout < 800) throw new Error('时间预算不足');

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let lastError: unknown;
  for (const endpoint of ['/v2/scrape', '/v1/scrape']) {
    try {
      const response = await axios.post(
        `${baseUrl}${endpoint}`,
        {
          url: unwrapJinaUrl(url),
          formats: ['markdown'],
          onlyMainContent: true,
        },
        {
          timeout,
          headers,
          maxRedirects: 5,
          maxContentLength: 10 * 1024 * 1024,
        },
      );
      if (response.status >= 400) throw new Error(`Firecrawl HTTP ${response.status}`);

      const body = response.data;
      if (body && body.success === false) {
        throw new Error(`Firecrawl 抓取失败：${body.error ?? '未知错误'}`);
      }
      const raw = extractFirecrawlScrapeMarkdown(body);
      if (!raw.trim()) throw new Error('Firecrawl 正文为空或过短（0字）');

      return { text: extractUsableText(raw, 'Firecrawl'), label: 'Firecrawl' };
    } catch (error: unknown) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function fetchViaMirror(url: string): Promise<{ text: string; label: string } | undefined> {
  try {
    return await fetchViaJina(url);
  } catch {
    // jina 失败或返回错误页，继续走 Firecrawl
  }
  try {
    return await fetchViaFirecrawl(url);
  } catch {
    // Firecrawl 也失败，继续尝试移动版/Bing 缓存
  }

  const candidates: Array<{ url: string; label: string }> = mobileUrlVariants(url);
  const tasks: Array<Promise<{ text: string; label: string }>> = candidates.map(
    async (candidate) => {
      const timeout = effectiveTimeout(MIRROR_TIMEOUT_MS, 200);
      if (timeout < 800) throw new Error('时间预算不足');
      const raw = await fetchRaw(candidate.url, timeout);
      return { text: extractUsableText(raw, candidate.label, candidate.url), label: candidate.label };
    },
  );
  tasks.push(
    fetchBingCache(url).then((text) => ({ text, label: 'Bing 缓存' })),
  );

  try {
    return await Promise.any(tasks);
  } catch {
    return undefined;
  }
}

async function lookupBingEvidence(url: string): Promise<SearchEvidence[]> {
  if (getRemainingMs() < 1500) return [];
  try {
    const timeout = effectiveTimeout(4000, 200);
    if (timeout < 800) return [];
    const html = await fetchRaw(`https://www.bing.com/search?q=${encodeURIComponent(url)}`, timeout);
    const $ = cheerio.load(html);
    const items: SearchEvidence[] = [];
    $('li.b_algo').each((_, element) => {
      if (items.length >= 3) return false;
      const block = $(element);
      const anchor = block.find('h2 a').first();
      const href = (anchor.attr('href') ?? '').trim();
      const title = block.find('h2').first().text().replace(/\s+/g, ' ').trim() || href;
      const snippet = block.find('.b_caption p').first().text().replace(/\s+/g, ' ').trim();
      if (!title && !snippet) return;
      items.push({
        title,
        url: /^https?:\/\//i.test(href) ? href : url,
        snippet,
        query: 'bing-url-lookup',
      });
      return;
    });
    return items;
  } catch {
    return [];
  }
}

/** 403/超时/其它抓取失败：优先镜像恢复，否则用缓存/同 query 其它结果标题+摘要兜底 */
function buildSnippetFallback(
  url: string,
  reason: string,
  extraEvidence: SearchEvidence[] = [],
): string {
  const target = findSearchEvidence(url);
  const related = findRelatedSearchEvidence(url, 4);
  const merged: SearchEvidence[] = [];
  const seen = new Set<string>();
  for (const item of [target, ...related, ...extraEvidence]) {
    if (!item) continue;
    if (!item.title.trim() && !item.snippet.trim()) continue;
    const key = (item.url || item.title).toLowerCase().replace(/^https?:\/\/(?:www\.)?/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }

  if (merged.length > 0) {
    const lines = merged
      .slice(0, 4)
      .map(
        (item, index) =>
          `${index + 1}. 标题：${item.title || '（无标题）'}\n   链接：${item.url || url}\n   搜索摘要：${item.snippet || '（无摘要）'}`,
      )
      .join('\n');
    const header = target
      ? `【抓取失败：${reason}，已立即降级为搜索结果证据（禁止重复抓取该 URL）】`
      : `【抓取失败：${reason}，URL 未缓存且镜像/移动版均失败，已合并同一 query 下其它结果 title+snippet 作为证据（禁止重复抓取该 URL）】`;
    return (
      `${header}\n${lines}\n` +
      '请直接依据以上标题和摘要作答，或改用其它搜索结果 URL / 新关键词交叉验证。'
    );
  }

  return (
    `【抓取失败：${reason}】未找到该 URL 的搜索结果摘要缓存，也未能从镜像或同 query 结果中获得证据。` +
    '请勿重复抓取同一 URL；请改用新的搜索关键词或其它搜索结果 URL，基于已有摘要作答。'
  );
}

async function buildFailureResult(
  url: string,
  reason: string,
  focusHint: string,
  retryable = true,
): Promise<string> {
  const cached = findSearchEvidence(url);
  if (retryable && getRemainingMs() > 2500) {
    const mirror = await fetchViaMirror(url);
    if (mirror) {
      const body = buildPageEvidence(url, mirror.text, focusHint);
      return `【原站点抓取失败：${reason}，已通过${mirror.label}获取可读正文】\n${body}`;
    }
  }
  if (retryable && !cached && getRemainingMs() > 1000) {
    const extra = await lookupBingEvidence(url);
    if (extra.length > 0) {
      return buildSnippetFallback(url, reason, extra);
    }
  }
  return buildSnippetFallback(url, reason);
}

function zhihuMemberToken(rawUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/(^|\.)zhihu\.com$/i.test(u.hostname)) return null;
  const match =
    u.pathname.match(/^\/(?:people|org)\/([^/]+)\/?$/i) ??
    u.pathname.match(/^\/api\/v4\/members\/([^/]+)\/?$/i);
  if (!match?.[1] || match[1] === 'undefined') return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function cutoffEndFromQuestion(): Date | undefined {
  const question = getCurrentQuestion();
  if (!question) return undefined;
  const cn = question.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (cn) {
    return new Date(Number(cn[1]), Number(cn[2]) - 1, Number(cn[3]), 23, 59, 59);
  }
  const iso = question.match(/(20\d{2})-(\d{2})-(\d{2})/);
  if (iso) {
    return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), 23, 59, 59);
  }
  return undefined;
}

function zhihuHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': MOBILE_UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: `https://www.zhihu.com/people/${encodeURIComponent(token)}`,
  };
  const cookie = process.env.ZHIHU_COOKIE?.trim();
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function countZhihuAnswersAfterCutoff(
  token: string,
  cutoff: Date,
  headers: Record<string, string>,
): Promise<number> {
  let afterCutoff = 0;
  let offset = 0;
  for (let page = 0; page < 5; page += 1) {
    const url = `https://www.zhihu.com/api/v4/members/${encodeURIComponent(
      token,
    )}/answers?include=created_time&limit=20&offset=${offset}`;
    const response = await axios.get(url, {
      headers,
      timeout: Math.min(8000, getRemainingMs() - 200),
      maxRedirects: 0,
      responseType: 'json',
      validateStatus: (status) => status < 500,
    });
    if (response.status >= 400) {
      throw new Error(`知乎回答时间线接口 HTTP ${response.status}`);
    }
    const items = ((response.data as { data?: Array<{ created_time?: number }> })?.data) ?? [];
    if (items.length === 0) break;
    let reachedBeforeCutoff = false;
    for (const item of items) {
      const createdAtMs = Number(item.created_time) * 1000;
      if (!Number.isFinite(createdAtMs)) continue;
      if (createdAtMs > cutoff.getTime()) {
        afterCutoff += 1;
      } else {
        reachedBeforeCutoff = true;
        break;
      }
    }
    if (reachedBeforeCutoff || items.length < 20) break;
    offset += 20;
  }
  return afterCutoff;
}

async function fetchZhihuTopAnswers(
  token: string,
  headers: Record<string, string>,
): Promise<string[]> {
  const include =
    'data%5B*%5D.upvoted_count,data%5B*%5D.voteup_count,data%5B*%5D.reaction.statistics.like_count,data%5B*%5D.reaction.statistics.voteup_count,data%5B*%5D.question,data%5B*%5D.excerpt';
  const url = `https://www.zhihu.com/api/v4/members/${encodeURIComponent(
    token,
  )}/answers?include=${include}&order=votes&limit=20&offset=0`;
  const response = await axios.get(url, {
    headers,
    timeout: Math.min(8000, getRemainingMs() - 200),
    maxRedirects: 0,
    responseType: 'json',
    validateStatus: (status) => status < 500,
  });
  if (response.status >= 400) throw new Error(`知乎高赞回答接口 HTTP ${response.status}`);

  const items = ((response.data as { data?: unknown[] })?.data) ?? [];
  const ranked = items
    .map((item: any) => {
      const statistics = item?.reaction?.statistics ?? {};
      const up = Number(
        item?.upvoted_count ??
          item?.voteup_count ??
          statistics?.like_count ??
          statistics?.voteup_count ??
          0,
      );
      const question = item?.question ?? {};
      const title = String(question?.title ?? item?.title ?? '').trim();
      const excerpt = String(item?.excerpt ?? '').replace(/<[^>]+>/g, '').trim();
      return { up: Number.isFinite(up) ? up : 0, title, excerpt };
    })
    .filter((item) => item.title)
    .sort((a, b) => b.up - a.up)
    .slice(0, 3);

  return ranked.map(
    (item, index) =>
      `${index + 1}. 互动热度 ${item.up}：《${item.title}》${item.excerpt ? `；摘要：${item.excerpt.slice(0, 160)}` : ''}`,
  );
}

async function fetchZhihuMember(url: string): Promise<string | null> {
  const token = zhihuMemberToken(url);
  if (!token) return null;

  const include = Object.keys(ZHIHU_COUNT_FIELDS).join(',');
  const apiUrl = `https://www.zhihu.com/api/v4/members/${encodeURIComponent(token)}?include=${include}`;
  const headers = zhihuHeaders(token);

  try {
    const response = await axios.get(apiUrl, {
      headers,
      timeout: effectiveTimeout(FETCH_TIMEOUT_MS),
      maxRedirects: 0,
      responseType: 'json',
      validateStatus: (status) => status < 500,
    });
    if (response.status >= 400) return null;
    const member = response.data as Record<string, unknown>;
    if (!member || member.error || typeof member.name !== 'string') return null;

    let topAnswerLines: string[] = [];
    try {
      topAnswerLines = await fetchZhihuTopAnswers(token, headers);
    } catch {
      topAnswerLines = [];
    }

    const cutoff = cutoffEndFromQuestion();
    let adjustedAnswerCount: number | undefined;
    let cutoffTimelineAvailable = false;
    if (cutoff && typeof member.answer_count === 'number') {
      try {
        const afterCutoff = await countZhihuAnswersAfterCutoff(token, cutoff, headers);
        adjustedAnswerCount = Math.max(0, member.answer_count - afterCutoff);
        cutoffTimelineAvailable = true;
      } catch {
        adjustedAnswerCount = undefined;
        cutoffTimelineAvailable = false;
      }
    }

    const lines = [
      `知乎用户「${String(member.name)}」的公开资料`,
      '来源：知乎成员公开接口（页面正文被反爬拦截时改走此接口，计数与主页同源）',
    ];
    if (typeof member.headline === 'string' && member.headline.trim()) {
      lines.push(`简介：${member.headline.trim().slice(0, 120)}`);
    }
    for (const [field, label] of Object.entries(ZHIHU_COUNT_FIELDS)) {
      const value = member[field];
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      if (field === 'answer_count' && adjustedAnswerCount !== undefined) {
        lines.push(`${label}（按问题截止日调整）：${adjustedAnswerCount}`);
      } else if (field === 'answer_count' && cutoff && !cutoffTimelineAvailable) {
        lines.push(`${label}（实时；截止日后新增未能核验，未扣减）：${value}`);
      } else {
        lines.push(`${label}：${value}`);
      }
    }
    if (topAnswerLines.length > 0) {
      lines.push(
        '',
        '接口返回的回答标题与互动热度（用于辅助判断问题领域；公开接口未返回各回答赞同数，不能据此声称已按赞同数排序）：',
        ...topAnswerLines,
      );
    }
    lines.push('');
    lines.push(
      cutoff && !cutoffTimelineAvailable
        ? '口径提示：问题指定了截止日期，但回答时间线接口未登录或被拦截；以下回答数为实时值，未扣减截止日后新增条目，不能表述为已按截止日调整。'
        : '口径提示：若问题指定了截止日期，回答数已按截止日后新增条目扣减；其余计数字段为接口返回的实时值。',
    );
    return normalizeText(lines.join('\n'));
  } catch {
    return null;
  }
}

/**
 * web_fetch —— 抓取网页并提取可读正文。
 * 403/超时会立即降级返回对应搜索结果的 title+snippet，避免空转；
 * 同一 URL 本轮只抓取一次。
 */
export const webFetchTool: Tool = {
  name: 'web_fetch',
  description:
    '抓取指定网页并提取可读正文（优先 article/main，剔除导航/脚本/页脚/广告，支持长文最多 32000 字符）；' +
    '若目标站 403/超时会立即降级返回对应搜索结果的标题+摘要；同一 URL 本轮禁止重复抓取；' +
    '若问题涉及“第 N 项/章/节”等，可传 focus 或自动按原问题定位对应段落并优先返回',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '要抓取的完整 URL' },
      focus: {
        type: 'string',
        description: '可选：定位线索，如“第 6 项”“第3章”或原问题文本',
      },
    },
    required: ['url'],
  },

  async execute(args) {
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!url) return '参数错误：url 必须是非空字符串';
    const focusHint = typeof args.focus === 'string' ? args.focus.trim() : '';

    const previous = getFetchOutcome(url);
    if (previous !== undefined) {
      return (
        '【重复抓取拦截】该 URL 本轮已抓取过，禁止重复抓取。' +
        '请改用其它搜索结果 URL 或换关键词推进。\n' +
        previous.slice(0, 1500)
      );
    }

    const zhihuResult = await fetchZhihuMember(url);
    if (zhihuResult) {
      const result = buildPageEvidence(url, zhihuResult, focusHint);
      recordFetchOutcome(url, result);
      return result;
    }

    if (/\.pdf(?:\?|$)/i.test(url)) {
      try {
        const mirror = await fetchViaMirror(url);
        if (mirror) {
          const result = buildPageEvidence(url, mirror.text, focusHint);
          recordFetchOutcome(url, result);
          return `【PDF 已通过文本抽取镜像读取】\n${result}`;
        }
      } catch {
        // 镜像失败后继续走通用 HTML/文本抓取兜底
      }
    }

    if (getFetchDomainFailureCount(url) >= 2) {
      const fallback = buildSnippetFallback(
        url,
        '该站点已连续两次抓取失败，按规则不再重复访问',
      );
      recordFetchOutcome(url, fallback);
      return fallback;
    }

    try {
      const response = await axios.get(url, {
        timeout: effectiveTimeout(FETCH_TIMEOUT_MS),
        headers: FETCH_HEADERS,
        maxRedirects: 5,
        maxContentLength: 20 * 1024 * 1024,
        responseType: 'text',
        transformResponse: [(data) => data],
      });
      if (response.status >= 400) {
        throw new Error(`HTTP ${response.status}`);
      }
      const raw = typeof response.data === 'string' ? response.data : String(response.data ?? '');
      const structured = extractStructuredEvidence(raw, `${focusHint} ${getCurrentQuestion()}`);
      let text = structured;
      if (!text) {
        text = extractUsableText(raw, '页面', url);
        if (text.length < MIN_VALID_BODY_CHARS) {
          try {
            const mirror = await fetchViaMirror(url);
            if (mirror && mirror.text.length > text.length) text = mirror.text;
          } catch {
            // 镜像兜底失败时保留原页面短正文，由后续证据质量规则降级
          }
        }
      }
      const paginationText = formatPaginationLinks(extractPaginationLinks(raw, url));
      const relevantLinkText = extractRelevantInternalLinks(raw, url, `${focusHint} ${getCurrentQuestion()}`);

      const result = buildPageEvidence(url, text, focusHint) + paginationText + relevantLinkText;
      recordFetchOutcome(url, result);
      return result;
    } catch (error: any) {
      recordFetchDomainFailure(url);
      const retryable = !isPermanentFetchError(error);
      const fallback = await buildFailureResult(url, failureReason(error), focusHint, retryable);
      recordFetchOutcome(url, fallback);
      return fallback;
    }
  },
};
