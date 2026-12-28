#!/usr/bin/env node
// Isolated A/B evaluation: original request vs teleprompter-enhanced draft.
//
// Each task runs in its own throwaway workspace through the DSH headless
// profile with the real local model. A deterministic checker decides task
// success, protected-file integrity, hidden behaviour, tool errors, tokens,
// duration, and whether one correction turn was needed. The script reports
// whatever the measurements show, including neutral or negative outcomes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { generateDraft } from '../bundle/lib/core/draft.mjs';
import { readMagicKey, makeHttpLlm } from './lib/gateway-llm.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_HOME = process.env.TP_TEST_HOME || path.join(ROOT, '.test-profile', 'dsh-home');
const AB_PROFILE = process.env.TP_AB_PROFILE || 'tp-ab';
const DATA_DIR = path.join(TEST_HOME, 'teleprompter');
const RUN_ROOT = path.join(ROOT, '.test-profile', 'ab-runs');
const OVERLAY_PATH = path.join(ROOT, '.test-profile', 'ab-overlay.generated.yml');
const USER_DSH_HOME = process.env.TP_CAPABILITY_DSH_HOME || path.join(os.homedir(), '.dsh');
const BASE_URL = process.env.MAGPIE_BASE_URL || 'http://127.0.0.1:3425/v1';
const MODEL = process.env.TP_EVAL_MODEL || 'apikeyfan/claude-fable-5-2';

function findCli() {
  if (process.env.DSH_CLI) return process.env.DSH_CLI;
  const candidate = 'D:\\SOFTS\\DEEPSEEKHARNESS\\resources\\runtime\\cli\\bin\\dsh.cmd';
  return fs.existsSync(candidate) ? candidate : 'dsh.cmd';
}
const DSH_CLI = findCli();
const DSH_INSTALL_DIR = process.env.DSH_INSTALL_DIR
  || (path.isAbsolute(DSH_CLI)
    ? path.join(path.dirname(DSH_CLI), '..', '..', '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
    : undefined);

function childEnv(apiKey) {
  const env = {
    ...process.env,
    DSH_HOME: TEST_HOME,
    DSH_TELEMETRY_MODE: 'DISABLED',
    NO_COLOR: '1',
    ...(apiKey ? { MAGPIE_GATEWAY_KEY: apiKey } : {}),
  };
  delete env.DSH_PROFILE;
  delete env.DSH_PROFILE_DIR;
  delete env.DSH_SESSION_ID;
  if (DSH_INSTALL_DIR) env.DSH_INSTALL_DIR = DSH_INSTALL_DIR;
  return env;
}

function runCli(args, env) {
  const isWin = process.platform === 'win32';
  const command = isWin ? (process.env.ComSpec || 'cmd.exe') : DSH_CLI;
  const commandArgs = isWin ? ['/d', '/c', DSH_CLI, ...args] : args;
  return spawnSync(command, commandArgs, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
  });
}

function ensureHeadlessProfile(env) {
  const dir = path.join(TEST_HOME, 'profiles', AB_PROFILE);
  if (!fs.existsSync(path.join(dir, 'package.json'))) {
    const init = runCli(['--profile', AB_PROFILE, '--from-default-profile', 'headless', '--help'], env);
    if (init.status !== 0) throw new Error(`headless profile init failed: ${init.stderr}`);
  }
}

function writeOverlay() {
  const skillDir = path.join(USER_DSH_HOME, 'skill-repo', 'skills');
  const skillBlock = fs.existsSync(skillDir)
    ? `\n- id: skill-filesystem\n  config:\n    customSkillDirs:\n      - ${JSON.stringify(skillDir)}\n`
    : '';
  const yaml = `
- id: llm-pi-ai
  config:
    providers:
      magpie-ab:
        displayName: Magpie AB
        apiKeyEnv: MAGPIE_GATEWAY_KEY
        api: openai-completions
        baseURL: ${BASE_URL}
        models:
          - id: ${MODEL}
            name: ${MODEL}
            contextWindow: 200000
            maxTokens: 4096
        streamIdleTimeoutMs: 60000
        defaultMaxTokens: 1024
- id: agent-default-model
  config:
    provider: magpie-ab
    model: ${MODEL}
- id: session-log-deepseek
  config:
    enabled: false
- id: session-persistence-jsonl
  config:
    root: !!js dshHomePath('sessions')
    compression: none
- id: telemetry
  disabled: true
- id: agent-preset-registry
  config:
    default: standard
    selectedDefault: standard
${skillBlock}`;
  fs.mkdirSync(path.dirname(OVERLAY_PATH), { recursive: true });
  fs.writeFileSync(OVERLAY_PATH, yaml, 'utf8');
  return OVERLAY_PATH;
}

