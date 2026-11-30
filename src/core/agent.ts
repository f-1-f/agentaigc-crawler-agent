import type OpenAI from 'openai';
import type { ToolRegistry } from './registry';
import type { Session, SessionMessage } from './session';

export const DEFAULT_MAX_ROUNDS = 5;

/** Agent 运行过程中向 UI 发出的事件，core 本身不依赖 chalk / boxen */
export type AgentEvent =
  | { type: 'round-start'; round: number; maxRounds: number }
  | { type: 'tool-call'; round: number; name: string; arguments: string }
  | { type: 'tool-result'; round: number; name: string; result: string }
  | { type: 'max-rounds'; maxRounds: number };

export interface AgentOptions {
  client: OpenAI;
  registry: ToolRegistry;
  session: Session;
  model?: string;
  maxRounds?: number;
  onEvent?: (event: AgentEvent) => void;
}

/**
 * Agent —— 精简版 DeepSeek Harness 的 agent loop。
 *
 * 一轮 = 一次模型请求 + 它调用的所有工具。
 * 模型每轮都可以继续调用工具（搜索 -> 抓取 -> 再搜索），
 * 直到返回纯文本回答，或达到 maxRounds（默认 5）上限。
 */
export class Agent {
  private readonly client: OpenAI;
  private readonly registry: ToolRegistry;
  private readonly session: Session;
  private readonly model: string;
  private readonly maxRounds: number;
  private readonly onEvent?: (event: AgentEvent) => void;

  constructor(options: AgentOptions) {
    this.client = options.client;
    this.registry = options.registry;
    this.session = options.session;
    this.model = options.model ?? 'deepseek-chat';
    this.maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
    this.onEvent = options.onEvent;
  }

  /** 执行一次用户提问，返回最终回答，并把完整对话写入 session.json */
  async run(userInput: string): Promise<string> {
    this.session.appendUser(userInput);

    try {
      for (let round = 1; round <= this.maxRounds; round++) {
        this.emit({ type: 'round-start', round, maxRounds: this.maxRounds });

        const response = await this.client.chat.completions.create({
          model: this.model,
          messages: this.toApiMessages(),
          tools: this.registry.toFunctionSchemas() as OpenAI.Chat.ChatCompletionTool[],
          tool_choice: 'auto',
        });

        const message = response.choices[0]?.message;
        if (!message) throw new Error('模型没有返回任何消息');

        this.session.append(message);

        const toolCalls = message.tool_calls ?? [];
        if (toolCalls.length === 0) {
          return message.content ?? '';
        }

        for (const toolCall of toolCalls) {
          const name = toolCall.function.name;
          const rawArguments = toolCall.function.arguments;

          this.emit({ type: 'tool-call', round, name, arguments: rawArguments });

          const result = await this.registry.execute(name, rawArguments);

          this.emit({ type: 'tool-result', round, name, result });
          this.session.append({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: result,
          });
        }
      }

      // 达到轮数上限：不再提供工具，让模型基于已有结果给出最终回答
      this.emit({ type: 'max-rounds', maxRounds: this.maxRounds });

      const finalResponse = await this.client.chat.completions.create({
        model: this.model,
        messages: this.toApiMessages(),
      });

      const finalMessage = finalResponse.choices[0]?.message;
      if (!finalMessage) throw new Error('模型没有返回最终回答');

      this.session.append(finalMessage);
      return finalMessage.content ?? '';
    } finally {
      await this.session.save();
    }
  }

  private toApiMessages(): OpenAI.Chat.ChatCompletionMessageParam[] {
    // SessionMessage 与 OpenAI 消息格式结构兼容，这里仅做类型层面的转换
    return this.session.getMessages() as unknown as OpenAI.Chat.ChatCompletionMessageParam[];
  }

  private emit(event: AgentEvent): void {
    this.onEvent?.(event);
  }
}
