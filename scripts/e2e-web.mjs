#!/usr/bin/env node
// Isolated DSH Web E2E for the teleprompter bundle.
//
// What it proves:
// - the plugin bundle loads in a real DSH web profile and adds the composer toggle;
// - enabling it takes over the composer without sending a prompt;
// - generating and regenerating drafts append zero session/agent/tool events;
// - Copy, edit, and Adopt & Execute work in the browser;
// - Adopt & Execute (even with a rapid double-click attempt) appends exactly one
//   user message (with the edited marker) and one turn, and does not re-enter
//   the rewriter;
// - the persisted capability index verifies, all source paths exist, and a
//   deterministic fixed-clock rebuild is identical.
//
// Secrets: the web token and any local credential values are never written to
// reports or logs.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { buildCapabilityIndex, verifyCapabilityIndex } from '../bundle/lib/core/capability-index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE_DIR = path.join(ROOT, 'bundle');
const TEST_HOME = process.env.TP_TEST_HOME || path.join(ROOT, '.test-profile', 'dsh-home');
const PROFILE = process.env.TP_TEST_PROFILE || 'tp-test';
const EVIDENCE_DIR = path.join(ROOT, 'evidence');
const OVERLAY_PATH = path.join(ROOT, '.test-profile', 'e2e-overlay.generated.yml');
const FIXED_NOW = '2026-01-01T00:00:00.000Z';

function findDefaultCli() {
  const explicit = process.env.DSH_CLI;
  if (explicit) return explicit;
  const candidates = [
    'D:\\SOFTS\\DEEPSEEKHARNESS\\resources\\runtime\\cli\\bin\\dsh.cmd',
    'dsh.cmd',
  ];
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  return 'dsh';
}