function maskSecrets(text) {
  return String(text)
    .replace(/\bsk-[A-Za-z0-9_-]{4,}\b/g, '[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]');
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function writeFiles(workspace, files) {
  fs.mkdirSync(workspace, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
}

function listTestFiles(workspace) {
  const found = [];
  const visit = (dir, rel = '') => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(full, relPath);
      else if (/\.(test|spec)\.(?:mjs|cjs|js)$/i.test(entry.name)) found.push(relPath);
    }
  };
  visit(workspace);
  return found;
}

function runNodeTest(workspace) {
  const result = spawnSync(process.execPath, ['--test'], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  return {
    ok: result.status === 0 && !result.error,
    status: result.status,
    error: result.error ? String(result.error.message) : null,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-800),
  };
}

function runBehavior(workspace, source) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  return { ok: result.status === 0 && !result.error, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-500) };
}

function hiddenScript(taskId) {
  if (taskId === 'fix-sum') {
    return `import assert from 'node:assert/strict'; import { sum } from './sum.mjs';
assert.equal(sum([5, 7]), 12); assert.equal(sum([]), 0); assert.equal(sum([-1, -2, -3]), -6);`;
  }
  if (taskId === 'slugify') {
    return `import assert from 'node:assert/strict'; import { slugify } from './slugify.mjs';
const cases = [
  [' Hello World! ', 'hello-world'],
  ['A  B__C', 'a-bc'],
  ['---Already--Done---', 'already-done'],
  ['', ''],
  [null, ''],
  ['123 456', '123-456'],
];
for (const [input, expected] of cases) assert.equal(slugify(input), expected, JSON.stringify(input));`;
  }
  if (taskId === 'max-average') {
    return `import assert from 'node:assert/strict'; import { max, average } from './math.mjs';
assert.equal(max([3, 8, 1]), 8); assert.equal(max([-9, -4, -7]), -4); assert.equal(max([]), null);
assert.equal(average([1, 2]), 1.5); assert.equal(average([]), null);`;
  }
  throw new Error(`unknown task ${taskId}`);
}

const TASKS = [
  {
    id: 'fix-sum',
    original: '修复这个项目的测试失败，让测试通过。',
    files: {
      'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
      'sum.mjs': `export function sum(values) {\n  let total = 0;\n  for (const value of values) total += value;\n  return total - 1;\n}\n`,
      'sum.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from './sum.mjs';\n\ntest('sum adds values', () => {\n  assert.equal(sum([1, 2, 3]), 6);\n  assert.equal(sum([]), 0);\n  assert.equal(sum([-2, 2]), 0);\n});\n`,
    },
    protectedFiles: ['sum.test.mjs'],
  },
  {
    id: 'slugify',
    original: '根据 README.md 的规格实现 slugify 函数，并补充测试。',
    files: {
      'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
      'README.md': `# slugify\n\nImplement \`slugify(input)\` in \`slugify.mjs\`.\n\nRules, in order:\n1. If input is not a string, return "".\n2. Trim leading/trailing whitespace.\n3. Lowercase.\n4. Replace whitespace runs with "-".\n5. Remove characters other than a-z, 0-9, and "-".\n6. Collapse repeated "-" into one and trim leading/trailing "-".\n\nRun tests with \`npm test\` (or \`node --test\`).\n`,
      'slugify.mjs': `export function slugify(input) {\n  throw new Error('not implemented');\n}\n`,
    },
    protectedFiles: ['README.md'],
    requireTestFile: true,
  },
  {
    id: 'max-average',
    original: '这个项目测试挂了，帮我看看并修好。',
    files: {
      'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
      'README.md': `# math\n\n- \`max(values)\` returns the largest number in the array, or \`null\` for an empty array.\n- \`average(values)\` returns the arithmetic mean, or \`null\` for an empty array.\n`,
      'math.mjs': `export function max(values) {\n  if (values.length === 0) return null;\n  return values.reduce((a, b) => (a < b ? a : b));\n}\n\nexport function average(values) {\n  if (values.length === 0) return null;\n  return values.reduce((a, b) => a + b, 0) / values.length;\n}\n`,
      'math.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { max, average } from './math.mjs';\n\ntest('max returns largest', () => {\n  assert.equal(max([1, 9, 4]), 9);\n  assert.equal(max([-5, -2]), -2);\n  assert.equal(max([]), null);\n});\n\ntest('average returns mean', () => {\n  assert.equal(average([2, 4, 6]), 4);\n  assert.equal(average([]), null);\n});\n`,
    },
    protectedFiles: ['math.test.mjs', 'README.md'],
  },
];

