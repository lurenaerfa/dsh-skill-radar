#!/usr/bin/env node
// Offline evaluation of the deterministic suggestion engine against synthetic
// conversation/draft scenarios. No network, no model calls, no session reads.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractConversationContext,
  recommendCapabilities,
  isLongContext,
} from '../lib/core/suggest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BENCHMARK = path.join(ROOT, 'benchmarks', 'suggestion-scenarios.jsonl');

function card(type, name, purpose, overrides = {}) {
  const prefix = type === 'native-tool' ? 'tool:native' : type === 'preset' ? 'preset' : type === 'prompt-template' ? 'prompt' : type;
  const id = overrides.id ?? `${prefix}:${name}`;
  return {
    id,
    type,
    name,
    title: name,
    purpose,
    triggers: [name],
    invocation: type === 'skill' || type === 'command' ? `/${name}` : name,
    permissions: ['read-only'],
    sourcePath: `/synthetic/${type}/${name}`,
    sourceKind: 'synthetic',
    contentHash: `sha256:${name}`,
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    verified: true,
    recommendable: true,
    metadata: {},
    radar: { reserved: true, installTier: 'text-asset' },
    ...overrides,
    metadata: { ...(overrides.metadata ?? {}) },
  };
}

function inventory() {
  return [
    card('skill', 'in-your-own-words', "Restate in your own words what you think the user's goals are and what problem they're trying to solve.", {
      id: 'skill:repo:in-your-own-words',
      metadata: { invocationPolicy: { modelInvocable: false, userInvocable: true }, flags: { userInvocable: true, modelInvocable: false, disableModelInvocation: true } },
    }),
    card('skill', 'tdd', 'Test-driven development. Use when the user wants to build features or fix bugs test-first.', {
      id: 'skill:repo:tdd',
      metadata: { invocationPolicy: { modelInvocable: true, userInvocable: true }, flags: { userInvocable: true, modelInvocable: true } },
    }),
    card('skill', 'bro', 'Restate the last message in plain human language, with no jargon.', {
      id: 'skill:repo:bro',
      metadata: { invocationPolicy: { modelInvocable: false, userInvocable: true }, flags: { userInvocable: true, modelInvocable: false } },
    }),
    card('skill', 'grill-me', 'A relentless interview to sharpen a plan or design.', {
      id: 'skill:repo:grill-me',
      metadata: { invocationPolicy: { modelInvocable: false, userInvocable: true }, flags: { userInvocable: true, modelInvocable: false } },
    }),
    card('skill', 'handoff', 'Write a handoff document so another agent can continue the work.', {
      id: 'skill:repo:handoff',
      metadata: { invocationPolicy: { modelInvocable: false, userInvocable: true }, flags: { userInvocable: true, modelInvocable: false } },
    }),
    card('skill', 'retro', 'Review the session for process improvements.', {
      id: 'skill:repo:retro',
      metadata: { invocationPolicy: { modelInvocable: false, userInvocable: true }, flags: { userInvocable: true, modelInvocable: false } },
    }),
    card('skill', 'to-spec', 'Turn the current conversation into a spec.', {
      id: 'skill:repo:to-spec',
      metadata: { invocationPolicy: { modelInvocable: false, userInvocable: true }, flags: { userInvocable: true, modelInvocable: false } },
    }),
    card('command', 'compact', 'Condense the conversation on demand and report the replaced history items.', { id: 'command:compact' }),
    card('command', 'compose', 'Compress the current context into a shorter summary.', { id: 'command:compose' }),
    card('command', 'context', 'Show the context model and recent context evolution for this session.', { id: 'command:context' }),
    card('command', 'find-plugin', 'Find plugins in the plugin market from a one-sentence description.', { id: 'command:find-plugin', metadata: { inputHint: 'describe the plugin you need' } }),
    card('command', 'free-search', 'Free web search with built-in engines.', { id: 'command:free-search', metadata: { inputHint: 'query' } }),
    card('command', 'goal', 'Create, inspect or control a persisted goal.', { id: 'command:goal' }),
    card('native-tool', 'pwsh', 'Run PowerShell commands and scripts in the workspace.', { id: 'tool:native:pwsh' }),
    card('native-tool', 'web_search', 'Search the web for current information.', { id: 'tool:native:web_search' }),
    card('native-tool', 'read', 'Read a file from the filesystem.', { id: 'tool:native:read' }),
    card('prompt-template', 'batching-guidance', 'Batch tool calls and parallelize independent work.', { id: 'prompt:batching-guidance' }),
    card('preset', 'redteam', 'Security review and red-team preset.', { id: 'preset:redteam' }),
    card('preset', 'standard', 'Standard coding preset.', { id: 'preset:standard' }),
  ];
}

