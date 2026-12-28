import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCapabilityIndex,
  mergeRuntimeCapabilities,
  resolveReadableInstallDir,
  verifyCapabilityIndex,
} from '../lib/core/capability-index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_SRC = path.join(TEST_DIR, 'fixtures', 'capabilities');
const FIXED_NOW = '2026-02-03T04:05:06.789Z';

function compareStr(a, b) {
  const x = a ?? '';
  const y = b ?? '';
  return x < y ? -1 : x > y ? 1 : 0;
}

function replaceFixtureToken(root) {
  const rootPosix = root.split(path.sep).join('/');
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes('@FIXTURE@')) {
          fs.writeFileSync(full, text.split('@FIXTURE@').join(rootPosix), 'utf8');
        }
      }
    }
  };
  walk(root);
}

function materializeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cap-index-'));
  fs.cpSync(FIXTURE_SRC, root, { recursive: true });
  replaceFixtureToken(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixtureConfig(root) {
  return {
    dshHome: path.join(root, 'home', '.dsh'),
    skillRepoDir: path.join(root, 'home', '.dsh', 'skill-repo'),
    sharedToolsDir: path.join(root, 'home', '.dsh', 'shared-tools'),
    agentsSkillsDir: path.join(root, 'home', '.agents', 'skills'),
    agentPresetsDir: path.join(root, 'home', '.dsh', '.agent-presets'),
    dshInstallDir: path.join(root, 'install', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'),
    profileDir: path.join(root, 'profile'),
  };
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function expectedFileHash(filePath) {
  return `sha256:${sha256Hex(fs.readFileSync(filePath))}`;
}

function expectedDirHash(dirPath) {
  const files = [];
  const walk = (abs, rel) => {
    const entries = fs.readdirSync(abs, { withFileTypes: true })
      .sort((a, b) => compareStr(a.name, b.name));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const name = ent.name;
      const relPosix = rel ? `${rel}/${name}` : name;
      const full = path.join(abs, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (['node_modules', '.git', '__pycache__'].includes(name)) continue;
        walk(full, relPosix);
      } else if (st.isFile()) {
        if (name === '.DS_Store' || name.endsWith('.pyc') || name.endsWith('.log') || name.endsWith('.bak')) continue;
        files.push({ rel: relPosix, full });
      }
    }
  };
  walk(dirPath, '');
  files.sort((a, b) => compareStr(a.rel, b.rel));
  let input = '';
  for (const f of files) {
    const bytes = fs.readFileSync(f.full);
    input += `${f.rel}\0${bytes.length}\0${sha256Hex(bytes)}\n`;
  }
  return `sha256:${sha256Hex(Buffer.from(input, 'utf8'))}`;
}

function assertCardShape(card) {
  const required = [
    'id', 'type', 'name', 'title', 'purpose', 'triggers', 'invocation',
    'permissions', 'sourcePath', 'sourceKind', 'contentHash',
    'lastVerifiedAt', 'verified', 'recommendable', 'metadata', 'radar',
  ];
  for (const key of required) {
    assert.ok(Object.hasOwn(card, key), `card ${card.id} is missing field ${key}`);
  }
  assert.equal(typeof card.id, 'string');
  assert.ok(['skill', 'shared-tool', 'native-tool', 'preset', 'prompt-template'].includes(card.type));
  assert.equal(typeof card.name, 'string');
  assert.ok(card.name.length > 0);
  assert.equal(typeof card.title, 'string');
  assert.ok(card.title.length > 0);
  assert.equal(typeof card.purpose, 'string');
  assert.ok(card.purpose.length <= 240, `purpose too long for ${card.id}: ${card.purpose.length}`);
  assert.ok(Array.isArray(card.triggers) && card.triggers.length > 0);
  assert.ok(card.triggers.every((x) => typeof x === 'string' && x.length > 0));
  assert.equal(typeof card.invocation, 'string');
  assert.ok(card.invocation.length > 0);
  assert.ok(Array.isArray(card.permissions));
  assert.ok(card.permissions.every((x) => typeof x === 'string'));
  assert.equal(typeof card.sourcePath, 'string');
  assert.ok(path.isAbsolute(card.sourcePath), `sourcePath not absolute: ${card.sourcePath}`);
  assert.ok(fs.existsSync(card.sourcePath), `sourcePath missing: ${card.sourcePath}`);
  assert.equal(typeof card.sourceKind, 'string');
  assert.match(card.contentHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(typeof card.lastVerifiedAt, 'string');
  assert.equal(card.verified, true);
  assert.equal(typeof card.recommendable, 'boolean');
  assert.ok(card.metadata && typeof card.metadata === 'object');
  assert.ok(Array.isArray(card.metadata.recommendationReasons));
  assert.ok(card.metadata.recommendationReasons.every((x) => typeof x === 'string'));
  assert.equal(card.recommendable, card.metadata.recommendationReasons.length === 0);
  assert.deepEqual(card.radar, {
    reserved: true,
    installState: 'installed',
    installTier: card.radar.installTier,
    sourceUrl: null,
    sourceTrust: 'local-installed',
    fetchedAt: null,
    recommendationState: 'installed',
    lastRecommendedAt: null,
    ignoredAt: null,
  });
  assert.ok(['text-asset', 'system'].includes(card.radar.installTier));
}

function cardById(index, id) {
  return index.capabilities.find((c) => c.id === id);
}

function invalidMatches(index, type, name, reason) {
  return index.invalid.filter((i) => i.type === type && i.name === name && i.reason === reason);
}

function stableJsonForTest(value) {
  const normalize = (v) => {
    if (v === null) return null;
    const t = typeof v;
    if (t === 'number') return Number.isFinite(v) ? v : null;
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined;
    if (Array.isArray(v)) return v.map((item) => {
      const normalized = normalize(item);
      return normalized === undefined ? null : normalized;
    });
    const out = {};
    for (const key of Object.keys(v).sort()) {
      const normalized = normalize(v[key]);
      if (normalized === undefined) continue;
      out[key] = normalized;
    }
    return out;
  };
  return JSON.stringify(normalize(value));
}

function expectedNativeHash(def) {
  const canonical = stableJsonForTest({
    name: def.name,
    description: def.description,
    parameters: def.parameters,
  });
  return `sha256:${sha256Hex(Buffer.from(canonical, 'utf8'))}`;
}

function nativeToolFixtures(root) {
  const readFile = path.join(root, 'install/dsh/node_modules/@deepseek-ai/dsh-tool-fs/lib/index.js');
  return [
    {
      name: 'read',
      description: 'Synthetic read tool with an explicit sourcePath.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          offset: { type: 'number' },
        },
        required: ['file_path'],
      },
      sourcePath: readFile,
    },
    {
      name: 'edit',
      description: 'Synthetic edit tool resolved through the catalog package map.',
      parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
    },
    {
      name: 'web_search',
      description: 'Synthetic web search tool that falls back to the catalog file.',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    },
    {
      name: 'demo_tool',
      description: 'Synthetic plugin namespace tool.',
      parameters: { type: 'object', properties: { x: { type: 'string' } } },
    },
    {
      name: 'demo_component',
      description: 'Synthetic plugin component tool.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'demo_plugin_status',
      description: 'Synthetic plugin package-prefix tool.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'lib_tool',
      description: 'Synthetic tool discovered by scanning installed lib js files.',
      parameters: { type: 'object', properties: {} },
    },
  ];
}

test('builds verified repo, external, and system skill cards with deterministic hashes', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW });

  assert.equal(index.schemaVersion, 1);
  assert.equal(index.generatedAt, FIXED_NOW);
  for (const card of index.capabilities) assertCardShape(card);

  const repo = cardById(index, 'skill:repo:repo-skill');
  assert.ok(repo);
  assert.equal(repo.type, 'skill');
  assert.equal(repo.name, 'repo-skill');
  assert.equal(repo.sourceKind, 'repo');
  assert.equal(repo.recommendable, true);
  assert.deepEqual(repo.metadata.recommendationReasons, []);
  assert.equal(repo.metadata.origin, 'repo');
  assert.equal(repo.metadata.writable, true);
  assert.equal(repo.purpose.length <= 240, true);
  assert.ok(!repo.purpose.includes('SECRET_BODY_MARKER_REPO_SKILL'));
  assert.ok(!JSON.stringify(repo).includes('SECRET_BODY_MARKER_REPO_SKILL'));
  assert.equal(
    repo.sourcePath,
    fs.realpathSync(path.join(root, 'home/.dsh/skill-repo/skills/repo-skill/SKILL.md')),
  );
  assert.equal(
    repo.contentHash,
    expectedDirHash(path.join(root, 'home/.dsh/skill-repo/skills/repo-skill')),
  );
  assert.equal(repo.lastVerifiedAt, FIXED_NOW);
  assert.equal(repo.radar.installTier, 'text-asset');

  const external = cardById(index, 'skill:external:external-skill');
  assert.ok(external);
  assert.equal(external.sourceKind, 'external');
  assert.equal(external.metadata.writable, false);
  assert.equal(external.metadata.origin, 'external');
  assert.ok(external.purpose.includes('External skill used by tests'));
  assert.ok(!JSON.stringify(external).includes('SECRET_BODY_MARKER_EXTERNAL_SKILL'));
  assert.equal(
    external.contentHash,
    expectedDirHash(path.join(root, 'home/.agents/skills/external-skill')),
  );

  const warnSkill = cardById(index, 'skill:repo:warn-skill');
  assert.ok(warnSkill);
  assert.ok(
    index.sources.some((s) => s.type === 'skill' && s.warnings.some((w) => String(w).includes('warn-skill'))),
    'registry warning for warn-skill must be recorded on a skill source',
  );
  assert.ok(warnSkill.metadata.registryWarnings.some((w) => String(w).includes('stale metadata')));

  const dupRepo = cardById(index, 'skill:repo:dup-skill');
  assert.ok(dupRepo);
  assert.equal(dupRepo.metadata.origin, 'repo');
  assert.ok(!cardById(index, 'skill:external:dup-skill'));
  assert.ok(!cardById(index, 'skill:system:dup-skill'));
  assert.equal(invalidMatches(index, 'skill', 'dup-skill', 'duplicate-id').length, 2);

  // Broken/invalid skill entries are reported, not silently dropped.
  const badFrontmatter = invalidMatches(index, 'skill', 'bad-frontmatter', 'parse-error');
  assert.equal(badFrontmatter.length, 1);
  assert.ok(badFrontmatter[0].sourcePath);
  assert.equal(invalidMatches(index, 'skill', 'missing-desc', 'parse-error').length, 1);
  assert.equal(invalidMatches(index, 'skill', 'name-mismatch', 'name-mismatch').length, 1);
  assert.equal(invalidMatches(index, 'skill', 'missing-file-skill', 'source-missing').length, 1);

  for (const cap of index.capabilities) {
    assert.ok(fs.existsSync(cap.sourcePath));
    assert.equal(cap.verified, true);
  }
});

