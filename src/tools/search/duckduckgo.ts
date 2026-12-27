import axios from 'axios';
import * as cheerio from 'cheerio';
import type { SearchBackend, SearchResult } from './types';
import { effectiveTimeout } from '../../core/runstate';
import { BROWSER_USER_AGENT } from './bing';

const DDG_ENDPOINT = 'https://html.duckduckgo.com/html/';
const SEARCH_TIMEOUT_MS = 12000;

function decodeDdgUrl(href: string): string {
  try {
    const parsed = new URL(href, 'https://duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
    if (/^https?:\/\//i.test(href)) return href;
  } catch {
    // 保持原样
  }
  return href;
}

function cleanText(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

/** 无密钥的 DuckDuckGo HTML 搜索后端 */
export class DuckDuckGoBackend implements SearchBackend {
  readonly name = 'duckduckgo-html';

  async search(query: string, limit: number): Promise<SearchResult[]> {
    const response = await axios.get(DDG_ENDPOINT, {
      params: { q: query },
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
      },
      timeout: effectiveTimeout(SEARCH_TIMEOUT_MS),
      maxRedirects: 5,
      responseType: 'text',
    });

    const $ = cheerio.load(response.data);
    const results: SearchResult[] = [];

    $('.result').each((_, element) => {
      if (results.length >= limit) return false;
      const block = $(element);
      const anchor = block.find('.result__a').first();
      const url = decodeDdgUrl((anchor.attr('href') ?? '').trim());
      if (!/^https?:\/\//i.test(url)) return;

      const title = cleanText(anchor.text()) || url;
      const snippet = cleanText(block.find('.result__snippet').first().text());
      results.push({ title, url, snippet });
      return;
    });

    return results;
  }
}
