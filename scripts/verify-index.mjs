#!/usr/bin/env node
// Re-verify a previously built capability index against current local files
// and runtime-provided native tool definitions. Prints { ok, stats, invalid }.

import fs from 'node:fs';
import path from 'node:path';
import { verifyCapabilityIndex } from '../bundle/lib/core/capability-index.mjs';
import { resolveHostConfig } from '../bundle/lib/host/runtime.mjs';

const VERSION = '0.1.0';

const USAGE = `Usage: node scripts/verify-index.mjs [options]

Re-verifies a built capability index and prints JSON: { ok, stats, invalid }.
Exits 0 when the verified index has no invalid entries, 1 otherwise.

Options:
  --index <file>         Index JSON file to verify (default: <dataDir>/index.json)
  --config <json>        Path to a JSON config object (same fields as the host config)
  --native-tools <json>  Path to a JSON array of native tool definitions
                         (required to verify native-tool entries unless the config
                         provides nativeToolsSnapshot)
  --help, -h             Show this help
  --version              Show version
`;

function writeResult(result, exitCode) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = exitCode;
}

function fail(message) {
  process.stderr.write(`verify-index: ${message}\n`);
}

function sanitize(value, max = 300) {
  let text = typeof value === 'string' ? value : String(value ?? '');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > max) text = max > 1 ? `${text.slice(0, max - 1)}…` : text.slice(0, max);
  return text || 'unknown error';
}

function parseArgs(argv) {
  const opts = { config: null, nativeTools: null, index: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--version') return { version: true };
    if (arg === '--config' || arg === '--native-tools' || arg === '--index') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`missing value for ${arg}`);
      }
      i += 1;
      if (arg === '--config') opts.config = value;
      else if (arg === '--native-tools') opts.nativeTools = value;
      else opts.index = value;
      continue;
    }
    if (arg.startsWith('--config=')) {
      opts.config = arg.slice('--config='.length);
    } else if (arg.startsWith('--native-tools=')) {
      opts.nativeTools = arg.slice('--native-tools='.length);
    } else if (arg.startsWith('--index=')) {
      opts.index = arg.slice('--index='.length);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

function readJsonFile(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`cannot read ${label} file ${filePath}: ${error.code ?? error.message}`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`invalid JSON in ${label} file ${filePath}: ${error.message}`);
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error.message);
    writeResult({ ok: false, stats: null, invalid: [], error: sanitize(error.message) }, 1);
    return;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  let config = {};
  if (opts.config) {
    try {
      const parsed = readJsonFile(opts.config, 'config');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('config root must be a JSON object');
      }
      config = parsed;
    } catch (error) {
      fail(error.message);
      writeResult({ ok: false, stats: null, invalid: [], error: sanitize(error.message) }, 1);
      return;
    }
  }

  let nativeTools;
  if (opts.nativeTools) {
    try {
      const parsed = readJsonFile(opts.nativeTools, 'native-tools');
      if (!Array.isArray(parsed)) {
        throw new Error('native-tools root must be a JSON array');
      }
      nativeTools = parsed;
    } catch (error) {
      fail(error.message);
      writeResult({ ok: false, stats: null, invalid: [], error: sanitize(error.message) }, 1);
      return;
    }
  }

  let indexPath;
  if (opts.index) {
    indexPath = path.resolve(opts.index);
  } else {
    try {
      const resolved = resolveHostConfig(config);
      indexPath = path.join(resolved.dataDir, 'index.json');
    } catch (error) {
      fail(`cannot resolve config: ${error.message}`);
      writeResult({ ok: false, stats: null, invalid: [], error: sanitize(error.message) }, 1);
      return;
    }
  }

  let index;
  try {
    const parsed = readJsonFile(indexPath, 'index');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('index root must be a JSON object');
    }
    index = parsed;
  } catch (error) {
    fail(error.message);
    writeResult({ ok: false, stats: null, invalid: [], error: sanitize(error.message) }, 1);
    return;
  }

  const options = { now: new Date().toISOString() };
  if (nativeTools !== undefined) options.nativeTools = nativeTools;

  let verification;
  try {
    verification = verifyCapabilityIndex(index, config, options);
  } catch (error) {
    const message = sanitize(error && error.message !== undefined ? error.message : error);
    fail(`verification failed: ${message}`);
    writeResult({ ok: false, stats: null, invalid: [], error: message }, 1);
    return;
  }

  const invalid = Array.isArray(verification?.invalid) ? verification.invalid : [];
  const stats = verification?.stats ?? null;
  const ok = invalid.length === 0;
  if (!ok) {
    fail(`${invalid.length} invalid capability entr${invalid.length === 1 ? 'y' : 'ies'} found`);
    if (nativeTools === undefined) {
      const needsNative = invalid.some((entry) => (
        entry?.type === 'native-tool'
        || entry?.reason === 'unverified-native-tool'
        || (typeof entry?.id === 'string' && entry.id.startsWith('tool:native:'))
      ));
      if (needsNative) {
        fail('native-tool entries require --native-tools <json> (or nativeToolsSnapshot in config)');
      }
    }
  }
  writeResult({ ok, stats, invalid }, ok ? 0 : 1);
}

await main();
