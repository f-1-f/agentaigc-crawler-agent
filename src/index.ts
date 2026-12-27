import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as readline from 'node:readline/promises';
import chalk from 'chalk';
import boxen from 'boxen';
import OpenAI from 'openai';

import { Agent, type AgentEvent, type AgentTraceEvent } from './core/agent';
import { Session, type SessionContent, type UserContentPart } from './core/session';
import { ToolRegistry } from './core/registry';
import { webFetchTool } from './tools/web_fetch';
import { webFetchManyTool } from './tools/web_fetch_many';
import { webSearchTool } from './tools/web_search';
import { loadEnvironment, createOpenAIHttpAgent } from './core/network';
import { TraceRecorder, TRACE_FILE_NAME } from './core/trace';
import { preparePromptImages, type PromptPreparation } from './core/vision';
import { setRunDeadline, buildEvidenceFallback } from './core/runstate';
import { hasToolMarkup, stripToolMarkup } from './core/answer';
import {
  snapshotDirectory,
  collectOutputs,
  type DirectorySnapshot,
  type OutputArtifact,
} from './core/artifacts';

const MODEL = 'deepseek-chat';
const MODEL_TIMEOUT_MS = 40000;
const MAX_TOOL_ROUNDS = Math.max(4, Math.min(10, Number(process.env.AGENT_MAX_ROUNDS) || 8));
const SESSION_FILE = 'session.json';
const PROCESS_START_MS = Date.now();
const WATCHDOG_MS = 155000;
const WORK_BUDGET_MS = 140000;

const SYSTEM_PROMPT =
  '你是一个网络爬虫与检索助手。需要最新信息时调用 web_search，需要阅读某个网页时调用 web_fetch。' +
  `你最多可以连续调用工具 ${MAX_TOOL_ROUNDS} 轮：前半程用于搜索+抓取，后半程用于交叉验证/补漏。` +
  '每一轮都必须推进：禁止重复相同的 query 或 URL；重复 query 会被直接拦截，必须换关键词、换站点或抓取新 URL。' +
  'web_search 会自动改写 query（去引号、去疑问词、中英互换、加站点、加年份），但 site:domain/path 会原样保留；结果会过滤无关词典/首页并重排为高质量条目。' +
  `提前结束门槛：至少需要 2 条结果、非空 snippet，并完成至少 2 个独立来源的交叉验证；若题目要求具体数字/日期而证据中没有，必须继续换 query/URL 搜索，直到 ${MAX_TOOL_ROUNDS} 轮或 140s。` +
  'web_fetch 遇到 403/挑战页/空正文/超时会依次尝试 jina 文本抽取镜像、Firecrawl 与 Bing 缓存/移动版，仍失败则返回同 query 其它结果的标题+摘要作为证据；不要把失败页当证据，也不要重复抓取同一 URL。' +
  '查询港台公告/财报时，同时用简体和繁体关键词核对（如“上市开支 / 上市開支”），避免因字形差异漏掉原文。' +
  '财报或公告金额要先锁定报表行标签和报表单位（千美元、百万美元、万美元等），再按题目要求的美元口径换算；不要省略报表单位。' +
  '遇到“第 N 项/章节”或图片相关问题时，调用 web_fetch 时请在 focus 参数中传入原问题或目标项，工具会先定位对应段落。' +
  '若已有证据包含题目要求的年份、编号、金额、人名或学历称谓，必须直接输出该结论；禁止把证据清单、来源罗列或检索过程当作最终答案。' +
  '学历类结论只回答题目所问的当前或最高学历；前置学历只有在题目明确询问历史教育经历时才补充。' +
  '检索路径优先级：先锁定主体和题目字段；优先官方标准组织、交易所/公司公告、官方简介；同一关键词或域名两轮无进展即换路径，不要重复近义同义词；列表页、首页、产品页、百科和社交摘要不能替代官方详情或公告。' +
  '最终回答前自检：列出关键数字/日期及其对应来源（标题或链接）；答案必须严格基于实际抓取到的网页内容或搜索结果摘要，不要编造。' +
  `只有到 ${MAX_TOOL_ROUNDS} 轮/140s 截止且证据仍不足时，最后才输出“未找到可靠来源”。` +
  '回答人物或观点起源类问题时，先按题目中的全部限定条件锁定主体，例如首发者、提出者；同一话题下的传播者、二创者或其他理论提出者属于干扰项，不得用其信息作答。' +
  '先判断题目最终要查的字段：若问题问学历/学位，主体一旦锁定，后续查询应围绕该主体的教育背景、毕业院校、学位展开；不要再反复搜索“最早提出者、出处、起源”。' +
  '同一站点连续两次抓取失败后，不要再抓取该站点；应换未使用过的来源，或基于已有证据收敛作答，避免在反爬页面上反复碰钉子。' +
  '回答学历学位时，可根据身份描述做通用换算：本科在读、大一至大四、某大学学生对应本科/学士；硕士研究生对应硕士；博士研究生对应博士。证据出现大学、学院、专业、留学、本科、在读等线索且没有硕士、博士、研究生线索时，应按本科/学士作答；不要因为未看到“学士”二字或未核实学校全名就拒绝作答。只有证据完全没有该主体的身份、年级、学校等任何线索时，才允许回答无法确定。' +
  '图片计数时，被遮挡或只露出局部的实体也要计入；倒影、阴影、镜像不计入。编号、主体或年份一旦确定，不要改抓相邻编号、相邻主体或相近年份；同一官方文档只抓取 HTML/TXT 中的一个可用版本，不要重复换格式抓取。' +
  '每轮最多并行调用一个 web_search 和一个 web_fetch；候选官方页面已有 2 个以上时，优先用 web_fetch_many 批量核对，减少抓取轮次。' +
  '列表统计类任务跟随网页提供的 Next/Last 分页链接，不要猜测站内 URL；filter 只用于保留日期、金额、作者、编号、比例、成员等目标字段所在行。' +
  'RFC/IETF 等编号文档直接使用搜索结果中的官方 RFC Editor 或 IETF 链接，不要先发散搜索历史背景。' +
  '题目问“截至某日的数量”时，优先使用结构化主页或公开接口的实时总数，再减去晚于截止日发布的条目数；不要用历史快照、历史数量或日均增速外推。' +
  '若题目问知乎用户回答数，且结果中出现 people/<token> 链接或可识别的 url_token，应直接 fetch https://www.zhihu.com/people/<token>；该工具会读取成员资料接口并按截止日扣减回答数，不要只抓取问题回答链接或知乎首页。' +
  'YouTube 频道题：若题目给出 @handle，优先访问官方 /videos?sort=views；最高播放视频领域以官方列表标题、简介和播放量为准，第三方转载或镜像只作兜底。' +
  '折线图/示意图题：除正文外，还要利用页面 SVG 标签、图片 alt/文件名和嵌入式图表数据；官方图表未标注数值时，再找 raw markdown、源码、镜像或两个以上独立转载交叉核对。' +
  '已有证据能支持的字段直接给出，不要用“网传、未确认”等弱化措辞覆盖证据结论，答案聚焦题目要求的字段。' +
  '最终回答只输出纯文本答案，不要输出任何工具调用标记、DSML、XML 标签、特殊控制标记或思考过程。回答使用中文。';

