#!/usr/bin/env node
// Real-model path E2E for the teleprompter: runs an isolated DSH Web profile
// with the real Host ctx.llm.stream adapter against the local Magpie gateway,
// generates a draft in the browser, and verifies structured output, tokens,
// latency, zero pre-confirm side effects, and selectable installed capabilities.
//
// The API key is read from MAGPIE_GATEWAY_KEY or from the local user's
// $DSH_HOME/.env and passed only through the child environment. It is never
// printed or written to evidence.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE_DIR = path.join(ROOT, 'bundle');
const TEST_HOME = process.env.TP_TEST_HOME || path.join(ROOT, '.test-profile', 'dsh-home');
const PROFILE = process.env.TP_TEST_PROFILE || 'tp-test';
const EVIDENCE_DIR = path.join(ROOT, 'evidence');
const OVERLAY_PATH = path.join(ROOT, '.test-profile', 'llm-overlay.generated.yml');
const USER_DSH_HOME = process.env.TP_CAPABILITY_DSH_HOME || path.join(os.homedir(), '.dsh');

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
  const result = spawnSync(command, commandArgs, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

function ensureProfile(env) {
  const pkgPath = path.join(TEST_HOME, 'profiles', PROFILE, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    const init = runCli(['--profile', PROFILE, '--from-default-profile', 'web', '--help'], env);
    assert.equal(init.status, 0, `profile init failed: ${init.stderr}`);
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (!pkg.dsh?.profile?.bundles?.includes('@local/dsh-teleprompter')) {
    const add = runCli(['plugin', '--profile', PROFILE, 'add', BUNDLE_DIR], env);
    assert.equal(add.status, 0, `bundle install failed: ${add.stderr || add.stdout}`);
  }
}

function cleanState() {
  for (const name of ['sessions', 'storages', 'teleprompter', '.env', '.credentials.yaml']) {
    fs.rmSync(path.join(TEST_HOME, name), { recursive: true, force: true });
  }
}

function yamlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function createOverlay() {
  const templatePath = path.join(ROOT, 'test', 'fixtures', 'e2e', 'overlay-real-llm.yml');
  let text = fs.readFileSync(templatePath, 'utf8');
  const dirs = {
    skillRepoDir: path.join(USER_DSH_HOME, 'skill-repo'),
    sharedToolsDir: path.join(USER_DSH_HOME, 'shared-tools'),
    agentPresetsDir: path.join(USER_DSH_HOME, '.agent-presets'),
  };
  const overrides = [];
  const used = {};
  for (const [key, dir] of Object.entries(dirs)) {
    if (fs.existsSync(dir)) {
      overrides.push(`    ${key}: ${yamlQuote(dir)}`);
      used[key] = dir;
    }
  }
  if (overrides.length > 0) text += overrides.join('\n') + '\n';
  fs.mkdirSync(path.dirname(OVERLAY_PATH), { recursive: true });
  fs.writeFileSync(OVERLAY_PATH, text, 'utf8');
  return { path: OVERLAY_PATH, capabilityDirs: used };
}

function maskSecrets(text) {
  return String(text)
    .replace(/([?&]token=)[^&\s]+/g, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{4,}\b/g, '[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]');
}

function startServer(overlayPath, env) {
  const isWin = process.platform === 'win32';
  const command = isWin ? (process.env.ComSpec || 'cmd.exe') : DSH_CLI;
  const args = isWin
    ? ['/d', '/c', DSH_CLI, '--profile', PROFILE, '--patch', overlayPath, '--no-open', '--port', '0']
    : ['--profile', PROFILE, '--patch', overlayPath, '--no-open', '--port', '0'];
  const child = spawn(command, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const state = { stdout: '', stderr: '', url: null, exited: false, exitCode: null };
  const onData = (chunk, stream) => {
    state[stream] += String(chunk);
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

async function waitFor(fn, { timeoutMs = 30000, intervalMs = 200, label = 'condition' } = {}) {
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
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

function findSessionLog(sessionId) {
  const root = path.join(TEST_HOME, 'sessions');
  if (!fs.existsSync(root)) return null;
  const short = sessionId.replace(/^session-/, '');
  for (const cwdDir of fs.readdirSync(root)) {
    const cwdPath = path.join(root, cwdDir);
    if (!fs.statSync(cwdPath).isDirectory()) continue;
    for (const sessionDir of fs.readdirSync(cwdPath)) {
      if (!sessionDir.includes(short) && !sessionDir.includes(sessionId)) continue;
      const full = path.join(cwdPath, sessionDir);
      for (const file of fs.readdirSync(full)) {
        if (file.startsWith('session.v4')) return path.join(full, file);
      }
    }
  }
  return null;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  throw new Error('Chrome/Edge not found; set CHROME_PATH');
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const apiKey = readMagicKey();
  assert.ok(apiKey, 'MAGPIE_GATEWAY_KEY is required (env or local $DSH_HOME/.env)');
  const env = childEnv(apiKey);
  ensureProfile(env);
  cleanState();
  const overlay = createOverlay();

  const report = {
    startedAt: new Date().toISOString(),
    profile: PROFILE,
    testHome: path.relative(ROOT, TEST_HOME).split(path.sep).join('/'),
    maskedWebUrl: null,
    checks: {},
    timings: {},
    draft: {},
    index: {},
    ok: false,
  };

  let server;
  let browser;
  let chromeProfileDir;
  let failure;
  try {
    server = startServer(overlay.path, env);
    const url = await waitFor(() => {
      if (server.state.url) return server.state.url;
      if (server.state.exited) {
        throw new Error(`DSH exited early (${server.state.exitCode}): ${maskSecrets(server.state.stderr || server.state.stdout).slice(-1500)}`);
      }
      return null;
    }, { timeoutMs: 60000, label: 'DSH web server URL' });
    const parsed = new URL(url);
    report.maskedWebUrl = `${parsed.origin}/?token=[redacted]`;

    chromeProfileDir = path.join(ROOT, '.test-profile', `chrome-e2e-llm-${process.pid}-${Date.now()}`);
    browser = await puppeteer.launch({
      headless: 'new',
      executablePath: findChrome(),
      args: ['--no-sandbox', '--disable-gpu', '--window-size=1440,1100'],
      userDataDir: chromeProfileDir,
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1100 });
    const consoleErrors = [];
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));

    await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    for (let i = 0; i < 3; i += 1) {
      const changed = await page.evaluate(() => {
        const next = [...document.querySelectorAll('button')]
          .find((b) => b.innerText.trim() === '继续' || b.innerText.trim() === 'Continue');
        if (next) { next.click(); return true; }
        const dialogs = [...document.querySelectorAll('[role="dialog"]')];
        let closed = false;
        for (const dialog of dialogs) {
          const close = dialog.querySelector('button[aria-label="关闭"], button[aria-label="Close"]');
          if (close) { close.click(); closed = true; }
        }
        return closed;
      });
      if (!changed) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await page.keyboard.press('Escape').catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 400));

    await waitFor(async () => (await page.evaluate(() => [...document.querySelectorAll('[data-tp-toggle]')].some((el) => el.offsetWidth > 0 || el.offsetHeight > 0))), { timeoutMs: 15000, label: 'visible toggle' });
    await page.evaluate(() => {
      const toggle = [...document.querySelectorAll('[data-tp-toggle]')].find((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
      toggle.click();
    });
    await page.waitForSelector('[data-tp-composer]', { timeout: 10000 });
    await page.click('[data-tp-input]');
    await page.type('[data-tp-input]', '用 TDD 修复这个排序函数的 bug，先写一个失败测试');
    const start = Date.now();
    await page.click('[data-tp-send]');
    await page.waitForFunction(() => {
      const panel = document.querySelector('[data-tp-panel]');
      return panel && ['ready', 'error'].includes(panel.getAttribute('data-tp-panel-status'));
    }, { timeout: 120000 });
    report.timings.firstDraftMs = Date.now() - start;

    const eventsPath = path.join(TEST_HOME, 'teleprompter', 'events.jsonl');
    const events = readJsonl(eventsPath);
    const generated = events.filter((e) => e.type === 'draft_generated').at(-1);
    assert.ok(generated, 'draft_generated event missing');
    const panel = await page.evaluate(() => {
      const root = document.querySelector('[data-tp-panel]');
      return {
        status: root?.getAttribute('data-tp-panel-status'),
        text: root?.innerText ?? '',
        draft: document.querySelector('[data-tp-draft]')?.value ?? '',
      };
    });
    assert.equal(panel.status, 'ready', `draft panel failed: ${panel.text.slice(0, 500)}`);
    report.draft = {
      generationMode: generated.generationMode,
      latencyMs: generated.latencyMs,
      totalMs: generated.totalMs,
      indexBuildMs: generated.indexBuildMs,
      tokens: generated.tokens,
      selectedCapabilityIds: generated.selectedCapabilityIds,
      candidateCount: generated.candidateCount,
      unknownCapabilityReferences: generated.unknownCapabilityReferences,
      schemaValid: generated.schemaValid,
    };
    assert.ok(['llm', 'llm-repaired'].includes(generated.generationMode), `expected real LLM draft, got ${generated.generationMode}`);
    assert.equal(generated.schemaValid, true);
    assert.equal(generated.unknownCapabilityReferences, 0);
    assert.ok(generated.tokens !== null && generated.tokens !== undefined, 'expected token usage from real model');
    assert.ok(Array.isArray(generated.selectedCapabilityIds) && generated.selectedCapabilityIds.length > 0);
    for (const heading of ['## 目标', '## 约束', '## 推荐步骤', '## 所选能力与理由', '## 验收标准', '## 能力缺口与说明']) {
      assert.ok(panel.draft.includes(heading), `draft missing heading ${heading}`);
    }
    const index = JSON.parse(fs.readFileSync(path.join(TEST_HOME, 'teleprompter', 'index.json'), 'utf8'));
    const ids = new Set(index.capabilities.map((c) => c.id));
    assert.ok(generated.selectedCapabilityIds.every((id) => ids.has(id)), 'selected capability not in verified index');
    if (ids.has('skill:repo:tdd')) {
      assert.ok(generated.selectedCapabilityIds.includes('skill:repo:tdd'), 'TDD skill available but not selected by real model');
      report.checks.tddSelected = true;
    }
    assert.equal(generated.unknownCapabilityReferences, 0);
    const sessionLog = findSessionLog(generated.sessionId);
    const sessionEvents = sessionLog ? readJsonl(sessionLog) : [];
    assert.equal(sessionEvents.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'user').length, 0, 'user message written before adopt');
    assert.equal(events.filter((e) => e.type === 'session_event').length, 0, 'side-effect probe fired before adopt');

    report.checks.realLlmGeneration = true;
    report.checks.zeroSideEffectsBeforeConfirm = true;
    report.checks.structuredJsonValid = true;
    report.checks.noUnknownCapabilityReferences = true;
    report.index = {
      verified: index.stats.verified,
      invalid: index.stats.invalid,
      byType: index.stats.byType,
    };
    report.browserConsoleErrors = consoleErrors;
    report.completedAt = new Date().toISOString();
    report.ok = true;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'e2e-llm-draft.png') });
  } catch (error) {
    failure = error;
    report.error = maskSecrets(error?.stack || error?.message || String(error));
    if (browser) {
      try {
        const pages = await browser.pages();
        if (pages.length) await pages.at(-1).screenshot({ path: path.join(EVIDENCE_DIR, 'e2e-llm-failure.png') });
      } catch { /* ignore */ }
    }
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    if (chromeProfileDir) {
      try { fs.rmSync(chromeProfileDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (server) {
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(server.child.pid), '/T', '/F'], { windowsHide: true });
        else server.child.kill('SIGTERM');
      } catch { /* ignore */ }
      await new Promise((resolve) => setTimeout(resolve, 500));
      report.serverLog = {
        stdout: maskSecrets(server.state.stdout).slice(-3000),
        stderr: maskSecrets(server.state.stderr).slice(-3000),
        exitCode: server.state.exitCode,
      };
    }
    try {
      const eventsPath = path.join(TEST_HOME, 'teleprompter', 'events.jsonl');
      if (fs.existsSync(eventsPath)) fs.copyFileSync(eventsPath, path.join(EVIDENCE_DIR, 'e2e-llm-events.jsonl'));
    } catch { /* ignore */ }
    fs.writeFileSync(path.join(EVIDENCE_DIR, 'e2e-llm-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (failure) {
    console.error('REAL LLM E2E FAILED:', maskSecrets(failure.message || String(failure)));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({
    ok: report.ok,
    checks: report.checks,
    timings: report.timings,
    draft: report.draft,
    index: report.index,
  }, null, 2));
}

main().catch((error) => {
  console.error('REAL LLM E2E fatal:', maskSecrets(error?.stack || error?.message || String(error)));
  process.exitCode = 1;
});
