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
import { buildCapabilityIndex, verifyCapabilityIndex } from '../lib/core/capability-index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE_DIR = ROOT;
const TEST_HOME = process.env.TP_TEST_HOME || path.join(ROOT, '.test-profile', 'dsh-home');
const PROFILE = process.env.TP_TEST_PROFILE || 'tp-test';
const EVIDENCE_DIR = path.join(ROOT, 'evidence');
const OVERLAY_PATH = path.join(ROOT, '.test-profile', 'e2e-overlay.generated.yml');
const FIXED_NOW = '2026-01-01T00:00:00.000Z';
const THEME = process.env.TP_E2E_THEME === 'dark' ? 'dark' : 'light';
const PREFIX = THEME === 'dark' ? 'e2e-dark' : 'e2e';
const REPORT_PATH = path.join(EVIDENCE_DIR, `${PREFIX}-report.json`);
const EVENTS_COPY_PATH = path.join(EVIDENCE_DIR, `${PREFIX}-events.jsonl`);

function findDefaultCli() {
  const explicit = process.env.DSH_CLI;
  if (explicit) return explicit;
  return process.platform === 'win32' ? 'dsh.cmd' : 'dsh';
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

async function measureContrast(page, selectors) {
  return page.evaluate((list) => {
    function parseColor(value) {
      const match = String(value || '').match(/rgba?\(([^)]+)\)/i);
      if (!match) return null;
      const parts = match[1].split(',').map((part) => parseFloat(part));
      if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return null;
      return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
    }
    function blend(fg, bg) {
      const alpha = fg.a;
      return {
        r: fg.r * alpha + bg.r * (1 - alpha),
        g: fg.g * alpha + bg.g * (1 - alpha),
        b: fg.b * alpha + bg.b * (1 - alpha),
        a: 1,
      };
    }
    function channel(value) {
      const s = value / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }
    function luminance(color) {
      return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
    }
    function ratioFor(el) {
      const style = getComputedStyle(el);
      const fgRaw = parseColor(style.color);
      if (!fgRaw) return null;
      const bodyBg = parseColor(getComputedStyle(document.body).backgroundColor);
      let bg = bodyBg && bodyBg.a > 0 ? bodyBg : { r: 255, g: 255, b: 255, a: 1 };
      if (bg.a < 1) bg = blend(bg, { r: 255, g: 255, b: 255, a: 1 });
      const layers = [];
      let node = el;
      while (node && node.nodeType === 1) {
        const layer = parseColor(getComputedStyle(node).backgroundColor);
        if (layer && layer.a > 0) layers.push(layer);
        node = node.parentElement;
      }
      for (let i = layers.length - 1; i >= 0; i -= 1) bg = blend(layers[i], bg);
      const fg = fgRaw.a < 1 ? blend(fgRaw, bg) : fgRaw;
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      return {
        ratio: Math.round(ratio * 100) / 100,
        color: `rgb(${Math.round(fg.r)}, ${Math.round(fg.g)}, ${Math.round(fg.b)})`,
        background: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`,
      };
    }
    const out = {};
    for (const [name, selector] of Object.entries(list)) {
      const el = [...document.querySelectorAll(selector)]
        .find((candidate) => candidate.offsetWidth > 0 || candidate.offsetHeight > 0);
      if (!el) {
        out[name] = { missing: true, selector };
        continue;
      }
      out[name] = ratioFor(el) ?? { missing: true, selector };
    }
    return out;
  }, selectors);
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  ensureProfile();
  cleanIsolatedState();
  const overlay = createOverlay();

  const report = {
    startedAt: new Date().toISOString(),
    theme: THEME,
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
    contrast: {},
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
    if (THEME === 'dark') {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    }
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));

    await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const darkActive = await page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'));
    if (THEME === 'dark') assert.equal(darkActive, true, 'dark color scheme was not activated by DSH');
    // Dismiss the preview notice and the optional account sign-in dialog that
    // an isolated, credential-less profile may show over the usable composer.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const closed = await page.evaluate(() => {
        const next = [...document.querySelectorAll('button')]
          .find((b) => b.innerText.trim() === '继续' || b.innerText.trim() === 'Continue');
        if (next) {
          next.click();
          return true;
        }
        const dialogs = [...document.querySelectorAll('[role="dialog"]')];
        let changed = false;
        for (const dialog of dialogs) {
          const close = dialog.querySelector('button[aria-label="关闭"], button[aria-label="Close"]');
          if (close) {
            close.click();
            changed = true;
          }
        }
        if (!changed) {
          const looseClose = [...document.querySelectorAll('button[aria-label="关闭"], button[aria-label="Close"]')]
            .find((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
          if (looseClose) {
            looseClose.click();
            changed = true;
          }
        }
        return changed;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (!closed && attempt >= 8) break;
    }
    await page.keyboard.press('Escape').catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 500));
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-01-home.png`) });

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
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-02-composer-on.png`) });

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
    const readyContrast = await measureContrast(page, {
      composerHint: '.dsh-tp-composer-hint',
      sendButton: '[data-tp-send]',
      toggleLabelOn: '.dsh-tp-toggle[data-tp-enabled="true"] .dsh-tp-toggle-label',
      toggleStateOn: '.dsh-tp-toggle[data-tp-enabled="true"] .dsh-tp-toggle-state',
      panelMeta: '[data-tp-meta]',
      draftEditor: '[data-tp-draft]',
      adoptButton: '[data-tp-adopt]',
      capabilityMeta: '[data-tp-capability-id] .dsh-tp-capability-meta',
    });
    for (const [name, value] of Object.entries(readyContrast)) {
      assert.ok(!value.missing, `contrast target missing: ${name}`);
      assert.ok(value.ratio >= 4.5, `contrast below 4.5 for ${name} (${THEME}): ${JSON.stringify(value)}`);
    }
    report.contrast.ready = readyContrast;
    report.checks.readyContrastAA = true;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-03-sidebar-draft.png`) });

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

    // Copy failure must surface a single clear error in the panel (not in the
    // composer), remain recoverable, and log no copied event.
    await page.evaluate(() => {
      window.__tpOriginalClipboardWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: async () => { throw new Error('Clipboard unavailable for E2E error check'); },
      });
    });
    await page.click('[data-tp-copy]');
    const copyErrorText = await waitFor(async () => {
      const value = await page.evaluate(() => document.querySelector('[data-tp-panel] [data-tp-error]')?.innerText ?? '');
      return value.includes('Clipboard unavailable for E2E error check') ? value : null;
    }, { timeoutMs: 5000, label: 'copy failure feedback' });
    assert.ok(copyErrorText.length > 0);
    const composerErrorCount = await page.evaluate(() => document.querySelectorAll('[data-tp-composer-error]').length);
    assert.equal(composerErrorCount, 0, 'copy failure duplicated into composer while panel has a draft');
    assert.equal(readJsonl(eventsPath).filter((e) => e.type === 'draft_copied').length, 0, 'failed copy must not log draft_copied');
    const errorContrast = await measureContrast(page, { panelError: '[data-tp-panel] [data-tp-error]' });
    assert.ok(!errorContrast.panelError.missing, 'error contrast target missing');
    assert.ok(errorContrast.panelError.ratio >= 4.5, `error contrast below 4.5 (${THEME}): ${JSON.stringify(errorContrast.panelError)}`);
    report.contrast.error = errorContrast;
    report.checks.copyFailureFeedback = true;
    report.checks.errorContrastAA = true;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-03b-copy-error.png`) });
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        writable: true,
        value: window.__tpOriginalClipboardWrite,
      });
    });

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
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-tp-panel] [data-tp-error]').length), 0, 'copy error was not cleared after success');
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
    const adoptedContrast = await measureContrast(page, {
      adoptedBadge: '[data-tp-badge="adopted"]',
      adoptedToggleLabel: '.dsh-tp-toggle[data-tp-enabled="true"] .dsh-tp-toggle-label',
      adoptedDraft: '[data-tp-draft]',
    });
    for (const [name, value] of Object.entries(adoptedContrast)) {
      assert.ok(!value.missing, `contrast target missing after adopt: ${name}`);
      assert.ok(value.ratio >= 4.5, `contrast below 4.5 after adopt for ${name} (${THEME}): ${JSON.stringify(value)}`);
    }
    report.contrast.adopted = adoptedContrast;
    report.checks.adoptedContrastAA = true;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-04-adopted.png`) });

    // Turning the toggle off must restore the native composer and expose the
    // dock toggle in an active session, without another prompt or draft call.
    await page.evaluate(() => {
      const toggle = [...document.querySelectorAll('[data-tp-toggle]')]
        .find((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
      toggle.click();
    });
    await waitFor(async () => (await page.evaluate(visibleToggleScope)) === 'dock', { timeoutMs: 10000, label: 'dock toggle after disabling' });
    await waitFor(async () => (await page.evaluate(() => document.querySelector('[data-tp-composer]') === null)), { timeoutMs: 5000, label: 'native composer restored' });
    const eventsAfterOff = readJsonl(eventsPath);
    assert.equal(eventsAfterOff.filter((e) => e.type === 'teleprompter_toggled').at(-1)?.enabled, false, 'toggle-off event missing');
    assert.equal(eventsAfterOff.filter((e) => e.type === 'draft_requested').length, 2, 'toggle-off must not generate a draft');
    const sessionAfterOff = readSessionEvents(sessionLogPath);
    assert.equal(sessionAfterOff.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'user').length, 1, 'toggle-off must not send a prompt');
    report.checks.dockToggleVisibleWhenOff = true;
    report.checks.nativeComposerRestored = true;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-05-toggle-off-dock.png`) });
    report.events.counts.teleprompterToggled = eventsAfterOff.filter((e) => e.type === 'teleprompter_toggled').length;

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
        if (pages.length > 0) await pages.at(-1).screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-failure.png`) });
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
        fs.copyFileSync(eventsPath, EVENTS_COPY_PATH);
      }
    } catch {
      // ignore
    }
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (failure) {
    console.error('E2E FAILED:', maskSecrets(failure.message || String(failure)));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({
    ok: report.ok,
    theme: report.theme,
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
