#!/usr/bin/env node
// Aggregate the local teleprompter event log into feedback metrics.
//
// Reads events via events.mjs (never prints request/draft bodies or secrets),
// applies optional --since / --session filters, and outputs either a
// human-readable Chinese summary or machine-readable JSON.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  readEventsFile,
  summarizeEvents,
  formatSummaryText,
} from '../lib/core/events.mjs';

const VERSION = '1.0.0';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

function displayPath(filePath) {
  const relative = path.relative(REPO_ROOT, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return filePath;
  return relative.split(path.sep).join('/');
}

const USAGE = `用法: node scripts/eval-feedback.mjs [选项]

聚合本地提词器事件日志（JSONL），输出能力建议的展示/复制/填入率、触发分布与能力类型等摘要（兼容旧版事件字段）。

选项:
  --events <file>     事件 JSONL 文件（默认: $TELEPROMPTER_DATA_DIR/events.jsonl，否则 ./data/events.jsonl）
  --json              输出 summary JSON（而不是中文可读摘要）
  --out <path>        额外把 JSON 报告（含 filters 与 summary）写入文件
  --since <iso>       只统计 ts >= 该 ISO 时间的事件
  --session <id>      只统计指定 sessionId 的事件
  --help, -h          显示帮助
  --version           显示版本

说明:
  - 只读事件文件；除 --out 写报告外无副作用。
  - 不会打印或写入请求正文、草稿正文或任何密钥字段。
  - 损坏的 JSONL 行会被跳过并计数（写入 --out 报告）。`;

export function parseArgs(argv) {
  const options = {
    events: null,
    json: false,
    out: null,
    since: null,
    session: null,
    help: false,
    version: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextValue = () => {
      if (index + 1 >= argv.length) {
        throw new Error(`missing value for ${arg}`);
      }
      index += 1;
      return argv[index];
    };
    if (arg === '--events') options.events = nextValue();
    else if (arg === '--json') options.json = true;
    else if (arg === '--out') options.out = nextValue();
    else if (arg === '--since') options.since = nextValue();
    else if (arg === '--session') options.session = nextValue();
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--version') options.version = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

export function defaultEventsPath(env = process.env) {
  const dataDir = env.TELEPROMPTER_DATA_DIR;
  if (typeof dataDir === 'string' && dataDir.trim().length > 0) {
    return path.join(path.resolve(dataDir.trim()), 'events.jsonl');
  }
  return path.resolve('data', 'events.jsonl');
}

function parseSince(value) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`invalid --since timestamp: ${value}`);
  }
  return ms;
}

/**
 * Read + filter + summarize an events file. Pure apart from the file read.
 *
 * @param {{eventsPath: string, since?: string|null, session?: string|null}} params
 */
export function evaluateFeedback({ eventsPath, since = null, session = null }) {
  if (!fs.existsSync(eventsPath)) {
    const error = new Error(`events file not found: ${eventsPath}`);
    error.code = 'ENOENT';
    throw error;
  }
  const { events, invalidLines } = readEventsFile(eventsPath);
  const sinceMs = since !== null && since !== undefined ? parseSince(since) : null;
  const filtered = events.filter((event) => {
    if (session !== null && session !== undefined && event.sessionId !== session) {
      return false;
    }
    if (sinceMs !== null) {
      const ts = typeof event.ts === 'string' ? Date.parse(event.ts) : Number.NaN;
      if (!Number.isFinite(ts) || ts < sinceMs) return false;
    }
    return true;
  });
  return {
    summary: summarizeEvents(filtered),
    invalidLines,
    sourceEventCount: events.length,
    filteredEventCount: filtered.length,
    eventsPath,
  };
}

export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    io.stderr.write(`eval-feedback: ${error.message}\n${USAGE}\n`);
    return 1;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (options.version) {
    io.stdout.write(`${VERSION}\n`);
    return 0;
  }

  const eventsPath = options.events
    ? path.resolve(options.events)
    : defaultEventsPath();
  let result;
  try {
    result = evaluateFeedback({
      eventsPath,
      since: options.since,
      session: options.session,
    });
  } catch (error) {
    io.stderr.write(`eval-feedback: ${error.message}\n`);
    return 1;
  }

  const report = {
    eventsFile: displayPath(eventsPath),
    filters: {
      since: options.since ?? null,
      session: options.session ?? null,
    },
    invalidLines: result.invalidLines,
    sourceEventCount: result.sourceEventCount,
    filteredEventCount: result.filteredEventCount,
    summary: result.summary,
  };

  if (options.out) {
    try {
      const outPath = path.resolve(options.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch (error) {
      io.stderr.write(`eval-feedback: cannot write report ${options.out}: ${error.message}\n`);
      return 1;
    }
  }

  if (options.json) {
    io.stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`);
  } else {
    io.stdout.write(`${formatSummaryText(result.summary)}\n`);
  }
  return 0;
}

function isMainModule(metaUrl) {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) return false;
  try {
    return metaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