const DSH_CLI = findDefaultCli();
const DSH_INSTALL_DIR = process.env.DSH_INSTALL_DIR
  || (path.isAbsolute(DSH_CLI)
    ? path.join(path.dirname(DSH_CLI), '..', '..', '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
    : undefined);
const USER_DSH_HOME = process.env.TP_CAPABILITY_DSH_HOME || path.join(os.homedir(), '.dsh');

function baseEnv() {
  const env = { ...process.env, DSH_HOME: TEST_HOME, DSH_TELEMETRY_MODE: 'DISABLED', NO_COLOR: '1' };
  delete env.DSH_PROFILE;
  delete env.DSH_PROFILE_DIR;
  delete env.DSH_SESSION_ID;
  if (DSH_INSTALL_DIR) env.DSH_INSTALL_DIR = DSH_INSTALL_DIR;
  return env;
}

function runCli(args, options = {}) {
  const isWin = process.platform === 'win32';
  const command = isWin ? (process.env.ComSpec || 'cmd.exe') : DSH_CLI;
  const commandArgs = isWin ? ['/d', '/c', DSH_CLI, ...args] : args;
  const result = spawnSync(command, commandArgs, {
    cwd: ROOT,
    env: options.env ?? baseEnv(),
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

function yamlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function createOverlay() {
  const templatePath = path.join(ROOT, 'test', 'fixtures', 'e2e', 'overlay-deterministic.yml');
  let text = fs.readFileSync(templatePath, 'utf8');
  const overrides = [];
  const candidates = [
    ['skillRepoDir', path.join(USER_DSH_HOME, 'skill-repo')],
    ['sharedToolsDir', path.join(USER_DSH_HOME, 'shared-tools')],
    ['agentPresetsDir', path.join(USER_DSH_HOME, '.agent-presets')],
  ];
  for (const [key, dir] of candidates) {
    if (fs.existsSync(dir)) overrides.push(`    ${key}: ${yamlQuote(dir)}`);
  }
  if (overrides.length > 0) {
    if (!text.endsWith('\n')) text += '\n';
    text += overrides.join('\n') + '\n';
  }
  fs.mkdirSync(path.dirname(OVERLAY_PATH), { recursive: true });
  fs.writeFileSync(OVERLAY_PATH, text, 'utf8');
  return {
    path: OVERLAY_PATH,
    capabilityDirs: Object.fromEntries(
      candidates.filter(([, dir]) => fs.existsSync(dir)).map(([key, dir]) => [key, dir]),
    ),
  };
}

function ensureProfile() {
  const profileDir = path.join(TEST_HOME, 'profiles', PROFILE);
  const pkgPath = path.join(profileDir, 'package.json');
  const env = baseEnv();
  if (!fs.existsSync(pkgPath)) {
    const init = runCli(['--profile', PROFILE, '--from-default-profile', 'web', '--help'], { env });
    assert.equal(init.status, 0, `failed to initialize test profile: ${init.stderr}`);
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const installed = Array.isArray(pkg.dsh?.profile?.bundles)
    && pkg.dsh.profile.bundles.includes('@local/dsh-teleprompter');
  if (!installed) {
    const add = runCli(['plugin', '--profile', PROFILE, 'add', BUNDLE_DIR], { env, timeoutMs: 180000 });
    assert.equal(add.status, 0, `failed to install bundle into test profile: ${add.stderr || add.stdout}`);
  }
}

function cleanIsolatedState() {
  for (const name of ['sessions', 'storages', 'teleprompter', '.env', '.credentials.yaml']) {
    fs.rmSync(path.join(TEST_HOME, name), { recursive: true, force: true });
  }
}

function maskSecrets(text) {
  return String(text)
    .replace(/([?&]token=)[^&\s]+/g, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{4,}\b/g, '[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]');
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Chrome/Edge executable not found; set CHROME_PATH. Tried: ${candidates.join(', ')}`);
}

function startServer(overlayPath) {
  const isWin = process.platform === 'win32';
  const command = isWin ? (process.env.ComSpec || 'cmd.exe') : DSH_CLI;
  const args = isWin
    ? ['/d', '/c', DSH_CLI, '--profile', PROFILE, '--patch', overlayPath, '--no-open', '--port', '0']
    : ['--profile', PROFILE, '--patch', overlayPath, '--no-open', '--port', '0'];
  const child = spawn(command, args, {
    cwd: ROOT,
    env: baseEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const state = { stdout: '', stderr: '', url: null, exited: false, exitCode: null };
  const onData = (chunk, stream) => {
    const text = String(chunk);
    state[stream] += text;
    if (!state.url) {
      const match = state.stdout.match(/dsh web:\s+(http:\/\/[^\s]+)/);
      if (match) state.url = match[1];
    }
  };
  child.stdout.on('data', (chunk) => onData(chunk, 'stdout'));
  child.stderr.on('data', (chunk) => onData(chunk, 'stderr'));
  child.on('exit', (code) => {
    state.exited = true;
    state.exitCode = code;
  });
  return { child, state };
}

async function waitFor(fn, { timeoutMs = 30000, intervalMs = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function findSessionLog(sessionId) {
  const sessionsRoot = path.join(TEST_HOME, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;
  const shortId = sessionId.replace(/^session-/, '');
  for (const cwdDir of fs.readdirSync(sessionsRoot)) {
    const cwdPath = path.join(sessionsRoot, cwdDir);
    if (!fs.statSync(cwdPath).isDirectory()) continue;
    for (const sessionDir of fs.readdirSync(cwdPath)) {
      if (!sessionDir.includes(shortId) && !sessionDir.includes(sessionId)) continue;
      const fullDir = path.join(cwdPath, sessionDir);
      for (const file of fs.readdirSync(fullDir)) {
        if (file.startsWith('session.v4')) return path.join(fullDir, file);
      }
    }
  }
  return null;
}

function readSessionEvents(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  return readJsonl(filePath);
}

function visibleToggleScope() {
  const toggle = [...document.querySelectorAll('[data-tp-toggle]')]
    .find((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
  return toggle ? toggle.getAttribute('data-tp-toggle-scope') : null;
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  ensureProfile();
  cleanIsolatedState();
  const overlay = createOverlay();

  const report = {
    startedAt: new Date().toISOString(),
    profile: PROFILE,
    testHome: path.relative(ROOT, TEST_HOME).split(path.sep).join('/'),
    overlayCapabilityDirs: Object.fromEntries(
      Object.entries(overlay.capabilityDirs).map(([k, v]) => [k, path.basename(v)]),
    ),
    maskedWebUrl: null,
    checks: {},
    timings: {},
    events: {},
    session: {},
    index: {},
    browserConsoleErrors: [],
  };

  let server;
  let browser;
  let chromeProfileDir;
  let failure;
  try {
    const serverStart = Date.now();
    server = startServer(overlay.path);
    const url = await waitFor(() => {
      if (server.state.url) return server.state.url;
      if (server.state.exited) {
        throw new Error(`DSH server exited early (${server.state.exitCode}): ${maskSecrets(server.state.stderr || server.state.stdout).slice(-1200)}`);
      }
      return null;
    }, { timeoutMs: 60000, intervalMs: 200, label: 'DSH web server URL' });
    report.timings.serverStartMs = Date.now() - serverStart;
    const parsed = new URL(url);
    report.maskedWebUrl = `${parsed.origin}/?token=[redacted]`;

    const executablePath = findChrome();
    chromeProfileDir = path.join(ROOT, '.test-profile', `chrome-e2e-${process.pid}-${Date.now()}`);
    browser = await puppeteer.launch({
      headless: 'new',
      executablePath,
      args: ['--no-sandbox', '--disable-gpu', '--window-size=1440,1100'],
      userDataDir: chromeProfileDir,
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1100 });
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));

    await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    // Dismiss the preview notice and the optional account sign-in dialog that
    // an isolated, credential-less profile may show over the usable composer.
    await page.evaluate(() => {
      const buttons = [...document.querySelectorAll('button')];
      const next = buttons.find((b) => b.innerText.trim() === '继续' || b.innerText.trim() === 'Continue');
      if (next) next.click();
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const closed = await page.evaluate(() => {
        const dialogs = [...document.querySelectorAll('[role="dialog"]')];
        let changed = false;
        for (const dialog of dialogs) {
          const close = dialog.querySelector('button[aria-label="关闭"], button[aria-label="Close"]');
          if (close) {
            close.click();
            changed = true;
          }
        }
        return changed;
      });
      if (!closed) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await page.keyboard.press('Escape').catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 500));
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'e2e-01-home.png') });

    await waitFor(async () => (await page.evaluate(visibleToggleScope)) !== null, { timeoutMs: 15000, label: 'visible teleprompter toggle' });
    const initialScope = await page.evaluate(visibleToggleScope);
    await page.evaluate(() => {
      const toggle = [...document.querySelectorAll('[data-tp-toggle]')]
        .find((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
      toggle.click();
    });
    await page.waitForSelector('[data-tp-composer]', { timeout: 10000 });
    await waitFor(async () => (await page.evaluate(visibleToggleScope)) === 'composer', { timeoutMs: 5000, label: 'composer takeover' });
    report.checks.toggleVisibleInitially = true;
    report.checks.initialToggleScope = initialScope;
    report.checks.composerTakeover = true;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'e2e-02-composer-on.png') });

    const requestText = '用 TDD 修复这个排序函数的 bug，先写一个失败测试';
    const marker = '\n\n- E2E_MARKER: keep this line';
    await page.click('[data-tp-input]');
    await page.type('[data-tp-input]', requestText);
    const sendStart = Date.now();
    await page.click('[data-tp-send]');
    await page.waitForFunction(() => {
      const panel = document.querySelector('[data-tp-panel]');
      return panel && ['ready', 'error'].includes(panel.getAttribute('data-tp-panel-status'));
    }, { timeout: 60000 });
    report.timings.firstDraftMs = Date.now() - sendStart;

    const eventsPath = path.join(TEST_HOME, 'teleprompter', 'events.jsonl');
    const eventsAfterFirst = readJsonl(eventsPath);
    const firstGenerated = eventsAfterFirst.filter((e) => e.type === 'draft_generated').at(-1);
    assert.ok(firstGenerated, 'first draft_generated event missing');
    assert.equal(firstGenerated.generationMode, 'fallback');
    assert.equal(firstGenerated.schemaValid, true);
    assert.equal(firstGenerated.unknownCapabilityReferences, 0);
    const sessionId = firstGenerated.sessionId;
    const firstDraftId = firstGenerated.draftId;
    assert.ok(sessionId, 'sessionId missing from draft_generated');
    assert.ok(firstDraftId, 'draftId missing from draft_generated');
    report.events.firstDraft = {
      draftId: firstDraftId,
      generationMode: firstGenerated.generationMode,
      latencyMs: firstGenerated.latencyMs,
      indexBuildMs: firstGenerated.indexBuildMs,
      totalMs: firstGenerated.totalMs,
      selectedCapabilityIds: firstGenerated.selectedCapabilityIds,
      unknownCapabilityReferences: firstGenerated.unknownCapabilityReferences,
      schemaValid: firstGenerated.schemaValid,
    };

    const panel1 = await page.evaluate(() => {
      const panel = document.querySelector('[data-tp-panel]');
      const draft = document.querySelector('[data-tp-draft]');
      return {
        status: panel?.getAttribute('data-tp-panel-status'),
        draftText: draft?.value ?? '',
        text: panel?.innerText ?? '',
      };
    });
    assert.equal(panel1.status, 'ready');
    for (const heading of ['## 目标', '## 约束', '## 推荐步骤', '## 所选能力与理由', '## 验收标准', '## 能力缺口与说明']) {
      assert.ok(panel1.draftText.includes(heading), `draft missing section ${heading}`);
    }
    report.checks.draftSectionsPresent = true;

    const index = JSON.parse(fs.readFileSync(path.join(TEST_HOME, 'teleprompter', 'index.json'), 'utf8'));
    const indexIds = new Set(index.capabilities.map((c) => c.id));
    assert.ok(firstGenerated.selectedCapabilityIds.length > 0, 'expected at least one selected capability for TDD request');
    assert.ok(firstGenerated.selectedCapabilityIds.every((id) => indexIds.has(id)), 'selected capability not in verified index');
    if (indexIds.has('skill:repo:tdd')) {
      assert.ok(firstGenerated.selectedCapabilityIds.includes('skill:repo:tdd'), 'TDD skill available but not selected');
      report.checks.tddSelected = true;
    } else {
      report.checks.tddSelected = null;
    }
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'e2e-03-sidebar-draft.png') });

    const sessionLogPath = findSessionLog(sessionId);
    assert.ok(sessionLogPath, 'session log file not found');
    const baselineSessionEvents = readSessionEvents(sessionLogPath);
    const baselineUserMessages = baselineSessionEvents.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'user');
    assert.equal(baselineUserMessages.length, 0, 'unexpected user message before adopt');
    const eventsBeforeAdopt = readJsonl(eventsPath);
    assert.equal(eventsBeforeAdopt.filter((e) => e.type === 'session_event').length, 0, 'session side-effect probe fired before adopt');
    report.session.baselineEventCount = baselineSessionEvents.length;
    report.checks.zeroSideEffectsBeforeConfirm = true;

    // Regenerate: must replace the draft without any session/agent/tool event.
    await page.click('[data-tp-regenerate]');
    const secondGenerated = await waitFor(() => {
      const generated = readJsonl(eventsPath).filter((e) => e.type === 'draft_generated');
      if (generated.length < 2) return null;
      const last = generated.at(-1);
      return last.draftId !== firstDraftId ? last : null;
    }, { timeoutMs: 30000, label: 'regenerated draft' });
    assert.equal(secondGenerated.mode, 'regenerate');
    await page.waitForFunction(() => document.querySelector('[data-tp-panel]')?.getAttribute('data-tp-panel-status') === 'ready', { timeout: 10000 });
    const eventsAfterRegen = readJsonl(eventsPath);
    assert.equal(eventsAfterRegen.filter((e) => e.type === 'session_event').length, 0, 'session side-effect probe fired after regenerate');
    assert.equal(readSessionEvents(sessionLogPath).length, baselineSessionEvents.length, 'session log changed after regenerate');
    report.checks.regenerateWithoutSideEffects = true;
    report.events.regeneratedDraftId = secondGenerated.draftId;

    // Edit draft, Copy, then Adopt & Execute.
    await page.click('[data-tp-draft]');
    await page.keyboard.down('Control');
    await page.keyboard.press('End');
    await page.keyboard.up('Control');
    await page.type('[data-tp-draft]', marker);
    const editedDraft = await page.$eval('[data-tp-draft]', (el) => el.value);
    assert.ok(editedDraft.includes('E2E_MARKER'), 'edited marker missing from draft');
    await page.click('[data-tp-copy]');
    const copyEvent = await waitFor(() => {
      const copied = readJsonl(eventsPath).filter((e) => e.type === 'draft_copied');
      return copied.at(-1) ?? null;
    }, { timeoutMs: 5000, label: 'draft_copied event' });
    assert.ok(copyEvent, 'copy event missing');
    const copyFeedback = await page.evaluate(() => {
      const text = document.querySelector('[data-tp-panel]')?.innerText ?? '';
      return text.includes('已复制') || text.includes('Copied');
    });
    assert.ok(copyFeedback, 'copy feedback not shown');
    report.checks.copyWorks = true;

    const beforeAdoptSession = readSessionEvents(sessionLogPath);
    const beforeAdoptEventCount = readJsonl(eventsPath).length;
    // Rapid double click: controller lock + stable requestId must produce one send.
    await page.evaluate(() => {
      const button = document.querySelector('[data-tp-adopt]');
      button.click();
      button.click();
    });
    await page.waitForFunction(() => document.querySelector('[data-tp-panel]')?.getAttribute('data-tp-panel-status') === 'adopted', { timeout: 30000 });
    await waitFor(() => {
      const events = readSessionEvents(sessionLogPath);
      return events.some((e) => e.type === 'user/message' && e.data?.source?.kind === 'user');
    }, { timeoutMs: 20000, label: 'durable user/message after adopt' });
    await new Promise((resolve) => setTimeout(resolve, 2000));

    const eventsFinal = readJsonl(eventsPath);
    const sessionFinal = readSessionEvents(sessionLogPath);
    const generatedFinal = eventsFinal.filter((e) => e.type === 'draft_generated');
    assert.equal(generatedFinal.length, 2, 'adopt must not trigger another rewrite generation');
    const adoptEvents = eventsFinal.filter((e) => e.type === 'draft_adopted');
    assert.equal(adoptEvents.length, 1, 'expected exactly one draft_adopted event');
    const adoptEvent = adoptEvents[0];
    assert.equal(adoptEvent.draftId, secondGenerated.draftId);
    assert.equal(adoptEvent.bypass, true);
    assert.ok(adoptEvent.editDistance > 0, 'adopt did not record edit distance');
    assert.equal(typeof adoptEvent.requestId, 'string');

    const newSessionEvents = sessionFinal.slice(beforeAdoptSession.length);
    const newUserMessages = newSessionEvents.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'user');
    assert.equal(newUserMessages.length, 1, 'expected exactly one durable user/message');
    assert.ok(JSON.stringify(newUserMessages[0]).includes('E2E_MARKER'), 'adopted message missing edited marker');
    const newTurnStarts = newSessionEvents.filter((e) => e.type === 'turn/start');
    assert.equal(newTurnStarts.length, 1, 'expected exactly one turn/start');
    const sessionEventsFinal = eventsFinal.slice(beforeAdoptEventCount).filter((e) => e.type === 'session_event');
    const probeUserMessages = sessionEventsFinal.filter((e) => e.eventType === 'user/message' && e.sourceKind === 'user');
    const probeTurnStarts = sessionEventsFinal.filter((e) => e.eventType === 'turn/start');
    assert.equal(probeUserMessages.length, 1, 'observer must see exactly one user/message after adopt');
    assert.equal(probeTurnStarts.length, 1, 'observer must see exactly one turn/start after adopt');

    report.session.afterAdopt = {
      newEventTypes: newSessionEvents.map((e) => e.type),
      userMessagesWithSourceUser: newUserMessages.length,
      turnStarts: newTurnStarts.length,
      toolCalls: newSessionEvents.filter((e) => e.type === 'tool/call').length,
      totalEventsBefore: beforeAdoptSession.length,
      totalEventsAfter: sessionFinal.length,
    };
    report.events.adopt = {
      count: adoptEvents.length,
      draftId: adoptEvent.draftId,
      requestIdPresent: typeof adoptEvent.requestId === 'string',
      bypass: adoptEvent.bypass,
      editDistance: adoptEvent.editDistance,
      generatedLength: adoptEvent.generatedLength,
      adoptedLength: adoptEvent.adoptedLength,
    };
    report.events.counts = {
      draftRequested: eventsFinal.filter((e) => e.type === 'draft_requested').length,
      draftGenerated: generatedFinal.length,
      draftCopied: eventsFinal.filter((e) => e.type === 'draft_copied').length,
      draftAdopted: adoptEvents.length,
      teleprompterToggled: eventsFinal.filter((e) => e.type === 'teleprompter_toggled').length,
      sessionEventProbes: eventsFinal.filter((e) => e.type === 'session_event').length,
      sessionEventProbeUserMessages: probeUserMessages.length,
      sessionEventProbeTurnStarts: probeTurnStarts.length,
    };
    report.checks.zeroSideEffectsBeforeConfirm = true;
    report.checks.exactlyOneExecutionAfterAdopt = true;
    report.checks.adoptBypassesRewriter = true;
    const panelAdopted = await page.evaluate(() => ({
      status: document.querySelector('[data-tp-panel]')?.getAttribute('data-tp-panel-status'),
      adoptDisabled: document.querySelector('[data-tp-adopt]')?.disabled,
      hasAdoptedHint: document.querySelector('[data-tp-panel]')?.innerText.includes('已发送并执行') || document.querySelector('[data-tp-panel]')?.innerText.includes('跳过提词器改写'),
    }));
    report.checks.panelAdoptedStatus = panelAdopted;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'e2e-04-adopted.png') });

    // Index integrity: persisted index verifies, sources exist, deterministic rebuild is stable.
    const nativeToolsPath = path.join(TEST_HOME, 'teleprompter', 'native-tools.json');
    assert.ok(fs.existsSync(nativeToolsPath), 'native-tools.json snapshot missing');
    const nativeTools = JSON.parse(fs.readFileSync(nativeToolsPath, 'utf8'));
    const coreConfig = {
      dshHome: TEST_HOME,
      dshInstallDir: DSH_INSTALL_DIR,
      profileDir: path.join(TEST_HOME, 'profiles', PROFILE),
      ...overlay.capabilityDirs,
    };
    assert.equal(index.stats.invalid, 0, 'persisted index has invalid entries');
    assert.ok(index.stats.verified > 0);
    const missingSources = index.capabilities.filter((card) => !fs.existsSync(card.sourcePath));
    assert.equal(missingSources.length, 0, `index sources missing: ${missingSources.map((c) => c.id).join(', ')}`);
    const verifiedIndex = verifyCapabilityIndex(index, coreConfig, { now: FIXED_NOW, nativeTools });
    assert.equal(verifiedIndex.invalid.length, 0, `index verify failed: ${JSON.stringify(verifiedIndex.invalid.slice(0, 3))}`);
    assert.equal(verifiedIndex.capabilities.length, index.capabilities.length);
    const rebuildA = buildCapabilityIndex(coreConfig, { now: FIXED_NOW, nativeTools });
    const rebuildB = buildCapabilityIndex(coreConfig, { now: FIXED_NOW, nativeTools });
    assert.equal(JSON.stringify(rebuildA), JSON.stringify(rebuildB), 'fixed-clock rebuild is not deterministic');
    assert.equal(rebuildA.stats.verified, index.stats.verified, 'rebuild stats differ from runtime index');
    report.index = {
      verified: index.stats.verified,
      invalid: index.stats.invalid,
      recommendable: index.stats.recommendable,
      nonRecommendable: index.stats.nonRecommendable,
      byType: index.stats.byType,
      allSourcePathsExist: missingSources.length === 0,
      verifyInvalid: verifiedIndex.invalid.length,
      deterministicRebuild: JSON.stringify(rebuildA) === JSON.stringify(rebuildB),
      nativeToolsSnapshotCount: nativeTools.length,
    };
    report.checks.indexVerified = true;
    report.checks.indexDeterministicRebuild = true;

    report.browserConsoleErrors = consoleErrors;
    report.completedAt = new Date().toISOString();
    report.ok = true;
  } catch (error) {
    failure = error;
    report.ok = false;
    report.error = maskSecrets(error?.stack || error?.message || String(error));
    if (browser) {
      try {
        const pages = await browser.pages();
        if (pages.length > 0) await pages.at(-1).screenshot({ path: path.join(EVIDENCE_DIR, 'e2e-failure.png') });
      } catch {
        // Best-effort failure capture.
      }
    }
  } finally {
    try {
      if (browser) await browser.close();
    } catch {
      // ignore
    }
    if (chromeProfileDir) {
      try {
        fs.rmSync(chromeProfileDir, { recursive: true, force: true });
      } catch {
        // Chromium may still hold a lock briefly; it lives under ignored .test-profile.
      }
    }
    if (server) {
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(server.child.pid), '/T', '/F'], { windowsHide: true });
        } else {
          server.child.kill('SIGTERM');
        }
      } catch {
        // ignore
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      report.serverLog = {
        stdout: maskSecrets(server.state.stdout).slice(-4000),
        stderr: maskSecrets(server.state.stderr).slice(-4000),
        exitCode: server.state.exitCode,
      };
    }
    // Save a sanitized copy of the local teleprompter event log as evidence.
    try {
      const eventsPath = path.join(TEST_HOME, 'teleprompter', 'events.jsonl');
      if (fs.existsSync(eventsPath)) {
        fs.copyFileSync(eventsPath, path.join(EVIDENCE_DIR, 'e2e-events.jsonl'));
      }
    } catch {
      // ignore
    }
    fs.writeFileSync(path.join(EVIDENCE_DIR, 'e2e-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (failure) {
    console.error('E2E FAILED:', maskSecrets(failure.message || String(failure)));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({
    ok: report.ok,
    maskedWebUrl: report.maskedWebUrl,
    checks: report.checks,
    timings: report.timings,
    events: report.events.counts,
    session: report.session.afterAdopt,
    index: report.index,
  }, null, 2));
}

main().catch((error) => {
  console.error('E2E fatal:', maskSecrets(error?.stack || error?.message || String(error)));
  process.exitCode = 1;
});
