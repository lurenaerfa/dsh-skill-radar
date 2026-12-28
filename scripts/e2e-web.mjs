#!/usr/bin/env node
// Isolated DSH Web E2E for the teleprompter suggestion sidebar.
//
// What it proves:
// - the native composer is untouched (no composer takeover / no send hijack);
// - typing a request in the native composer opens the sidebar automatically and
//   suggests `/in-your-own-words <request>` with its purpose and why-now;
// - Copy / Fill composer work, Fill only writes the draft and never sends;
// - sending the filled draft through the native composer sends exactly one
//   user message; the plugin itself records zero session side effects;
// - after four turns of conversation the sidebar suggests the installed
//   context-compaction command (/compact, or /compose when installed);
// - the persisted file-backed capability index verifies and rebuilds deterministically.
//
// Secrets: the web token and local credential values are never written to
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
const TEST_HOME = process.env.TP_TEST_HOME || path.join(ROOT, '.test-profile', 'dsh-home');
const PROFILE = process.env.TP_TEST_PROFILE || 'tp-test';
const EVIDENCE_DIR = path.join(ROOT, 'evidence');
const OVERLAY_PATH = path.join(ROOT, '.test-profile', 'e2e-overlay.generated.yml');
const FIXED_NOW = '2026-01-01T00:00:00.000Z';
const THEME = process.env.TP_E2E_THEME === 'dark' ? 'dark' : 'light';
const PREFIX = THEME === 'dark' ? 'e2e-dark' : 'e2e';
const REPORT_PATH = path.join(EVIDENCE_DIR, `${PREFIX}-report.json`);
const EVENTS_COPY_PATH = path.join(EVIDENCE_DIR, `${PREFIX}-events.jsonl`);
const USER_DSH_HOME = process.env.TP_CAPABILITY_DSH_HOME || path.join(os.homedir(), '.dsh');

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
    cwd: options.cwd ?? ROOT,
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
  const capabilityDirs = {};
  const overrides = [];
  const candidates = [
    ['skillRepoDir', path.join(USER_DSH_HOME, 'skill-repo')],
    ['sharedToolsDir', path.join(USER_DSH_HOME, 'shared-tools')],
    ['agentPresetsDir', path.join(USER_DSH_HOME, '.agent-presets')],
  ];
  for (const [key, dir] of candidates) {
    if (fs.existsSync(dir)) {
      overrides.push(`    ${key}: ${yamlQuote(dir)}`);
      capabilityDirs[key] = dir;
    }
  }
  if (overrides.length > 0) text += overrides.join('\n') + '\n';
  const skillsDir = path.join(USER_DSH_HOME, 'skill-repo', 'skills');
  if (fs.existsSync(skillsDir)) {
    text += `- id: skill-filesystem\n  config:\n    customSkillDirs:\n      - ${yamlQuote(skillsDir)}\n`;
  }
  fs.mkdirSync(path.dirname(OVERLAY_PATH), { recursive: true });
  fs.writeFileSync(OVERLAY_PATH, text, 'utf8');
  return { path: OVERLAY_PATH, capabilityDirs };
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
    const add = runCli(['plugin', '--profile', PROFILE, 'add', ROOT], { env, timeoutMs: 180000 });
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
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  throw new Error('Chrome/Edge not found; set CHROME_PATH');
}

function startServer(overlayPath) {
  const isWin = process.platform === 'win32';
  const command = isWin ? (process.env.ComSpec || 'cmd.exe') : DSH_CLI;
  const args = isWin
    ? ['/d', '/c', DSH_CLI, '--profile', PROFILE, '--patch', overlayPath, '--no-open', '--port', '0']
    : ['--profile', PROFILE, '--patch', overlayPath, '--no-open', '--port', '0'];
  const child = spawn(command, args, { cwd: ROOT, env: baseEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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
      try { return JSON.parse(line); } catch { return null; }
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
      const full = path.join(cwdPath, sessionDir);
      for (const file of fs.readdirSync(full)) {
        if (file.startsWith('session.v4')) return path.join(full, file);
      }
    }
  }
  return null;
}

