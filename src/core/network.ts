import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import https from 'node:https';
import dotenv from 'dotenv';
import axios from 'axios';
import { getProxyForUrl } from 'proxy-from-env';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { HttpProxyAgent } from 'http-proxy-agent';
import type { Agent } from 'node:http';

function envValue(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : undefined;
}

function firstEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = envValue(name);
    if (value) return value;
  }
  return undefined;
}

/** 读取 Runner/系统通过标准环境变量注入的额外 CA 证书。 */
function readExtraCa(): string[] {
  const candidates = [
    envValue('NODE_EXTRA_CA_CERTS'),
    envValue('SSL_CERT_FILE'),
    envValue('REQUESTS_CA_BUNDLE'),
    envValue('CURL_CA_BUNDLE'),
  ].filter((item): item is string => Boolean(item));

  const certs: string[] = [];
  for (const file of candidates) {
    try {
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes('-----BEGIN CERTIFICATE-----')) certs.push(content);
    } catch (error: any) {
      console.error(`[network] 读取 CA 证书失败 (${file}): ${error?.message ?? error}`);
    }
  }
  return certs;
}

function caList(): string[] | undefined {
  const extra = readExtraCa();
  if (extra.length === 0) return undefined;
  return [...tls.rootCertificates, ...extra];
}

/** 简单实现 NO_PROXY 判断，避免 fallback 逻辑绕过排除规则 */
function isHostExcluded(targetUrl: string): boolean {
  const noProxy = firstEnv('NO_PROXY', 'no_proxy');
  if (!noProxy) return false;

  try {
    const hostname = new URL(targetUrl).hostname.toLowerCase();
    return noProxy
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean)
      .some((entry) => {
        if (entry === '*') return true;
        const host = entry.replace(/^\./, '').replace(/:\d+$/, '');
        if (!host) return false;
        return hostname === host || hostname.endsWith(`.${host}`);
      });
  } catch {
    return false;
  }
}

/**
 * 选择目标 URL 对应的代理：
 * - 优先交给 proxy-from-env 处理标准 *_PROXY / NO_PROXY 规则
 * - 未命中时在 HTTP_PROXY / HTTPS_PROXY 之间做协议回退
 */
export function selectProxy(targetUrl: string): string | undefined {
  if (isHostExcluded(targetUrl)) return undefined;

  try {
    const resolved = getProxyForUrl(targetUrl);
    if (resolved) return resolved;
  } catch {
    // 目标不是合法 URL 时继续走回退逻辑
  }

  return firstEnv('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy');
}

export function hasProxyEnv(): boolean {
  return Boolean(
    firstEnv('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'),
  );
}

function proxyAgentOptions(proxyUrl: string): Record<string, unknown> {
  const proxy = new URL(proxyUrl);
  const options: Record<string, unknown> = {
    protocol: proxy.protocol,
    host: proxy.hostname,
  };
  if (proxy.port) options.port = proxy.port;
  if (proxy.username || proxy.password) {
    options.auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  }
  const ca = caList();
  if (ca) options.ca = ca;
  return options;
}

/**
 * 为 OpenAI SDK 构造 Node http(s) Agent。
 * openai@4 在传入 httpAgent 时会使用 node-fetch，从而走这里的代理与 CA 配置。
 */
export function createOpenAIHttpAgent(targetUrl: string): Agent | undefined {
  const proxyUrl = selectProxy(targetUrl);

  if (proxyUrl) {
    try {
      const protocol = new URL(targetUrl).protocol;
      const options = proxyAgentOptions(proxyUrl);

      // v5 的构造函数只接受单个 URL/options 对象；运行时与 node http.Agent 兼容
      if (protocol === 'http:') {
        return new HttpProxyAgent(options as any) as unknown as Agent;
      }
      return new HttpsProxyAgent(options as any) as unknown as Agent;
    } catch (error: any) {
      console.error(`[network] 代理配置无效 (${proxyUrl}): ${error?.message ?? error}`);
    }
  }

  const ca = caList();
  if (ca) {
    try {
      if (new URL(targetUrl).protocol !== 'http:') {
        return new https.Agent({ ca, keepAlive: true });
      }
    } catch {
      // 非法 URL 交给 SDK 自己报错
    }
  }

  return undefined;
}

/**
 * 统一网络环境初始化：
 * 1. 从当前目录 / 项目根目录加载 .env（不覆盖已有环境变量）
 * 2. axios 在无代理场景下显式继承 NODE_EXTRA_CA_CERTS
 *
 * axios 1.x 本身会读取 HTTP(S)_PROXY / NO_PROXY；Node 也会在启动时加载
 * NODE_EXTRA_CA_CERTS，这里的显式配置用于覆盖 .env 后加载证书的场景。
 */
export function loadEnvironment(loadDotEnv = true): void {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(__dirname, '..', '..', '.env'),
  ];

  if (loadDotEnv) {
    for (const file of candidates) {
      try {
        if (fs.existsSync(file)) {
          dotenv.config({ path: file, override: false });
        }
      } catch {
        // .env 缺失或不可读时忽略，继续使用进程环境变量
      }
    }
  }

  configureAxios();
}

function configureAxios(): void {
  const ca = caList();
  const proxyUrl = firstEnv('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy');

  if (proxyUrl) {
    try {
      const proxyOptions = proxyAgentOptions(proxyUrl);
      // 显式代理 Agent，避免 axios 内置代理链路忽略 Runner 注入的临时 CA。
      axios.defaults.httpsAgent = new HttpsProxyAgent(proxyOptions as any);
      axios.defaults.httpAgent = new HttpProxyAgent(proxyOptions as any);
      axios.defaults.proxy = false;
      return;
    } catch (error: any) {
      console.error(`[network] 代理 Agent 初始化失败 (${proxyUrl}): ${error?.message ?? error}`);
    }
  }

  if (!ca) return;
  axios.defaults.httpsAgent = new https.Agent({ ca, keepAlive: true });
}
