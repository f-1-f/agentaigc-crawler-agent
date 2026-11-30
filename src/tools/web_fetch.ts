import axios from 'axios';
import * as cheerio from 'cheerio';
import type { Tool } from '../core/tool';

const FETCH_TIMEOUT_MS = 8000;
const MAX_CONTENT_CHARS = 3000;
const MIN_CANDIDATE_CHARS = 100;

const JUNK_SELECTOR = [
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'svg',
  'nav',
  'footer',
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
  '.breadcrumb',
].join(', ');

const BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, tr';

function normalizeText(input: string): string {
  return input
    .replace(/ /g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 优先取指定标签的正文，保留块级元素之间的换行 */
function extractBySelector($: cheerio.CheerioAPI, selector: string): string {
  const node = $(selector).first();
  if (node.length === 0) return '';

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

/**
 * web_fetch —— 抓取网页并提取可读正文。
 * 优先使用 article / main / [role=main]，剔除导航、页脚、侧栏、广告和 noscript 等噪声。
 */
export const webFetchTool: Tool = {
  name: 'web_fetch',
  description:
    '抓取指定网页并提取可读正文（优先 article/main，剔除导航广告，最多 3000 字符）',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '要抓取的完整 URL' },
    },
    required: ['url'],
  },

  async execute(args) {
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!url) return '参数错误：url 必须是非空字符串';

    try {
      const response = await axios.get(url, { timeout: FETCH_TIMEOUT_MS });
      const $ = cheerio.load(response.data);
      $(JUNK_SELECTOR).remove();

      let text = '';
      for (const selector of ['article', 'main', '[role="main"]']) {
        const extracted = extractBySelector($, selector);
        if (extracted.length >= MIN_CANDIDATE_CHARS) {
          text = extracted;
          break;
        }
      }
      if (!text) text = extractBySelector($, 'body');

      return truncateAtSentence(text, MAX_CONTENT_CHARS) || '（页面没有可提取的文本）';
    } catch (error: any) {
      return `抓取失败: ${error?.message ?? error}`;
    }
  },
};
