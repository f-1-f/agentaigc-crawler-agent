import type { SearchBackend, SearchResult } from './types';

export interface FusionSearchOptions {
  limit?: number;
  rrfK?: number;
  timeoutMs?: number;
  /** 首个有结果的后端返回后，再等待其它后端的宽限时间 */
  graceMs?: number;
  /** 主搜索后端结果不足或全部失败时，才延迟调用的付费/兜底后端 */
  lazyBackends?: SearchBackend[];
  /** 触发延迟兜底后端所需的主结果下限 */
  minLazyResults?: number;
}

const DEFAULT_LIMIT = 8;
const DEFAULT_RRF_K = 60;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_GRACE_MS = 1500;

interface RankedResult extends SearchResult {
  score: number;
}

function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return parsed.toString().toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

const SEARCH_STOP_TOKENS = new Set([
  '请问', '一下', '我们', '你们', '他们', '什么', '怎么', '如何', '为什么', '哪里', '哪个', '哪些',
  '这个', '那个', '可以', '需要', '查询', '搜索', '查找', '资料', '信息', '页面', '官方', '官网',
  '来源', '问题', '答案', '结果', '进行', '相关', 'the', 'and', 'for', 'with', 'from', 'that',
  'this', 'are', 'was', 'were', 'how', 'what', 'which', 'who', 'when', 'where', 'why',
]);

function queryRelevanceTokens(query: string): string[] {
  const lower = query.toLowerCase();
  const latin = lower.match(/[a-z0-9][a-z0-9_.-]{2,}/g) ?? [];
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const cjkBigrams = cjkRuns.flatMap((run) =>
    run.length <= 2 ? [run] : Array.from({ length: run.length - 1 }, (_, index) => run.slice(index, index + 2)),
  );
  return [...new Set([...latin, ...cjkBigrams])].filter((token) => !SEARCH_STOP_TOKENS.has(token));
}

function resultQueryCoverage(query: string, item: SearchResult): number {
  const tokens = queryRelevanceTokens(query);
  if (tokens.length === 0) return 1;
  const haystack = `${item.title} ${item.url} ${item.snippet}`.toLowerCase();
  const hits = tokens.filter((token) => haystack.includes(token)).length;
  return hits / tokens.length;
}

function isLowQualityPrimaryResults(
  query: string,
  results: SearchResult[],
  minResults = 3,
): boolean {
  if (results.length === 0) return true;
  const tokens = queryRelevanceTokens(query);
  if (tokens.length < 4) return results.length < minResults;

  const topResults = results.slice(0, 3);
  const averageCoverage =
    topResults.reduce((sum, item) => sum + resultQueryCoverage(query, item), 0) / topResults.length;

  if (averageCoverage < 0.18) return true;
  return results.length < minResults && averageCoverage < 0.35;
}

/**
 * FusionSearch —— 多搜索后端融合器。
 *
 * - 各后端并行执行，单个后端失败自动降级，不影响其他后端
 * - 结果按规范化 URL 去重
 * - 用 RRF（Reciprocal Rank Fusion）合并多后端排名
 * - 首个成功结果到达后只再等待短暂宽限，避免被不可达后端拖满超时
 */
export class FusionSearch {
  private readonly backends: SearchBackend[];
  private readonly limit: number;
  private readonly rrfK: number;
  private readonly timeoutMs: number;
  private readonly graceMs: number;
  private readonly lazyBackends: SearchBackend[];
  private readonly minLazyResults: number;

  constructor(backends: SearchBackend[], options: FusionSearchOptions = {}) {
    if (backends.length === 0) throw new Error('FusionSearch 至少需要一个搜索后端');
    this.backends = backends;
    this.lazyBackends = options.lazyBackends ?? [];
    this.limit = options.limit ?? DEFAULT_LIMIT;
    this.rrfK = options.rrfK ?? DEFAULT_RRF_K;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.minLazyResults = options.minLazyResults ?? 3;
  }

  get backendNames(): string[] {
    return this.backends.map((backend) => backend.name);
  }

  async search(query: string, options: { timeoutMs?: number } = {}): Promise<SearchResult[]> {
    const limit = this.limit;
    const rrfK = this.rrfK;
    const merged = new Map<string, RankedResult>();
    const failures: string[] = [];
    let succeeded = 0;

    const runBackends = (backends: SearchBackend[], backendDeadlineMs: number) =>
      new Promise<void>((resolve) => {
        let done = false;
        let pending = backends.length;
        let graceTimer: NodeJS.Timeout | undefined;

        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(hardTimer);
          if (graceTimer) clearTimeout(graceTimer);
          resolve();
        };

        const hardTimer = setTimeout(finish, backendDeadlineMs);

        for (const backend of backends) {
          Promise.resolve()
            .then(() => backend.search(query, limit))
            .then((items) => {
              if (done) return;
              succeeded += 1;
              let added = 0;
              items.forEach((item, rank) => {
                const key = normalizeUrl(item.url);
                if (!key) return;
                added += 1;
                const score = 1 / (rrfK + rank + 1);
                const existing = merged.get(key);
                if (existing) {
                  existing.score += score;
                  if (item.snippet.length > existing.snippet.length) {
                    existing.snippet = item.snippet;
                  }
                  if (!existing.title && item.title) existing.title = item.title;
                } else {
                  merged.set(key, { ...item, score });
                }
              });
              if (added > 0 && !graceTimer) {
                graceTimer = setTimeout(finish, this.graceMs);
              }
            })
            .catch((error) => {
              const reason = error?.message ?? String(error);
              failures.push(`${backend.name}: ${reason}`);
            })
            .finally(() => {
              pending -= 1;
              if (pending === 0) finish();
            });
        }
      });

    const primaryDeadlineMs = Math.max(
      100,
      Math.min(options.timeoutMs ?? Number.POSITIVE_INFINITY, this.timeoutMs),
    );
    await runBackends(this.backends, primaryDeadlineMs);

    const primaryResults = [...merged.values()];
    const lowQualityPrimary = isLowQualityPrimaryResults(
      query,
      primaryResults,
      this.minLazyResults,
    );
    const shouldRunLazy =
      this.lazyBackends.length > 0 && (succeeded === 0 || lowQualityPrimary);
    if (shouldRunLazy) {
      await runBackends(this.lazyBackends, Math.min(primaryDeadlineMs, 6000));
    }

    if (merged.size === 0) {
      if (succeeded === 0 && failures.length > 0) {
        throw new Error(`所有搜索后端均失败（${failures.join('; ')}）`);
      }
      return [];
    }

    return [...merged.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => ({ title: item.title, url: item.url, snippet: item.snippet }));
  }
}
