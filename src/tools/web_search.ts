import type { Tool } from '../core/tool';
import { FusionSearch, TavilyBackend } from './search';

const MAX_RESULTS = 3;

// 新增搜索源时，把对应的 SearchBackend 实现加入数组即可，融合与降级由 FusionSearch 负责
const fusionSearch = new FusionSearch([new TavilyBackend()], { limit: MAX_RESULTS });

/**
 * web_search —— 多后端融合搜索。
 * 返回固定结构 [{ title, url, summary }]，url 可直接交给 web_fetch 使用。
 */
export const webSearchTool: Tool = {
  name: 'web_search',
  description:
    '搜索最新信息，返回固定结构 [{title, url, summary}] 的网页结果，url 可用于 web_fetch',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '搜索关键词' },
    },
    required: ['query'],
  },

  async execute(args) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) return '参数错误：query 必须是非空字符串';

    try {
      const results = await fusionSearch.search(query);
      if (results.length === 0) return `没有找到关于 "${query}" 的搜索结果。`;
      return `关于 "${query}" 的搜索结果：\n${JSON.stringify(results, null, 2)}`;
    } catch (error: any) {
      return `搜索失败: ${error?.message ?? error}`;
    }
  },
};
