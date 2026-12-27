import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionContent } from './session';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MIN_RAW_BASE64_LENGTH = 80;

export type ImageRefKind = 'url' | 'data' | 'path' | 'base64';

export interface ImageRef {
  source: string;
  kind: ImageRefKind;
}

export interface PreparedImage {
  source: string;
  ok: boolean;
  url?: string;
  error?: string;
}

export interface PromptPreparation {
  text: string;
  images: PreparedImage[];
  content: SessionContent;
}

function truncateSource(source: string): string {
  if (source.length <= 120) return source;
  if (/^data:image\//i.test(source)) {
    const mime = source.slice(0, source.indexOf(';') >= 0 ? source.indexOf(';') : 40);
    return `${mime};base64,...(${source.length} 字符)`;
  }
  return `${source.slice(0, 117)}...`;
}

function looksLikeRawBase64(value: string): boolean {
  if (value.length < MIN_RAW_BASE64_LENGTH) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  return value.length % 4 === 0 || value.length % 4 === 2 || value.length % 4 === 3;
}

function sniffImageMime(buffer: Buffer): string | undefined {
  if (buffer.length >= 8) {
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    ) {
      return 'image/png';
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    const head = buffer.subarray(0, 12).toString('latin1');
    if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
    if (
      buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
      buffer.subarray(8, 12).toString('latin1') === 'WEBP'
    ) {
      return 'image/webp';
    }
  }
  if (buffer.length >= 2 && buffer.subarray(0, 2).toString('latin1') === 'BM') return 'image/bmp';
  return undefined;
}

function mimeFromFilename(name: string): string | undefined {
  const clean = name.split('?')[0].split('#')[0].toLowerCase();
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  if (clean.endsWith('.gif')) return 'image/gif';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.bmp')) return 'image/bmp';
  if (clean.endsWith('.svg')) return 'image/svg+xml';
  return undefined;
}