test('system single-file assets map from asar paths and hash as files; SKILL.md dirs hash as directories', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW });

  const single = cardById(index, 'skill:system:single-asset');
  assert.ok(single);
  assert.equal(single.sourceKind, 'dsh-bundled');
  assert.equal(single.metadata.writable, false);
  assert.equal(single.metadata.origin, 'system');
  assert.equal(single.metadata.package, '@deepseek-ai/dsh-cua');
  assert.equal(single.radar.installTier, 'system');
  const singleFile = fs.realpathSync(path.join(
    root,
    'install/app/dsh/node_modules/@deepseek-ai/dsh-cua/assets/single-asset.md',
  ));
  assert.equal(single.sourcePath, singleFile);
  assert.equal(single.contentHash, expectedFileHash(singleFile));
  assert.ok(!JSON.stringify(single).includes('MALICIOUS_OR_SECRET_BODY_SINGLE_ASSET'));

  const diagnose = cardById(index, 'skill:system:diagnose-skill');
  assert.ok(diagnose);
  const diagnoseFile = fs.realpathSync(path.join(
    root,
    'install/app/dsh/node_modules/@deepseek-ai/dsh-sandbox-windows-acl/assets/diagnose-skill-dir/SKILL.md',
  ));
  assert.equal(diagnose.sourcePath, diagnoseFile);
  assert.equal(diagnose.contentHash, expectedDirHash(path.dirname(diagnoseFile)));
  assert.equal(diagnose.metadata.origin, 'system');
  assert.ok(!JSON.stringify(diagnose).includes('SECRET_SYSTEM_BODY_DIAGNOSE'));
  assert.ok(!JSON.stringify(diagnose).includes('extra file inside system skill directory'));
});

test('disable-model-invocation skills are user-invocable slash commands and recommendable', (t) => {
  const root = materializeFixture(t);
  const index = buildCapabilityIndex(fixtureConfig(root), { now: FIXED_NOW });
  const non = cardById(index, 'skill:repo:repo-noninvoke');
  assert.ok(non);
  assert.equal(non.verified, true);
  assert.equal(non.recommendable, true);
  assert.deepEqual(non.metadata.recommendationReasons, []);
  assert.equal(non.invocation, '/repo-noninvoke');
  assert.deepEqual(non.metadata.invocationPolicy, { modelInvocable: false, userInvocable: true });
  assert.ok(non.permissions.includes('user-invocable'));
  assert.ok(non.permissions.includes('non-model-invocable'));
  assert.ok(non.permissions.includes('user-only-invocation'));
  assert.ok(non.permissions.includes('requires-user-manual-invocation'));
  assert.equal(non.purpose.length, 240);
  assert.ok(!non.purpose.includes('TAIL_DESCRIPTION_SHOULD_BE_TRUNCATED'));
  assert.ok(!non.purpose.includes('SECRET_BODY_MARKER_NONINVOKE'));
});

test('mergeRuntimeCapabilities adds slash commands and authoritative user-invocable skills', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW });
  const merged = mergeRuntimeCapabilities(index, {
    config,
    now: FIXED_NOW,
    commands: [
      { name: 'compact', description: 'Condense the conversation on demand', input: { hint: 'optional' } },
      { name: 'compose', description: 'Compress the context' },
    ],
    userSkills: [
      {
        name: 'repo-noninvoke',
        description: 'Non model invocable repo skill.',
        path: path.join(root, 'home', '.dsh', 'skill-repo', 'skills', 'repo-noninvoke', 'SKILL.md'),
        modelInvocable: false,
      },
      {
        name: 'catalog-only-skill',
        description: 'Skill only visible through the session catalog.',
        path: path.join(root, 'home', '.dsh', 'skill-repo', 'skills', 'repo-skill', 'SKILL.md'),
        modelInvocable: false,
      },
    ],
  });
  assert.equal(merged.stats.byType.command, 2);
  assert.equal(merged.stats.verified, index.stats.verified + 3);
  const compact = cardById(merged, 'command:compact');
  assert.ok(compact);
  assert.equal(compact.verified, true);
  assert.equal(compact.recommendable, true);
  assert.equal(compact.invocation, '/compact');
  assert.equal(compact.purpose, 'Condense the conversation on demand');
  assert.equal(compact.metadata.inputHint, 'optional');
  assert.ok(compact.sourcePath.length > 0);
  assert.ok(compact.contentHash.startsWith('sha256:'));
  const existing = cardById(merged, 'skill:repo:repo-noninvoke');
  assert.equal(existing.invocation, '/repo-noninvoke');
  assert.equal(existing.recommendable, true);
  assert.equal(existing.metadata.flags.userInvocable, true);
  assert.equal(existing.metadata.flags.modelInvocable, false);
  const added = cardById(merged, 'skill:runtime:catalog-only-skill');
  assert.ok(added);
  assert.equal(added.verified, true);
  assert.equal(added.recommendable, true);
  assert.equal(added.invocation, '/catalog-only-skill');
  assert.ok(fs.existsSync(added.sourcePath));
  // The original file-backed index must not be mutated.
  assert.equal(index.capabilities.some((card) => card.id === 'command:compact'), false);
  // Runtime cards are deterministic for a fixed clock and inputs.
  const again = mergeRuntimeCapabilities(index, {
    config,
    now: '2026-02-04T00:00:00.000Z',
    commands: [{ name: 'compact', description: 'Condense the conversation on demand', input: { hint: 'optional' } }],
    userSkills: [],
  });
  assert.equal(again.capabilities.some((card) => card.id === 'command:compact'), true);
});

