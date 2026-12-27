import axios from 'axios';
import type { SearchBackend, SearchResult } from './types';
import { effectiveTimeout } from '../../core/runstate';

const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const SEARCH_TIMEOUT_MS = 12000;

/** Tavily 搜索后端：把 Tavily 响应映射为统一的 SearchResult 结构 */
export class TavilyBackend implements SearchBackend {
  readonly name = 'tavily';

  async search(query: string, limit: number): Promise<SearchResult[]> {
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) throw new Error('缺少 TAVILY_API_KEY');

    const response = await axios.post(
      TAVILY_ENDPOINT,
      {
        api_key: apiKey,
        query,
        search_depth: 'basic',
        max_results: limit,
      },
      { timeout: effectiveTimeout(SEARCH_TIMEOUT_MS) },
    );

    const results = Array.isArray(response.data?.results) ? response.data.results : [];
    return results
      .filter((item: any) => typeof item?.url === 'string' && item.url)
      .map((item: any) => ({
        title: typeof item.title === 'string' ? item.title : item.url,
        url: item.url,
        snippet: typeof item.content === 'string' ? item.content : '',
      }));
  }
}