function isLocalImagePath(value: string): boolean {
  if (/^https?:\/\//i.test(value)) return false;
  if (value.startsWith('file://')) return true;
  return /\.(?:png|jpe?g|gif|webp|bmp|svg)(?:\?[^#]*)?$/i.test(value);
}

interface ScanMatch {
  index: number;
  source: string;
  kind: ImageRefKind;
}

function collectMatches(text: string): ImageRef[] {
  const found: ScanMatch[] = [];

  const addMatch = (
    index: number,
    raw: string | undefined,
    kindHint: ImageRefKind,
  ): void => {
    if (!raw) return;
    const value = raw.trim().replace(/^</, '').replace(/>$/, '').replace(/[.,;]+$/, '');
    if (!value) return;

    let kind: ImageRefKind;
    if (/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i.test(value)) {
      kind = 'data';
    } else if (/^https?:\/\//i.test(value)) {
      kind = 'url';
    } else if (kindHint === 'base64') {
      if (!looksLikeRawBase64(value)) return;
      const decoded = Buffer.from(value, 'base64');
      if (!sniffImageMime(decoded)) return;
      kind = 'base64';
    } else if (kindHint === 'path') {
      if (!isLocalImagePath(value)) return;
      kind = 'path';
    } else if (isLocalImagePath(value)) {
      kind = 'path';
    } else {
      return;
    }

    found.push({ index, source: value, kind });
  };

  const scan = (pattern: RegExp, group: number, kindHint: ImageRefKind): void => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const raw = match[group];
      if (!raw) continue;
      const offset = group === 0 ? 0 : match[0].indexOf(raw);
      const sourceIndex = match.index + Math.max(offset, 0);
      if (kindHint === 'base64') {
        // 跳过已被 data URL / 链接 / 路径匹配覆盖的片段，避免重复提取
        const covered = found.some(
          (item) =>
            item.kind !== 'base64' &&
            sourceIndex >= item.index &&
            sourceIndex < item.index + item.source.length,
        );
        if (covered) continue;
      }
      addMatch(sourceIndex, raw, kindHint);
    }
  };

  // Markdown ![](url/path/data-url)
  scan(
    /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g,
    1,
    'path',
  );
  // HTML <img src="...">
  scan(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi, 1, 'path');
  // data:image/...;base64,...
  scan(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi, 0, 'data');
  // 裸 HTTP(S) 图片链接
  scan(
    /https?:\/\/[^\s"'<>()]+?\.(?:png|jpe?g|gif|webp|bmp|svg)(?:\?[^\s"'<>()]*)?/gi,
    0,
    'url',
  );
  // file:// 本地路径
  scan(/file:\/\/[^\s"'<>()]+/gi, 0, 'path');
  // 绝对 / 相对路径
  scan(
    /(?<![\w:/])((?:\/|\.{1,2}\/)[^\s"'<>()]+\.(?:png|jpe?g|gif|webp|bmp|svg)(?:\?[^\s"'<>()]*)?)/gi,
    1,
    'path',
  );
  // 不带 ./ 的相对路径文件名
  scan(
    /(?<![\w:/.-])((?:[\w.-]+\/)*[\w.-]+\.(?:png|jpe?g|gif|webp|bmp|svg)(?:\?[^\s"'<>()]*)?)(?![\w])/gi,
    1,
    'path',
  );
  // 裸 base64（通过解码后魔数确认是图片才接受）
  scan(/[A-Za-z0-9+/]{80,}={0,2}/g, 0, 'base64');

  found.sort((a, b) => a.index - b.index);

  const refs: ImageRef[] = [];
  const seen = new Set<string>();
  for (const item of found) {
    if (seen.has(item.source)) continue;
    seen.add(item.source);
    refs.push({ source: item.source, kind: item.kind });
  }
  return refs;
}

/** 从 prompt 中提取 Markdown / HTML / 裸链接 / 本地路径 / base64 形式的图片 */
export function extractImageRefs(text: string): string[] {
  return collectMatches(text).map((ref) => ref.source);
}

async function loadLocalAsDataUrl(filePath: string): Promise<string> {
  const resolved = filePath.startsWith('file://') ? fileURLToPath(filePath) : path.resolve(process.cwd(), filePath);
  const stat = await fs.stat(resolved);
  if (stat.size === 0) throw new Error('图片内容为空');
  if (stat.size > MAX_IMAGE_BYTES) throw new Error(`图片过大（${stat.size} 字节）`);

  const buffer = await fs.readFile(resolved);
  const mime = sniffImageMime(buffer) ?? mimeFromFilename(resolved);
  if (!mime) throw new Error('无法识别图片类型');
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function rawBase64ToDataUrl(value: string): string {
  const cleaned = value.replace(/\s+/g, '');
  const buffer = Buffer.from(cleaned, 'base64');
  if (buffer.length === 0) throw new Error('图片内容为空');
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error(`图片过大（${buffer.length} 字节）`);
  const mime = sniffImageMime(buffer);
  if (!mime) throw new Error('无法识别图片类型');
  return `data:${mime};base64,${cleaned}`;
}

async function prepareImage(ref: ImageRef): Promise<PreparedImage> {
  const label = truncateSource(ref.source);
  try {
    switch (ref.kind) {
      case 'url':
        // 远程图片直接交给平台模型，不做任何额外网络请求
        return { source: label, ok: true, url: ref.source };
      case 'data':
        return { source: label, ok: true, url: ref.source };
      case 'base64':
        return { source: label, ok: true, url: rawBase64ToDataUrl(ref.source) };
      case 'path': {
        const url = await loadLocalAsDataUrl(ref.source);
        return { source: label, ok: true, url };
      }
    }
  } catch (error: any) {
    return {
      source: label,
      ok: false,
      error: error?.message ?? String(error),
    };
  }
}

/**
 * 解析 prompt 中的图片并准备多模态用户消息。
 * 只做本地文件读取与格式转换，不发起任何网络请求。
 */
export async function preparePromptImages(text: string): Promise<PromptPreparation> {
  const refs = collectMatches(text);
  if (refs.length === 0) {
    return { text, images: [], content: text };
  }

  const images: PreparedImage[] = [];
  for (const ref of refs) {
    images.push(await prepareImage(ref));
  }

  let sanitized = text;
  refs.forEach((ref, index) => {
    if (!ref.source) return;
    sanitized = sanitized.split(ref.source).join(`[图片${index + 1}]`);
  });

  const failures = images
    .map((image, index) => (image.ok ? undefined : { image, index }))
    .filter((item): item is { image: PreparedImage; index: number } => Boolean(item));

  if (failures.length > 0) {
    const notes = failures
      .map(({ image, index }) => `[图片无法加载: 图片${index + 1} ${image.source} (${image.error ?? '未知错误'})]`)
      .join('\n');
    sanitized = `${sanitized}\n\n${notes}`;
  }

  const urlImages = images.filter((image): image is PreparedImage & { url: string } =>
    Boolean(image.ok && image.url),
  );

  if (urlImages.length === 0) {
    return { text: sanitized, images, content: sanitized };
  }

  return {
    text: sanitized,
    images,
    content: [
      { type: 'text', text: sanitized },
      ...urlImages.map((image) => ({
        type: 'image_url' as const,
        image_url: { url: image.url },
      })),
    ],
  };
}
