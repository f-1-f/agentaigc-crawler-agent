const TOOL_NAMES =
  'web_search|web_fetch|web_fetch_many|write_file|analyze_image|read_file|list_files';

const PLAIN_TOOL_CALL_RE = new RegExp(
  `^\\s*(?:[-*]\\s*)?\`?(?:${TOOL_NAMES})\\s*\\(`,
  'mi',
);

const PLAIN_TOOL_TEXT_RE = new RegExp(
  `^\\s*(?:[-*]\\s*)?\`?(?:${TOOL_NAMES})\\s+(?:query|url|focus)\\s*=`,
  'mi',
);

const ROUND_HEADING_RE = /^\s*#{1,6}\s*第\s*\d+\s*轮.*$/mi;

const INLINE_TOOL_TEXT_RE = /`?(?:web_search|web_fetch|web_fetch_many|write_file|analyze_image|read_file|list_files)\s+(?:query|url|focus)\s*=[^\n`]*(?:`|$)/gi;
const INLINE_TOOL_CALL_RE = /`?(?:web_search|web_fetch|web_fetch_many|write_file|analyze_image|read_file|list_files)\s*\([^\n`]*\)/gi;

const TOOL_MARKUP_RE = new RegExp(
  [
    'DSML',
    '<\\|[^|>]*\\|>',
    '<\\s*/?\\s*(?:tool_call|function_call|invoke|parameter)\\b',
    'invoke\\s+name\\s*=',
    `^\\s*(?:[-*]\\s*)?\`?(?:${TOOL_NAMES})\\s*\\(`,
    `^\\s*(?:[-*]\\s*)?\`?(?:${TOOL_NAMES})\\s+(?:query|url|focus)\\s*=`,
    INLINE_TOOL_CALL_RE.source,
    INLINE_TOOL_TEXT_RE.source,
    '\\*\\*\\s*工具调用\\s*\\*\\*[\\s\\S]{0,400}(?:web_search|web_fetch|web_fetch_many|write_file|analyze_image|read_file|list_files)',
  ].join('|'),
  'mi',
);

export function hasToolMarkup(text: string): boolean {
  return TOOL_MARKUP_RE.test(text);
}

/** 去掉 DSML / <|...|> / XML 工具调用标记，保证最终输出是纯文本 */
export function stripToolMarkup(text: string): string {
  let cleaned = text;

  // 完整的 DSML 工具调用块
  cleaned = cleaned.replace(/<[^>]*DSML[^>]*calls[^>]*>[\s\S]*?<\/[^>]*DSML[^>]*>/gi, ' ');
  cleaned = cleaned.replace(/<[^>]*DSML[^>]*>[\s\S]*?<\/[^>]*DSML[^>]*>/gi, ' ');
  cleaned = cleaned.replace(/<[^>]*DSML[^>]*>/gi, ' ');
  cleaned = cleaned.replace(/<\s*\/?\s*(?:tool_call|function_call|invoke|parameter)\b[^>]*>/gi, ' ');
  cleaned = cleaned.replace(/<\|[^>]*\|>/g, ' ');
  cleaned = cleaned.replace(/[｜|]+\s*DSML\s*[｜|]+/gi, ' ');

  cleaned = cleaned.replace(INLINE_TOOL_TEXT_RE, ' ');
  cleaned = cleaned.replace(INLINE_TOOL_CALL_RE, ' ');
  cleaned = cleaned.replace(
    /^[^\n]*(?:web_search|web_fetch|web_fetch_many|write_file|analyze_image|read_file|list_files)\s*(?:\([^)]*\)|(?:query|url|focus)\s*=)[^\n]*$/gim,
    ' ',
  );
  cleaned = cleaned.replace(ROUND_HEADING_RE, ' ');
  cleaned = cleaned.replace(/\*\*(?:搜索|工具调用|等待结果)：?\*\*/g, ' ');
  cleaned = cleaned.replace(/等待结果。?/g, ' ');
  cleaned = cleaned
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      if (
        /DSML|invoke\s+name\s*=|<\s*\/?\s*parameter\b/i.test(line) ||
        PLAIN_TOOL_CALL_RE.test(line) ||
        PLAIN_TOOL_TEXT_RE.test(line)
      ) {
        return false;
      }
      return !/^[-*`\s]+$/.test(trimmed);
    })
    .join('\n');

  return cleaned
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
