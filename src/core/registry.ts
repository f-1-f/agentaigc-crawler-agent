import type { FunctionToolSchema, Tool, ToolArgs } from './tool';

/**
 * ToolRegistry —— 工具注册表。
 *
 * 对应 DeepSeek Harness 中 ctx.tools 的角色：
 * - 负责注册和查找工具
 * - 把工具描述转换成模型可识别的 Function Calling schema
 * - 统一处理未知工具、参数解析失败和执行异常
 */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`工具重复注册: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  /** 转换成 OpenAI / DeepSeek 兼容的 tools 数组 */
  toFunctionSchemas(): FunctionToolSchema[] {
    return this.list().map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
  }

  /**
   * 执行一次工具调用。任何失败都会转换成文本结果回传给模型，
   * 而不是抛出异常中断整个 Agent 循环。
   */
  async execute(name: string, rawArguments: string): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) return `未知工具：${name}`;

    let args: ToolArgs = {};
    if (rawArguments.trim()) {
      try {
        const parsed = JSON.parse(rawArguments);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return '参数错误：工具参数必须是 JSON 对象';
        }
        args = parsed as ToolArgs;
      } catch (error: any) {
        return `参数 JSON 解析失败：${error?.message ?? error}`;
      }
    }

    try {
      return await tool.execute(args);
    } catch (error: any) {
      return `工具执行失败：${error?.message ?? error}`;
    }
  }
}