test('fixed-now builds are deterministic and sorted stably', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const a = buildCapabilityIndex(config, { now: FIXED_NOW });
  const b = buildCapabilityIndex(config, { now: FIXED_NOW });
  assert.deepStrictEqual(a, b);

  for (let i = 1; i < a.capabilities.length; i += 1) {
    assert.ok(compareStr(a.capabilities[i - 1].id, a.capabilities[i].id) < 0, 'capabilities sorted by id');
  }
  const invalidKey = (i) => [i.type ?? '', i.name ?? '', i.reason ?? '', i.detail ?? '', i.id ?? '', i.sourcePath ?? ''];
  for (let i = 1; i < a.invalid.length; i += 1) {
    const prev = invalidKey(a.invalid[i - 1]);
    const cur = invalidKey(a.invalid[i]);
    let cmp = 0;
    for (let k = 0; k < prev.length && cmp === 0; k += 1) cmp = compareStr(prev[k], cur[k]);
    assert.ok(cmp <= 0, 'invalid sorted by type,name,reason,...');
  }
  const sourceKey = (s) => [s.type ?? '', s.root ?? ''];
  for (let i = 1; i < a.sources.length; i += 1) {
    const prev = sourceKey(a.sources[i - 1]);
    const cur = sourceKey(a.sources[i]);
    let cmp = 0;
    for (let k = 0; k < prev.length && cmp === 0; k += 1) cmp = compareStr(prev[k], cur[k]);
    assert.ok(cmp <= 0, 'sources sorted by type,root');
  }
  for (const c of a.capabilities) assert.equal(c.lastVerifiedAt, FIXED_NOW);
});

test('resolveReadableInstallDir falls back from app.asar to unpacked app directory', (t) => {
  const root = materializeFixture(t);
  const packed = path.join(root, 'install', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua');
  const expected = fs.realpathSync(path.join(root, 'install', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua'));
  assert.equal(resolveReadableInstallDir(packed), expected);
  const direct = path.join(root, 'install', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua');
  assert.equal(resolveReadableInstallDir(direct), expected);
  assert.equal(resolveReadableInstallDir(path.join(root, 'no-such-dir')), null);
});

test('shared tools: only registered valid tools become cards; unregistered and broken tools are invalid', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW });

  const sharedCards = index.capabilities.filter((c) => c.type === 'shared-tool');
  assert.equal(sharedCards.length, 1);
  const card = cardById(index, 'tool:shared:demo-tool');
  assert.ok(card);
  assertCardShape(card);
  assert.equal(card.name, 'demo-tool');
  assert.equal(card.sourceKind, 'local');
  assert.equal(card.sourcePath, fs.realpathSync(path.join(root, 'home/.dsh/shared-tools/tools/demo-tool')));
  assert.equal(card.contentHash, expectedDirHash(path.join(root, 'home/.dsh/shared-tools/tools/demo-tool')));
  assert.equal(card.radar.installTier, 'system');
  assert.equal(card.recommendable, true);
  assert.deepEqual(card.metadata.recommendationReasons, []);
  assert.equal(card.metadata.version, '1.2.3');
  assert.equal(card.metadata.runtime, 'node');
  assert.equal(card.metadata.entry, 'tools/demo-tool/main.mjs');
  assert.deepEqual(card.metadata.invoke, ['node', 'main.mjs']);
  assert.deepEqual(card.metadata.envVars, ['DEMO_TOOL_ENV']);
  assert.deepEqual(card.metadata.dependencies, ['Node.js >= 18 (built-in modules only)']);
  assert.ok(card.triggers.includes('demo-tool'));
  assert.ok(card.triggers.includes('fixture'));
  assert.ok(card.invocation.includes('node tools/demo-tool/main.mjs'));
  assert.ok(card.permissions.includes('read-only fixture metadata'));
  assert.ok(card.purpose.includes('Demo shared tool'));
  assert.ok(!JSON.stringify(card).includes('SECRET_SHARED_TOOL_README_MARKER'));

  const expectedInvalid = [
    ['bad-status-tool', 'entry-invalid', /status/i],
    ['missing-entry-tool', 'entry-invalid', /entry|missing/i],
    ['escape-tool', 'entry-invalid', /outside|escape/i],
    ['bad-manifest-tool', 'parse-error', /manifest|parse/i],
    ['name-mismatch-tool', 'name-mismatch', /name/i],
    ['bad-invoke-tool', 'entry-invalid', /invoke/i],
    ['bad-selfcheck-tool', 'entry-invalid', /selfcheck/i],
    ['missing-dir-tool', 'source-missing', /directory|not found|missing/i],
    ['orphan-tool', 'unregistered', /register|registry/i],
  ];
  for (const [name, reason, detailRe] of expectedInvalid) {
    const matches = invalidMatches(index, 'shared-tool', name, reason);
    assert.equal(matches.length, 1, `expected invalid ${name} ${reason}`);
    assert.match(String(matches[0].detail ?? ''), detailRe);
  }
  const orphan = invalidMatches(index, 'shared-tool', 'orphan-tool', 'unregistered')[0];
  assert.ok(fs.existsSync(orphan.sourcePath));
  assert.ok(!cardById(index, 'tool:shared:orphan-tool'));

  const source = index.sources.find((s) => s.type === 'shared-tool');
  assert.ok(source);
  assert.equal(path.resolve(source.root), fs.realpathSync(path.join(root, 'home/.dsh/shared-tools')));
  assert.equal(source.count, 10);
  assert.equal(source.status, 'partial');
});

test('native tools: resolves sourcePath by priority and hashes canonical definitions', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const defs = nativeToolFixtures(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW, nativeTools: defs });

  const nativeCards = index.capabilities.filter((c) => c.type === 'native-tool');
  assert.equal(nativeCards.length, defs.length);
  for (const card of nativeCards) {
    assertCardShape(card);
    assert.equal(card.radar.installTier, 'system');
    assert.equal(card.recommendable, true);
    assert.deepEqual(card.metadata.recommendationReasons, []);
    assert.equal(card.invocation, `native tool call: ${card.name}`);
    assert.ok(card.triggers.includes(card.name));
    const def = defs.find((d) => d.name === card.name);
    assert.equal(card.contentHash, expectedNativeHash(def));
  }

  const catalogReal = fs.realpathSync(path.join(
    root,
    'install/dsh/node_modules/@deepseek-ai/dsh/docs/tool-catalog.md',
  ));
  const fsPkgDir = fs.realpathSync(path.join(
    root,
    'install/dsh/node_modules/@deepseek-ai/dsh-tool-fs',
  ));
  const readFile = fs.realpathSync(path.join(root, 'install/dsh/node_modules/@deepseek-ai/dsh-tool-fs/lib/index.js'));
  const pluginDir = fs.realpathSync(path.join(root, 'profile/node_modules/dsh-demo-plugin'));
  const libFile = fs.realpathSync(path.join(
    root,
    'install/dsh/node_modules/@deepseek-ai/dsh-demo-lib-tool/lib/index.js',
  ));

  const read = cardById(index, 'tool:native:read');
  assert.equal(read.sourceKind, 'runtime');
  assert.equal(read.sourcePath, readFile);
  assert.match(read.metadata.parametersSummary, /file_path/);

  const edit = cardById(index, 'tool:native:edit');
  assert.equal(edit.sourceKind, 'dsh-bundled');
  assert.equal(edit.sourcePath, fsPkgDir);
  assert.equal(edit.metadata.packageName, '@deepseek-ai/dsh-tool-fs');
  assert.equal(edit.metadata.catalogPath, catalogReal);

  const webSearch = cardById(index, 'tool:native:web_search');
  assert.equal(webSearch.sourceKind, 'dsh-bundled');
  assert.equal(webSearch.sourcePath, catalogReal);
  assert.equal(webSearch.metadata.catalogPath, catalogReal);

  for (const name of ['demo_tool', 'demo_component', 'demo_plugin_status']) {
    const card = cardById(index, `tool:native:${name}`);
    assert.ok(card, `expected plugin mapping for ${name}`);
    assert.equal(card.sourceKind, 'plugin');
    assert.equal(card.sourcePath, pluginDir);
    assert.equal(card.metadata.packageName, 'dsh-demo-plugin');
  }

  const libTool = cardById(index, 'tool:native:lib_tool');
  assert.equal(libTool.sourceKind, 'dsh-bundled');
  assert.equal(libTool.sourcePath, libFile);
  assert.equal(libTool.metadata.packageName, '@deepseek-ai/dsh-demo-lib-tool');

  const source = index.sources.find((s) => s.type === 'native-tool');
  assert.ok(source);
  assert.equal(source.status, 'ok');
  assert.equal(source.count, defs.length);
  assert.deepEqual(source.warnings, []);

  const reordered = defs.map((def) => {
    if (def.name !== 'read') return def;
    return {
      ...def,
      parameters: {
        type: 'object',
        properties: {
          offset: { type: 'number' },
          file_path: { type: 'string' },
        },
        required: ['file_path'],
      },
    };
  });
  const index2 = buildCapabilityIndex(config, { now: FIXED_NOW, nativeTools: reordered });
  assert.equal(cardById(index2, 'tool:native:read').contentHash, read.contentHash);
});

