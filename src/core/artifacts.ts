import fs from 'node:fs';
import path from 'node:path';

export interface OutputArtifact {
  path: string;
  content: string;
}

interface FileStamp {
  mtimeMs: number;
  size: number;
}

export interface DirectorySnapshot {
  root: string;
  startedAt: number;
  files: Map<string, FileStamp>;
}

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.cache',
  '.npm',
  '.claude',
  '.vscode-server',
  '.harness-bench',
  '__pycache__',
  '.venv',
  'venv',
  'coverage',
]);

const SKIP_FILES = new Set([
  'trace.jsonl',
  'session.json',
  'package-lock.json',
  'npm-debug.log',
]);

const MAX_SCAN_FILES = 20000;
const MAX_OUTPUTS = 100;

function shouldSkipDir(name: string): boolean {
  return name.startsWith('.') || SKIP_DIRS.has(name);
}

function shouldSkipFile(name: string): boolean {
  return SKIP_FILES.has(name) || name === '.DS_Store' || name.startsWith('.env');
}

function walkFiles(root: string, visit: (filePath: string, stat: fs.Stats) => void): void {
  let visited = 0;

  const walk = (directory: string): void => {
    if (visited >= MAX_SCAN_FILES) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited >= MAX_SCAN_FILES) return;

      const fullPath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) continue;
        walk(fullPath);
        continue;
      }

      if (!entry.isFile() || shouldSkipFile(entry.name)) continue;

      try {
        const stat = fs.statSync(fullPath);
        visited += 1;
        visit(path.resolve(fullPath), stat);
      } catch {
        // 运行期间被删除或不可读的文件直接跳过
      }
    }
  };

  walk(root);
}

export function snapshotDirectory(root = process.cwd()): DirectorySnapshot {
  const files = new Map<string, FileStamp>();
  const startedAt = Date.now();

  walkFiles(root, (filePath, stat) => {
    files.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size });
  });

  return { root: path.resolve(root), startedAt, files };
}

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function summarizeFile(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return '空文件，0 字节';

    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(Math.min(stat.size, 8192));
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);

    const sample = buffer.subarray(0, bytesRead);
    if (sample.includes(0)) return `二进制文件，${stat.size} 字节`;

    const text = singleLine(sample.toString('utf8'));
    if (!text) return `（无文本内容，${stat.size} 字节）`;
    const truncated = text.length > 200;
    const summary = singleLine(text.slice(0, 200));
    return `${summary}${truncated ? '…' : ''}（${stat.size} 字节）`;
  } catch (error: any) {
    const message = singleLine(String(error?.message ?? error));
    return singleLine(`无法读取文件简介: ${message}`);
  }
}

/** 对比运行前后快照，收集本次运行新增或修改的文件 */
export function collectOutputs(snapshot: DirectorySnapshot): OutputArtifact[] {
  const artifacts: OutputArtifact[] = [];

  walkFiles(snapshot.root, (filePath, stat) => {
    if (artifacts.length >= MAX_OUTPUTS) return;

    const previous = snapshot.files.get(filePath);
    const changed =
      !previous ||
      stat.mtimeMs > previous.mtimeMs ||
      stat.size !== previous.size;

    if (!changed) return;

    const relative = path.relative(snapshot.root, filePath).split(path.sep).join('/');
    artifacts.push({ path: relative, content: summarizeFile(filePath) });
  });

  return artifacts.sort((a, b) => a.path.localeCompare(b.path));
}
