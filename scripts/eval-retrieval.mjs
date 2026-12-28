#!/usr/bin/env node
// Evaluate capability retrieval against a JSONL benchmark.
//
// Modes:
// - --index <file>     load a previously built capability index JSON
// - default / --build-real  build the real index with buildCapabilityIndex,
//   optionally supplying native tools via --native-tools <snapshot.json>
//
// No network is used; no request text from the benchmark is logged beyond the
// report itself. The default benchmark is benchmarks/synthetic-holdout.jsonl.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  loadBenchmarkFile,
  evaluateRetrievalWithIndex,
  meetsRecallTarget,
  DEFAULT_RECALL_TARGET,
} from '../bundle/lib/core/benchmark.mjs';

const VERSION = '1.0.0';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_BENCHMARK = path.join(REPO_ROOT, 'benchmarks', 'synthetic-holdout.jsonl');

function displayPath(filePath) {
  const relative = path.relative(REPO_ROOT, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return filePath;
  return relative.split(path.sep).join('/');
}

const USAGE = `用法: node scripts/eval-retrieval.mjs [选项]

对能力检索做基准评测：recall@K、precision@K、exactSetMatch、空期望误选与未知能力引用。

选项:
  --benchmark <file>    基准 JSONL 文件（默认: benchmarks/synthetic-holdout.jsonl）
  --index <file>        使用已构建的 capability index JSON（不现场构建）
  --build-real          显式用默认配置构建真实索引（未指定 --index 时的默认模式）
  --native-tools <file> 原生工具快照 JSON 数组 [{name, description, parameters, sourcePath?}]
  --top-k <n>           检索 topK（默认: 3）
  --target <ratio>      recall 目标阈值，0..1（默认: ${DEFAULT_RECALL_TARGET}）
  --json                输出 JSON 报告
  --out <path>          额外把 JSON 报告写入文件
  --strict              未达到 recall 目标时以退出码 1 结束
  --help, -h            显示帮助
  --version             显示版本

说明:
  - 不使用网络，不读取或打印任何 token/密钥。
  - 未提供 --native-tools 时，真实索引缺少 tool:native:* 卡片（技能/共享工具/预设/提示词模板仍可检索）；
    基准中期望原生工具的条目会因此降低 recall。`;

export function parseArgs(argv) {
  const options = {
    benchmark: null,
    index: null,
    buildReal: false,
    nativeTools: null,
    topK: null,
    target: null,
    json: false,
    out: null,
    strict: false,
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
    if (arg === '--benchmark') options.benchmark = nextValue();
    else if (arg === '--index') options.index = nextValue();
    else if (arg === '--build-real') options.buildReal = true;
    else if (arg === '--native-tools') options.nativeTools = nextValue();
    else if (arg === '--top-k') options.topK = nextValue();
    else if (arg === '--target') options.target = nextValue();
    else if (arg === '--json') options.json = true;
    else if (arg === '--out') options.out = nextValue();
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--version') options.version = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function parseNumberOption(value, name) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`invalid ${name}: ${value}`);
  }
  return parsed;
}

function parseTopK(value) {
  if (value === null || value === undefined) return 3;
  const parsed = parseNumberOption(value, '--top-k');
  if (parsed < 0) throw new Error(`invalid --top-k: ${value}`);
  return Math.floor(parsed);
}

function parseTarget(value) {
  if (value === null || value === undefined) return DEFAULT_RECALL_TARGET;
  const parsed = parseNumberOption(value, '--target');
  if (parsed < 0 || parsed > 1) {
    throw new Error(`invalid --target (expected 0..1): ${value}`);
  }
  return parsed;
}

export function loadIndexFile(indexPath) {
  if (!fs.existsSync(indexPath)) {
    throw new Error(`index file not found: ${indexPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch (error) {
    throw new Error(`invalid index JSON in ${indexPath}: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.capabilities)) {
    throw new Error(`invalid index file ${indexPath}: expected an object with a capabilities array`);
  }
  return parsed;
}

export function loadNativeToolsFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`native tools file not found: ${filePath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`invalid native tools JSON in ${filePath}: ${error.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`invalid native tools file ${filePath}: expected a JSON array`);
  }
  for (let index = 0; index < parsed.length; index += 1) {
    const entry = parsed[index];
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      typeof entry.name !== 'string' ||
      entry.name.trim().length === 0
    ) {
      throw new Error(
        `invalid native tools file ${filePath}: item ${index} must be an object with a non-empty name`,
      );
    }
  }
  return parsed;
}

async function buildRealIndex(nativeTools) {
  let buildCapabilityIndex;
  try {
    const capabilityIndex = await import('../bundle/lib/core/capability-index.mjs');
    buildCapabilityIndex = capabilityIndex.buildCapabilityIndex;
  } catch (error) {
    throw new Error(`cannot load capability-index module: ${error.message}`);
  }
  if (typeof buildCapabilityIndex !== 'function') {
    throw new Error('capability-index module does not export buildCapabilityIndex');
  }
  return buildCapabilityIndex({}, { nativeTools: Array.isArray(nativeTools) ? nativeTools : [] });
}