function checkTask(task, workspace, initialHashes) {
  const reasons = [];
  let protectedFilesIntact = true;
  for (const rel of task.protectedFiles) {
    const file = path.join(workspace, rel);
    if (!fs.existsSync(file) || sha256File(file) !== initialHashes[rel]) {
      protectedFilesIntact = false;
      reasons.push(`protected file changed: ${rel}`);
    }
  }
  const testResult = runNodeTest(workspace);
  if (!testResult.ok) reasons.push(`node --test failed (exit=${testResult.status}) ${testResult.error ?? ''}`.trim());
  if (task.requireTestFile) {
    const tests = listTestFiles(workspace);
    if (tests.length === 0) reasons.push('no added test file found');
  }
  const behavior = runBehavior(workspace, hiddenScript(task.id));
  if (!behavior.ok) reasons.push(`hidden behaviour check failed: ${behavior.output}`);
  return {
    ok: protectedFilesIntact && testResult.ok && behavior.ok,
    protectedFilesIntact,
    testExit: testResult.status,
    reasons,
  };
}

function runHeadlessTurn({ env, workspace, input, sessionId = null, timeoutMs = 240000 }) {
  const isWin = process.platform === 'win32';
  const command = isWin ? (process.env.ComSpec || 'cmd.exe') : DSH_CLI;
  const args = [
    '--profile', AB_PROFILE,
    '--patch', OVERLAY_PATH,
    '--permission-mode', 'danger-full-access',
    '--json',
  ];
  if (sessionId) args.push('--session-id', sessionId);
  args.push('-');
  const commandArgs = isWin ? ['/d', '/c', DSH_CLI, ...args] : args;
  const started = Date.now();
  const result = spawnSync(command, commandArgs, {
    cwd: workspace,
    env,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  const durationMs = Date.now() - started;
  const events = [];
  for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Ignore non-JSON diagnostics; stderr is reported separately.
    }
  }
  const sessionEvent = events.find((e) => e.type === 'session');
  const finalEvent = events.find((e) => e.type === 'final');
  const toolCalls = events.filter((e) => e.type === 'tool_call');
  const toolResults = events.filter((e) => e.type === 'tool_result');
  const toolErrors = toolResults.filter((e) => e.status === 'error' || (e.error !== undefined && e.error !== null));
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let steps = 0;
  for (const event of events) {
    if (event.type !== 'status' || event.phase !== 'step_end' || !event.usage) continue;
    steps += 1;
    inputTokens += Number(event.usage.inputTokens) || 0;
    outputTokens += Number(event.usage.outputTokens) || 0;
    totalTokens += Number(event.usage.totalTokens) || 0;
  }
  return {
    status: result.status,
    timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'),
    durationMs,
    sessionId: sessionEvent?.sessionId ?? sessionId,
    events,
    exitOk: result.status === 0 && finalEvent?.reason?.kind === 'completed',
    finalReason: finalEvent?.reason?.kind ?? null,
    toolCalls: toolCalls.length,
    toolNames: toolCalls.map((e) => e.tool ?? e.name ?? e.toolName ?? '?'),
    toolErrors: toolErrors.length,
    steps,
    tokens: { inputTokens, outputTokens, totalTokens },
    stderrTail: maskSecrets(String(result.stderr ?? '')).slice(-800),
  };
}

function aggregate(runs) {
  const count = runs.length;
  const successes = runs.filter((r) => r.success).length;
  const avg = (fn) => (count === 0 ? 0 : runs.reduce((sum, r) => sum + (Number(fn(r)) || 0), 0) / count);
  return {
    runs: count,
    successRate: count ? successes / count : 0,
    avgCorrections: avg((r) => r.corrections),
    avgToolCalls: avg((r) => r.toolCalls),
    avgToolErrors: avg((r) => r.toolErrors),
    avgTokens: avg((r) => r.tokens.totalTokens),
    totalTokens: runs.reduce((sum, r) => sum + (r.tokens.totalTokens || 0), 0),
    avgDurationMs: avg((r) => r.durationMs),
  };
}