test('native tools: invalid definitions and unresolvable sources are invalid; missing nativeTools marks the source missing', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const badTools = [
    {
      name: 'totally_unknown',
      description: 'Native tool with no resolvable source anywhere.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'bad_native',
      description: 'Native tool with invalid parameters.',
      parameters: [],
    },
    {
      name: '',
      description: 'Native tool with missing name.',
      parameters: { type: 'object', properties: {} },
    },
  ];
  const missingCatalog = path.join(root, 'no-such-catalog.md');
  const index = buildCapabilityIndex(config, {
    now: FIXED_NOW,
    nativeTools: badTools,
    toolCatalogPath: missingCatalog,
  });
  assert.equal(index.capabilities.filter((c) => c.type === 'native-tool').length, 0);
  const unknown = invalidMatches(index, 'native-tool', 'totally_unknown', 'source-missing');
  assert.equal(unknown.length, 1);
  const badNative = invalidMatches(index, 'native-tool', 'bad_native', 'parse-error');
  assert.equal(badNative.length, 1);
  assert.match(String(badNative[0].detail), /parameters/i);
  const missingName = index.invalid.filter((i) => i.type === 'native-tool' && i.reason === 'parse-error' && i.name === undefined);
  assert.equal(missingName.length, 1);
  assert.match(String(missingName[0].detail), /name/i);

  const withoutNative = buildCapabilityIndex(config, { now: FIXED_NOW });
  const nativeSource = withoutNative.sources.find((s) => s.type === 'native-tool');
  assert.ok(nativeSource);
  assert.equal(nativeSource.status, 'missing');
  assert.equal(nativeSource.count, 0);
  assert.ok(nativeSource.warnings.some((w) => /nativeTools/i.test(String(w))));
  assert.equal(withoutNative.invalid.filter((i) => i.type === 'native-tool').length, 0);
  assert.ok(withoutNative.capabilities.length > 0);
});

test('presets: local, builtin, and plugin presets resolve with registration evidence and duplicate priority', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW });

  const presetCards = index.capabilities.filter((c) => c.type === 'preset');
  assert.deepEqual(
    presetCards.map((c) => c.id),
    [
      'preset:declared-demo',
      'preset:local-demo',
      'preset:minimal',
      'preset:plugin-ptc',
      'preset:standard',
      'preset:unregistered-demo',
    ],
  );
  for (const card of presetCards) assertCardShape(card);

  const localDir = fs.realpathSync(path.join(root, 'home/.dsh/.agent-presets/local-demo'));
  const local = cardById(index, 'preset:local-demo');
  assert.equal(local.name, 'local-demo');
  assert.equal(local.title, 'Local Demo Preset');
  assert.ok(local.purpose.includes('Local preset registered'));
  assert.equal(local.sourceKind, 'local');
  assert.equal(local.sourcePath, localDir);
  assert.equal(local.contentHash, expectedDirHash(localDir));
  assert.equal(local.invocation, 'agent preset: local-demo');
  assert.ok(local.triggers.includes('local-demo'));
  assert.equal(local.metadata.local, true);
  assert.equal(local.metadata.order, 5);
  assert.equal(local.metadata.registration, 'registered');
  assert.equal(local.recommendable, true);
  assert.deepEqual(local.metadata.recommendationReasons, []);
  assert.equal(local.radar.installTier, 'text-asset');

  const declared = cardById(index, 'preset:declared-demo');
  assert.equal(declared.title, 'Declared Demo');
  assert.ok(declared.purpose.includes('Local preset registered via preset-declare.json evidence'));
  assert.ok(declared.purpose.includes('Folded description stays short'));
  assert.equal(declared.metadata.order, 6);
  assert.equal(declared.metadata.registration, 'registered');
  assert.equal(declared.recommendable, true);

  const standard = cardById(index, 'preset:standard');
  assert.equal(standard.title, 'Local Standard Override');
  assert.equal(standard.sourceKind, 'local');
  assert.equal(standard.metadata.local, true);
  assert.equal(standard.metadata.order, 2);
  assert.equal(standard.metadata.registration, 'registered');
  const builtinStandardInvalid = invalidMatches(index, 'preset', 'standard', 'duplicate-id');
  assert.equal(builtinStandardInvalid.length, 1);
  assert.equal(
    builtinStandardInvalid[0].sourcePath,
    fs.realpathSync(path.join(
      root,
      'install/dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml',
    )),
  );

  const minimalPatch = fs.realpathSync(path.join(
    root,
    'install/dsh/node_modules/@deepseek-ai/dsh-web-app/presets/minimal.patch.yml',
  ));
  const minimal = cardById(index, 'preset:minimal');
  assert.equal(minimal.title, 'minimal');
  assert.ok(minimal.purpose.includes('minimal'));
  assert.equal(minimal.sourceKind, 'builtin');
  assert.equal(minimal.sourcePath, minimalPatch);
  assert.equal(minimal.contentHash, expectedFileHash(minimalPatch));
  assert.equal(minimal.metadata.local, false);
  assert.equal(minimal.metadata.order, 4);
  assert.equal(minimal.metadata.registration, 'registered');
  assert.equal(minimal.recommendable, true);

  const pluginPatch = fs.realpathSync(path.join(
    root,
    'profile/node_modules/dsh-demo-plugin/presets/plugin-ptc.patch.yml',
  ));
  const plugin = cardById(index, 'preset:plugin-ptc');
  assert.equal(plugin.title, 'Plugin PTC');
  assert.equal(plugin.purpose, 'Plugin preset from the demo plugin.');
  assert.equal(plugin.sourceKind, 'plugin');
  assert.equal(plugin.sourcePath, pluginPatch);
  assert.equal(plugin.contentHash, expectedFileHash(pluginPatch));
  assert.equal(plugin.metadata.local, false);
  assert.equal(plugin.metadata.plugin, 'dsh-demo-plugin');
  assert.equal(plugin.metadata.order, 7);
  assert.equal(plugin.metadata.registration, 'registered');
  assert.equal(plugin.recommendable, true);

  const unregistered = cardById(index, 'preset:unregistered-demo');
  assert.ok(unregistered);
  assert.equal(unregistered.verified, true);
  assert.equal(unregistered.recommendable, false);
  assert.deepEqual(unregistered.metadata.recommendationReasons, ['unregistered']);
  assert.equal(unregistered.metadata.registration, 'unregistered');
  assert.ok(unregistered.permissions.includes('unregistered'));

  const missingAgent = invalidMatches(index, 'preset', 'missing-agent', 'entry-invalid');
  assert.equal(missingAgent.length, 1);
  assert.match(String(missingAgent[0].detail), /agent\.cordis\.yml/i);
  const badPreset = invalidMatches(index, 'preset', 'bad-preset', 'parse-error');
  assert.equal(badPreset.length, 1);
  assert.match(String(badPreset[0].detail), /name/i);

  const localSource = index.sources.find((s) => s.type === 'preset' && path.resolve(s.root) === path.resolve(config.agentPresetsDir));
  assert.ok(localSource);
  assert.equal(localSource.count, 6);
  assert.equal(localSource.status, 'partial');

  const builtinSource = index.sources.find((s) => (
    s.type === 'preset'
    && path.resolve(s.root) === fs.realpathSync(path.join(root, 'install/dsh/node_modules/@deepseek-ai/dsh-web-app/presets'))
  ));
  assert.ok(builtinSource);
  assert.equal(builtinSource.count, 2);
  assert.equal(builtinSource.status, 'partial');
  assert.deepEqual(builtinSource.warnings, []);

  const pluginSource = index.sources.find((s) => (
    s.type === 'preset'
    && path.resolve(s.root) === fs.realpathSync(path.join(root, 'profile'))
  ));
  assert.ok(pluginSource);
  assert.equal(pluginSource.count, 1);
  assert.equal(pluginSource.status, 'ok');
});

