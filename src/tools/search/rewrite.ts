import { getCurrentQuestion } from '../../core/runstate';

const QUESTION_WORDS = new Set([
  '请问',
  '帮我',
  '帮忙',
  '查询',
  '搜索',
  '一下',
  '是什么',
  '是多少',
  '多少个',
  '多少',
  '哪个',
  '哪些',
  '谁',
  '是谁',
  '如何',
  '怎么',
  '为什么',
  '截止到',
  '截止',
  '截至',
  '目前',
  '现在',
  '是谁提出',
  '谁提出',
  '谁说的',
  '的',
  '了',
  '吗',
  '呢',
]);

const ZH_EN_GLOSSARY: Array<[string, string]> = [
  ['联合国教科文组织', 'UNESCO'],
  ['世界遗产中心', 'World Heritage Centre'],
  ['世界遗产名录', 'World Heritage List'],
  ['世界遗产', 'World Heritage'],
  ['名录编号', 'reference number'],
  ['国际计量大会', 'CGPM'],
  ['国际计量局', 'BIPM'],
  ['英文词头', 'English prefix'],
  ['SI符号', 'SI symbol'],
  ['词头', 'prefix'],
  ['符号', 'symbol'],
  ['中国古籍', 'ancient Chinese classic'],
  ['理想都城', 'ideal capital'],
  ['都城布局', 'capital layout'],
  ['布局', 'layout'],
  ['古籍', 'ancient classic'],
  ['北京中轴线', 'Beijing Central Axis'],
  ['中轴线', 'Central Axis'],
  ['中期业绩', 'interim results'],
  ['业绩公告', 'results announcement'],
  ['中期报告', 'interim report'],
  ['上市开支', 'listing expenses'],
  ['上市', 'listing'],
  ['开支', 'expenses'],
  ['费用', 'fees'],
  ['美元', 'US dollars'],
  ['业绩', 'results'],
  ['公告', 'announcement'],
  ['港股', 'Hong Kong stocks'],
  ['股票代码', 'stock code'],
  ['股票', 'stock'],
  ['知乎', 'Zhihu'],
  ['回答数', 'answer count'],
  ['回答', 'answers'],
  ['问题', 'questions'],
  ['数量', 'number'],
  ['学历', 'education background'],
  ['最早提出者', 'first proposer'],
  ['提出者', 'proposer'],
  ['网络观点', 'internet trend'],
  ['博主', 'blogger'],
  ['抖音', 'Douyin'],
  ['索引图', 'index image'],
  ['项目页面', 'project page'],
  ['项目说明', 'site description'],
  ['列入', 'inscription'],
  ['年份', 'year'],
  ['决议', 'resolution'],
  ['扩展', 'extension'],
  ['范围', 'range'],
  ['来源', 'source'],
  ['官网', 'official website'],
  ['新闻', 'news'],
  ['报道', 'report'],
  ['个人资料', 'personal profile'],
  ['资料', 'profile'],
  ['毕业', 'graduation'],
  ['大学', 'university'],
  ['博士', 'PhD'],
  ['财报', 'financial report'],
  ['年度', 'annual'],
  ['中期', 'interim'],
  ['日期', 'date'],
];

