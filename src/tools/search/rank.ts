import type { SearchResult } from './types';
import { getCurrentQuestion } from '../../core/runstate';

const DICTIONARY_HOST_RE =
  /(?:^|\.)(?:zdic\.net|zdic\.com|hanyu\.baidu\.com|dict\.cn|iciba\.com|youdao\.com|hwxnet\.com|5156edu\.com|hydcd\.com|guoxuedashi\.net|dict\.qq\.com|dict\.so\.com|chazidian\.com)(?:$|\.)/i;
const DICTIONARY_TEXT_RE =
  /(词典|字典|词条|释义|拼音|部首|笔画|汉语文字|汉语词语|英文常用词语|在线翻译|是什么意思|的翻译|音标|读音|用法|例句|近义词|反义词)/i;
const SINGLE_WORD_TITLE_RE = /^[一-鿿]{1,2}(?:[_（(]|百度百科|$)/;
const AUTHORITY_HOST_RE =
  /(?:^|\.)(?:gov|edu|org|int|mil|ac)(?:\.[a-z]{2})?$|(?:^|\.)gov\.[a-z]{2}$|(?:^|\.)edu\.[a-z]{2}$|(?:^|\.)ac\.[a-z]{2}$|(?:^|\.)(?:whc\.unesco\.org|unesco\.org|hkexnews\.hk|hkex\.com\.hk|prnewswire\.com|prnasia\.com|xinhuanet\.com|wikipedia\.org)$|wiki/i;

function extractQuotedPhrases(query: string): string[] {
  const matches = [...query.matchAll(/[“"]([^“”"]{2,})[”"]/g)];
  return [...new Set(matches.map((match) => match[1].trim().toLowerCase()).filter(Boolean))];
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function safePath(url: string): string {
  try {
    return new URL(url).pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function isYoutubeChannelUrl(url: string): boolean {
  const host = safeHost(url);
  const path = safePath(url);
  return /^(?:^|\.)youtube\.com$/.test(host) && /^\/@[^/]+(?:\/videos)?$/.test(path);
}

function isHomepage(url: string): boolean {
  if (isYoutubeChannelUrl(url)) return false;
  const path = safePath(url);
  if (path === '') return true;
  return /^\/(?:index|default)\.(?:html?|php|aspx?|jsp)$/i.test(path);
}

function isLandingOrList(url: string): boolean {
  const host = safeHost(url);
  const path = safePath(url);
  if (isYoutubeChannelUrl(url)) return false;
  if (/\/en\/list\/\d+\/?$/i.test(path)) return false;
  if (isHomepage(url)) return true;
  if (/\/(?:news|latest|category|categories|search|list|all|results|photos|member|members|articles|pins|feed|home)(?:\/|$)/i.test(path)) return true;
  if (/prnewswire\.com\/(?:[a-z]+\/)?(?:news-releases|photos|latest|category|list)/i.test(url) && !/\d{6,}/.test(path)) return true;
  if (/hkexnews.*(?:appindex|search|GEM|Progress|mutualmarket)/i.test(url)) return true;
  if (/\/(?:dict|definition|meaning|translator|home|renwen|bjgk|info)$/i.test(path)) return true;
  return false;
}

function isDictionaryJunk(item: SearchResult, query: string): boolean {
  const host = safeHost(item.url);
  const combined = `${item.title} ${item.snippet}`;
  const title = item.title.trim();
  const queryLower = query.toLowerCase();
  const asksDefinition =
    /词典|字典|翻译|意思|读音|拼音|释义|发音|写法|笔画|部首|英文怎么说/.test(queryLower);

  const dictionaryLike =
    DICTIONARY_HOST_RE.test(host) ||
    DICTIONARY_TEXT_RE.test(combined) ||
    SINGLE_WORD_TITLE_RE.test(title) ||
    (/baike\.baidu\.com$/i.test(host) && SINGLE_WORD_TITLE_RE.test(title));

  if (!dictionaryLike) return false;
  if (asksDefinition) return false;
  return true;
}

function asksListingCount(): boolean {
  return /统计|多少条|多少篇|几篇|几条|通知|公告|列表|目录|发表了多少|发布了多少/.test(getCurrentQuestion());
}

function extractKeywords(query: string): string[] {
  const withoutSite = query.replace(/\bsite:\S+/gi, ' ');
  const matches =
    withoutSite
      .toLowerCase()
      .match(/[a-z0-9]+|[一-鿿]{2,}/g) ?? [];
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const raw of matches) {
    const token = raw.trim();
    if (token.length < 2 || seen.has(token)) continue;
    seen.add(token);
    keywords.push(token);
  }
  return keywords;
}

function scoreResult(
  item: SearchResult,
  keywords: string[],
  phrases: string[],
): { score: number; hits: number } {
  const title = item.title.toLowerCase();
  const snippet = item.snippet.toLowerCase();
  const url = item.url.toLowerCase();
  let score = 0;
  let hits = 0;

  if (snippet.trim()) score += 3;
  else score -= 2;

  for (const keyword of keywords) {
    if (title.includes(keyword)) {
      score += 4;
      hits += 1;
    } else if (snippet.includes(keyword)) {
      score += 2;
      hits += 1;
    } else if (url.includes(keyword)) {
      score += 1;
      hits += 1;
    }
  }

  const combined = `${item.title} ${item.snippet}`.toLowerCase();
  for (const phrase of phrases) {
    if (combined.includes(phrase)) score += 5;
  }

  const host = safeHost(item.url);
  if (host && AUTHORITY_HOST_RE.test(host)) score += 4;
  if (/whc\.unesco\.org\/en\/list\/\d+/i.test(item.url)) score += 6;
  if (/hkexnews\.hk/i.test(host) && /\.pdf(?:$|[?#])/i.test(url)) score += 5;
  if (/prnewswire|prnasia/i.test(host) && /results|announcement|financial|业绩|公告/i.test(combined)) score += 3;
  if (/\.pdf(?:$|[?#])/i.test(url)) score += 2;
  if (/官方|官网|official|announcement|results/i.test(`${item.title} ${item.snippet}`)) score += 1;

  if (!asksListingCount() && isLandingOrList(item.url)) score -= 5;
  if (/baike|wiki|xueqiu|smzdm|juejin|weibo|zhihu\.com\/(?:question|p\/|people)|futunn|so\.com|360kuai|toutiao|xueqiu/i.test(url)) score -= 1;
  if (keywords.length > 0 && hits === 0 && !(host && AUTHORITY_HOST_RE.test(host))) {
    score -= 3;
  }

  return { score, hits };
}

/** 过滤无关词典/官网首页，按 query 命中、摘要非空、权威域名打分排序后取前 limit 条 */
export function rankAndFilterResults(
  query: string,
  results: SearchResult[],
  limit = 8,
): SearchResult[] {
  const keywords = extractKeywords(query);
  const phrases = extractQuotedPhrases(query);

  const kept = results
    .filter((item) => item && item.url)
    .filter((item) => !isHomepage(item.url))
    .filter((item) => !isDictionaryJunk(item, query));

  const scored = kept
    .map((item, index) => ({ item, index, ...scoreResult(item, keywords, phrases) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  return scored.slice(0, limit).map((entry) => entry.item);
}
