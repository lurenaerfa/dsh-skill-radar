#!/usr/bin/env node
// Build the local verified capability index and print it as JSON.
// Read-only with respect to capability sources; only writes --out (or an
// explicitly configured dataDir/index.json) when requested.

import fs from 'node:fs';
import path from 'node:path';
import { buildCapabilityIndex } from '../bundle/lib/core/capability-index.mjs';

const VERSION = '0.1.0';

const USAGE = `Usage: node scripts/build-index.mjs [options]

Builds the unified local capability index from configured local sources and
writes the index JSON to stdout (and optionally to a file).

Options:
  --config <json>        Path to a JSON config object (same fields as the host config)
  --native-tools <json>  Path to a JSON array of native tool definitions
                         { name, description, parameters, sourcePath? }
  --out <path>           Write the index JSON to <path> ("-" forces stdout only)
  --help, -h             Show this help
  --version              Show version

Without --out, the script writes <dataDir>/index.json only when the config
explicitly sets dataDir; otherwise it prints the index JSON to stdout.
`;

function fail(message) {
  process.stderr.write(`build-index: ${message}\n`);
  process.exitCode = 1;
}

function parseArgs(argv) {
  const opts = { config: null, nativeTools: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--version') return { version: true };
    if (arg === '--config' || arg === '--native-tools' || arg === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`missing value for ${arg}`);
      }
      i += 1;
      if (arg === '--config') opts.config = value;
      else if (arg === '--native-tools') opts.nativeTools = value;
      else opts.out = value;
      continue;
    }
    if (arg.startsWith('--config=')) {
      opts.config = arg.slice('--config='.length);
    } else if (arg.startsWith('--native-tools=')) {
      opts.nativeTools = arg.slice('--native-tools='.length);
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice('--out='.length);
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

function writeJsonAtomic(targetPath, value) {
  const absolute = path.resolve(targetPath);
  const dir = path.dirname(absolute);
  const tmpPath = `${absolute}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, absolute);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup only.
    }
    throw error;
  }
  return absolute;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error.message);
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
      return;
    }
  }

  let outPath = null;
  if (opts.out !== null) {
    if (opts.out !== '-') outPath = path.resolve(opts.out);
  } else if (Object.hasOwn(config, 'dataDir') && typeof config.dataDir === 'string' && config.dataDir.trim()) {
    outPath = path.resolve(config.dataDir, 'index.json');
  }

  const options = { now: new Date().toISOString() };
  if (nativeTools !== undefined) options.nativeTools = nativeTools;

  let index;
  try {
    index = buildCapabilityIndex(config, options);
  } catch (error) {
    fail(`index build failed: ${error.message}`);
    return;
  }

  if (outPath) {
    try {
      writeJsonAtomic(outPath, index);
    } catch (error) {
      fail(`cannot write index to ${outPath}: ${error.code ?? error.message}`);
      return;
    }
  }

  process.stdout.write(`${JSON.stringify(index, null, 2)}\n`);
}

await main();