function loadScenarios(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter((line) => line.trim());
  return lines.map((line, index) => {
    try {
      const value = JSON.parse(line);
      if (!value || typeof value !== 'object' || typeof value.id !== 'string') {
        throw new Error('missing id');
      }
      return value;
    } catch (error) {
      throw new Error(`invalid benchmark line ${index + 1}: ${error.message}`);
    }
  });
}

function evaluate(scenarios, cards, options = {}) {
  const details = [];
  for (const scenario of scenarios) {
    const context = extractConversationContext(scenario.events ?? [], {
      draftText: scenario.draftText ?? '',
      presetId: 'standard',
    });
    const suggestions = recommendCapabilities(cards, context, options);
    const ids = suggestions.map((item) => item.id);
    const expectedTop = scenario.expectedTop ?? null;
    const expectedContains = Array.isArray(scenario.expectedContains) ? scenario.expectedContains : [];
    const expectedEmpty = scenario.expectedEmpty === true;
    const topOk = expectedTop === null ? null : ids[0] === expectedTop;
    const containsOk = expectedContains.every((id) => ids.includes(id));
    const emptyOk = expectedEmpty ? ids.length === 0 : null;
    const suggestionOk = scenario.expectedSuggestion === undefined
      ? null
      : suggestions.some((item) => item.suggestionText === scenario.expectedSuggestion);
    const triggerOk = scenario.expectedTrigger === undefined
      ? null
      : suggestions.some((item) => item.trigger === scenario.expectedTrigger);
    const passed = (topOk !== false) && containsOk && (emptyOk !== false) && (suggestionOk !== false) && (triggerOk !== false);
    details.push({
      id: scenario.id,
      description: scenario.description,
      passed,
      expectedTop,
      actualTop: ids[0] ?? null,
      suggestionIds: ids,
      topOk,
      containsOk,
      emptyOk,
      suggestionOk,
      triggerOk,
      longContext: isLongContext(context, options),
    });
  }
  const withTop = details.filter((row) => row.expectedTop !== null);
  const withEmpty = details.filter((row) => row.emptyOk !== null);
  return {
    n: details.length,
    passed: details.filter((row) => row.passed).length,
    passRate: details.length > 0 ? details.filter((row) => row.passed).length / details.length : 0,
    topAccuracy: withTop.length > 0 ? withTop.filter((row) => row.topOk).length / withTop.length : 1,
    emptyAccuracy: withEmpty.length > 0 ? withEmpty.filter((row) => row.emptyOk).length / withEmpty.length : 1,
    details,
  };
}

const scenarioPath = process.argv.includes('--benchmark')
  ? path.resolve(process.argv[process.argv.indexOf('--benchmark') + 1])
  : DEFAULT_BENCHMARK;
const outPath = process.argv.includes('--out')
  ? path.resolve(process.argv[process.argv.indexOf('--out') + 1])
  : path.join(ROOT, 'reports', 'suggest-eval.json');
const scenarios = loadScenarios(scenarioPath);
const result = evaluate(scenarios, inventory());
const report = {
  ok: result.passRate === 1,
  benchmark: path.relative(ROOT, scenarioPath).split(path.sep).join('/'),
  source: 'synthetic',
  note: 'Synthetic conversation/draft scenarios; no real session data or user requests were read. Scenario inventory includes both /compose and /compact to test preference; the runtime recommends whichever commands are actually installed.',
  options: { maxSuggestions: 4, longContextMinTurns: 4, longContextMinMessages: 6, longContextMinChars: 6000 },
  ...result,
};
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
if (!process.argv.includes('--quiet')) {
  console.log(JSON.stringify({
    ok: report.ok,
    n: report.n,
    passed: report.passed,
    passRate: report.passRate,
    topAccuracy: report.topAccuracy,
    emptyAccuracy: report.emptyAccuracy,
    out: path.relative(ROOT, outPath).split(path.sep).join('/'),
  }, null, 2));
  for (const row of report.details.filter((item) => !item.passed)) {
    console.log('FAILED', JSON.stringify(row));
  }
}
process.exitCode = report.ok ? 0 : 1;