interface BenchmarkOptions {
  baseUrl: string;
  apiKey: string;
  prompt: string;
}

type CliMode = { mode: 'interactive' } | ({ mode: 'benchmark' } & BenchmarkOptions);

class UsageError extends Error {}

function parseCliArgs(argv: string[]): CliMode {
  if (argv.length === 0) return { mode: 'interactive' };

  let baseUrl: string | undefined;
  let apiKey: string | undefined;
  let prompt: string | undefined;

  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    const equals = token.indexOf('=');
    const name = equals >= 0 ? token.slice(0, equals) : token;
    const inline = equals >= 0 ? token.slice(equals + 1) : undefined;

    switch (name) {
      case '--baseurl':
      case '--base-url':
      case '--base_url':
        baseUrl = inline ?? argv[++index];
        break;
      case '--key':
      case '--api-key':
      case '--api_key':
        apiKey = inline ?? argv[++index];
        break;
      case 'prompt':
      case '--prompt':
        prompt = inline ?? argv[++index];
        break;
      default:
        // 忽略 Runner 可能附带的其它参数
        break;
    }
  }

  const benchmarkIntent = baseUrl !== undefined || apiKey !== undefined || prompt !== undefined;
  if (!benchmarkIntent) return { mode: 'interactive' };

  if (!baseUrl || !apiKey || prompt === undefined) {
    throw new UsageError(
      '跑分模式参数不完整。用法: dsh --baseurl <url> --key <key> prompt "<文本>"',
    );
  }

  return { mode: 'benchmark', baseUrl, apiKey, prompt };
}

