import axios from 'axios';
import type { SearchBackend, SearchResult } from './types';
import { effectiveTimeout } from '../../core/runstate';

const SEARCH_TIMEOUT_MS = 12000;
let firecrawlSearchCalls = 0;

function firecrawlEnabled(name: string): boolean {
  return !/^(0|false|no|off)$/i.test(process.env[name] ?? '1');
}

function getFirecrawlConfig(): { apiKey: string; baseUrl: string } {
  const apiKey = (process.env.FIRECRAWL_API_KEY ?? process.env.FIRECRAWL_KEY ?? '').trim();
  const baseUrl = (
    process.env.FIRECRAWL_API_URL ??
    process.env.FIRECRAWL_BASE_URL ??
    'https://api.firecrawl.dev'
  )
    .trim()
    .replace(/\/+$/, '');
  return { apiKey, baseUrl };
}

/** Firecrawl Search 后端：Tavily/Bing 等结果不足时，作为独立搜索兜底。 */
export class FirecrawlSearchBackend implements SearchBackend {
  readonly name = 'firecrawl-search';

  async search(query: string, limit: number): Promise<SearchResult[]> {
    const { apiKey, baseUrl } = getFirecrawlConfig();
    if (!apiKey) throw new Error('缺少 FIRECRAWL_API_KEY');
    if (!firecrawlEnabled('FIRECRAWL_SEARCH_ENABLED')) throw new Error('Firecrawl Search 已通过 FIRECRAWL_SEARCH_ENABLED=0 关闭');

    const callBudget = Math.max(1, Number(process.env.FIRECRAWL_SEARCH_CALL_BUDGET ?? 2));
    if (firecrawlSearchCalls >= callBudget) {
      throw new Error(`Firecrawl Search 本次运行调用预算已用完（${callBudget} 次）`);
    }
    firecrawlSearchCalls += 1;

    const resultLimit = Math.min(limit, Number(process.env.FIRECRAWL_SEARCH_RESULT_LIMIT ?? 5));
    const response = await axios.post(
      `${baseUrl}/v2/search`,
      {
        query,
        limit: resultLimit,
        sources: ['web'],
      },
      {
        headers: { Authorization: `Bearer ${apiKey}` },
        timeout: effectiveTimeout(SEARCH_TIMEOUT_MS),
      },
    );

    const payload = response.data?.data;
    const data = Array.isArray(payload?.web)
      ? payload.web
      : Array.isArray(payload)
        ? payload
        : [];
    return data
      .filter((item: any) => typeof item?.url === 'string' && item.url)
      .map((item: any) => {
        const description = typeof item.description === 'string' ? item.description : '';
        const markdown = typeof item.markdown === 'string' ? item.markdown : '';
        const highlights = Array.isArray(item.highlights)
          ? item.highlights.map((line: unknown) => String(line)).join('\n')
          : '';
        return {
          title: typeof item.title === 'string' && item.title ? item.title : item.url,
          url: item.url,
          snippet: [description, markdown, highlights].filter(Boolean).join('\n').slice(0, 600),
        };
      });
  }
}
