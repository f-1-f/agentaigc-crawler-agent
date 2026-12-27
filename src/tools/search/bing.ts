import axios from 'axios';
import * as cheerio from 'cheerio';
import type { SearchBackend, SearchResult } from './types';
import { effectiveTimeout } from '../../core/runstate';

const BING_ENDPOINT = 'https://www.bing.com/search';
const SEARCH_TIMEOUT_MS = 12000;
export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function decodeBingUrl(href: string): string {
  if (!/^https?:\/\/(?:www\.|cn\.)?bing\.com\/ck\/a\?/i.test(href)) return href;
  try {
    const parsed = new URL(href);
    const u = parsed.searchParams.get('u');
    if (u && u.startsWith('a1')) {
      const encoded = u.slice(2).replace(/-/g, '+').replace(/_/g, '/');
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      if (/^https?:\/\//i.test(decoded)) return decoded;
    }
  } catch {
    // 保持原始链接
  }
  return href;
}

function cleanText(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

/** 无密钥的 Bing HTML 搜索后端 */
export class BingBackend implements SearchBackend {
  readonly name = 'bing-html';

  async search(query: string, limit: number): Promise<SearchResult[]> {
    const response = await axios.get(BING_ENDPOINT, {
      params: { q: query, count: Math.max(limit, 10) },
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

    $('li.b_algo').each((_, element) => {
      if (results.length >= limit) return false;
      const block = $(element);
      const anchor = block.find('h2 a').first();
      const href = anchor.attr('href') ?? block.find('a.tilk').first().attr('href') ?? '';
      const url = decodeBingUrl(href.trim());
      if (!/^https?:\/\//i.test(url)) return;

      const title = cleanText(anchor.text()) || url;
      const snippet = cleanText(block.find('.b_caption p').first().text());
      results.push({ title, url, snippet });
      return;
    });

    return results;
  }
}
