import fs from 'node:fs/promises';
import path from 'node:path';

export type SessionRole = 'system' | 'user' | 'assistant' | 'tool';

export interface TextContentPart {
  type: 'text';
  text: string;
}

export interface ImageUrlContentPart {
  type: 'image_url';
  image_url: {
    url: string;
  };
}

export type UserContentPart = TextContentPart | ImageUrlContentPart;
export type SessionContent = string | UserContentPart[];

export interface AssistantToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

/** 与 OpenAI / DeepSeek 消息格式保持结构兼容的会话消息 */
export interface SessionMessage {
  role: SessionRole;
  content: SessionContent | null;
  tool_calls?: AssistantToolCall[];
  tool_call_id?: string;
}

export interface SessionSnapshot {
  version: 1;
  createdAt: string;
  updatedAt: string;
  messages: SessionMessage[];
}

/**
 * Session —— 精简版会话日志。
 *
 * 对应 DeepSeek Harness 中 session log 的角色：
 * 只负责持有消息历史并持久化到本地 JSON，不感知模型与 UI。
 * 每次 save() 都会把完整对话历史写入 session.json。
 */
export class Session {
  private readonly messages: SessionMessage[] = [];
  private readonly createdAt = new Date().toISOString();
  private updatedAt = this.createdAt;
  private readonly filePath: string;

  constructor(filePath = 'session.json') {
    this.filePath = path.resolve(process.cwd(), filePath);
  }

  get file(): string {
    return this.filePath;
  }

  append(message: SessionMessage): this {
    this.messages.push(message);
    return this;
  }

  appendSystem(content: string): this {
    return this.append({ role: 'system', content });
  }

  appendUser(content: SessionContent): this {
    return this.append({ role: 'user', content });
  }

  setMessageContent(index: number, content: SessionContent): void {
    const message = this.messages[index];
    if (message) message.content = content;
  }

  getMessages(): readonly SessionMessage[] {
    return this.messages;
  }

  toSnapshot(): SessionSnapshot {
    return {
      version: 1,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      messages: this.messages,
    };
  }

  async save(): Promise<string> {
    this.updatedAt = new Date().toISOString();
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(
      this.filePath,
      `${JSON.stringify(this.toSnapshot(), null, 2)}\n`,
      'utf8',
    );
    return this.filePath;
  }
}
