import fs from 'node:fs';
import path from 'node:path';

export type TraceRole = 'system' | 'user' | 'assistant' | 'tool';

export const TRACE_FILE_NAME = 'trace.jsonl';

const MSG_KEYS = new Set(['seq', 'turn', 'time', 'role', 'content']);
const TOOL_KEYS = new Set([
  'seq',
  'turn',
  'time',
  'role',
  'name',
  'arguments',
  'result',
  'end_time',
]);

const ALLOWED_ROLES = new Set<TraceRole>(['system', 'user', 'assistant', 'tool']);
const MAX_RESULT_CHARS = 4000;

export interface TraceFields {
  content?: unknown;
  name?: string;
  arguments?: unknown;
  result?: string;
  end_time?: number;
}

export interface TraceRecord {
  seq: number;
  turn: number;
  time: number;
  role: TraceRole;
  content?: string;
  name?: string;
  arguments?: unknown;
  result?: string;
  end_time?: number;
}

function normalizeArguments(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') {
    const raw = value.trim();
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function truncateResult(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  return text.length > MAX_RESULT_CHARS ? text.slice(0, MAX_RESULT_CHARS) : text;
}

/** 把每一轮对话与工具调用追加写入启动目录的 trace.jsonl */
export class TraceRecorder {
  readonly filePath: string;
  readonly relativeFileName = TRACE_FILE_NAME;
  private seq = 0;

  constructor(directory = process.cwd()) {
    this.filePath = path.resolve(directory, TRACE_FILE_NAME);
    fs.writeFileSync(this.filePath, '', 'utf8');
  }

  record(turn: number, role: TraceRole, fields: TraceFields = {}): void {
    if (!ALLOWED_ROLES.has(role)) return;
    if (!Number.isFinite(turn)) return;

    const now = Date.now();
    const obj: Record<string, unknown> =
      role === 'tool'
        ? {
            seq: this.seq,
            turn,
            time: now,
            role: 'tool',
            name: fields.name === undefined ? '' : String(fields.name),
            arguments: normalizeArguments(fields.arguments),
            result: truncateResult(fields.result),
            end_time:
              Number.isFinite(fields.end_time) && (fields.end_time as number) >= now
                ? fields.end_time
                : now,
          }
        : {
            seq: this.seq,
            turn,
            time: now,
            role,
            content: fields.content === undefined ? '' : fields.content,
          };

    const allowed = obj.role === 'tool' ? TOOL_KEYS : MSG_KEYS;
    const clean = Object.fromEntries(Object.entries(obj).filter(([k]) => allowed.has(k)));
    fs.appendFileSync(this.filePath, JSON.stringify(clean) + '\n', 'utf8');
    this.seq += 1;
  }
}