test('presets: missing builtin package.json falls back to scanning preset patches with a warning', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  fs.rmSync(path.join(root, 'install/dsh/node_modules/@deepseek-ai/dsh-web-app/package.json'));
  const index = buildCapabilityIndex(config, { now: FIXED_NOW });
  assert.ok(cardById(index, 'preset:minimal'));
  assert.ok(cardById(index, 'preset:plugin-ptc'));
  const builtinSource = index.sources.find((s) => s.type === 'preset' && String(s.root).includes('dsh-web-app'));
  assert.ok(builtinSource);
  assert.equal(builtinSource.status, 'partial');
  assert.ok(builtinSource.warnings.some((w) => /package\.json/i.test(String(w))));
});

test('presets: registeredPresetIds overrides inferred local registration', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const index = buildCapabilityIndex(config, {
    now: FIXED_NOW,
    registeredPresetIds: ['unregistered-demo'],
  });
  const unregistered = cardById(index, 'preset:unregistered-demo');
  assert.equal(unregistered.recommendable, true);
  assert.deepEqual(unregistered.metadata.recommendationReasons, []);
  assert.equal(unregistered.metadata.registration, 'registered');
  for (const id of ['local-demo', 'declared-demo', 'standard']) {
    const card = cardById(index, `preset:${id}`);
    assert.ok(card, `expected local preset ${id}`);
    assert.equal(card.recommendable, false);
    assert.deepEqual(card.metadata.recommendationReasons, ['unregistered']);
    assert.equal(card.metadata.registration, 'unregistered');
  }
  assert.equal(cardById(index, 'preset:minimal').recommendable, true);
  assert.equal(cardById(index, 'preset:plugin-ptc').recommendable, true);
});

test('prompt templates: indexed from configured dirs and installed packages without leaking full text', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW });

  const promptCards = index.capabilities.filter((c) => c.type === 'prompt-template');
  assert.deepEqual(
    promptCards.map((c) => c.id),
    [
      'prompt:plugin:demo-plugin-demo-guidance',
      'prompt:plugin:scoped-plugin-scoped-prompt',
      'prompt:prompt-templates:welcome',
      'prompt:shared-tools:shared-prompt',
      'prompt:skill-repo:repo-prompt',
    ],
  );
  for (const card of promptCards) {
    assertCardShape(card);
    assert.equal(card.radar.installTier, 'text-asset');
    assert.equal(card.recommendable, true);
    assert.deepEqual(card.metadata.recommendationReasons, []);
    assert.equal(card.invocation, `read prompt template file: ${card.sourcePath}`);
    assert.equal(typeof card.metadata.fileName, 'string');
    assert.ok(card.metadata.fileName.endsWith('.md'));
    assert.ok(card.triggers.includes(card.title));
  }

  const welcomeFile = fs.realpathSync(path.join(root, 'home/.dsh/prompt-templates/welcome.md'));
  const welcome = cardById(index, 'prompt:prompt-templates:welcome');
  assert.equal(welcome.name, 'welcome');
  assert.equal(welcome.title, 'Welcome Template');
  assert.equal(welcome.sourceKind, 'local');
  assert.equal(welcome.sourcePath, welcomeFile);
  assert.equal(welcome.contentHash, expectedFileHash(welcomeFile));
  assert.equal(welcome.metadata.fileName, 'welcome.md');
  assert.ok(!Object.hasOwn(welcome.metadata, 'packageName'));
  assert.ok(welcome.purpose.includes('first paragraph of the welcome prompt template'));
  assert.ok(welcome.purpose.length <= 240);
  assert.ok(!JSON.stringify(welcome).includes('SECRET_PROMPT_TAIL_MARKER_WELCOME'));

  const repoPrompt = cardById(index, 'prompt:skill-repo:repo-prompt');
  assert.equal(repoPrompt.title, 'Repo Prompt');
  assert.equal(repoPrompt.sourceKind, 'repo');
  assert.ok(repoPrompt.purpose.includes('Repo prompt paragraph'));
  assert.ok(!JSON.stringify(repoPrompt).includes('SECRET_PROMPT_TAIL_MARKER_REPO'));

  const sharedPrompt = cardById(index, 'prompt:shared-tools:shared-prompt');
  assert.equal(sharedPrompt.title, 'Shared Prompt Name');
  assert.equal(sharedPrompt.sourceKind, 'local');
  assert.ok(sharedPrompt.purpose.includes('Paragraph content for shared prompt'));
  assert.ok(!JSON.stringify(sharedPrompt).includes('SECRET_PROMPT_TAIL_MARKER_SHARED'));

  const demoFile = fs.realpathSync(path.join(
    root,
    'profile/node_modules/dsh-demo-plugin/prompts/demo-guidance.md',
  ));
  const demo = cardById(index, 'prompt:plugin:demo-plugin-demo-guidance');
  assert.equal(demo.name, 'demo-plugin-demo-guidance');
  assert.equal(demo.title, 'Demo Guidance');
  assert.equal(demo.sourceKind, 'plugin');
  assert.equal(demo.sourcePath, demoFile);
  assert.equal(demo.contentHash, expectedFileHash(demoFile));
  assert.equal(demo.metadata.fileName, 'demo-guidance.md');
  assert.equal(demo.metadata.packageName, 'dsh-demo-plugin');
  assert.ok(demo.purpose.includes('Use this demo guidance'));
  assert.ok(!JSON.stringify(demo).includes('DEMO_PROMPT_TAIL_MARKER'));

  const scopedFile = fs.realpathSync(path.join(
    root,
    'profile/node_modules/@scope/scoped-plugin/prompts/scoped-prompt.md',
  ));
  const scoped = cardById(index, 'prompt:plugin:scoped-plugin-scoped-prompt');
  assert.equal(scoped.title, 'scoped-prompt');
  assert.equal(scoped.sourceKind, 'plugin');
  assert.equal(scoped.sourcePath, scopedFile);
  assert.equal(scoped.metadata.packageName, '@scope/scoped-plugin');
  assert.ok(scoped.purpose.includes('Just a plain paragraph'));
  assert.ok(!JSON.stringify(scoped).includes('SCOPED_PROMPT_TAIL_MARKER'));

  const emptyInvalid = invalidMatches(index, 'prompt-template', 'empty', 'empty-file');
  assert.equal(emptyInvalid.length, 1);
  assert.equal(emptyInvalid[0].id, 'prompt:prompt-templates:empty');
  assert.ok(fs.existsSync(emptyInvalid[0].sourcePath));
  assert.match(String(emptyInvalid[0].detail), /empty/i);

  // prompt-inject.md is excluded entirely, including from sources counts.
  assert.ok(!JSON.stringify(index).includes('prompt-inject'));
  assert.ok(!JSON.stringify(index).includes('EXCLUDED_PROMPT_INJECT_MARKER'));

  const promptSources = index.sources.filter((s) => s.type === 'prompt-template');
  const sourceAt = (relDir) => promptSources.find((s) => (
    path.resolve(s.root) === fs.realpathSync(path.join(root, relDir))
  ));
  const templatesSource = sourceAt('home/.dsh/prompt-templates');
  assert.ok(templatesSource);
  assert.equal(templatesSource.status, 'partial');
  assert.equal(templatesSource.count, 2);
  for (const relDir of [
    'home/.dsh/skill-repo/prompts',
    'home/.dsh/shared-tools/prompts',
    'profile/node_modules/dsh-demo-plugin/prompts',
    'profile/node_modules/@scope/scoped-plugin/prompts',
  ]) {
    const source = sourceAt(relDir);
    assert.ok(source, `expected prompt source for ${relDir}`);
    assert.equal(source.status, 'ok');
    assert.equal(source.count, 1);
  }
});

