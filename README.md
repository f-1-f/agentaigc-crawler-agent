# 精简版 DeepSeek Harness Agent

一个运行在终端里的 **AI 爬虫 Agent**，也是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 核心架构的极简复刻：

- **多轮工具调用**：模型可以连续搜索、抓取、再搜索，最多 5 轮，直到信息足够才回答
- **会话持久化**：每一轮问答结束后，完整对话历史写入本地 `session.json`
- **彩色终端界面**：`boxen` 边框 + `chalk` 配色，实时展示工具调用轨迹
- **分层架构**：core（工具 / 注册表 / 会话 / Agent 循环）与 tools（具体能力）解耦，UI 只负责渲染

## 架构

```
src/
├── index.ts              # TUI 外壳：banner、REPL、事件渲染（唯一依赖 chalk/boxen 的文件）
├── core/
│   ├── tool.ts           # 工具能力的 Service Definition（与模型、UI 无关）
│   ├── registry.ts       # 工具注册表：查找、schema 转换、统一错误处理
│   ├── session.ts        # 会话日志：持有消息历史并写入 session.json
│   └── agent.ts          # Agent 循环：多轮工具调用（最多 5 轮）
└── tools/
    ├── web_search.ts     # Tavily 搜索能力
    └── web_fetch.ts      # 网页抓取能力（axios + cheerio）
```

与 DeepSeek Harness 概念的对应关系：

| 本项目 | DeepSeek Harness 中的对应物 |
| --- | --- |
| `core/tool.ts` | 能力 seam 的 Service Definition（工具契约） |
| `core/registry.ts` | `ctx.tools` 工具注册表与执行流水线 |
| `core/session.ts` | Session 日志（模型上下文的唯一来源） |
| `core/agent.ts` | `agent-loop`（turn / step / tool call） |
| `tools/*.ts` | 具体能力提供方（web 搜索、网页抓取） |
| `src/index.ts` | 应用外壳 / TUI，只消费 core 发出的事件 |

核心原则和 Harness 一致：**core 不依赖终端界面，工具不依赖模型提供方**。UI 通过 `AgentEvent` 感知运行过程，工具只负责执行并返回文本结果。

## 工作流程

```
用户提问
   │
   ▼
┌────────────────────────────────────────────┐
│ Agent 调用 deepseek-chat（附带工具 schema）│
└────────────────────────────────────────────┘
   │
   ├── 模型返回 tool_calls ──► ToolRegistry 执行 ──► 结果回传 ──┐
   │                                                            │
   │◄────────────── 下一轮（最多 5 轮）──────────────────────────┘
   │
   ├── 模型返回纯文本 ──► 打印回答，写入 session.json
   │
   └── 达到 5 轮上限 ──► 发起一次不带工具的请求，强制模型基于已有信息作答
```

## 环境要求

- **Node.js 20.x**（已在 Node 20.12.2 验证；本项目所有依赖均已锁定为 Node 20 可用版本）
- DeepSeek API Key（[platform.deepseek.com](https://platform.deepseek.com/)）
- Tavily API Key（[tavily.com](https://tavily.com/)）

> 依赖刻意停留在 Node 20 兼容版本：`openai@4`、`cheerio@1.0.0`、`boxen@5`、`chalk@4`，无需 Node 22/24。

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 创建 .env
cat > .env <<'EOF'
DEEPSEEK_API_KEY=sk-xxxxxxxxxxxxxxxx
DEEPSEEK_BASE_URL=https://api.deepseek.com
TAVILY_API_KEY=tvly-xxxxxxxxxxxxxxxx
EOF

# 3. 编译并运行（开发模式）
npm run dev
```

启动后直接输入问题，例如：

```
➤ 请输入指令 (输入 exit 退出): 帮我找一下 TypeScript 5.4 有哪些新特性
```

终端会依次显示每一轮的工具调用，例如：

```
⏳ AI 正在思考...
 🛠️  Tool Trace (第 1 轮): web_search ({"query":"TypeScript 5.4 new features"})
   ↳ 返回 486 字符: 关于 "TypeScript 5.4 new features" 的真实搜索结果：...
🔁 进入第 2/5 轮
 🛠️  Tool Trace (第 2 轮): web_fetch ({"url":"https://devblogs.microsoft.com/typescript/..."})
```

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 用 ts-node 直接运行 TypeScript 源码 |
| `npm run build` | 编译到 `dist/` |
| `npm start` | 运行已编译的 `dist/index.js` |
| `npm run typecheck` | 仅做类型检查 |

## 配置项

| 环境变量 | 说明 |
| --- | --- |
| `DEEPSEEK_API_KEY` | DeepSeek API 密钥（必填） |
| `DEEPSEEK_BASE_URL` | OpenAI 兼容接口地址，默认 `https://api.deepseek.com` |
| `TAVILY_API_KEY` | Tavily 搜索密钥（使用 `web_search` 时必填） |

## session.json

每次 `Agent.run()` 结束（包括出错的情况）都会在**工作目录**写入 `session.json`，结构如下：

```json
{
  "version": 1,
  "createdAt": "2026-11-26T09:00:00.000Z",
  "updatedAt": "2026-11-26T09:00:05.000Z",
  "messages": [
    { "role": "system", "content": "你是一个网络爬虫助手..." },
    { "role": "user", "content": "帮我查一下 TypeScript 5.4 的新特性" },
    {
      "role": "assistant",
      "content": null,
      "tool_calls": [
        {
          "id": "call_abc",
          "type": "function",
          "function": { "name": "web_search", "arguments": "{\"query\":\"TypeScript 5.4\"}" }
        }
      ]
    },
    { "role": "tool", "tool_call_id": "call_abc", "content": "关于 ... 的搜索结果..." }
  ]
}
```

每次启动会新建一个会话，因此再次运行会覆盖上一次的 `session.json`。该文件已在 `.gitignore` 中排除。

## 多轮调用与容错

- 模型每轮都会拿到完整的对话历史（含此前的工具结果）和工具 schema，因此可以自主决定继续搜索/抓取还是回答。
- 工具执行失败、参数 JSON 解析失败、未知工具名、参数缺失都不会中断循环，而是作为工具结果回传给模型，让它自行纠正。
- 单次网页抓取超时 8 秒、正文最多 3000 字符，避免上下文无限膨胀。
- 最多 5 轮工具调用；到上限后强制模型基于已有结果作答，防止死循环。

## 新增一个工具

1. 在 `src/tools/` 下创建文件，导出一个实现 `Tool` 接口的对象（名称、描述、参数 schema、`execute`）。
2. 在 `src/index.ts` 中注册：`registry.register(myTool)`。

无需修改 `Agent` 或 UI：注册表会自动把工具 schema 传给模型，Agent 循环也会自动执行它。

## 已知限制

- `web_fetch` 只抓取静态 HTML，不执行 JavaScript，也没有反爬处理。
- 不支持流式输出，一次提问处理期间终端会等待。
- 不支持从 `session.json` 恢复历史（仅写入）。
- 仅本地单用户使用，没有并发控制。

## License

ISC
