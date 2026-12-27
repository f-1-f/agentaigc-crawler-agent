# 网络检索与网页抓取 Agent

一个用于 Harness Bench 检索/爬虫任务的命令行 Agent。它保留了本地交互式问答模式，同时支持 Bench Runner 的一次性、非交互执行模式：接收题目后自主搜索、抓取网页、整理证据，并在超时前输出可提交的最终答案。

## 主要能力

- **多轮工具调用**：模型可连续进行搜索、网页抓取、证据复核和答案收敛。
- **多搜索后端**：支持 Tavily、Firecrawl、Bing、DuckDuckGo、360 搜索等通道，并包含结果融合、排序、查询改写和失败兜底。
- **网页正文抓取**：支持普通网页抓取、批量抓取、HTML 正文清洗、编码处理和代理/临时 CA 兼容。
- **证据摘要**：保存已获取的搜索结果和网页正文，在模型上下文变長或接近超时预算时生成证据摘要，避免答案丢失。
- **答案清洗**：清理模型误输出的工具标签、查询回显和调试文本，尽量保证最终答案是题目要求的正文、列表或表格。
- **Bench 输出协议**：Bench 模式下输出 `hb_result` 标记内的结果，并以非零状态码表示失败。
- **运行轨迹**：记录 `trace.jsonl` 和会话文件，便于复盘工具调用、证据来源和失败原因；这些运行产物不提交到 Git。
- **可选视觉能力**：图片理解模块保留在代码中；正式 Runner 默认通过 `BENCH_DISABLE_VISION=1` 关闭，以避免图片模型超时阻塞整题。
- **超时保护**：包含单题时间预算、停止新检索和强制输出机制，为平台提交预留时间。

## 目录结构

```text
src/
├── index.ts                     # 程序入口：交互模式、Bench 模式、watchdog 和最终输出
├── core/
│   ├── agent.ts                 # Agent 循环、模型请求、工具调用和最终答案重试
│   ├── answer.ts                # 最终答案清洗与工具标签去除
│   ├── artifacts.ts             # 输出产物和结果格式处理
│   ├── network.ts               # 代理、CA、HTTP 客户端等网络兼容处理
│   ├── runstate.ts              # 证据收集、摘要和超时兜底
│   ├── session.ts               # 会话消息管理
│   ├── tool.ts                  # 工具定义与注册
│   ├── trace.ts                 # Trace 记录
│   └── vision.ts                # 可选图片理解能力
└── tools/
    ├── web_search.ts            # 搜索工具入口
    ├── web_fetch.ts             # 单网页抓取与正文抽取
    ├── web_fetch_many.ts        # 批量网页抓取
    └── search/
        ├── fusion.ts            # 多后端结果融合
        ├── rank.ts              # 搜索结果排序
        ├── rewrite.ts           # 查询改写
        ├── tavily.ts            # Tavily 后端
        ├── firecrawl.ts         # Firecrawl 后端
        ├── bing.ts              # Bing 后端
        ├── duckduckgo.ts        # DuckDuckGo 后端
        └── so360.ts             # 360 搜索后端
run.sh                           # 云主机/Runner 启动脚本
dsh                              # 兼容旧启动方式的包装脚本
package.json
tsconfig.json
```

## 环境要求

- Node.js `20.12.2`（`package.json` 中声明的版本）
- npm
- 可访问模型服务、搜索服务和目标网页的网络环境

## 本地开发

```bash
npm install
npm run build
npm start
```

开发模式可直接运行 TypeScript 源码：

```bash
npm run dev
```

类型检查：

```bash
npm run typecheck
```

## Bench 部署与运行

云端 Runner 部署目录为 `/root/my-crawler-agent`，启动入口是：

```bash
bash /root/my-crawler-agent/run.sh
```

`run.sh` 会：

1. 尝试加载 `/root/.zhihu-agent.env`；
2. 加载项目目录下的 `.env`；
3. 设置 Bench 默认环境变量；
4. 执行 `node /root/my-crawler-agent/dist/index.js "$@"`。

因此更新源码后，需要在部署目录重新编译：

```bash
cd /root/my-crawler-agent
npm run build
```

Bench Runner 会通过命令行参数或运行环境注入模型服务地址、认证信息和题目输入；不要把平台临时 Token 写入仓库。

## 环境变量

`.env` 只保存在运行机器上，已被 `.gitignore` 排除，不能提交到 GitHub。

常用变量包括：

| 变量 | 说明 |
| --- | --- |
| `FIRECRAWL_API_KEY` | Firecrawl 搜索/抓取密钥 |
| `FIRECRAWL_SEARCH_ENABLED` | 是否启用 Firecrawl 搜索 |
| `FIRECRAWL_SCRAPE_ENABLED` | 是否启用 Firecrawl 网页抓取 |
| `FIRECRAWL_SEARCH_CALL_BUDGET` | 单题 Firecrawl 搜索调用预算 |
| `FIRECRAWL_SEARCH_RESULT_LIMIT` | 每次 Firecrawl 搜索返回结果数 |
| `FIRECRAWL_SCRAPE_LIMIT` | 单题 Firecrawl 抓取预算 |
| `TAVILY_API_KEY` | Tavily 搜索密钥 |
| `BENCH_DISABLE_VISION` | 设为 `1` 时关闭图片理解，默认在 `run.sh` 中开启 |
| `AGENT_MAX_ROUNDS` | Agent 最大工具轮数，`run.sh` 默认设为 `8` |

模型服务相关变量由 Bench Runner 或本地 `.env` 按实际运行方式提供。

## 数据与安全

以下文件或目录包含运行数据、密钥或本地状态，均不应提交：

- `.env`、`.env.*`（`.env.example` 除外）
- `session.json`
- `trace.jsonl`
- `*.log`
- `node_modules/`
- `dist/`

仓库中只保留源码、启动脚本、依赖清单和文档。

## 已知限制

- 登录墙、验证码、扫码授权和平台反爬策略可能导致部分页面无法直接抓取。
- 纯动态渲染页面、视频内容、长图 OCR 和复杂图表读数可能需要额外的专用能力。
- 搜索后端的结果质量和额度会影响答案命中率；Agent 会优先使用公开网页和可访问证据。
- 本项目不绕过验证码、登录权限或网站访问控制。

## License

ISC
