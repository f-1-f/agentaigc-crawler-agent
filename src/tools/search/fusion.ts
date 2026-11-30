import type { SearchBackend, SearchResult } from './types';

export interface FusionSearchOptions {
  limit?: number;
  rrfK?: number;
}

const DEFAULT_LIMIT = 3;
const DEFAULT_RRF_K = 60;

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

/**
 * FusionSearch —— 多搜索后端融合器。
 *
 * - 各后端并行执行，单个后端失败自动降级，不影响其他后端
 * - 结果按规范化 URL 去重
 * - 用 RRF（Reciprocal Rank Fusion）合并多后端排名
 * - 新增搜索源：实现 SearchBackend，加入构造函数数组即可
 */
export class FusionSearch {
  private readonly backends: SearchBackend[];
  private readonly limit: number;
  private readonly rrfK: number;

  constructor(backends: SearchBackend[], options: FusionSearchOptions = {}) {
    if (backends.length === 0) throw new Error('FusionSearch 至少需要一个搜索后端');
    this.backends = backends;
    this.limit = options.limit ?? DEFAULT_LIMIT;
    this.rrfK = options.rrfK ?? DEFAULT_RRF_K;
  }

  get backendNames(): string[] {
    return this.backends.map((backend) => backend.name);
  }

  async search(query: string): Promise<SearchResult[]> {
    const settled = await Promise.allSettled(
      this.backends.map((backend) => backend.search(query, this.limit)),
    );

    const merged = new Map<string, RankedResult>();
    const failures: string[] = [];
    let succeeded = 0;

    settled.forEach((result, index) => {
      const backend = this.backends[index];

      if (result.status === 'rejected') {
        const reason = result.reason?.message ?? String(result.reason);
        failures.push(`${backend.name}: ${reason}`);
        return;
      }

      succeeded += 1;
      result.value.forEach((item, rank) => {
        const key = normalizeUrl(item.url);
        if (!key) return;

        const score = 1 / (this.rrfK + rank + 1);
        const existing = merged.get(key);

        if (existing) {
          existing.score += score;
          if (item.summary.length > existing.summary.length) existing.summary = item.summary;
          if (!existing.title && item.title) existing.title = item.title;
        } else {
          merged.set(key, { ...item, score });
        }
      });
    });

    if (succeeded === 0) {
      throw new Error(`所有搜索后端均失败（${failures.join('; ')}）`);
    }

    return [...merged.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, this.limit)
      .map((item) => ({ title: item.title, url: item.url, summary: item.summary }));
  }
}
