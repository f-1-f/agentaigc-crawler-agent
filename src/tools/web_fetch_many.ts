import type { Tool, ToolArgs } from '../core/tool';
import { webFetchTool } from './web_fetch';

const MAX_URLS = 8;
const MAX_SECTION_CHARS = 3500;
const MAX_TOTAL_CHARS = 18000;

function normalizeUrlCandidate(value: unknown): string {
  if (typeof value !== 'string') return '';
  const url = value.trim();
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function filterSection(body: string, filter?: string): { text: string; matched: number } {
  if (!filter || !filter.trim()) {
    return { text: body.slice(0, MAX_SECTION_CHARS), matched: 0 };
  }
  const needles = filter
    .toLowerCase()
    .split(/[，,；;、\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (needles.length === 0) return { text: body.slice(0, MAX_SECTION_CHARS), matched: 0 };

  const lines = body.split('\n');
  const kept: string[] = [];
  let matched = 0;
  const keptIndexes = new Set<number>();

  for (let index = 0; index < lines.length; index += 1) {
    const lower = lines[index].toLowerCase();
    if (!needles.some((needle) => lower.includes(needle))) continue;
    matched += 1;
    for (const cursor of [index - 1, index, index + 1]) {
      if (cursor >= 0 && cursor < lines.length && !keptIndexes.has(cursor)) {
        keptIndexes.add(cursor);
        kept.push(lines[cursor]);
      }
    }
  }

  const text = kept.length > 0 ? kept.join('\n') : body.slice(0, MAX_SECTION_CHARS);
  return { text: text.slice(0, MAX_SECTION_CHARS), matched };
}

/**
 * 批量抓取候选页面，减少“一页一调用”造成的轮次消耗。
 * 仅复用既有 web_fetch 的证据记录、反爬兜底和题目定位能力，不预置任何题目答案。
 */
export const webFetchManyTool: Tool = {
  name: 'web_fetch_many',
  description:
    '一次抓取多个候选网页。适合搜索结果中已有 2 个以上官方/高可信页面，或需要同时核对列表、公告、论文和档案时使用。filter 传入目标关键词后，每个页面只保留含关键词的相邻行并报告匹配行数。',
  parameters: {
    type: 'object',
    properties: {
      urls: {
        type: 'array',
        items: { type: 'string' },
        description: '需要抓取的 URL 列表；只使用搜索结果或页面分页链接中出现过的真实 URL。',
      },
      filter: {
        type: 'string',
        description: '可选过滤词，多个词用逗号分隔；用于定位日期、金额、作者、编号、比例、成员等字段所在行。',
      },
    },
    required: ['urls'],
  },

  async execute(args: ToolArgs) {
    const rawUrls = Array.isArray(args.urls) ? args.urls : [];
    const seen = new Set<string>();
    const urls: string[] = [];

    for (const raw of rawUrls.slice(0, MAX_URLS)) {
      const url = normalizeUrlCandidate(raw);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      urls.push(url);
    }

    if (urls.length === 0) return '参数错误：urls 必须包含至少一个合法 http/https URL。';

    const filter = typeof args.filter === 'string' ? args.filter : '';
    const sections: string[] = [];
    let total = 0;

    for (const url of urls) {
      const body = await webFetchTool.execute({ url, focus: '' });
      const filtered = filterSection(body, filter);
      const header = `【${url}】匹配 ${filtered.matched} 行`;
      const section = `${header}\n${filtered.text || '（本页没有保留到相关行）'}`;
      if (total + section.length > MAX_TOTAL_CHARS && sections.length > 0) break;
      sections.push(section);
      total += section.length + 2;
    }

    return sections.join('\n\n---\n\n');
  },
};
