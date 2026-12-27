import type { SearchResult } from '../tools/search/types';

export interface SearchEvidence extends SearchResult {
  query: string;
}

interface FetchEvidence {
  url: string;
  text: string;
}

let currentQuestion = '';
let deadlineAt = 0;

let usedQueries = new Set<string>();
let fetchOutcomes = new Map<string, string>();
let fetchDomainFailures = new Map<string, number>();
let searchEvidenceList: SearchEvidence[] = [];
let searchEvidenceByUrl = new Map<string, SearchEvidence>();
let searchEvidenceByLooseUrl = new Map<string, SearchEvidence>();
let searchEvidenceByQuery = new Map<string, SearchEvidence[]>();
let fetchEvidenceList: FetchEvidence[] = [];
let lastSearchQuery = '';

export function normalizeEvidenceUrl(url: string): string {
  try {
    const parsed = new URL(url.trim());
    parsed.hash = '';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return parsed.toString().toLowerCase();
  } catch {
    return url.trim().toLowerCase().replace(/#.*$/, '').replace(/\/+$/, '');
  }
}

export function looseUrlKey(url: string): string {
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${host}${pathname}`.toLowerCase();
  } catch {
    return normalizeEvidenceUrl(url);
  }
}

function resetEvidence(): void {
  usedQueries = new Set<string>();
  fetchOutcomes = new Map<string, string>();
  fetchDomainFailures = new Map<string, number>();
  searchEvidenceList = [];
  searchEvidenceByUrl = new Map<string, SearchEvidence>();
  searchEvidenceByLooseUrl = new Map<string, SearchEvidence>();
  searchEvidenceByQuery = new Map<string, SearchEvidence[]>();
  fetchEvidenceList = [];
  lastSearchQuery = '';
}

export function setCurrentQuestion(question: string): void {
  currentQuestion = question;
  resetEvidence();
}

export function getCurrentQuestion(): string {
  return currentQuestion;
}

export function setRunDeadline(deadlineMs: number): void {
  deadlineAt = deadlineMs;
}

export function clearRunDeadline(): void {
  deadlineAt = 0;
}

export function getRemainingMs(): number {
  if (!deadlineAt) return Number.POSITIVE_INFINITY;
  return Math.max(0, deadlineAt - Date.now());
}

export function effectiveTimeout(baseMs: number, reserveMs = 250): number {
  const remaining = getRemainingMs();
  if (!Number.isFinite(remaining)) return baseMs;
  return Math.max(500, Math.min(baseMs, remaining - reserveMs));
}

export function isQueryUsed(key: string): boolean {
  return usedQueries.has(key);
}

export function markQueryUsed(key: string): void {
  usedQueries.add(key);
}

export function getFetchOutcome(url: string): string | undefined {
  return fetchOutcomes.get(normalizeEvidenceUrl(url));
}

export function recordFetchOutcome(url: string, result: string): void {
  fetchOutcomes.set(normalizeEvidenceUrl(url), result);
}

export function recordFetchDomainFailure(url: string): void {
  const host = hostOf(url);
  if (!host) return;
  fetchDomainFailures.set(host, (fetchDomainFailures.get(host) ?? 0) + 1);
}

export function getFetchDomainFailureCount(url: string): number {
  return fetchDomainFailures.get(hostOf(url)) ?? 0;
}

export function recordSearchResults(query: string, results: SearchResult[]): void {
  if (query.trim()) lastSearchQuery = query;
  for (const item of results) {
    if (!item || !item.url) continue;
    const entry: SearchEvidence = {
      title: item.title || '',
      url: item.url,
      snippet: item.snippet || '',
      query,
    };
    const key = normalizeEvidenceUrl(entry.url);
    const looseKey = looseUrlKey(entry.url);
    const existing = searchEvidenceByUrl.get(key);
    if (existing) {
      if (entry.snippet.length > existing.snippet.length) existing.snippet = entry.snippet;
      if (!existing.title && entry.title) existing.title = entry.title;
      if (!existing.query) existing.query = entry.query;
    } else {
      searchEvidenceByUrl.set(key, entry);
      if (!searchEvidenceByLooseUrl.has(looseKey)) searchEvidenceByLooseUrl.set(looseKey, entry);
      searchEvidenceList.push(entry);
    }

    const list = searchEvidenceByQuery.get(query) ?? [];
    if (!list.some((item) => normalizeEvidenceUrl(item.url) === key)) {
      list.push(existing ?? entry);
      searchEvidenceByQuery.set(query, list);
    }
  }
}

export function findSearchEvidence(url: string): SearchEvidence | undefined {
  const key = normalizeEvidenceUrl(url);
  return (
    searchEvidenceByUrl.get(key) ??
    searchEvidenceByLooseUrl.get(looseUrlKey(url)) ??
    searchEvidenceList.find(
      (item) => item.url && looseUrlKey(item.url) === looseUrlKey(url),
    )
  );
}

/** 同一搜索 query 下其它带摘要的结果，用于目标 URL 无摘要/未缓存时补位 */
export function findRelatedSearchEvidence(
  url: string,
  limit = 4,
): SearchEvidence[] {
  const target = findSearchEvidence(url);
  const targetKey = target ? normalizeEvidenceUrl(target.url) : normalizeEvidenceUrl(url);
  const targetLoose = target ? looseUrlKey(target.url) : looseUrlKey(url);

  let query = target?.query;
  if (!query) {
    const sameUrl = searchEvidenceList.find(
      (item) => looseUrlKey(item.url) === targetLoose,
    );
    if (sameUrl?.query) query = sameUrl.query;
  }
  if (!query) query = lastSearchQuery;

  let pool = query ? searchEvidenceByQuery.get(query) ?? [] : [];
  if (pool.length === 0) pool = searchEvidenceList;

  const collect = (source: SearchEvidence[]): SearchEvidence[] =>
    source
      .filter(
        (item) =>
          normalizeEvidenceUrl(item.url) !== targetKey &&
          looseUrlKey(item.url) !== targetLoose &&
          Boolean(item.snippet.trim() || item.title.trim()),
      )
      .sort((a, b) => {
        const aScore = (a.snippet.trim() ? 2 : 0) + (/\d/.test(a.snippet) ? 1 : 0);
        const bScore = (b.snippet.trim() ? 2 : 0) + (/\d/.test(b.snippet) ? 1 : 0);
        return bScore - aScore;
      });

  let candidates = collect(pool);
  if (candidates.length === 0 && pool !== searchEvidenceList) {
    candidates = collect(searchEvidenceList);
  }

  const seen = new Set<string>();
  const unique: SearchEvidence[] = [];
  for (const item of candidates) {
    const key = normalizeEvidenceUrl(item.url);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
    if (unique.length >= limit) break;
  }
  return unique;
}

function hostOf(url: string): string {
  try {
    return new URL(url.trim()).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export interface EvidenceStats {
  resultCount: number;
  nonEmptySnippets: number;
  sourceDomains: string[];
  fetchedDomains: string[];
}

export function getEvidenceStats(): EvidenceStats {
  const urls = new Set<string>();
  const domains = new Set<string>();
  const fetchedDomains = new Set<string>();
  let nonEmptySnippets = 0;

  for (const item of searchEvidenceList) {
    if (item.url) urls.add(normalizeEvidenceUrl(item.url));
    else if (item.title) urls.add(`title:${item.title}`);
    if (item.snippet.trim()) {
      nonEmptySnippets += 1;
      const host = hostOf(item.url);
      if (host) domains.add(host);
    }
  }

  for (const item of fetchEvidenceList) {
    if (item.url) urls.add(normalizeEvidenceUrl(item.url));
    if (item.text.trim().length >= 40) {
      const host = hostOf(item.url);
      if (host) {
        domains.add(host);
        fetchedDomains.add(host);
      }
    }
  }

  return {
    resultCount: urls.size,
    nonEmptySnippets,
    sourceDomains: [...domains],
    fetchedDomains: [...fetchedDomains],
  };
}

const CONCRETE_FACT_QUESTION_RE =
  /多少|几(?:个|年|月|日|天|次|人|位|项|种|倍|岁|届|章|节|条|名|家|所|%|％)|何时|哪一?年|几号|日期|年份|编号|面积|人口|长度|高度|重量|数量|比例|价格|规模|截止|when|what year|which year|how many|how much|how old|number|date|year/i;

export function questionNeedsConcreteFact(): boolean {
  return CONCRETE_FACT_QUESTION_RE.test(currentQuestion);
}

function evidenceText(): string {
  return [
    ...fetchEvidenceList.map((item) => item.text),
    ...searchEvidenceList.map((item) => `${item.title} ${item.snippet}`),
  ].join(' ');
}

export function evidenceHasRequiredField(): boolean {
  const text = evidenceText();
  if (/学历|学位|教育背景|毕业院校|就读院校|所学专业|degree|education background/i.test(currentQuestion)) {
    return /本科|学士|硕士|博士|研究生|大学|学院|院校|专业|undergraduate|bachelor|master|phd|university|college|major/i.test(text);
  }
  return (
    /\d/.test(text) ||
    /[零〇一二两三四五六七八九十百千万亿]+\s*(?:年|月|日|个|项|人|米|千米|公里|%|％)/.test(text)
  );
}

/** 返回禁止提前结束的原因；空字符串/undefined 表示可以进行最终回答 */
export function getEarlyStopBlockReason(): string | undefined {
  const stats = getEvidenceStats();
  if (stats.resultCount <= 1) {
    return `当前仅有 ${stats.resultCount} 条结果，未达到至少 2 条独立结果`;
  }
  if (stats.nonEmptySnippets === 0 && stats.fetchedDomains.length === 0) {
    return '当前搜索结果摘要为空（snippet 为空）且无已抓取正文';
  }
  if (stats.sourceDomains.length < 2) {
    return `当前仅覆盖 ${stats.sourceDomains.length} 个独立来源，尚未完成至少 2 个独立来源交叉验证`;
  }
  if (!evidenceHasRequiredField()) {
    return '题目要求的字段尚未在已有证据中出现：数字/日期/金额或学历/院校线索不足';
  }
  return undefined;
}

export function isEvidenceSufficient(): boolean {
  return getEarlyStopBlockReason() === undefined;
}

export function recordFetchedEvidence(url: string, text: string): void {
  const excerpt = text.replace(/\s+/g, ' ').trim();
  if (!excerpt) return;
  fetchEvidenceList.push({ url, text: excerpt.slice(0, 3000) });
  if (fetchEvidenceList.length > 12) fetchEvidenceList.shift();
}

export function hasEvidence(): boolean {
  return (
    fetchEvidenceList.length > 0 ||
    searchEvidenceList.some((item) => item.title.trim() || item.snippet.trim())
  );
}

function overlapScore(candidate: string, answer: string): number {
  const compactCandidate = candidate.replace(/\s+/g, '');
  const compactAnswer = answer.replace(/\s+/g, '');
  if (!compactCandidate || !compactAnswer) return 0;
  let score = 0;
  for (let index = 0; index + 4 <= compactCandidate.length; index += 4) {
    if (compactAnswer.includes(compactCandidate.slice(index, index + 4))) score += 1;
  }
  return score;
}

export function pickSourceUrl(answer: string): string | undefined {
  const candidates: Array<{ url: string; text: string }> = [
    ...fetchEvidenceList.map((item) => ({ url: item.url, text: item.text })),
    ...searchEvidenceList
      .filter((item) => item.url)
      .map((item) => ({ url: item.url, text: `${item.title} ${item.snippet}` })),
  ];
  if (candidates.length === 0) return undefined;

  let best = candidates[0];
  let bestScore = -1;
  for (const candidate of candidates) {
    const score = overlapScore(candidate.text, answer);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best?.url;
}

const EVIDENCE_SNIPPET_STOP = new Set([
  '请问', '帮我', '帮忙', '查询', '搜索', '一下', '是什么', '是多少', '多少个', '多少',
  '哪个', '哪些', '谁', '是谁', '如何', '怎么', '为什么', '截止到', '截止', '截至',
  '目前', '现在', '页面', '项目', '说明', '来源', '官方', '官网', '新闻', '报道', '资料',
  '个人', '日期', '回答', '问题', '数量', '博主', '观点', '结果', '公告', '大学', '学院',
  'what', 'which', 'who', 'how', 'many', 'much', 'when', 'year', 'date', 'number', 'name',
  'source', 'official', 'news', 'report', 'result', 'page', 'profile',
]);

function evidenceFocusTokens(question: string): string[] {
  const tokens = [
    ...new Set(
      (question.toLowerCase().match(/[a-z][a-z0-9-]{2,}|[一-鿿]{2,}/g) ?? []),
    ),
  ];
  return tokens.filter((token) => token.length >= 2 && !EVIDENCE_SNIPPET_STOP.has(token));
}

function focusedEvidenceSnippet(text: string, question: string, maxChars = 500): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;

  const tokens = evidenceFocusTokens(question);
  if (tokens.length === 0) return normalized.slice(0, maxChars);

  const sentences = normalized.split(/[。；;！？!?]/);
  let bestIndex = 0;
  let bestScore = 0;
  sentences.forEach((sentence, index) => {
    const lower = sentence.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (lower.includes(token)) score += 2;
    }
    if (/\d{4}|\d+\s*(?:%|％|年|月|日|岁|条|个|人|位|项)/.test(sentence)) score += 2;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  });

  if (bestScore === 0) return normalized.slice(0, maxChars);

  const best = sentences[bestIndex];
  const bestOffset = normalized.indexOf(best);
  const start = Math.max(0, bestOffset - Math.floor(maxChars / 2));
  const end = Math.min(normalized.length, start + maxChars);
  return normalized.slice(start, end);
}

function evidenceRelevanceScore(text: string, question: string): number {
  const lower = (text || '').toLowerCase();
  let score = Math.min(text.length / 100, 3);
  if (/\d/.test(lower)) score += 2;
  if (/\d+\s*(?:%|％)|\d{4}-\d{2}-\d{2}|\d{4}年\d{1,2}月\d{1,2}日/.test(lower)) score += 2;

  const keywords = question.toLowerCase().match(/[\p{L}]{2,}|\d+/gu) ?? [];
  for (const keyword of keywords) {
    if (keyword.length >= 2 && lower.includes(keyword.toLowerCase())) score += 1;
  }

  if (/(首页|导航|登录|注册|广告|Share on social media|Facebook|Twitter|Terms \/ Policies|Terms and Policies)/i.test(text)) {
    score -= 4;
  }
  if (!/whc\.unesco\.org\/en\/list\/\d+/i.test(text) && /\/(news|latest|category|categories|search|list|all|results|photos|member|members|articles|pins|feed|home)(\/|$)/i.test(text)) score -= 3;
  if (/hkexnews.*(appindex|search|GEM|Progress|mutualmarket)/i.test(text)) score -= 4;
  if (/whc\.unesco\.org\/en\/list\/\d+/i.test(text)) score += 4;
  if (/whc\.unesco\.org|unesco\.org|hkexnews\.hk|prnewswire\.com|prnasia\.com|gov\.cn/i.test(text)) {
    score += 2;
  }
  return score;
}

/** 最终回答前给模型一个紧凑证据清单，避免已有证据却输出兜底摘要 */
export function buildEvidenceDigest(limit = 5): string {
  const candidates = [
    ...fetchEvidenceList.map((item) => ({ title: '', url: item.url, snippet: item.text })),
    ...searchEvidenceList.map((item) => ({ title: item.title, url: item.url, snippet: item.snippet })),
  ];

  return candidates
    .filter((item) => item.url || item.title || item.snippet)
    .map((item) => ({
      item,
      score: evidenceRelevanceScore(`${item.title} ${item.url} ${item.snippet}`, currentQuestion),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry, index) => {
      const item = entry.item;
      const title = item.title ? `${item.title} ` : '';
      const snippet = item.snippet ? `\n${focusedEvidenceSnippet(item.snippet, currentQuestion, 500)}` : '';
      return `${index + 1}. ${title}${item.url}${snippet}`;
    })
    .join('\n');
}

export function buildEvidenceFallback(question: string = getCurrentQuestion()): string {
  const rawCandidates = [
    ...fetchEvidenceList.map((item) => ({ title: '', url: item.url, snippet: item.text })),
    ...searchEvidenceList.map((item) => ({ title: item.title, url: item.url || item.title, snippet: item.snippet })),
  ];

  const seen = new Set<string>();
  const scored = rawCandidates
    .map((item) => {
      const source = `${item.title ? `${item.title} ` : ''}${item.url}${item.snippet ? `：${item.snippet}` : ''}`.trim();
      const key = normalizeEvidenceUrl(item.url || item.title || source);
      return { source, key, score: evidenceRelevanceScore(source, question) };
    })
    .filter((item) => {
      if (!item.source || seen.has(item.key)) return false;
      seen.add(item.key);
      return true;
    })
    .sort((a, b) => b.score - a.score);

  const lines = scored.slice(0, 3).map((item) => `- ${focusedEvidenceSnippet(item.source, question, 500)}`);

  if (lines.length === 0) return '未找到可靠来源，无法确认答案。';
  return (
    '未能在时间预算内完成完整核验。以下为已获取的来源证据摘要：\n' +
    `${lines.join('\n')}\n` +
    '请以来源原文为准。'
  );
}
