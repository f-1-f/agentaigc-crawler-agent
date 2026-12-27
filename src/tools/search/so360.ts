import axios from 'axios';
import * as cheerio from 'cheerio';
import type { SearchBackend, SearchResult } from './types';
import { effectiveTimeout } from '../../core/runstate';
import { BROWSER_USER_AGENT } from './bing';

const SO_ENDPOINT = 'https://www.so.com/s';
const SEARCH_TIMEOUT_MS = 12000;

function cleanText(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

/** 无密钥的 360 搜索 HTML 后端，补充中文检索结果 */
export class So360Backend implements SearchBackend {
  readonly name = 'so360-html';

  async search(query: string, limit: number): Promise<SearchResult[]> {
    const response = await axios.get(SO_ENDPOINT, {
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

    $('li.res-list').each((_, element) => {
      if (results.length >= limit) return false;
      const block = $(element);
      const anchor = block.find('h3.res-title a').first();
      const url = (anchor.attr('data-mdurl') ?? anchor.attr('href') ?? '').trim();
      if (!/^https?:\/\//i.test(url)) return;

      const title = cleanText(anchor.text()) || url;
      const snippet = cleanText(block.find('.res-desc').first().text());
      results.push({ title, url, snippet });
      return;
    });

    return results;
  }
}