/** 仅使用显式传入的 key 与 baseURL，不读取任何 .env / 环境变量中的 Key */
function createOpenAIClient(apiKey: string, baseUrl: string): OpenAI {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('缺少 --key 指定的 API Key');
  }
  if (!baseUrl || !baseUrl.trim()) {
    throw new Error('缺少 --baseurl 指定的接口地址');
  }

  const resolvedBaseUrl = baseUrl.trim().replace(/\/+$/, '');
  return new OpenAI({
    apiKey: apiKey.trim(),
    baseURL: resolvedBaseUrl,
    httpAgent: createOpenAIHttpAgent(resolvedBaseUrl),
    timeout: MODEL_TIMEOUT_MS,
    maxRetries: 0,
  });
}

function createInteractiveClient(): OpenAI {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) {
    throw new Error('缺少 DEEPSEEK_API_KEY，请在 .env 中配置');
  }
  const baseUrl = process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com';
  return createOpenAIClient(key, baseUrl);
}

function createAgent(
  client: OpenAI,
  session: Session,
  hooks: { onEvent?: (event: AgentEvent) => void; onTrace?: (event: AgentTraceEvent) => void },
): Agent {
  const registry = new ToolRegistry()
    .register(webSearchTool)
    .register(webFetchTool)
    .register(webFetchManyTool);

  return new Agent({
    client,
    registry,
    session,
    model: MODEL,
    maxRounds: MAX_TOOL_ROUNDS,
    onEvent: hooks.onEvent,
    onTrace: hooks.onTrace,
  });
}

function printBanner(sessionFile: string): void {
  const banner = boxen(
    chalk.bold.green('精简版 DeepSeek Harness\n') +
      chalk.gray('Multi-round Tool Calling · Session Persistence'),
    {
      padding: 1,
      margin: 1,
      borderStyle: 'double',
      borderColor: 'cyan',
      title: '⚡ SYSTEM ONLINE',
      titleAlignment: 'center',
    },
  );

  console.log(banner);
  console.log(chalk.gray(`  模型: ${MODEL} · 最大工具轮数: ${MAX_TOOL_ROUNDS}`));
  console.log(chalk.gray(`  会话文件: ${sessionFile}`));
}

/** 把 core 发出的结构化事件渲染成彩色终端输出 */
function handleAgentEvent(event: AgentEvent): void {
  switch (event.type) {
    case 'round-start':
      if (event.round === 1) {
        console.log(chalk.gray('⏳ AI 正在思考...'));
      } else {
        console.log(chalk.gray(`\n🔁 进入第 ${event.round}/${event.maxRounds} 轮`));
      }
      break;

    case 'tool-call':
      console.log(
        chalk.bgYellow.black(` 🛠️  Tool Trace (第 ${event.round} 轮): ${event.name} `) +
          chalk.yellow(`(${event.arguments || '{}'})`),
      );
      break;

    case 'tool-result': {
      const preview = event.result.replace(/\s+/g, ' ').slice(0, 80);
      const suffix = event.result.length > 80 ? '…' : '';
      console.log(chalk.gray(`   ↳ 返回 ${event.result.length} 字符: ${preview}${suffix}`));
      break;
    }

    case 'max-rounds':
      console.log(
        chalk.yellow(
          `\n⚠️  已达到最大工具调用轮数（${event.maxRounds}），基于已有信息生成最终回答...`,
        ),
      );
      break;
  }
}

function printAnswer(answer: string): void {
  console.log(
    boxen(answer.trim() || '（模型没有返回内容）', {
      padding: 1,
      margin: 1,
      borderStyle: 'round',
      borderColor: 'green',
      title: '✨ AI 回答',
      titleAlignment: 'center',
    }),
  );
}

async function runInteractive(): Promise<void> {
  const session = new Session(SESSION_FILE);
  session.appendSystem(SYSTEM_PROMPT);

  const agent = createAgent(createInteractiveClient(), session, { onEvent: handleAgentEvent });

  printBanner(session.file);

  const rl = readline.createInterface({
    input: process.stdin as any,
    output: process.stdout,
  });

  try {
    while (true) {
      let input: string;
      try {
        input = await rl.question(chalk.bold.blue('\n➤ 请输入指令 (输入 exit 退出): '));
      } catch {
        // stdin 已关闭（Ctrl+D 或管道输入结束）
        break;
      }

      const question = input.trim();
      if (question.toLowerCase() === 'exit') break;
      if (!question) continue;

      console.log(`\n${chalk.bold.cyan('❯ 用户')}: ${chalk.white(question)}`);

      try {
        const prepared = await preparePromptImages(question);
        const answer = await agent.run(prepared.content);
        printAnswer(answer);
        console.log(chalk.gray(`💾 对话已保存到 ${session.file}`));
      } catch (error: any) {
        console.log(chalk.red(`\n❌ 运行出错: ${error?.message ?? error}`));
        console.log(chalk.gray('当前会话已保留在 session.json 中。'));
      }
    }
  } finally {
    rl.close();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 非法参数按无参数处理
  }
  return {};
}