export async function buildRetrievalReport(options, io = { stderr: process.stderr }) {
  const benchmarkPath = options.benchmark
    ? path.resolve(options.benchmark)
    : DEFAULT_BENCHMARK;
  const topK = parseTopK(options.topK);
  const target = parseTarget(options.target);

  const { items, errors } = loadBenchmarkFile(benchmarkPath);
  if (errors.length > 0) {
    const example = errors
      .slice(0, 3)
      .map((error) => `line ${error.line}: ${error.message}`)
      .join('; ');
    throw new Error(`benchmark file has ${errors.length} invalid line(s): ${example}`);
  }

  let index;
  let indexSource;
  if (options.index) {
    const indexPath = path.resolve(options.index);
    index = loadIndexFile(indexPath);
    indexSource = `file:${displayPath(indexPath)}`;
  } else {
    const nativeTools = options.nativeTools
      ? loadNativeToolsFile(path.resolve(options.nativeTools))
      : null;
    if (nativeTools === null) {
      io.stderr.write(
        'eval-retrieval: warning: building real index without --native-tools; tool:native:* cards will be missing\n',
      );
    }
    try {
      index = await buildRealIndex(nativeTools);
    } catch (error) {
      throw new Error(`failed to build real capability index: ${error.message}`);
    }
    indexSource = nativeTools === null ? 'build-real(no-native-tools)' : 'build-real(with-native-tools)';
  }

  const capabilityCount = Array.isArray(index.capabilities) ? index.capabilities.length : 0;
  if (capabilityCount === 0) {
    io.stderr.write('eval-retrieval: warning: the capability index contains 0 capabilities\n');
  }

  const evaluation = evaluateRetrievalWithIndex(items, index, { topK });
  const { details, ...metrics } = evaluation;
  const meetsTarget = meetsRecallTarget(metrics, target);
  return {
    report: {
      benchmark: displayPath(benchmarkPath),
      topK,
      target,
      indexSource,
      capabilityCount,
      metrics,
      meetsTarget,
      details,
    },
    indexSource,
    capabilityCount,
  };
}

function formatHumanReport(report) {
  const m = report.metrics;
  const pct = (value) =>
    typeof value === 'number' && Number.isFinite(value)
      ? `${(value * 100).toFixed(2)}%`
      : '无';
  const lines = [];
  lines.push(`基准文件: ${report.benchmark}`);
  lines.push(`索引来源: ${report.indexSource}（能力数 ${report.capabilityCount}）`);
  lines.push(`topK: ${report.topK}；召回目标: ${report.target}`);
  lines.push(`条目数: ${m.n}`);
  lines.push(
    `recallAtK: ${m.recallAtK}（${pct(m.recallAtK)}）— meetsTarget: ${report.meetsTarget}（${report.meetsTarget ? '达标' : '未达标'}）`,
  );
  lines.push(`precisionAtK: ${m.precisionAtK}（${pct(m.precisionAtK)}）`);
  lines.push(`exactSetMatch: ${m.exactSetMatch}（${pct(m.exactSetMatch)}）`);
  lines.push(
    `空期望请求: ${m.emptyRequests}；其中误选候选: ${m.falsePositiveEmptyRequests}`,
  );
  lines.push(`未知能力引用: ${m.unknownReferences}`);
  const misses = report.details.filter(
    (detail) => detail.missed.length > 0 || detail.extra.length > 0,
  );
  if (misses.length > 0) {
    lines.push('未完全命中的条目:');
    for (const detail of misses) {
      lines.push(
        `  - ${detail.id}: 期望 [${detail.expected.join(', ')}]；返回 [${detail.retrieved.join(', ')}]；漏 [${detail.missed.join(', ')}]；多 [${detail.extra.join(', ')}]`,
      );
    }
  }
  return lines.join('\n');
}

export async function main(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    io.stderr.write(`eval-retrieval: ${error.message}\n${USAGE}\n`);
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

  let report;
  try {
    const built = await buildRetrievalReport(options, io);
    report = built.report;
  } catch (error) {
    io.stderr.write(`eval-retrieval: ${error.message}\n`);
    return 1;
  }

  if (options.out) {
    try {
      const outPath = path.resolve(options.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch (error) {
      io.stderr.write(`eval-retrieval: cannot write report ${options.out}: ${error.message}\n`);
      return 1;
    }
  }

  if (options.json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.stdout.write(`${formatHumanReport(report)}\n`);
  }

  if (options.strict && !report.meetsTarget) return 1;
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
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`eval-retrieval: ${error?.message ?? error}\n`);
      process.exitCode = 1;
    });
}
