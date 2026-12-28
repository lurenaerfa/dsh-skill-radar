#!/usr/bin/env node
// Real-model draft benchmark: runs the production generateDraft pipeline with a
// local OpenAI-compatible gateway (Magpie) and reports structured-output
// validity, capability selection recall/precision, unknown references,
// latency, tokens, and generation modes.
//
// The API key is read from MAGPIE_GATEWAY_KEY or the local user's
// $DSH_HOME/.env and never printed or persisted.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateDraft } from '../bundle/lib/core/draft.mjs';
import { buildCapabilityIndex } from '../bundle/lib/core/capability-index.mjs';
import {
  loadBenchmarkFile,
  evaluateDrafts,
} from '../bundle/lib/core/benchmark.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USER_DSH_HOME = process.env.TP_CAPABILITY_DSH_HOME || path.join(os.homedir(), '.dsh');

function parseArgs(argv) {
  const options = {
    benchmark: path.join(ROOT, 'benchmarks', 'synthetic-holdout.jsonl'),
    index: path.join(ROOT, '.test-profile', 'dsh-home', 'teleprompter', 'index.json'),
    nativeTools: path.join(ROOT, '.test-profile', 'dsh-home', 'teleprompter', 'native-tools.json'),
    baseUrl: process.env.MAGPIE_BASE_URL || 'http://127.0.0.1:3425/v1',
    model: process.env.TP_EVAL_MODEL || 'apikeyfan/claude-fable-5-2',
    out: null,
    json: false,
    limit: 0,
    delayMs: 300,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      return value;
    };
    if (arg === '--benchmark') options.benchmark = path.resolve(next());
    else if (arg === '--index') options.index = path.resolve(next());
    else if (arg === '--native-tools') options.nativeTools = path.resolve(next());
    else if (arg === '--base-url') options.baseUrl = next();
    else if (arg === '--model') options.model = next();
    else if (arg === '--out') options.out = path.resolve(next());
    else if (arg === '--limit') options.limit = Number(next());
    else if (arg === '--delay-ms') options.delayMs = Number(next());
    else if (arg === '--json') options.json = true;
    else if (arg === '--help') {
      console.log(`Usage: node scripts/eval-llm.mjs [--benchmark file] [--index file] [--native-tools file]
       [--base-url url] [--model id] [--limit n] [--delay-ms ms] [--json] [--out file]`);
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return options;
}

function readMagicKey() {
  if (process.env.MAGPIE_GATEWAY_KEY) return process.env.MAGPIE_GATEWAY_KEY;
  const envPath = path.join(USER_DSH_HOME, '.env');
  if (!fs.existsSync(envPath)) return undefined;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?MAGPIE_GATEWAY_KEY\s*=\s*(.*)\s*$/);
    if (match) return match[1].replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

function loadIndex(options) {
  if (options.index && fs.existsSync(options.index)) {
    return JSON.parse(fs.readFileSync(options.index, 'utf8'));
  }
  const nativeTools = options.nativeTools && fs.existsSync(options.nativeTools)
    ? JSON.parse(fs.readFileSync(options.nativeTools, 'utf8'))
    : [];
  const config = { dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh') };
  return buildCapabilityIndex(config, { nativeTools });
}

function makeHttpLlm({ baseUrl, model, apiKey }) {
  let requestCount = 0;
  return async function llm(messages, { signal } = {}) {
    requestCount += 1;
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const user = messages.filter((m) => m.role !== 'system');
    const chatMessages = [];
    if (system) chatMessages.push({ role: 'system', content: system });
    for (const m of user) chatMessages.push({ role: 'user', content: String(m.content ?? '') });
    const timeout = AbortSignal.timeout(120000);
    const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: chatMessages,
        temperature: 0,
        max_tokens: 2048,
        stream: false,
      }),
      signal: merged,
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { error: { message: `non-JSON response (HTTP ${response.status})` } };
    }
    if (!response.ok) {
      const message = payload?.error?.message ?? `HTTP ${response.status}`;
      throw new Error(`model request failed: ${String(message).slice(0, 300)}`);
    }
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error('model returned empty content');
    }
    const usage = payload?.usage && typeof payload.usage === 'object'
      ? {
          inputTokens: payload.usage.prompt_tokens ?? null,
          outputTokens: payload.usage.completion_tokens ?? null,
          totalTokens: payload.usage.total_tokens ?? null,
        }
      : null;
    return { text: content, usage };
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const apiKey = readMagicKey();
  if (!apiKey) throw new Error('MAGPIE_GATEWAY_KEY is required (env or local $DSH_HOME/.env)');
  const benchmark = loadBenchmarkFile(options.benchmark);
  if (benchmark.errors.length > 0) {
    throw new Error(`benchmark parse errors: ${JSON.stringify(benchmark.errors.slice(0, 3))}`);
  }
  const items = options.limit > 0 ? benchmark.items.slice(0, options.limit) : benchmark.items;
  const index = loadIndex(options);
  const llm = makeHttpLlm({ baseUrl: options.baseUrl, model: options.model, apiKey });
  const startedAt = Date.now();
  const draftsById = new Map();
  const drafts = [];
  for (const item of items) {
    let error = null;
    let draft = null;
    try {
      draft = await generateDraft({
        requestText: item.request,
        index,
        llm,
        options: {
          maxCandidates: 12,
          maxCapabilities: 3,
          timeoutMs: 120000,
          repairRetries: 1,
        },
      });
    } catch (caught) {
      error = String(caught?.message ?? caught).slice(0, 300);
    }
    const stored = draft ?? {
      draftId: null,
      error,
      schemaValid: false,
      validation: { valid: false, errors: ['generation-error'] },
      selectedCapabilities: [],
      unknownCapabilityReferences: 0,
      latencyMs: null,
      tokens: null,
      generationMode: 'error',
    };
    draftsById.set(item.id, stored);
    drafts.push({ item, error, draft });
    if (options.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
  }
  const evaluation = await evaluateDrafts(items, index, async (requestText, item) => {
    return draftsById.get(item.id);
  });
  const generationModes = {};
  let llmSuccesses = 0;
  let schemaValidCount = 0;
  let unknownTotal = 0;
  const itemSummaries = drafts.map(({ item, error, draft }) => {
    const mode = draft?.generationMode ?? 'error';
    generationModes[mode] = (generationModes[mode] ?? 0) + 1;
    if (mode === 'llm' || mode === 'llm-repaired') llmSuccesses += 1;
    const schemaValid = draft?.schemaValid === true && draft?.validation?.valid === true;
    if (schemaValid) schemaValidCount += 1;
    unknownTotal += draft?.unknownCapabilityReferences ?? 0;
    return {
      id: item.id,
      expectedCapabilities: item.expectedCapabilities,
      selectedCapabilityIds: (draft?.selectedCapabilities ?? []).map((c) => c.id),
      generationMode: mode,
      schemaValid,
      unknownCapabilityReferences: draft?.unknownCapabilityReferences ?? 0,
      rawUnknownCapabilityReferences: draft?.rawUnknownCapabilityReferences ?? 0,
      latencyMs: draft?.latencyMs ?? null,
      tokens: draft?.tokens ?? null,
      error: error ?? null,
    };
  });
  const report = {
    ok: true,
    benchmark: path.relative(ROOT, options.benchmark).split(path.sep).join('/'),
    source: benchmark.items[0]?.source ?? null,
    model: options.model,
    baseUrl: options.baseUrl,
    n: items.length,
    totalMs: Date.now() - startedAt,
    schemaValidCount,
    draftSchemaValidRate: items.length > 0 ? schemaValidCount / items.length : 0,
    llmSuccessCount: llmSuccesses,
    generationModes,
    unknownCapabilityReferences: unknownTotal,
    metrics: Object.fromEntries(Object.entries(evaluation).filter(([key]) => key !== 'details')),
    items: itemSummaries,
  };
  const reportOption = options.out
    ? options.out
    : path.join(ROOT, 'reports', `llm-${path.basename(options.benchmark, '.jsonl')}.json`);
  fs.mkdirSync(path.dirname(reportOption), { recursive: true });
  fs.writeFileSync(reportOption, JSON.stringify(report, null, 2) + '\n', 'utf8');
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(JSON.stringify({
      benchmark: report.benchmark,
      model: report.model,
      n: report.n,
      totalMs: report.totalMs,
      draftSchemaValidRate: report.draftSchemaValidRate,
      llmSuccessCount: report.llmSuccessCount,
      generationModes: report.generationModes,
      unknownCapabilityReferences: report.unknownCapabilityReferences,
      metrics: report.metrics,
      out: path.relative(ROOT, reportOption).split(path.sep).join('/'),
    }, null, 2));
  }
}

main().catch((error) => {
  console.error('eval-llm failed:', String(error?.message ?? error));
  process.exitCode = 1;
});