function singleLine(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  return text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function createTraceEventHandler(recorder: TraceRecorder): (event: AgentTraceEvent) => void {
  const pendingToolCalls = new Map<string, { arguments: Record<string, unknown>; time: number }>();

  return (event: AgentTraceEvent) => {
    if (event.kind === 'assistant') {
      const startedAt = Date.now();
      for (const toolCall of event.toolCalls ?? []) {
        pendingToolCalls.set(toolCall.id, {
          arguments: parseToolArguments(toolCall.arguments),
          time: startedAt,
        });
      }
      recorder.record(event.round, 'assistant', {
        content: stripToolMarkup(event.content),
      });
      return;
    }

    const pending = pendingToolCalls.get(event.toolCallId);
    pendingToolCalls.delete(event.toolCallId);
    recorder.record(event.round, 'tool', {
      name: event.name,
      arguments: pending?.arguments ?? {},
      result: event.content,
      end_time: Date.now(),
    });
  };
}

function sanitizeOutputs(cwd: string, artifacts: OutputArtifact[]): OutputArtifact[] {
  const verified: OutputArtifact[] = [];
  for (const artifact of artifacts) {
    try {
      const absolutePath = path.resolve(cwd, artifact.path);
      if (!fs.statSync(absolutePath).isFile()) continue;
      fs.accessSync(absolutePath, fs.constants.R_OK);
      const relativePath = path.relative(cwd, absolutePath);
      if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        continue;
      }
      const content = singleLine(artifact.content) || '（无文本内容）';
      verified.push({
        path: relativePath.split(path.sep).join('/'),
        content,
      });
    } catch {
      // 不可读取的文件不进入 outputs
    }
  }
  return verified;
}

async function writeResultAndExit(payload: string): Promise<never> {
  await new Promise<void>((resolve) => {
    process.stdout.write(`${payload}\n`, () => resolve());
  });
  process.exit(0);
}

function traceUserContent(content: SessionContent): string {
  if (typeof content === 'string') return content;
  const parts = content.map((part: UserContentPart) => {
    if (part.type !== 'image_url') return part;
    const url = part.image_url.url;
    const traceUrl =
      url.startsWith('data:') && url.length > 2000
        ? `${url.slice(0, 80)}...(${url.length} chars)`
        : url;
    return { type: 'image_url', image_url: { url: traceUrl } };
  });
  return JSON.stringify(parts);
}