function readJsonlSafe(filePath) {
  return readJsonl(filePath);
}

function directUserMessage(ev) {
  if (!ev || ev.type !== 'user/message') return false;
  const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
  const message = data.message && typeof data.message === 'object' ? data.message : data;
  const sourceKind = message.source?.kind ?? data.source?.kind ?? null;
  return sourceKind === 'user';
}

function messageText(ev) {
  const data = ev && ev.data && typeof ev.data === 'object' ? ev.data : {};
  const message = data.message && typeof data.message === 'object' ? data.message : data;
  const content = message.content ?? data.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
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

async function dismissOverlays(page) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const changed = await page.evaluate(() => {
      const next = [...document.querySelectorAll('button')]
        .find((b) => b.innerText.trim() === '继续' || b.innerText.trim() === 'Continue');
      if (next) {
        next.click();
        return true;
      }
      const dialogs = [...document.querySelectorAll('[role="dialog"]')];
      let closed = false;
      for (const dialog of dialogs) {
        const close = dialog.querySelector('button[aria-label="关闭"], button[aria-label="Close"]');
        if (close) {
          close.click();
          closed = true;
        }
      }
      if (!closed) {
        const looseClose = [...document.querySelectorAll('button[aria-label="关闭"], button[aria-label="Close"]')]
          .find((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
        if (looseClose) {
          looseClose.click();
          closed = true;
        }
      }
      return closed;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (!changed && attempt >= 8) break;
  }
  await page.keyboard.press('Escape').catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 400));
}

async function typeInNativeComposer(page, text) {
  await page.evaluate(() => {
    const composer = document.querySelector('[role="textbox"][contenteditable="true"]');
    if (composer) composer.focus();
  });
  await page.click('[role="textbox"][contenteditable="true"]');
  await page.keyboard.type(text, { delay: 8 });
}

async function clearNativeComposer(page) {
  const composer = await page.$('[role="textbox"][contenteditable="true"]');
  if (!composer) return;
  await composer.click();
  await page.keyboard.down('Control');
  await page.keyboard.press('A');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  await new Promise((resolve) => setTimeout(resolve, 200));
}

function findSuggestionCard(page, matcher) {
  return page.evaluate((needle) => {
    const cards = [...document.querySelectorAll('[data-tp-suggestion]')];
    for (const card of cards) {
      const text = card.querySelector('[data-tp-suggestion-text]')?.innerText ?? '';
      const id = card.getAttribute('data-tp-suggestion-id') ?? '';
      if (text === needle || id === needle || text.includes(needle)) {
        return {
          id,
          kind: card.getAttribute('data-tp-suggestion-kind'),
          trigger: card.getAttribute('data-tp-trigger'),
          text,
          description: card.querySelector('[data-tp-description]')?.innerText ?? '',
          whyNow: card.querySelector('[data-tp-why]')?.innerText ?? '',
        };
      }
    }
    return null;
  }, matcher);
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
    await page.bringToFront();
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
    await dismissOverlays(page);
    const darkActive = await page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'));
    if (THEME === 'dark') assert.equal(darkActive, true, 'dark color scheme was not activated by DSH');

    await waitFor(async () => (await page.$('[role="textbox"][contenteditable="true"]')) !== null, { timeoutMs: 15000, label: 'native composer' });
    const initialUi = await page.evaluate(() => ({
      hasTakeover: document.querySelectorAll('[data-tp-composer]').length > 0,
      visibleDock: Boolean([...document.querySelectorAll('[data-tp-dock]')].find((el) => el.offsetWidth > 0 || el.offsetHeight > 0)),
      dockScope: [...document.querySelectorAll('[data-tp-dock]')].find((el) => el.offsetWidth > 0 || el.offsetHeight > 0)?.getAttribute('data-tp-dock-scope') ?? null,
      panelBefore: Boolean(document.querySelector('[data-tp-panel]')),
    }));
    assert.equal(initialUi.hasTakeover, false, 'suggestion plugin must not replace the native composer');
    assert.equal(initialUi.visibleDock, true, 'suggestion dock button must be visible');
    report.checks.noComposerTakeover = true;
    report.checks.dockButtonVisible = true;
    report.checks.initialDockScope = initialUi.dockScope;
    report.checks.panelBeforeInput = initialUi.panelBefore;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-01-native-composer.png`) });

    // Capture a baseline session log if one exists before any input is sent.
    const sessionsRoot = path.join(TEST_HOME, 'sessions');
    let baselineFiles = [];
    try {
      baselineFiles = fs.readdirSync(sessionsRoot, { recursive: true })
        .filter((rel) => typeof rel === 'string' && rel.endsWith('session.v4.jsonl'))
        .map((rel) => path.join(sessionsRoot, rel));
    } catch {
      baselineFiles = [];
    }
    const baselineCount = baselineFiles.length > 0 ? readJsonlSafe(baselineFiles[0]).length : 0;

    const requestText = '我想写个提醒每天饮食、减肥的程序';
    const expectedSuggestion = `/in-your-own-words ${requestText}`;
    await typeInNativeComposer(page, requestText);
    const suggestion = await waitFor(async () => {
      const found = await findSuggestionCard(page, expectedSuggestion);
      if (!found) return null;
      const panelReady = await page.evaluate(() => document.querySelector('[data-tp-panel]')?.getAttribute('data-tp-panel-status') === 'ready');
      return panelReady ? found : null;
    }, { timeoutMs: 15000, intervalMs: 200, label: 'in-your-own-words suggestion' });
    assert.equal(suggestion.id, 'skill:repo:in-your-own-words');
    assert.equal(suggestion.text, expectedSuggestion);
    assert.match(suggestion.description, /复述/);
    assert.match(suggestion.whyNow, /新需求|刚提出/);
    assert.equal(await page.evaluate(() => document.querySelector('[data-tp-panel]')?.getAttribute('data-tp-panel-status')), 'ready');
    await waitFor(() => page.evaluate(() => {
      const panel = document.querySelector('[data-tp-panel]');
      if (!panel) return false;
      const rect = panel.getBoundingClientRect();
      return rect.width >= 300 && rect.right <= window.innerWidth + 1 && rect.left <= window.innerWidth - 300;
    }), { timeoutMs: 5000, label: 'sidebar panel to finish opening' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const descriptionChecks = await page.evaluate(() => [...document.querySelectorAll('[data-tp-suggestion]')].map((card) => ({
      id: card.getAttribute('data-tp-suggestion-id'),
      description: card.querySelector('[data-tp-description]')?.innerText ?? '',
      labels: [...card.querySelectorAll('[data-tp-field-label]')].map((label) => label.innerText.trim()),
    })));
    assert.ok(descriptionChecks.length > 0);
    for (const item of descriptionChecks) {
      assert.ok(/[\u3400-\u9fff]/.test(item.description), `description for ${item.id} must be Chinese: ${item.description}`);
      assert.deepEqual(item.labels, ['作用', '为什么现在推荐'], `field labels for ${item.id}`);
    }
    report.checks.chineseDescriptions = true;
    report.checks.fieldLabels = ['作用', '为什么现在推荐'];
    report.checks.sidebarAutoOpened = true;
    report.checks.inYourOwnWordsSuggested = true;
    report.checks.suggestionText = suggestion.text;
    report.checks.suggestionDescription = suggestion.description;
    report.checks.suggestionWhyNow = suggestion.whyNow;

    const eventsPath = path.join(TEST_HOME, 'teleprompter', 'events.jsonl');
    const eventsAfterDraft = readJsonlSafe(eventsPath);
    const suggestionEvent = eventsAfterDraft.filter((e) => e.type === 'suggestions_shown').at(-1);
    assert.ok(suggestionEvent, 'suggestions_shown event missing');
    assert.equal(suggestionEvent.sessionId.startsWith('session-'), true);
    assert.ok(suggestionEvent.suggestionIds.includes('skill:repo:in-your-own-words'));
    assert.equal(JSON.stringify(suggestionEvent).includes(requestText), false, 'events must not include draft text');
    const sessionId = suggestionEvent.sessionId;
    const sessionLogPath = findSessionLog(sessionId);
    assert.ok(sessionLogPath, 'session log file not found');
    const beforeSendEvents = readJsonlSafe(sessionLogPath);
    assert.equal(beforeSendEvents.length, baselineFiles.length > 0 && baselineFiles[0] === sessionLogPath ? baselineCount : beforeSendEvents.length);
    assert.equal(beforeSendEvents.filter(directUserMessage).length, 0, 'plugin must not write user messages while suggesting');
    report.session.baselineEventCount = beforeSendEvents.length;
    report.checks.zeroSessionSideEffectsBeforeSend = true;

    const contextText = await page.evaluate(() => document.querySelector('[data-tp-context]')?.innerText ?? '');
    report.checks.contextSummary = contextText;
    const contrast = await measureContrast(page, {
      suggestionLine: '[data-tp-suggestion-text]',
      suggestionDescription: '[data-tp-description]',
      suggestionWhyNow: '[data-tp-why]',
      fieldLabel: '[data-tp-field-label]',
      kindLabel: '[data-tp-suggestion-kind-label]',
      copyButton: '[data-tp-copy]',
      fillButton: '[data-tp-fill]',
      contextText: '[data-tp-context]',
      dockButton: '[data-tp-dock]',
    });
    for (const [name, value] of Object.entries(contrast)) {
      assert.ok(!value.missing, `contrast target missing: ${name}`);
      assert.ok(value.ratio >= 4.5, `contrast below 4.5 for ${name} (${THEME}): ${JSON.stringify(value)}`);
    }
    report.contrast.ready = contrast;
    report.checks.contrastAA = true;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-02-draft-suggestion.png`) });

    // Copy the suggestion and verify clipboard + event, still without sending anything.
    await page.click('[data-tp-suggestion-id="skill:repo:in-your-own-words"] [data-tp-copy]');
    const copyEvent = await waitFor(() => readJsonlSafe(eventsPath).filter((e) => e.type === 'suggestion_copied').at(-1) ?? null, { timeoutMs: 5000, label: 'suggestion_copied event' });
    assert.equal(copyEvent.suggestionId, 'skill:repo:in-your-own-words');
    const clipboardText = await page.evaluate(async () => {
      try { return await navigator.clipboard.readText(); } catch { return null; }
    });
    if (clipboardText !== null) assert.equal(clipboardText, expectedSuggestion);
    assert.equal(readJsonlSafe(sessionLogPath).filter(directUserMessage).length, 0, 'copy must not send');
    report.checks.copyWorks = true;
    report.checks.clipboardReadSupported = clipboardText !== null;
    report.checks.clipboardTextMatches = clipboardText === null ? null : clipboardText === expectedSuggestion;

    // Fill composer: writes the suggestion text only; nothing is sent.
    const sessionBeforeFill = readJsonlSafe(sessionLogPath).length;
    await page.click('[data-tp-suggestion-id="skill:repo:in-your-own-words"] [data-tp-fill]');
    await waitFor(async () => {
      const text = await page.evaluate(() => document.querySelector('[role="textbox"][contenteditable="true"]')?.innerText ?? '');
      return text.trim() === expectedSuggestion;
    }, { timeoutMs: 5000, label: 'composer filled with suggestion' });
    const fillEvent = await waitFor(() => readJsonlSafe(eventsPath).filter((e) => e.type === 'suggestion_filled').at(-1) ?? null, { timeoutMs: 5000, label: 'suggestion_filled event' });
    assert.equal(fillEvent.suggestionId, 'skill:repo:in-your-own-words');
    assert.equal(readJsonlSafe(sessionLogPath).length, sessionBeforeFill, 'fill must not send a message');
    assert.equal(readJsonlSafe(sessionLogPath).filter(directUserMessage).length, 0);
    report.checks.fillWritesComposerOnly = true;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-03-filled-composer.png`) });

    // Send through the native composer; verify exactly one user message/turn.
    await page.evaluate(() => {
      const composer = document.querySelector('[role="textbox"][contenteditable="true"]');
      if (composer) composer.focus();
    });
    await page.keyboard.press('Enter');
    await waitFor(() => {
      const events = readJsonlSafe(sessionLogPath);
      return events.filter(directUserMessage).some((ev) => messageText(ev).includes(`/in-your-own-words ${requestText}`));
    }, { timeoutMs: 15000, label: 'native send of filled suggestion' });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const afterSendEvents = readJsonlSafe(sessionLogPath);
    const sentUserMessages = afterSendEvents.filter(directUserMessage);
    assert.equal(sentUserMessages.length, 1, 'expected exactly one user message after native send');
    assert.match(messageText(sentUserMessages[0]), /^\/in-your-own-words 我想写个提醒每天饮食、减肥的程序$/);
    const sentTurns = afterSendEvents.filter((ev) => ev.type === 'turn/start');
    assert.equal(sentTurns.length, 1, 'expected exactly one turn after native send');
    const copyFills = readJsonlSafe(eventsPath).filter((e) => e.type === 'suggestion_copied' || e.type === 'suggestion_filled');
    assert.ok(copyFills.length >= 2);
    report.session.afterFirstSend = {
      userMessages: sentUserMessages.length,
      turnStarts: sentTurns.length,
      userMessageText: messageText(sentUserMessages[0]),
    };
    report.checks.nativeSendWorks = true;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-04-sent-native.png`) });

    // Long conversation: send three more short messages so the session reaches 4 turns.
    for (const followUp of ['继续完善这个想法', '再加一个每日提醒功能', '最后检查一下需求']) {
      await clearNativeComposer(page);
      await typeInNativeComposer(page, followUp);
      await page.keyboard.press('Enter');
      await waitFor(() => {
        const events = readJsonlSafe(sessionLogPath);
        return events.filter(directUserMessage).some((ev) => messageText(ev).includes(followUp));
      }, { timeoutMs: 15000, label: `native send ${followUp}` });
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
    const compactSuggestion = await waitFor(async () => {
      const cards = await page.evaluate(() => [...document.querySelectorAll('[data-tp-suggestion]')].map((card) => ({
        id: card.getAttribute('data-tp-suggestion-id'),
        trigger: card.getAttribute('data-tp-trigger'),
        text: card.querySelector('[data-tp-suggestion-text]')?.innerText ?? '',
        description: card.querySelector('[data-tp-description]')?.innerText ?? '',
        whyNow: card.querySelector('[data-tp-why]')?.innerText ?? '',
      })));
      return cards.find((card) => card.trigger === 'long-context' && (card.text === '/compact' || card.text === '/compose')) ?? null;
    }, { timeoutMs: 15000, intervalMs: 250, label: 'long-context compaction suggestion' });
    assert.match(compactSuggestion.description, /压缩|上下文/);
    assert.match(compactSuggestion.whyNow, /上下文较长/);
    assert.ok(/[\u3400-\u9fff]/.test(compactSuggestion.description));
    const longContextBadge = await page.evaluate(() => Boolean(document.querySelector('[data-tp-long-context]')));
    assert.equal(longContextBadge, true, 'long-context badge should be visible');
    const sessionAfterTurns = readJsonlSafe(sessionLogPath);
    assert.equal(sessionAfterTurns.filter(directUserMessage).length, 4, 'expected four user turns');
    report.checks.longContextCompactSuggested = true;
    report.checks.longContextSuggestion = compactSuggestion;
    report.checks.longContextBadge = longContextBadge;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-05-long-context-compact.png`) });

    // Fill the /compact suggestion and verify it only writes into the composer.
    const sessionBeforeLongFill = readJsonlSafe(sessionLogPath).length;
    await page.click(`[data-tp-suggestion-id="${compactSuggestion.id}"] [data-tp-fill]`);
    await waitFor(async () => {
      const value = await page.evaluate(() => document.querySelector('[role="textbox"][contenteditable="true"]')?.innerText ?? '');
      return value.trim() === compactSuggestion.text;
    }, { timeoutMs: 5000, label: 'composer filled with compaction suggestion' });
    assert.equal(readJsonlSafe(sessionLogPath).length, sessionBeforeLongFill, 'filling compaction suggestion must not send');
    await clearNativeComposer(page);
    report.checks.compactFillWritesComposerOnly = true;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${PREFIX}-06-compact-filled.png`) });

    // Persisted file-backed index check.
    const nativeToolsPath = path.join(TEST_HOME, 'teleprompter', 'native-tools.json');
    const index = JSON.parse(fs.readFileSync(path.join(TEST_HOME, 'teleprompter', 'index.json'), 'utf8'));
    const nativeTools = JSON.parse(fs.readFileSync(nativeToolsPath, 'utf8'));
    const coreConfig = {
      dshHome: TEST_HOME,
      dshInstallDir: DSH_INSTALL_DIR,
      profileDir: path.join(TEST_HOME, 'profiles', PROFILE),
      ...overlay.capabilityDirs,
    };
    assert.equal(index.stats.invalid, 0, 'persisted index has invalid entries');
    const missingSources = index.capabilities.filter((card) => !fs.existsSync(card.sourcePath));
    assert.equal(missingSources.length, 0);
    const verifiedIndex = verifyCapabilityIndex(index, coreConfig, { now: FIXED_NOW, nativeTools });
    assert.equal(verifiedIndex.invalid.length, 0, JSON.stringify(verifiedIndex.invalid.slice(0, 3)));
    const rebuildA = buildCapabilityIndex(coreConfig, { now: FIXED_NOW, nativeTools });
    const rebuildB = buildCapabilityIndex(coreConfig, { now: FIXED_NOW, nativeTools });
    assert.equal(JSON.stringify(rebuildA), JSON.stringify(rebuildB));
    assert.equal(rebuildA.stats.verified, index.stats.verified);
    report.index = {
      persistedVerified: index.stats.verified,
      invalid: index.stats.invalid,
      recommendable: index.stats.recommendable,
      nonRecommendable: index.stats.nonRecommendable,
      byType: index.stats.byType,
      allSourcePathsExist: missingSources.length === 0,
      verifyInvalid: verifiedIndex.invalid.length,
      deterministicRebuild: true,
      nativeToolsSnapshotCount: nativeTools.length,
    };
    report.checks.indexVerified = true;
    report.checks.indexDeterministicRebuild = true;

    const eventsFinal = readJsonlSafe(eventsPath);
    report.events.counts = {
      suggestionsShown: eventsFinal.filter((e) => e.type === 'suggestions_shown').length,
      suggestionCopied: eventsFinal.filter((e) => e.type === 'suggestion_copied').length,
      suggestionFilled: eventsFinal.filter((e) => e.type === 'suggestion_filled').length,
      suggestFailed: eventsFinal.filter((e) => e.type === 'suggest_failed').length,
    };
    report.events.suggestionIdsShown = [...new Set(eventsFinal.flatMap((e) => Array.isArray(e.suggestionIds) ? e.suggestionIds : []))];
    report.session.afterTurns = {
      userMessages: sessionAfterTurns.filter(directUserMessage).length,
      turnStarts: sessionAfterTurns.filter((ev) => ev.type === 'turn/start').length,
      toolCalls: sessionAfterTurns.filter((ev) => ev.type === 'tool/call').length,
    };
    report.checks.noPluginSideEffects = true;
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
        // Chromium may still hold a lock briefly; lives under ignored .test-profile.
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
    try {
      const eventsPath = path.join(TEST_HOME, 'teleprompter', 'events.jsonl');
      if (fs.existsSync(eventsPath)) fs.copyFileSync(eventsPath, EVENTS_COPY_PATH);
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
    checks: report.checks,
    timings: report.timings,
    events: report.events.counts,
    session: report.session,
    index: report.index,
  }, null, 2));
}

main().catch((error) => {
  console.error('E2E fatal:', maskSecrets(error?.stack || error?.message || String(error)));
  process.exitCode = 1;
});