const AUTHORITY_SITES: Array<{ pattern: RegExp; sites: string[] }> = [
  { pattern: /世界遗产|unesco|whc/i, sites: ['whc.unesco.org'] },
  { pattern: /国际计量大会|cgpm|国际计量局|bipm|si词头|si符号|词头|prefix/i, sites: ['bipm.org'] },
  {
    pattern: /中期业绩|业绩公告|中期报告|上市开支|上市费用|hkex|港股|股票代码|财报|年度业绩|listing expenses|interim results/i,
    sites: ['hkexnews.hk', 'prnewswire.com', 'prnasia.com'],
  },
  { pattern: /知乎|zhihu|回答数|答主/i, sites: ['zhihu.com'] },
  { pattern: /rfc|ietf/i, sites: ['rfc-editor.org'] },
  { pattern: /政府|政策|教育部|卫健委|疾控|gov/i, sites: ['gov.cn'] },
  { pattern: /维基|wikipedia/i, sites: ['wikipedia.org'] },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeQueryKey(query: string): string {
  return query.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** 把 site:domain/path 原样拆出，避免被去标点/去疑问词逻辑破坏 */
export function splitSiteTokens(input: string): { siteTokens: string[]; rest: string } {
  const siteTokens: string[] = [];
  const seen = new Set<string>();
  const re = /\bsite:\S+/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    const token = match[0].trim();
    const key = token.toLowerCase();
    if (token && !seen.has(key)) {
      seen.add(key);
      siteTokens.push(token);
    }
  }
  const rest = input
    .replace(/\bsite:\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { siteTokens, rest };
}

/** 仅清洗非 site: 部分：去引号、去标点、去疑问词，保留核心检索词 */
function cleanNonSitePart(input: string): string {
  const source = input.replace(/\s+/g, ' ').trim();
  if (!source) return '';

  let text = source
    .replace(/["'“”‘’「」『』《》]/g, ' ')
    .replace(/[?？!！。，,；;：:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const keepModifier = (token: string): boolean =>
    /\d{4}|\d+月\d+日|截止|截至|最早|首发|原创|学历|学位|学校|专业/.test(token);

  const tokens = text
    .split(' ')
    .map((token) => token.replace(/(?:吗|呢|了|的)+$/g, '').trim())
    .filter((token) => token && (keepModifier(token) || !QUESTION_WORDS.has(token)));

  text = tokens.join(' ').trim();
  if (!/\d{4}|\d+月\d+日|截止|截至/.test(text)) {
    text = text
      .replace(/(?:共计|一共|总共)?(?:回答|有)?(?:多少|几)(?:个)?(?:问题|次|人|年|条|篇)?$/u, '')
      .replace(/(?:是谁|是什么|是多少|哪个|哪些|如何|怎么|为什么)$/u, '')
      .trim();
  }
  return text || source;
}

/** 去引号、去标点、去疑问词，保留核心检索词；site:domain/path 原样保留 */
export function cleanQuery(input: string): string {
  const normalized = input.replace(/\s+/g, ' ').trim();
  const { siteTokens, rest } = splitSiteTokens(normalized);
  const cleanedRest = cleanNonSitePart(rest);
  return [cleanedRest, ...siteTokens].filter(Boolean).join(' ').trim() || normalized;
}

function translateZhToEn(text: string): string | undefined {
  let result = text;
  let changed = false;
  const entries = [...ZH_EN_GLOSSARY].sort((a, b) => b[0].length - a[0].length);
  for (const [zh, en] of entries) {
    if (result.includes(zh)) {
      result = result.split(zh).join(` ${en} `);
      changed = true;
    }
  }
  if (!changed) return undefined;
  result = result.replace(/\s+/g, ' ').trim();
  return result && result !== text ? result : undefined;
}

function translateEnToZh(text: string): string | undefined {
  if (!/[A-Za-z]/.test(text) || /[一-鿿]/.test(text)) return undefined;
  let result = text;
  let changed = false;
  const entries = [...ZH_EN_GLOSSARY]
    .filter(([, en]) => /[A-Za-z]/.test(en))
    .sort((a, b) => b[1].length - a[1].length);
  for (const [zh, en] of entries) {
    const re = new RegExp(`\\b${escapeRegExp(en)}\\b`, 'gi');
    if (!re.test(result)) continue;
    result = result.replace(re, ` ${zh} `);
    changed = true;
  }
  if (!changed) return undefined;
  result = result.replace(/\s+/g, ' ').trim();
  return result && result !== text ? result : undefined;
}

function extractYearHint(question: string): string {
  const currentYear = new Date().getFullYear();
  const years = (question.match(/(?:19|20)\d{2}/g) ?? [])
    .map(Number)
    .filter((year) => year >= 1990 && year <= currentYear + 1);
  if (years.length > 0) return String(Math.max(...years));
  return String(currentYear);
}

function authoritySitesFor(text: string): string[] {
  for (const rule of AUTHORITY_SITES) {
    if (rule.pattern.test(text)) return rule.sites;
  }
  // 只有题目明确属于官方名录/标准组织/交易所等类型时才追加站点；
  // 普通人物、社交账号、新闻和榜单题目不应被强制限定到百科站点。
  return [];
}

export function buildQueryVariants(
  rawQuery: string,
  question = getCurrentQuestion(),
): string[] {
  const raw = rawQuery.replace(/\s+/g, ' ').trim();
  if (!raw) return [];

  const { siteTokens, rest } = splitSiteTokens(raw);
  const baseRest = cleanNonSitePart(rest) || rest;
  const compose = (restPart: string): string => {
    const parts = [restPart.trim(), ...siteTokens].filter(Boolean);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };

  const variants: string[] = [];
  const seen = new Set<string>();
  const push = (value: string) => {
    const cleaned = value.replace(/\s+/g, ' ').trim();
    if (!cleaned) return;
    const key = normalizeQueryKey(cleaned);
    if (!key || seen.has(key)) return;
    seen.add(key);
    variants.push(cleaned);
  };
  const hasYear = (value: string) => /(?:19|20)\d{2}/.test(value);
  const hasCjk = (value: string) => /[一-鿿]/.test(value);

  const translated = baseRest
    ? hasCjk(baseRest)
      ? translateZhToEn(baseRest)
      : translateEnToZh(baseRest)
    : undefined;

  push(raw);
  if (translated) push(compose(translated));
  push(compose(baseRest));

  const year = extractYearHint(question);
  const sites = siteTokens.length === 0 ? authoritySitesFor(`${baseRest} ${question}`) : [];
  for (const site of sites.slice(0, 2)) {
    push(`${baseRest} site:${site}`);
  }
  if (translated && sites.length > 0) {
    push(`${translated} site:${sites[0]}`);
  }

  if (/业绩|财报|中期|年度|results|financial|earnings|interim|annual|announcement/i.test(`${question} ${baseRest}`)) {
    const stripReportRow = (value: string): string =>
      value
        .replace(/上市(?:開支|开支|費用|费用)|listing expenses?|listing fees?|開支|开支|費用|费用|expenses?|fees?|成本|costs?/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const reportBase = stripReportRow(baseRest);
    if (reportBase) {
      push(`${reportBase} 官方 业绩 公告`);
      push(`${reportBase} official results announcement`);
      push(`${reportBase} investor relations official results announcement`);
    }
    if (translated) {
      const reportTranslated = stripReportRow(translated);
      if (reportTranslated) {
        push(`${reportTranslated} official results announcement`);
        push(`${reportTranslated} investor relations official results announcement`);
      }
    }
  }

  if (baseRest && !hasYear(baseRest)) push(compose(`${baseRest} ${year}`));
  if (translated && !hasYear(translated)) push(compose(`${translated} ${year}`));
  if (siteTokens.length === 0) {
    push(`${baseRest} 官方 资料`);
    push(`${baseRest} 最新 报道`);
  }

  return variants;
}
