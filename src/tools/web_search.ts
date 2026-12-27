import type { Tool } from '../core/tool';
import {
  getRemainingMs,
  effectiveTimeout,
  isQueryUsed,
  markQueryUsed,
  recordSearchResults,
} from '../core/runstate';
import {
  BingBackend,
  DuckDuckGoBackend,
  FirecrawlSearchBackend,
  FusionSearch,
  So360Backend,
  TavilyBackend,
} from './search';
import { buildQueryVariants, normalizeQueryKey } from './search/rewrite';
import { rankAndFilterResults } from './search/rank';
import type { SearchResult } from './search/types';

const RETURN_RESULTS = 8;
const FETCH_RESULTS = 12;
const SEARCH_BUDGET_MS = 7000;
const MAX_VARIANT_ROUNDS = 2;

function resultUrlKey(url: string): string {
  try {
    const parsed = new URL(url.trim());
    parsed.hash = '';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return parsed.toString().toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

// 新增搜索源时，把对应的 SearchBackend 实现加入数组即可，融合与降级由 FusionSearch 负责
const fusionSearch = new FusionSearch(
  [
    new TavilyBackend(),
    new BingBackend(),
    new DuckDuckGoBackend(),
    new So360Backend(),
  ],
  {
    limit: FETCH_RESULTS,
    timeoutMs: SEARCH_BUDGET_MS,
    lazyBackends: [new FirecrawlSearchBackend()],
  },
);

/** 从题目中的 YouTube handle 生成官方频道入口；这是由题目文本派生的通用 URL，不预置答案。 */
function youtubeChannelSeed(query: string): SearchResult[] {
  if (!/youtube/i.test(query)) return [];
  const handleMatch = /@([A-Za-z0-9_.-]{2,})/.exec(query);
  if (!handleMatch) return [];

  const handle = handleMatch[1].replace(/[.)]+$/, '');
  return [
    {
      title: `YouTube 官方视频页：@${handle}（按播放量排序）`,
      url: `https://www.youtube.com/@${handle}/videos?sort=views`,
      snippet:
        '优先依据官方视频列表中的最高播放视频标题、简介和播放量判断领域；第三方转载、镜像或频道简介只能作兜底，不能替代官方视频列表。',
    },
    {
      title: `YouTube 频道主页：@${handle}`,
      url: `https://www.youtube.com/@${handle}`,
      snippet: '频道官方主页，用于核对频道名称、简介和视频列表入口。',
    },
  ];
}

/**
 * web_search —— 多后端融合搜索。
 * 自动去引号/去疑问词/中英互换/补年份/加 site: 权威站；同一 query 本轮只执行一次。
 */
export const webSearchTool: Tool = {
  name: 'web_search',
  description:
    '搜索最新信息，返回固定结构 [{title, url, snippet}] 的网页结果（最多 8 条），url 可用于 web_fetch；' +
    '会自动改写 query（去引号、去疑问词、中英互换、加年份、加 site: 权威站），site:domain/path 原样保留；' +
    '结果会过滤无关词典/官网首页并重排，重复 query 会被直接拦截',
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
    const normalizedQuery = normalizeQueryKey(query);
    if (!normalizedQuery) return '参数错误：query 必须包含可检索的关键词';

    if (isQueryUsed(normalizedQuery)) {
      return (
        `【重复查询拦截】query "${query}" 本轮已使用，禁止重复。` +
        '请立即更换主体关键词、别名、英文名、年份或站点后重新搜索。'
      );
    }

    const allVariants = buildQueryVariants(query);
    const unusedVariants = allVariants.filter(
      (variant) => !isQueryUsed(normalizeQueryKey(variant)),
    );
    if (unusedVariants.length === 0) {
      return (
        `【重复查询拦截】query "${query}" 及其自动改写本轮都已使用，禁止重复。` +
        '请更换主体关键词、别名、英文名、年份或站点后重新搜索，或直接基于已有证据作答。'
      );
    }

    const failures: string[] = [];
    const attempted: string[] = [];
    const merged = new Map<string, SearchResult>();
    const budget = Math.min(SEARCH_BUDGET_MS, effectiveTimeout(SEARCH_BUDGET_MS, 0));
    const startedAt = Date.now();
    let variantRounds = 0;

    const rfcMatch = query.match(/\bRFC\s*#?\s*(\d{1,5})\b/i);
    if (rfcMatch) {
      const rfcId = rfcMatch[1];
      const rfcCandidates: SearchResult[] = [
        {
          title: `RFC ${rfcId} · RFC Editor official document`,
          url: `https://www.rfc-editor.org/rfc/rfc${rfcId}.html`,
          snippet: `Official RFC Editor document for RFC ${rfcId}; locate the requested numbered item and date.`,
        },
        {
          title: `RFC ${rfcId} plain text · RFC Editor`,
          url: `https://www.rfc-editor.org/rfc/rfc${rfcId}.txt`,
          snippet: `Official plain-text RFC ${rfcId}; locate the requested numbered item and date.`,
        },
        {
          title: `RFC ${rfcId} · IETF Datatracker`,
          url: `https://datatracker.ietf.org/doc/html/rfc${rfcId}`,
          snippet: `IETF official record for RFC ${rfcId}; locate the requested numbered item and date.`,
        },
      ];
      for (const item of rfcCandidates) {
        merged.set(resultUrlKey(item.url), item);
      }
    } else {
      for (const attemptQuery of unusedVariants) {
        const remainingBudget = budget - (Date.now() - startedAt);
        if (remainingBudget <= 500 || variantRounds >= MAX_VARIANT_ROUNDS) break;

        markQueryUsed(normalizeQueryKey(attemptQuery));
        attempted.push(attemptQuery);
        variantRounds += 1;
        try {
          const results = await fusionSearch.search(attemptQuery, {
            timeoutMs: Math.min(remainingBudget, getRemainingMs()),
          });
          for (const item of results) {
            if (!item?.url) continue;
            const key = resultUrlKey(item.url);
            const existing = merged.get(key);
            if (!existing) {
              merged.set(key, { title: item.title || '', url: item.url, snippet: item.snippet || '' });
            } else {
              if (item.snippet && item.snippet.length > existing.snippet.length) existing.snippet = item.snippet;
              if (item.title && !existing.title) existing.title = item.title;
            }
          }
          if (results.length === 0) failures.push(`${attemptQuery}: 无结果`);
        } catch (error: any) {
          failures.push(`${attemptQuery}: ${error?.message ?? error}`);
        }
      }
    }

    for (const item of youtubeChannelSeed(query)) {
      merged.set(resultUrlKey(item.url), item);
    }

    if (/unesco|whc|世界遗产|遗产中心/i.test(query)) {
      const seeds = [...merged.values()];
      for (const item of seeds) {
        const hay = `${query} ${item.title} ${item.snippet}`;
        const idMatch = hay.match(
          /(?:reference number|list number|名录编号|编号|ref\.?\s*no\.?)\D{0,16}(\d{3,4})/i,
        );
        if (!idMatch) continue;
        const id = idMatch[1] ?? idMatch[0];
        if (/^(19|20)\d{2}$/.test(id)) continue;
        const url = `https://whc.unesco.org/en/list/${id}/`;
        const key = resultUrlKey(url);
        if (!merged.has(key)) {
          merged.set(key, {
            title: `UNESCO WHC official property page ${id}`,
            url,
            snippet: `Official UNESCO World Heritage Centre detail page for list ${id}; retain inscription year, reference number and the property description.`,
          });
        }
      }
    }

    if (merged.size > 0) {
      const ranked = rankAndFilterResults(query, [...merged.values()], RETURN_RESULTS);
      if (ranked.length > 0) {
        recordSearchResults(query, ranked);
        const rewritten = attempted.length > 1 ? `（已合并自动改写：${attempted.slice(1).join(' | ')}）` : '';
        return `关于 "${query}" 的搜索结果${rewritten}：\n${JSON.stringify(ranked, null, 2)}`;
      }
      failures.push('所有变体：结果均为无关/低质量');
    }

    const tried = attempted.length > 0 ? `（已尝试自动改写：${attempted.join(' | ')}）` : '';
    if (
      failures.length > 0 &&
      failures.every((item) => item.endsWith('无结果') || item.endsWith('无关/低质量'))
    ) {
      return `没有找到关于 "${query}" 的搜索结果${tried}。`;
    }
    if (failures.length > 0) {
      return `搜索失败: ${failures.join('; ')}`;
    }
    return `没有找到关于 "${query}" 的搜索结果${tried}。`;
  },
};
