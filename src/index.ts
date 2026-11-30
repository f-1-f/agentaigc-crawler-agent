import 'dotenv/config';
import * as readline from 'node:readline/promises';
import chalk from 'chalk';
import boxen from 'boxen';
import OpenAI from 'openai';

import { Agent, type AgentEvent } from './core/agent';
import { Session } from './core/session';
import { ToolRegistry } from './core/registry';
import { webFetchTool } from './tools/web_fetch';
import { webSearchTool } from './tools/web_search';

const MODEL = 'deepseek-chat';
const MAX_TOOL_ROUNDS = 5;
const SESSION_FILE = 'session.json';

function createClient(): OpenAI {
  if (!process.env.DEEPSEEK_API_KEY) {
    throw new Error('缺少 DEEPSEEK_API_KEY，请在 .env 中配置');
  }
  return new OpenAI({
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseURL: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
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

async function main(): Promise<void> {
  // core：会话日志 + 工具注册表 + Agent 循环
  const session = new Session(SESSION_FILE);
  session.appendSystem(
    '你是一个网络爬虫助手。需要最新信息时调用 web_search，需要阅读某个网页时调用 web_fetch。' +
      `你可以连续多次调用工具（最多 ${MAX_TOOL_ROUNDS} 轮），` +
      '例如先搜索、再抓取感兴趣的页面、必要时继续搜索，直到信息足够后再给出最终回答。回答使用中文。',
  );

  const registry = new ToolRegistry().register(webSearchTool).register(webFetchTool);

  const agent = new Agent({
    client: createClient(),
    registry,
    session,
    model: MODEL,
    maxRounds: MAX_TOOL_ROUNDS,
    onEvent: handleAgentEvent,
  });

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
        const answer = await agent.run(question);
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

main().catch((error) => {
  console.error(chalk.red(`\n❌ 启动失败: ${error?.message ?? error}`));
  process.exitCode = 1;
});
