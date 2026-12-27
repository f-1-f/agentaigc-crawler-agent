import type OpenAI from 'openai';
import type { ToolRegistry } from './registry';
import type { Session, SessionContent, TextContentPart } from './session';
import {
  effectiveTimeout,
  getRemainingMs,
  setCurrentQuestion,
  hasEvidence,
  pickSourceUrl,
  buildEvidenceFallback,
  buildEvidenceDigest,
  getEarlyStopBlockReason,
  questionNeedsConcreteFact,
  getEvidenceStats,
  getCurrentQuestion,
} from './runstate';
import { hasToolMarkup, stripToolMarkup } from './answer';

export const DEFAULT_MAX_ROUNDS = 8;
const MODEL_TIMEOUT_MS = 40000;
const VISION_MODEL_TIMEOUT_MS = 20000;
const EARLY_STOP_RESERVE_MS = 3000;
const FINAL_EVIDENCE_DIGEST_LIMIT = 10;
const LATEST_TOOL_RESULT_CHARS = 1800;
const OLD_TOOL_RESULT_CHARS = 700;
const ASSISTANT_CONTENT_CHARS = 1000;

function compactMessageContent(content: unknown, maxChars: number): string {
  const raw = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  const compact = raw.replace(/\s+/g, ' ').trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars)}…[历史证据已压缩]`;
}
const FINAL_ANSWER_NUDGE =
  '请直接输出最终答案正文，不要再调用工具，也不要输出任何工具调用标记、XML 标签或特殊控制标记。' +
  '答案必须基于已抓取到的内容或搜索摘要，并至少注明一个来源（标题或链接）。' +
  '输出前请自检：列出关键数字/日期及其对应来源；题目要求具体数字或日期但证据中确实没有时，才明确说明未找到可靠来源，不要编造。' +
  '若证据已给出公式和上一步数值，而题目要求派生中间量，可按公式计算并列出计算口径，不要遗漏题目要求的派生字段。';
const REFUSAL_RETRY_NUDGE =
  '已有缓存的搜索结果或网页证据。不要仅因某来源未确认就拒绝作答：从已有证据中抽取题目要求的字段；证据能支持的结论直接给出，确实缺失的单个字段才标注未找到，不要解释检索过程。';

function isRefusalReply(text: string): boolean {
  const normalized = text.trim();
  return /^(未能|无法|未找到|没有可靠|没有找到|不能据此|未见可靠|公开资料只能|无法给出|不确认|证据不足)/.test(normalized)
    || /未找到可靠来源|无法确认答案|不能据此推算|未见可靠公开来源|未能在时间预算|来源证据摘要|以下为已获取的来源证据/.test(normalized);
}
const CONTINUE_NUDGE_PREFIX = '【禁止提前结束】';
const STEERING_ROUND_4 =
  '第 4 轮收敛检查：先确认主体和题目要求的字段（年份/编号/金额/符号/学历/截止日数量）。' +
  '不要再用近义同义词空转；同一关键词或域名两轮无进展就换官方来源、别名、英文名或直接抓取已召回的官方 URL。' +
  '列表页、首页、产品页、百科和社交摘要不能替代官方详情、交易所公告或官方简介。';
const STEERING_ROUND_7 =
  '已进入第 7 轮（后半程交叉验证/补漏阶段）：前 6 轮用于搜索+抓取，后 6 轮用于交叉验证与补漏。' +
  '禁止重复已使用的 query 或 URL；请换关键词/换站点/抓取新 URL 或对关键事实交叉验证。' +
  '如果证据已经充分，请直接给出纯文本最终答案（含来源，禁止任何工具调用标记）。';
const STEERING_ROUND_9 =
  '第 9 轮进入收敛阶段：除非发现主体明显错误，否则不要再新增宽泛搜索。优先抓取已召回的官方 URL，或从已有证据抽取题目字段；' +
  '最后约 20 秒不做新的长抓取。已有证据能支持的字段直接给出，确实缺失的单个字段标注未找到，不要罗列检索过程。';

function questionText(input: SessionContent): string {
  if (typeof input === 'string') return input;
  return input
    .filter((part): part is TextContentPart => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

/** Agent 运行过程中向 UI 发出的事件，core 本身不依赖 chalk / boxen */
export type AgentEvent =
  | { type: 'round-start'; round: number; maxRounds: number }
  | { type: 'tool-call'; round: number; name: string; arguments: string }
  | { type: 'tool-result'; round: number; name: string; result: string }
  | { type: 'max-rounds'; maxRounds: number };

/** 供 trace / 审计使用的结构化轨迹事件 */
export type AgentTraceEvent =
  | {
      kind: 'assistant';
      round: number;
      content: string;
      toolCalls?: Array<{ id: string; type: string; name: string; arguments: string }>;
    }
  | {
      kind: 'tool';
      round: number;
      name: string;
      toolCallId: string;
      content: string;
    };

export interface AgentOptions {
  client: OpenAI;
  registry: ToolRegistry;
  session: Session;
  model?: string;
  maxRounds?: number;
  onEvent?: (event: AgentEvent) => void;
  onTrace?: (event: AgentTraceEvent) => void;
}

/**
 * Agent —— 精简版 DeepSeek Harness 的 agent loop。
 *
 * 一轮 = 一次模型请求 + 它调用的所有工具。
 * 模型每轮都可以继续调用工具（搜索 -> 抓取 -> 再搜索），
 * 直到返回纯文本回答，或达到 maxRounds（默认 12）上限。
 */
export class Agent {
  private readonly client: OpenAI;
  private readonly registry: ToolRegistry;
  private readonly session: Session;
  private readonly model: string;
  private readonly maxRounds: number;
  private readonly onEvent?: (event: AgentEvent) => void;
  private readonly onTrace?: (event: AgentTraceEvent) => void;

  constructor(options: AgentOptions) {
    this.client = options.client;
    this.registry = options.registry;
    this.session = options.session;
    this.model = options.model ?? 'deepseek-chat';
    this.maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
    this.onEvent = options.onEvent;
    this.onTrace = options.onTrace;
  }

  /** 执行一次用户提问，返回最终回答，并把完整对话写入 session.json */
  async run(userInput: SessionContent): Promise<string> {
    setCurrentQuestion(questionText(userInput));
    this.session.appendUser(userInput);

    if (process.env.BENCH_DISABLE_VISION === '1' || process.env.BENCH_DISABLE_VISION === 'true') {
      if (this.degradeMultimodalInput()) {
        console.error('[vision] 已按 BENCH_DISABLE_VISION 跳过图片直传，仅使用文字内容');
      }
    }

    let round = 1;
    try {
      for (round = 1; round <= this.maxRounds; round++) {
        if (getRemainingMs() < 8000) break;
        if (round === 4) {
          this.session.append({ role: 'user', content: STEERING_ROUND_4 });
        }
        if (round === 7) {
          this.session.append({ role: 'user', content: STEERING_ROUND_7 });
        }
        if (round === 9) {
          this.session.append({ role: 'user', content: STEERING_ROUND_9 });
        }
        this.emit({ type: 'round-start', round, maxRounds: this.maxRounds });

        let response: OpenAI.Chat.ChatCompletion;
        try {
          response = await this.complete({ withTools: true });
        } catch (error) {
          console.error(
            `[agent] 第 ${round} 轮模型调用失败: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );

          // 首轮且尚无证据时，平台模型偶发超时；在预算允许内等待 2 秒重试一次。
          if (round === 1 && !hasEvidence() && getRemainingMs() > 70000) {
            console.error('[agent] 第 1 轮模型调用超时，2 秒后重试一次');
            await new Promise((resolve) => setTimeout(resolve, 2000));
            try {
              response = await this.complete({ withTools: true });
            } catch (retryError) {
              console.error(
                `[agent] 第 1 轮重试仍失败: ${
                  retryError instanceof Error ? retryError.message : String(retryError)
                }`,
              );
              throw retryError;
            }
          } else if (round > 1 || hasEvidence()) {
            return await this.requestFinalAnswer(round);
          } else {
            throw error;
          }
        }

        const message = response.choices[0]?.message;
        if (!message) throw new Error('模型没有返回任何消息');

        const toolCalls = message.tool_calls ?? [];
        const messageContent = message.content ?? '';
        const messageRecord = message as unknown as Record<string, unknown>;
        const reasoningContent =
          messageRecord.reasoning_content ?? messageRecord.reasoning ?? '';
        const content =
          messageContent.trim() ||
          (typeof reasoningContent === 'string' ? reasoningContent : String(reasoningContent ?? ''));

        if (toolCalls.length === 0) {
          const canFinishNow =
            round >= this.maxRounds || getRemainingMs() <= EARLY_STOP_RESERVE_MS;

          if (content.trim() && !hasToolMarkup(content)) {
            if (!canFinishNow) {
              const blockReason =
                round >= 3
                  ? getEarlyStopBlockReason() ??
                    (questionNeedsConcreteFact() && !/\d/.test(content)
                      ? '题目要求具体数字/日期，但当前答案未给出可核验的具体数字/日期'
                      : undefined)
                  : undefined;
              if (blockReason) {
                this.session.append({ role: 'assistant', content: content.slice(0, 500) });
                this.emitTrace({
                  kind: 'assistant',
                  round,
                  content: `[提前结束被拦截：${blockReason}]`,
                });
                this.session.append({
                  role: 'user',
                  content: this.buildContinueNudge(blockReason),
                });
                continue;
              }
            }

            const finalAnswer = this.finalizeAnswer(content);
            this.session.append({ role: 'assistant', content: finalAnswer });
            this.emitTrace({ kind: 'assistant', round, content: finalAnswer });
            return finalAnswer;
          }

          const cleaned = stripToolMarkup(content);
          this.session.append({ role: 'assistant', content: cleaned.slice(0, 500) });
          this.emitTrace({
            kind: 'assistant',
            round,
            content: '[格式错误，已要求重试]',
          });
          if (!canFinishNow) {
            const blockReason =
              getEarlyStopBlockReason() ?? '回答格式错误或包含工具调用标记';
            this.session.append({
              role: 'user',
              content: this.buildContinueNudge(blockReason),
            });
            continue;
          }
          this.session.append({ role: 'user', content: FINAL_ANSWER_NUDGE });
          return await this.requestFinalAnswer(round);
        }

        this.session.append(message);
        this.emitTrace({
          kind: 'assistant',
          round,
          content,
          toolCalls: toolCalls.map((toolCall) => ({
            id: toolCall.id,
            type: toolCall.type,
            name: toolCall.function.name,
            arguments: toolCall.function.arguments,
          })),
        });

        let progressed = false;
        for (const toolCall of toolCalls) {
          const name = toolCall.function.name;
          const rawArguments = toolCall.function.arguments;

          this.emit({ type: 'tool-call', round, name, arguments: rawArguments });

          const result = await this.registry.execute(name, rawArguments);

          this.emit({ type: 'tool-result', round, name, result });
          this.emitTrace({
            kind: 'tool',
            round,
            name,
            toolCallId: toolCall.id,
            content: result,
          });
          this.session.append({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: result,
          });

          const blockedDuplicate =
            result.startsWith('【重复查询拦截】') || result.startsWith('【重复抓取拦截】');
          if (!blockedDuplicate) progressed = true;
        }

        if (!progressed && round < this.maxRounds) {
          this.session.append({
            role: 'user',
            content: this.buildContinueNudge(
              '本轮所有 query 或 URL 都是重复调用，没有换用新的 query 或 URL',
            ),
          });
        }
      }

      // 达到轮数上限：不再提供工具，让模型基于已有结果给出最终回答
      this.emit({ type: 'max-rounds', maxRounds: this.maxRounds });
      return await this.requestFinalAnswer(this.maxRounds);
    } catch (error) {
      console.error(
        `[agent] 运行异常，改用证据兜底: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      const finalAnswer = this.finalizeAnswer('');
      this.session.append({ role: 'assistant', content: finalAnswer });
      this.emitTrace({
        kind: 'assistant',
        round: Math.min(round, this.maxRounds),
        content: finalAnswer,
      });
      return finalAnswer;
    } finally {
      await this.session.save();
    }
  }

  private buildContinueNudge(reason: string): string {
    const stats = getEvidenceStats();
    return (
      `${CONTINUE_NUDGE_PREFIX}${reason}。当前证据：${stats.resultCount} 条结果、${stats.sourceDomains.length} 个来源、${stats.fetchedDomains.length} 个已抓取域名、${stats.nonEmptySnippets} 条摘要。` +
      '下一轮应更换未使用过的关键词/别名/英文名/官方站点，或抓取已召回但未抓取的官方 URL；重复 query 会被拦截，不要重复同一失败域名。' +
      `若已有证据包含题目字段，就直接抽取作答；最多持续到第 ${this.maxRounds} 轮或 160s 截止。`
    );
  }

  /** 要求模型直接给出最终答案；拒绝空文本或 DSML/工具标记，失败时用已收集证据兜底 */
  private async requestFinalAnswer(round: number): Promise<string> {
    let lastContent = '';

    if (getRemainingMs() < 8000) {
      const finalAnswer = this.finalizeAnswer('');
      this.session.append({ role: 'assistant', content: finalAnswer });
      this.emitTrace({ kind: 'assistant', round, content: finalAnswer });
      return finalAnswer;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      let response: OpenAI.Chat.ChatCompletion;
      try {
        response = await this.complete({ withTools: false });
      } catch (error) {
        console.error(
          `[agent] 最终回答请求失败: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (attempt === 0 && getRemainingMs() > 5000) continue;
        break;
      }

      const message = response.choices[0]?.message;
      if (!message) continue;
      const content = message.content ?? '';
      lastContent = content;

      if (content.trim() && !hasToolMarkup(content)) {
        const cleanedForCheck = stripToolMarkup(content);
        if (attempt === 0 && cleanedForCheck.length >= 20 && isRefusalReply(cleanedForCheck) && hasEvidence()) {
          this.session.append({
            role: 'user',
            content:
              REFUSAL_RETRY_NUDGE +
              '\n\n已有证据清单（请直接从中抽取题目要求的字段，不要只复述证据）：\n' +
              buildEvidenceDigest(),
          });
          continue;
        }
        const finalAnswer = this.finalizeAnswer(content);
        this.session.append({ role: 'assistant', content: finalAnswer });
        this.emitTrace({ kind: 'assistant', round, content: finalAnswer });
        return finalAnswer;
      }

      const cleaned = stripToolMarkup(content);
      if (attempt > 0 && cleaned.length >= 20 && !hasToolMarkup(cleaned)) {
        const finalAnswer = this.finalizeAnswer(cleaned);
        this.session.append({ role: 'assistant', content: finalAnswer });
        this.emitTrace({ kind: 'assistant', round, content: finalAnswer });
        return finalAnswer;
      }

      if (attempt === 0) {
        this.session.append({ role: 'user', content: FINAL_ANSWER_NUDGE });
      }
    }

    const finalAnswer = this.finalizeAnswer(stripToolMarkup(lastContent));
    this.session.append({ role: 'assistant', content: finalAnswer });
    this.emitTrace({ kind: 'assistant', round, content: finalAnswer });
    return finalAnswer;
  }

  private finalizeAnswer(raw: string): string {
    const cleaned = stripToolMarkup(raw);
    if (!hasEvidence()) return '未找到可靠来源，无法确认答案。';
    if (!cleaned) return buildEvidenceFallback();

    const question = getCurrentQuestion();
    const strictAnswerOnly =
      /只返回|只输出|不要输出.*来源|不要附上.*来源|YYYY-MM-DD/i.test(question);
    let answer = cleaned;
    if (!strictAnswerOnly && !/https?:\/\/|来源|参考|出处/i.test(answer)) {
      const sourceUrl = pickSourceUrl(answer);
      if (sourceUrl) answer = `${answer}\n\n来源：${sourceUrl}`;
    }
    return answer;
  }

  private hasMultimodalInput(): boolean {
    return this.session.getMessages().some(
      (message) =>
        message.role === 'user' &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === 'image_url'),
    );
  }

  private async complete(options: {
    withTools: boolean;
  }): Promise<OpenAI.Chat.ChatCompletion> {
    const buildRequest = () => ({
      model: this.model,
      messages: this.buildApiMessages(options.withTools),
      ...(options.withTools
        ? {
            tools: this.registry.toFunctionSchemas() as OpenAI.Chat.ChatCompletionTool[],
            tool_choice: 'auto' as const,
          }
        : {}),
    });
    const timeoutFor = () => {
      const baseTimeout = this.hasMultimodalInput()
        ? VISION_MODEL_TIMEOUT_MS
        : MODEL_TIMEOUT_MS;
      return Math.max(1000, effectiveTimeout(baseTimeout, 500));
    };

    try {
      return await this.client.chat.completions.create(buildRequest(), { timeout: timeoutFor() });
    } catch (error) {
      if (!this.hasMultimodalInput()) throw error;

      const message = error instanceof Error ? error.message : String(error);
      const status = (error as any)?.status;
      const rejectedInput =
        status === 400 ||
        status === 415 ||
        status === 422 ||
        /image|multimodal|vision|unsupported|invalid.*content/i.test(message);

      // 图片请求超时或被拒时，不重复发送同一组图片，立即降级为纯文本，避免拖满 180s。
      if (!this.degradeMultimodalInput()) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      console.error(
        `[vision] 多模态请求失败（${rejectedInput ? '输入不支持' : '超时/网络错误'}），已降级为纯文本: ${reason}`,
      );
      return await this.client.chat.completions.create(buildRequest(), {
        timeout: timeoutFor(),
      });
    }
  }

  /** 把会话中带图片的 user 消息降级为纯文本，返回是否发生了降级 */
  private degradeMultimodalInput(): boolean {
    const messages = this.session.getMessages();
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.role !== 'user' || !Array.isArray(message.content)) continue;

      const text = message.content
        .filter((part): part is TextContentPart => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      const hadImages = message.content.some((part) => part.type === 'image_url');
      const note = hadImages
        ? '\n\n[图片无法加载：图片请求失败或当前模型不支持图片输入，请仅根据以上文字内容回答。]'
        : '';
      this.session.setMessageContent(index, `${text}${note}`);
      return true;
    }
    return false;
  }

  private buildApiMessages(withTools: boolean): OpenAI.Chat.ChatCompletionMessageParam[] {
    const messages = this.session.getMessages() as unknown as OpenAI.Chat.ChatCompletionMessageParam[];

    if (!withTools) {
      const system = messages.find((message) => message.role === 'system');
      const firstUser = messages.find((message) => message.role === 'user');
      const evidence = buildEvidenceDigest(FINAL_EVIDENCE_DIGEST_LIMIT);
      const compactFinalMessage: OpenAI.Chat.ChatCompletionMessageParam = {
        role: 'user',
        content:
          `题目：${getCurrentQuestion()}\n\n` +
          '已有证据摘要（直接据此抽取题目要求的字段，不要复述检索过程；证据不足的字段才标注未找到）：\n' +
          `${evidence || '（暂无可用证据）'}`,
      };
      const finalMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
      if (system) finalMessages.push(system);
      if (firstUser) finalMessages.push(firstUser);
      finalMessages.push(compactFinalMessage);
      return finalMessages;
    }

    return messages.map((message, index) => {
      if (message.role === 'tool') {
        const maxChars =
          index === messages.length - 1 ? LATEST_TOOL_RESULT_CHARS : OLD_TOOL_RESULT_CHARS;
        return { ...message, content: compactMessageContent(message.content, maxChars) };
      }
      if (message.role === 'assistant') {
        const copied = { ...message };
        if (typeof copied.content === 'string') {
          copied.content = compactMessageContent(copied.content, ASSISTANT_CONTENT_CHARS);
        }
        return copied as OpenAI.Chat.ChatCompletionMessageParam;
      }
      return message;
    });
  }

  private emit(event: AgentEvent): void {
    this.onEvent?.(event);
  }

  private emitTrace(event: AgentTraceEvent): void {
    this.onTrace?.(event);
  }
}