const VERIFY_NOW = '2026-03-04T05:06:07.890Z';

test('verifyCapabilityIndex re-verifies a clean index without mutating the input', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const defs = nativeToolFixtures(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW, nativeTools: defs });
  const snapshot = JSON.parse(JSON.stringify(index));

  const result = verifyCapabilityIndex(index, config, { now: VERIFY_NOW, nativeTools: defs });
  assert.deepStrictEqual(index, snapshot, 'input index must not be mutated');
  assert.equal(result.verifiedAt, VERIFY_NOW);
  assert.equal(result.capabilities.length, index.capabilities.length);
  assert.equal(result.invalid.length, index.invalid.length);
  assert.equal(result.capabilities.filter((c) => c.type === 'native-tool').length, defs.length);
  for (const card of result.capabilities) {
    assertCardShape(card);
    assert.equal(card.verified, true);
    assert.equal(card.lastVerifiedAt, VERIFY_NOW);
    assert.ok(fs.existsSync(card.sourcePath));
  }
  assert.deepStrictEqual(
    result.capabilities.map((c) => c.id),
    index.capabilities.map((c) => c.id),
  );
  assert.equal(result.stats.verified, index.stats.verified);
  assert.equal(result.stats.invalid, index.stats.invalid);
  assert.equal(result.stats.total, index.stats.total);
  assert.equal(result.stats.recommendable, index.stats.recommendable);
  assert.equal(result.stats.nonRecommendable, index.stats.nonRecommendable);
  assert.deepStrictEqual(result.stats.byType, index.stats.byType);

  const again = verifyCapabilityIndex(index, config, { now: VERIFY_NOW, nativeTools: defs });
  assert.deepStrictEqual(result, again);
});

test('verifyCapabilityIndex detects hash-mismatch, source-missing, and entry-invalid', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const defs = nativeToolFixtures(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW, nativeTools: defs });

  fs.appendFileSync(path.join(root, 'home/.dsh/skill-repo/skills/repo-skill/SKILL.md'), '\nTAMPERED\n');
  fs.appendFileSync(path.join(root, 'home/.dsh/shared-tools/tools/demo-tool/README.md'), '\nTAMPERED\n');
  fs.appendFileSync(path.join(root, 'home/.dsh/prompt-templates/welcome.md'), '\nTAMPERED\n');
  fs.writeFileSync(path.join(root, 'home/.dsh/.agent-presets/local-demo/extra2.txt'), 'new file\n');
  fs.appendFileSync(
    path.join(root, 'install/dsh/node_modules/@deepseek-ai/dsh-web-app/presets/minimal.patch.yml'),
    '\n# tampered\n',
  );
  fs.rmSync(path.join(root, 'home/.dsh/skill-repo/prompts/repo-prompt.md'));
  fs.rmSync(path.join(root, 'home/.dsh/.agent-presets/declared-demo'), { recursive: true, force: true });
  fs.rmSync(path.join(root, 'home/.dsh/.agent-presets/standard/agent.cordis.yml'));

  const result = verifyCapabilityIndex(index, config, { now: VERIFY_NOW, nativeTools: defs });
  const reasonFor = (id, reason) => result.invalid.filter((i) => i.id === id && i.reason === reason);
  for (const id of [
    'skill:repo:repo-skill',
    'tool:shared:demo-tool',
    'prompt:prompt-templates:welcome',
    'preset:local-demo',
    'preset:minimal',
  ]) {
    assert.equal(reasonFor(id, 'hash-mismatch').length, 1, `expected hash-mismatch for ${id}`);
  }
  const promptMissing = reasonFor('prompt:skill-repo:repo-prompt', 'source-missing');
  assert.equal(promptMissing.length, 1);
  const presetMissing = reasonFor('preset:declared-demo', 'source-missing');
  assert.equal(presetMissing.length, 1);
  const standardInvalid = reasonFor('preset:standard', 'entry-invalid');
  assert.equal(standardInvalid.length, 1);
  assert.match(String(standardInvalid[0].detail), /agent\.cordis\.yml/i);

  const failedIds = new Set(result.invalid.map((i) => i.id));
  for (const id of [
    'skill:repo:repo-skill',
    'tool:shared:demo-tool',
    'prompt:prompt-templates:welcome',
    'preset:local-demo',
    'preset:minimal',
    'prompt:skill-repo:repo-prompt',
    'preset:declared-demo',
    'preset:standard',
  ]) {
    assert.ok(failedIds.has(id));
    assert.ok(!result.capabilities.some((c) => c.id === id));
  }
  for (const id of [
    'skill:external:external-skill',
    'preset:plugin-ptc',
    'prompt:plugin:demo-plugin-demo-guidance',
    'tool:native:read',
  ]) {
    assert.ok(result.capabilities.some((c) => c.id === id), `expected ${id} to remain verified`);
  }
  const again = verifyCapabilityIndex(index, config, { now: VERIFY_NOW, nativeTools: defs });
  assert.deepStrictEqual(result, again);
});

test('verifyCapabilityIndex detects invalid skill, shared-tool entry, and empty prompt entries', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const defs = nativeToolFixtures(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW, nativeTools: defs });
  fs.writeFileSync(path.join(root, 'home/.dsh/skill-repo/skills/repo-skill/SKILL.md'), '# No frontmatter now\n');
  fs.rmSync(path.join(root, 'home/.dsh/shared-tools/tools/demo-tool/main.mjs'));
  fs.writeFileSync(
    path.join(root, 'profile/node_modules/@scope/scoped-plugin/prompts/scoped-prompt.md'),
    '   \n\n',
  );
  const result = verifyCapabilityIndex(index, config, { now: VERIFY_NOW, nativeTools: defs });
  const reasonFor = (id, reason) => result.invalid.filter((i) => i.id === id && i.reason === reason);
  assert.equal(reasonFor('skill:repo:repo-skill', 'entry-invalid').length, 1);
  assert.equal(reasonFor('tool:shared:demo-tool', 'entry-invalid').length, 1);
  assert.equal(reasonFor('prompt:plugin:scoped-plugin-scoped-prompt', 'entry-invalid').length, 1);
  assert.ok(result.capabilities.some((c) => c.id === 'preset:local-demo'));
});

