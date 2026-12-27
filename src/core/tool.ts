/**
 * Tool —— 工具能力的“服务定义”。
 *
 * 借鉴精简版 DeepSeek Harness 的 seam 思路：
 * 工具本身不依赖具体模型或终端，只描述名称、描述、参数 schema 和执行逻辑。
 * 具体由哪个模型调用、在什么界面展示，是 core/agent.ts 与 src/index.ts 的事。
 */

export type ToolArgs = Record<string, unknown>;

export interface ToolParameterProperty {
  type: string;
  description?: string;
  items?: ToolParameterProperty;
}

export interface ToolParameters {
  type: 'object';
  properties: Record<string, ToolParameterProperty>;
  required?: string[];
  // 与 OpenAI / DeepSeek 的 FunctionParameters 保持结构兼容
  [key: string]: unknown;
}

export interface Tool<TArgs extends ToolArgs = ToolArgs> {
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolParameters;
  execute(args: TArgs): Promise<string>;
}

/** OpenAI / DeepSeek Function Calling 所需的工具 schema */
export interface FunctionToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: ToolParameters;
  };
}