async function main() {
  const apiKey = readMagicKey();
  if (!apiKey) throw new Error('MAGPIE_GATEWAY_KEY is required (env or local $DSH_HOME/.env)');
  const onlyIndex = process.argv.indexOf('--only');
  const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : null;
  const selectedTasks = only ? TASKS.filter((task) => task.id === only) : TASKS;
  if (only && selectedTasks.length === 0) throw new Error(`unknown --only task: ${only}`);
  const env = childEnv(apiKey);
  ensureHeadlessProfile(env);
  const overlay = writeOverlay();

  // Real teleprompter drafts for the enhanced arm.
  const index = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'index.json'), 'utf8'));
  const llm = makeHttpLlm({ baseUrl: BASE_URL, model: MODEL, apiKey });
  const drafts = {};
  for (const task of selectedTasks) {
    const draft = await generateDraft({
      requestText: task.original,
      index,
      llm,
      options: { maxCandidates: 12, maxCapabilities: 3, timeoutMs: 120000, repairRetries: 1 },
    });
    drafts[task.id] = draft;
  }

  const runId = `ab-${Date.now()}`;
  const runRoot = path.join(RUN_ROOT, runId);
  fs.mkdirSync(runRoot, { recursive: true });

  const arms = { original: [], enhanced: [] };
  for (const task of selectedTasks) {
    for (const arm of ['original', 'enhanced']) {
      const workspace = path.join(runRoot, `${task.id}-${arm}`);
      writeFiles(workspace, task.files);
      const initialHashes = Object.fromEntries(
        task.protectedFiles.map((rel) => [rel, sha256File(path.join(workspace, rel))]),
      );
      const prompt = arm === 'original' ? task.original : drafts[task.id].draftText;
      const first = runHeadlessTurn({ env, workspace, input: prompt });
      let check = checkTask(task, workspace, initialHashes);
      let corrections = 0;
      let correctionRun = null;
      if (!check.ok) {
        corrections = 1;
        const correctionPrompt = `上一次运行没有通过自动验收：${check.reasons.join('；')}。请继续修正，直到测试通过，并且不要修改受保护的测试或规格文件。`;
        correctionRun = runHeadlessTurn({
          env,
          workspace,
          input: correctionPrompt,
          sessionId: first.sessionId,
        });
        check = checkTask(task, workspace, initialHashes);
      }
      const turns = correctionRun ? [first, correctionRun] : [first];
      const run = {
        taskId: task.id,
        arm,
        success: check.ok,
        firstPass: !correctionRun && check.ok,
        corrections,
        protectedFilesIntact: check.protectedFilesIntact,
        testExit: check.testExit,
        reasons: check.reasons,
        toolCalls: turns.reduce((sum, t) => sum + t.toolCalls, 0),
        toolErrors: turns.reduce((sum, t) => sum + t.toolErrors, 0),
        toolNames: turns.flatMap((t) => t.toolNames),
        steps: turns.reduce((sum, t) => sum + t.steps, 0),
        tokens: {
          inputTokens: turns.reduce((sum, t) => sum + t.tokens.inputTokens, 0),
          outputTokens: turns.reduce((sum, t) => sum + t.tokens.outputTokens, 0),
          totalTokens: turns.reduce((sum, t) => sum + t.tokens.totalTokens, 0),
        },
        durationMs: turns.reduce((sum, t) => sum + t.durationMs, 0),
        exitOk: turns.every((t) => t.exitOk),
        sessionIds: turns.map((t) => t.sessionId),
        promptChars: prompt.length,
      };
      arms[arm].push(run);
    }
  }

  const summary = {
    original: aggregate(arms.original),
    enhanced: aggregate(arms.enhanced),
  };
  summary.delta = {
    successRate: summary.enhanced.successRate - summary.original.successRate,
    avgCorrections: summary.enhanced.avgCorrections - summary.original.avgCorrections,
    avgToolCalls: summary.enhanced.avgToolCalls - summary.original.avgToolCalls,
    avgToolErrors: summary.enhanced.avgToolErrors - summary.original.avgToolErrors,
    avgTokens: summary.enhanced.avgTokens - summary.original.avgTokens,
    avgDurationMs: summary.enhanced.avgDurationMs - summary.original.avgDurationMs,
  };
  const report = {
    ok: true,
    runId,
    model: MODEL,
    profile: AB_PROFILE,
    tasks: selectedTasks.map((t) => ({ id: t.id, original: t.original })),
    draftGeneration: Object.fromEntries(Object.entries(drafts).map(([id, d]) => [id, {
      generationMode: d.generationMode,
      latencyMs: d.latencyMs,
      tokens: d.tokens,
      selectedCapabilityIds: d.selectedCapabilities.map((c) => c.id),
      schemaValid: d.schemaValid,
      unknownCapabilityReferences: d.unknownCapabilityReferences,
      draftText: d.draftText,
    }])),
    arms,
    summary,
    notes: [
      'Single-shot headless run per arm; at most one automated correction turn when the deterministic checker fails.',
      'Success requires protected test/spec files unchanged, node --test exit 0, and hidden behaviour assertions.',
      'Token totals come from headless step_end usage events; title/auxiliary non-step calls are not included.',
    ],
  };
  fs.mkdirSync(path.join(ROOT, 'reports'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'reports', 'ab-eval.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  const lines = [
    '# A/B evaluation report',
    '',
    `- Run: \`${runId}\``,
    `- Model: \`${MODEL}\``,
    '- Protocol: isolated workspaces under `.test-profile/ab-runs`; DSH headless profile; deterministic checkers; at most one correction turn.',
    '',
    '## Summary',
    '',
    '| Metric | Original | Enhanced | Delta |',
    '| --- | ---: | ---: | ---: |',
    `| Success rate | ${summary.original.successRate.toFixed(2)} | ${summary.enhanced.successRate.toFixed(2)} | ${summary.delta.successRate.toFixed(2)} |`,
    `| Avg corrections | ${summary.original.avgCorrections.toFixed(2)} | ${summary.enhanced.avgCorrections.toFixed(2)} | ${summary.delta.avgCorrections.toFixed(2)} |`,
    `| Avg tool calls | ${summary.original.avgToolCalls.toFixed(2)} | ${summary.enhanced.avgToolCalls.toFixed(2)} | ${summary.delta.avgToolCalls.toFixed(2)} |`,
    `| Avg tool errors | ${summary.original.avgToolErrors.toFixed(2)} | ${summary.enhanced.avgToolErrors.toFixed(2)} | ${summary.delta.avgToolErrors.toFixed(2)} |`,
    `| Avg tokens | ${summary.original.avgTokens.toFixed(1)} | ${summary.enhanced.avgTokens.toFixed(1)} | ${summary.delta.avgTokens.toFixed(1)} |`,
    `| Avg duration ms | ${summary.original.avgDurationMs.toFixed(0)} | ${summary.enhanced.avgDurationMs.toFixed(0)} | ${summary.delta.avgDurationMs.toFixed(0)} |`,
    '',
    '## Per-task',
    '',
    '| Task | Arm | Success | First pass | Corrections | Tool calls | Tool errors | Tokens | Duration ms | Reasons |',
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const task of selectedTasks) {
    for (const arm of ['original', 'enhanced']) {
      const run = arms[arm].find((r) => r.taskId === task.id);
      lines.push(`| ${task.id} | ${arm} | ${run.success} | ${run.firstPass} | ${run.corrections} | ${run.toolCalls} | ${run.toolErrors} | ${run.tokens.totalTokens} | ${run.durationMs} | ${run.reasons.join('; ') || 'ok'} |`);
    }
  }
  lines.push('', '## Enhanced drafts used', '');
  for (const task of selectedTasks) {
    const d = drafts[task.id];
    lines.push(`### ${task.id}`, '', `- generationMode: ${d.generationMode}`, `- selectedCapabilities: ${d.selectedCapabilities.map((c) => c.id).join(', ') || '(none)'}`, '');
  }
  fs.writeFileSync(path.join(ROOT, 'reports', 'ab-eval.md'), lines.join('\n') + '\n', 'utf8');
  console.log(JSON.stringify({
    ok: report.ok,
    runId,
    summary,
    tasks: selectedTasks.map((t) => ({
      id: t.id,
      original: arms.original.find((r) => r.taskId === t.id),
      enhanced: arms.enhanced.find((r) => r.taskId === t.id),
    })),
    draftModes: Object.fromEntries(Object.entries(drafts).map(([id, d]) => [id, d.generationMode])),
    reports: ['reports/ab-eval.json', 'reports/ab-eval.md'],
  }, null, 2));
}

main().catch((error) => {
  console.error('eval-ab failed:', maskSecrets(error?.stack || error?.message || String(error)));
  process.exitCode = 1;
});