test('verifyCapabilityIndex native tools: hash-mismatch, unverified without snapshot, snapshot verification, and source-missing', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const defs = nativeToolFixtures(root);
  const index = buildCapabilityIndex(config, { now: FIXED_NOW, nativeTools: defs });

  const changedDefs = defs.map((def) => (
    def.name === 'read' ? { ...def, description: `${def.description} (changed)` } : def
  ));
  const changed = verifyCapabilityIndex(index, config, { now: VERIFY_NOW, nativeTools: changedDefs });
  assert.equal(
    changed.invalid.filter((i) => i.id === 'tool:native:read' && i.reason === 'hash-mismatch').length,
    1,
  );
  assert.ok(changed.capabilities.some((c) => c.id === 'tool:native:edit'));

  const unverified = verifyCapabilityIndex(index, config, { now: VERIFY_NOW });
  for (const def of defs) {
    assert.equal(
      unverified.invalid.filter((i) => i.id === `tool:native:${def.name}` && i.reason === 'unverified-native-tool').length,
      1,
    );
  }
  assert.equal(unverified.capabilities.filter((c) => c.type === 'native-tool').length, 0);
  assert.ok(unverified.capabilities.some((c) => c.type === 'skill'));

  const snapshotPath = path.join(root, 'native-tools-snapshot.json');
  fs.writeFileSync(snapshotPath, JSON.stringify({ tools: defs }, null, 2));
  const snapshotConfig = { ...config, nativeToolsSnapshot: snapshotPath };
  const fromSnapshot = verifyCapabilityIndex(index, snapshotConfig, { now: VERIFY_NOW });
  assert.equal(fromSnapshot.invalid.length, index.invalid.length);
  assert.equal(fromSnapshot.capabilities.filter((c) => c.type === 'native-tool').length, defs.length);

  const changedSnapshot = path.join(root, 'native-tools-snapshot-changed.json');
  fs.writeFileSync(changedSnapshot, JSON.stringify({ tools: changedDefs }, null, 2));
  const snapshotMismatch = verifyCapabilityIndex(index, { ...config, nativeToolsSnapshot: changedSnapshot }, { now: VERIFY_NOW });
  assert.equal(
    snapshotMismatch.invalid.filter((i) => i.id === 'tool:native:read' && i.reason === 'hash-mismatch').length,
    1,
  );

  const missingSnapshotTool = path.join(root, 'native-tools-snapshot-missing.json');
  fs.writeFileSync(missingSnapshotTool, JSON.stringify({ tools: defs.filter((d) => d.name !== 'read') }, null, 2));
  const snapshotMissing = verifyCapabilityIndex(index, { ...config, nativeToolsSnapshot: missingSnapshotTool }, { now: VERIFY_NOW });
  assert.equal(
    snapshotMissing.invalid.filter((i) => i.id === 'tool:native:read' && i.reason === 'unverified-native-tool').length,
    1,
  );

  const root2 = materializeFixture(t);
  const config2 = fixtureConfig(root2);
  const defs2 = nativeToolFixtures(root2);
  const index2 = buildCapabilityIndex(config2, { now: FIXED_NOW, nativeTools: defs2 });
  fs.rmSync(defs2.find((d) => d.name === 'read').sourcePath);
  const missingSource = verifyCapabilityIndex(index2, config2, { now: VERIFY_NOW, nativeTools: defs2 });
  assert.equal(
    missingSource.invalid.filter((i) => i.id === 'tool:native:read' && i.reason === 'source-missing').length,
    1,
  );
  assert.ok(missingSource.capabilities.some((c) => c.id === 'tool:native:edit'));
});

test('verifyCapabilityIndex resolves duplicate ids by priority: skill repo>external>system, preset local>builtin, tool registered>unregistered', (t) => {
  const root = materializeFixture(t);
  const config = fixtureConfig(root);
  const defs = nativeToolFixtures(root);
  const built = buildCapabilityIndex(config, { now: FIXED_NOW, nativeTools: defs });
  const repoDup = built.capabilities.find((c) => c.id === 'skill:repo:dup-skill');
  assert.ok(repoDup);

  const externalDup = {
    ...JSON.parse(JSON.stringify(repoDup)),
    id: 'skill:external:dup-skill',
    sourcePath: fs.realpathSync(path.join(root, 'home/.agents/skills/dup-skill/SKILL.md')),
    contentHash: expectedDirHash(path.join(root, 'home/.agents/skills/dup-skill')),
    sourceKind: 'external',
    metadata: {
      ...repoDup.metadata,
      origin: 'external',
      writable: false,
      skillDir: fs.realpathSync(path.join(root, 'home/.agents/skills/dup-skill')),
      recommendationReasons: [],
    },
  };
  const systemSingle = fs.realpathSync(path.join(
    root,
    'install/app/dsh/node_modules/@deepseek-ai/dsh-skill-badge/assets/dup-skill.md',
  ));
  const systemDup = {
    ...JSON.parse(JSON.stringify(repoDup)),
    id: 'skill:system:dup-skill',
    sourcePath: systemSingle,
    contentHash: expectedFileHash(systemSingle),
    sourceKind: 'dsh-bundled',
    metadata: {
      ...repoDup.metadata,
      origin: 'system',
      writable: false,
      skillDir: path.dirname(systemSingle),
      recommendationReasons: [],
    },
  };

  const localStandard = built.capabilities.find((c) => c.id === 'preset:standard');
  const builtinStandardFile = fs.realpathSync(path.join(
    root,
    'install/dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml',
  ));
  const builtinStandard = {
    ...JSON.parse(JSON.stringify(localStandard)),
    sourcePath: builtinStandardFile,
    sourceKind: 'builtin',
    contentHash: expectedFileHash(builtinStandardFile),
    title: 'Standard Preset',
    metadata: {
      ...localStandard.metadata,
      local: false,
      builtin: true,
      recommendationReasons: [],
    },
  };

  const registeredTool = built.capabilities.find((c) => c.id === 'tool:shared:demo-tool');
  const unregisteredTool = {
    ...JSON.parse(JSON.stringify(registeredTool)),
    metadata: { ...registeredTool.metadata, registered: false, recommendationReasons: [] },
  };

  const input = JSON.parse(JSON.stringify(built));
  input.capabilities.push(externalDup, systemDup, builtinStandard, unregisteredTool);
  const inputSnapshot = JSON.parse(JSON.stringify(input));
  const result = verifyCapabilityIndex(input, config, { now: VERIFY_NOW, nativeTools: defs });
  assert.deepStrictEqual(input, inputSnapshot, 'input index must not be mutated');

  assert.ok(result.capabilities.some((c) => c.id === 'skill:repo:dup-skill'));
  assert.ok(!result.capabilities.some((c) => c.id === 'skill:external:dup-skill'));
  assert.ok(!result.capabilities.some((c) => c.id === 'skill:system:dup-skill'));
  assert.equal(
    result.invalid.filter((i) => i.id === 'skill:external:dup-skill' && i.reason === 'duplicate-id').length,
    1,
  );
  assert.equal(
    result.invalid.filter((i) => i.id === 'skill:system:dup-skill' && i.reason === 'duplicate-id').length,
    1,
  );

  const keptStandard = result.capabilities.find((c) => c.id === 'preset:standard');
  assert.ok(keptStandard);
  assert.equal(keptStandard.sourceKind, 'local');
  assert.equal(keptStandard.metadata.local, true);
  assert.equal(
    result.invalid.filter((i) => i.id === 'preset:standard' && i.reason === 'duplicate-id').length,
    1,
  );

  const keptTool = result.capabilities.find((c) => c.id === 'tool:shared:demo-tool');
  assert.ok(keptTool);
  assert.equal(keptTool.metadata.registered, true);
  assert.equal(
    result.invalid.filter((i) => i.id === 'tool:shared:demo-tool' && i.reason === 'duplicate-id').length,
    1,
  );

  // Pre-existing invalid entries from the build index are preserved.
  for (const original of built.invalid) {
    assert.ok(
      result.invalid.some((i) => (
        i.type === original.type && i.name === original.name && i.reason === original.reason
      )),
      `expected original invalid ${original.type}/${original.name}/${original.reason} to be preserved`,
    );
  }
  const again = verifyCapabilityIndex(input, config, { now: VERIFY_NOW, nativeTools: defs });
  assert.deepStrictEqual(result, again);
});