async function runBenchmark(options: BenchmarkOptions): Promise<void> {
  const cwd = process.cwd();
  const tracePath = path.resolve(cwd, TRACE_FILE_NAME);
  let trace: TraceRecorder | undefined;
  let snapshot: DirectorySnapshot | undefined;
  let answer = '';
  let finished = false;

  setRunDeadline(PROCESS_START_MS + WORK_BUDGET_MS);

  const watchdog = setTimeout(() => {
    if (finished) return;
    finished = true;
    const cleanedAnswer =
      typeof answer === 'string' ? stripToolMarkup(answer).trim() : '';
    const finalAnswer = cleanedAnswer || buildEvidenceFallback();
    try {
      if (trace) {
        trace.record(1, 'assistant', { content: `[timeout] ${finalAnswer}` });
      } else {
        fs.writeFileSync(tracePath, '', 'utf8');
      }
    } catch {
      // 仍要输出合法结果
    }
    const result = { answer: finalAnswer, outputs: [], trace: tracePath };
    const payload = `<hb_result>${JSON.stringify(result)}</hb_result>`;
    try {
      fs.writeSync(1, `${payload}\n`);
    } catch {
      try {
        console.log(payload);
      } catch {
        // ignore
      }
    }
    process.exit(0);
  }, Math.max(0, WATCHDOG_MS - (Date.now() - PROCESS_START_MS)));

  try {
    trace = new TraceRecorder(cwd);
    snapshot = snapshotDirectory(cwd);

    let prepared: PromptPreparation;
    try {
      prepared = await preparePromptImages(options.prompt);
    } catch (error) {
      prepared = { text: options.prompt, images: [], content: options.prompt };
      console.error(`[vision] 图片预处理失败: ${errorMessage(error)}`);
    }

    trace.record(0, 'system', { content: SYSTEM_PROMPT });
    trace.record(1, 'user', { content: traceUserContent(prepared.content) });

    // 跑分会话写到系统临时目录，避免污染启动目录
    const sessionFile = path.join(
      os.tmpdir(),
      `my-crawler-agent-${process.pid}-${Date.now()}.json`,
    );
    const session = new Session(sessionFile);
    session.appendSystem(SYSTEM_PROMPT);

    const recorder = trace;
    const agent = createAgent(createOpenAIClient(options.apiKey, options.baseUrl), session, {
      onTrace: createTraceEventHandler(recorder),
    });

    answer = await agent.run(prepared.content);
  } catch (error) {
    console.error(`[benchmark] 运行异常: ${errorMessage(error)}`);
    answer = buildEvidenceFallback();
    try {
      trace?.record(1, 'assistant', { content: `[error] ${answer}` });
    } catch {
      // 轨迹写入失败时仍然保证输出合法结果
    }
  }

  if (finished) return;
  finished = true;
  clearTimeout(watchdog);

  answer = typeof answer === 'string' ? stripToolMarkup(answer).trim() : '';
  if (!answer || hasToolMarkup(answer)) {
    answer = buildEvidenceFallback();
  }

  let outputs: OutputArtifact[] = [];
  if (snapshot) {
    try {
      outputs = sanitizeOutputs(cwd, collectOutputs(snapshot));
    } catch (error) {
      console.error(`[outputs] 收集文件失败: ${errorMessage(error)}`);
    }
  }

  if (!trace) {
    try {
      fs.writeFileSync(tracePath, '', 'utf8');
    } catch {
      // 无法创建 trace 时仍输出相对路径占位
    }
  }

  const result = { answer, outputs, trace: tracePath };
  const payload = `<hb_result>${JSON.stringify(result)}</hb_result>`;
  await writeResultAndExit(payload);
}

function isBenchmarkIntent(argv: string[]): boolean {
  return argv.some((token) => {
    const name = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    return (
      name === '--baseurl' ||
      name === '--base-url' ||
      name === '--base_url' ||
      name === '--key' ||
      name === '--api-key' ||
      name === '--api_key' ||
      name === 'prompt' ||
      name === '--prompt'
    );
  });
}

async function emitFallbackBenchmarkResult(message: string): Promise<void> {
  const cwd = process.cwd();
  const tracePath = path.resolve(cwd, TRACE_FILE_NAME);
  try {
    const trace = new TraceRecorder(cwd);
    trace.record(0, 'system', { content: SYSTEM_PROMPT });
    trace.record(1, 'user', { content: '' });
    trace.record(1, 'assistant', {
      content: stripToolMarkup(`[error] ${message || '运行失败'}`),
    });
  } catch {
    try {
      fs.writeFileSync(tracePath, '', 'utf8');
    } catch {
      // 仍然返回相对路径占位
    }
  }
  const result = { answer: message || '运行失败', outputs: [], trace: tracePath };
  const payload = `<hb_result>${JSON.stringify(result)}</hb_result>`;
  await writeResultAndExit(payload);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const benchmarkIntent = isBenchmarkIntent(argv);
  let mode: CliMode;

  try {
    mode = parseCliArgs(argv);
  } catch (error) {
    if (benchmarkIntent) {
      console.error(`[benchmark] 参数或初始化失败: ${errorMessage(error)}`);
      await emitFallbackBenchmarkResult(`运行失败：${errorMessage(error)}`);
    }
    throw error;
  }

  if (mode.mode === 'benchmark') {
    // 跑分模式不加载 .env，避免任何 API Key 从 .env 回退
    try {
      loadEnvironment(false);
      await runBenchmark(mode);
    } catch (error) {
      console.error(`[benchmark] 未捕获异常: ${errorMessage(error)}`);
      await emitFallbackBenchmarkResult(`运行失败：${errorMessage(error)}`);
    }
    return;
  }

  loadEnvironment(true);
  await runInteractive();
}

main().catch((error) => {
  if (error instanceof UsageError) {
    console.error(error.message);
    process.exit(2);
  }

  console.error(chalk.red(`\n❌ 启动失败: ${errorMessage(error)}`));
  process.exitCode = 1;
});