test('smoke: real local DSH installation builds and verifies all five capability types deterministically', (t) => {
  const realHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const realInstallRaw = process.env.DSH_INSTALL_DIR ?? path.join(realHome, 'dsh-install');
  const realInstall = resolveReadableInstallDir(realInstallRaw);
  const realReadPath = realInstall
    ? path.resolve(realInstall, '..', 'dsh-tool-fs', 'lib', 'index.js')
    : null;
  const registryPath = path.join(realHome, 'skill-repo', 'registry', 'skills.json');
  const sharedRegistryPath = path.join(realHome, 'shared-tools', 'registry.json');
  const agentsSkillsDir = path.join(os.homedir(), '.agents', 'skills');
  if (
    !realInstall
    || !realReadPath
    || !fs.existsSync(realReadPath)
    || !fs.existsSync(registryPath)
    || !fs.existsSync(sharedRegistryPath)
    || !fs.existsSync(agentsSkillsDir)
  ) {
    t.skip('real local DSH installation is not available on this machine');
    return;
  }

  const smokeNow = '2026-04-05T06:07:08.009Z';
  const smokeVerifyNow = '2026-04-05T06:07:09.009Z';
  const readTool = {
    name: 'read',
    description: 'Read a file from the filesystem. (synthetic smoke definition)',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
      },
      required: ['file_path'],
    },
    sourcePath: fs.realpathSync(realReadPath),
  };

  // Use the real default config: all roots are derived from env / home directories.
  const index = buildCapabilityIndex({}, { now: smokeNow, nativeTools: [readTool] });
  assert.ok(index.capabilities.length > 0);
  assert.ok(index.invalid.length === 0, `unexpected real invalid entries: ${JSON.stringify(
    index.invalid.map((i) => ({ type: i.type, name: i.name, reason: i.reason, detail: i.detail })),
  )}`);
  for (const card of index.capabilities) {
    assertCardShape(card);
    assert.equal(card.verified, true);
    assert.ok(fs.existsSync(card.sourcePath), `missing real sourcePath: ${card.sourcePath}`);
    assert.equal(card.lastVerifiedAt, smokeNow);
  }

  // All five capability types must be represented in the real index.
  for (const type of ['skill', 'shared-tool', 'native-tool', 'preset', 'prompt-template']) {
    assert.ok(index.stats.byType[type] > 0, `expected real verified entries for type ${type}`);
  }
  assert.equal(index.stats.total, index.capabilities.length + index.invalid.length);
  assert.equal(index.stats.verified, index.capabilities.length);
  assert.equal(
    index.stats.recommendable + index.stats.nonRecommendable,
    index.capabilities.length,
  );

  const shared = cardById(index, 'tool:shared:skill-repo');
  assert.ok(shared);
  assert.equal(shared.sourceKind, 'local');
  assert.equal(shared.recommendable, true);
  assert.equal(shared.metadata.version, '1.0.0');

  const nativeRead = cardById(index, 'tool:native:read');
  assert.ok(nativeRead);
  assert.equal(nativeRead.sourceKind, 'runtime');
  assert.equal(nativeRead.sourcePath, fs.realpathSync(realReadPath));
  assert.equal(nativeRead.recommendable, true);

  const expectedRecommendablePresets = ['standard', 'chat', 'ptc', 'minimal', 'cordis', 'redteam', 'unrestricted'];
  for (const id of expectedRecommendablePresets) {
    const card = cardById(index, `preset:${id}`);
    assert.ok(card, `expected real preset ${id}`);
    assert.equal(card.verified, true);
    assert.equal(card.recommendable, true, `expected preset ${id} to be recommendable`);
    assert.equal(card.metadata.registration, 'registered');
  }
  const alice = cardById(index, 'preset:alice-creator-dd');
  assert.ok(alice);
  assert.equal(alice.verified, true);
  assert.equal(alice.recommendable, false);
  assert.deepEqual(alice.metadata.recommendationReasons, ['unregistered']);
  assert.equal(alice.metadata.registration, 'unregistered');

  const opsPrompt = cardById(index, 'prompt:plugin:ops-batching-guidance');
  assert.ok(opsPrompt);
  assert.equal(opsPrompt.verified, true);
  assert.equal(opsPrompt.recommendable, true);
  assert.equal(opsPrompt.metadata.packageName, 'dsh-ops');
  assert.equal(opsPrompt.metadata.fileName, 'batching-guidance.md');
  assert.ok(opsPrompt.sourcePath.toLowerCase().endsWith(path.join('dsh-ops', 'prompts', 'batching-guidance.md').toLowerCase()));
  assert.ok(opsPrompt.title.length > 0);

  const tdd = cardById(index, 'skill:repo:tdd');
  assert.ok(tdd);
  assert.equal(tdd.verified, true);
  assert.equal(tdd.recommendable, true);
  const bro = cardById(index, 'skill:repo:bro');
  assert.ok(bro);
  assert.equal(bro.verified, true);
  assert.equal(bro.recommendable, true);
  assert.equal(bro.invocation, '/bro');
  assert.deepEqual(bro.metadata.invocationPolicy, { modelInvocable: false, userInvocable: true });
  assert.ok(bro.permissions.includes('requires-user-manual-invocation'));
  const repoSkills = index.capabilities.filter((c) => c.type === 'skill' && c.metadata.origin === 'repo');
  assert.ok(repoSkills.length >= 22);
  assert.ok(repoSkills.every((c) => c.recommendable === true && c.invocation === `/${c.name}`));

  // Untrusted prompt-inject.md at the DSH home root must never be indexed or read.
  const promptInjectPath = path.join(realHome, 'prompt-inject.md');
  assert.ok(!index.capabilities.some((c) => c.sourcePath === promptInjectPath));
  assert.ok(!index.invalid.some((i) => i.sourcePath === promptInjectPath));
  assert.ok(!JSON.stringify(index).toLowerCase().includes('prompt-inject'));

  // Repeated builds with a fixed now timestamp must be deeply identical.
  const indexAgain = buildCapabilityIndex({}, { now: smokeNow, nativeTools: [readTool] });
  assert.deepStrictEqual(index, indexAgain);

  // Verify against the same real files and runtime tool definitions.
  const verified = verifyCapabilityIndex(index, {}, { now: smokeVerifyNow, nativeTools: [readTool] });
  assert.equal(verified.verifiedAt, smokeVerifyNow);
  assert.equal(
    verified.invalid.length,
    0,
    `unexpected verify invalid entries: ${JSON.stringify(verified.invalid)}`,
  );
  assert.equal(verified.capabilities.length, index.capabilities.length);
  assert.equal(verified.stats.verified, index.stats.verified);
  assert.equal(verified.stats.recommendable, index.stats.recommendable);
  assert.deepStrictEqual(verified.stats.byType, index.stats.byType);
  for (const card of verified.capabilities) {
    assert.equal(card.verified, true);
    assert.equal(card.lastVerifiedAt, smokeVerifyNow);
    assert.ok(fs.existsSync(card.sourcePath));
  }
  const verifiedAgain = verifyCapabilityIndex(index, {}, { now: smokeVerifyNow, nativeTools: [readTool] });
  assert.deepStrictEqual(verified, verifiedAgain);
});
