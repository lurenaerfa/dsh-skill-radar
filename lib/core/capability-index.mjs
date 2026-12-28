import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex, stableStringify } from './stable-json.mjs';

const CAPABILITY_TYPES = ['skill', 'shared-tool', 'native-tool', 'preset', 'prompt-template'];
const EXCLUDED_DIRS = new Set(['node_modules', '.git', '__pycache__']);

export function compareStr(a, b) {
  const x = a == null ? '' : String(a);
  const y = b == null ? '' : String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function replaceAsarArchive(p) {
  return String(p).replace(/([\\/])app\.asar(?=[\\/]|$)/gi, '$1app');
}

function mapFsPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const value = raw.trim();
  if (/^asar:\/\//i.test(value)) {
    const rest = value.slice(7);
    const sep = rest.indexOf('!/');
    if (sep < 0) return null;
    const archive = rest.slice(0, sep);
    const entry = rest.slice(sep + 2);
    const unpacked = replaceAsarArchive(archive);
    return path.resolve(unpacked, ...entry.split('/'));
  }
  return path.resolve(value);
}

function resolveExistingPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const direct = mapFsPath(raw);
  if (direct && fs.existsSync(direct)) return safeRealpath(direct);
  const replaced = replaceAsarArchive(raw);
  if (replaced !== raw) {
    const candidate = mapFsPath(replaced);
    if (candidate && fs.existsSync(candidate)) return safeRealpath(candidate);
  }
  return null;
}

export function resolveReadableInstallDir(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  const raw = dir.trim();
  const candidates = [
    mapFsPath(raw),
    mapFsPath(replaceAsarArchive(raw)),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (isDir(candidate)) return safeRealpath(candidate);
  }
  return null;
}

function hashFileBytes(filePath) {
  return `sha256:${sha256Hex(fs.readFileSync(filePath))}`;
}

function hashDirectory(dirPath) {
  const files = [];
  const walk = (abs, rel) => {
    const entries = fs.readdirSync(abs, { withFileTypes: true })
      .sort((a, b) => compareStr(a.name, b.name));
    for (const ent of entries) {
      const name = ent.name;
      const full = path.join(abs, name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      const relPosix = rel ? `${rel}/${name}` : name;
      if (st.isDirectory()) {
        if (EXCLUDED_DIRS.has(name)) continue;
        walk(full, relPosix);
      } else if (st.isFile()) {
        if (name === '.DS_Store' || name.endsWith('.pyc') || name.endsWith('.log') || name.endsWith('.bak')) continue;
        files.push({ rel: relPosix, full });
      }
    }
  };
  walk(dirPath, '');
  files.sort((a, b) => compareStr(a.rel, b.rel));
  let manifest = '';
  for (const f of files) {
    const bytes = fs.readFileSync(f.full);
    manifest += `${f.rel}\0${bytes.length}\0${sha256Hex(bytes)}\n`;
  }
  return `sha256:${sha256Hex(Buffer.from(manifest, 'utf8'))}`;
}

function hashFileOrDirectory(target) {
  if (isDir(target)) return hashDirectory(target);
  return hashFileBytes(target);
}

function hashSkillSource(filePath) {
  if (path.basename(filePath).toLowerCase() === 'skill.md') {
    const dir = path.dirname(filePath);
    if (isDir(dir)) return hashDirectory(dir);
  }
  return hashFileBytes(filePath);
}

function normalizeWhitespace(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function truncate(text, max = 240) {
  const value = normalizeWhitespace(text);
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

function uniqueStrings(values) {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseYamlScalar(raw) {
  let v = String(raw).trim();
  if (!v) return '';
  if (v.startsWith("'")) {
    if (v.length >= 2 && v.endsWith("'")) {
      return v.slice(1, -1).replace(/''/g, "'");
    }
    return v.slice(1);
  }
  if (v.startsWith('"')) {
    if (v.length >= 2 && v.endsWith('"')) {
      try {
        return JSON.parse(v);
      } catch {
        return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    }
    return v.slice(1);
  }
  v = v.replace(/\s+#.*$/, '').trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null' || v === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return Number(v);
  return v;
}

function parseYamlMappingLines(lines) {
  const data = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) {
      i += 1;
      continue;
    }
    if (/^\s/.test(line)) {
      i += 1;
      continue;
    }
    const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!m) {
      i += 1;
      continue;
    }
    const key = m[1];
    const rest = m[2].trim();
    const blockMatch = rest.match(/^([|>])([+-]?)(\d*)$/);
    if (blockMatch) {
      const style = blockMatch[1];
      i += 1;
      const blockLines = [];
      let blockIndent = null;
      while (i < lines.length) {
        const l = lines[i];
        if (!l.trim()) {
          blockLines.push('');
          i += 1;
          continue;
        }
        const ind = (l.match(/^(\s*)/) || [''])[0].length;
        if (ind === 0) break;
        if (blockIndent === null) blockIndent = ind;
        if (ind < blockIndent) break;
        blockLines.push(l.slice(blockIndent));
        i += 1;
      }
      while (blockLines.length && blockLines[blockLines.length - 1] === '') blockLines.pop();
      let value;
      if (style === '|') {
        value = blockLines.join('\n');
      } else {
        let folded = '';
        for (const cur of blockLines) {
          if (cur === '') {
            folded += '\n';
            continue;
          }
          if (folded && !folded.endsWith('\n') && !folded.endsWith(' ')) folded += ' ';
          folded += cur.trim();
        }
        value = folded;
      }
      data[key] = value.trim();
      continue;
    }
    if (rest === '' || rest === '~' || rest === 'null') {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j += 1;
      if (j < lines.length && /^\s/.test(lines[j])) {
        const first = lines[j].trim();
        const looksNested = /^-(?:\s|$)/.test(first) || /^[A-Za-z0-9_@./-]+\s*:(\s|$)/.test(first);
        if (looksNested) {
          i = j;
          while (i < lines.length && (!lines[i].trim() || /^\s/.test(lines[i]))) i += 1;
          if (!(key in data)) data[key] = null;
          continue;
        }
        const parts = [];
        i = j;
        while (i < lines.length) {
          const l = lines[i];
          if (!l.trim()) {
            i += 1;
            continue;
          }
          if (!/^\s/.test(l)) break;
          parts.push(l.trim());
          i += 1;
        }
        data[key] = parts.join(' ').trim();
        continue;
      }
      data[key] = '';
      i += 1;
      continue;
    }
    const quoted = rest.startsWith("'") || rest.startsWith('"');
    let value = parseYamlScalar(rest);
    i += 1;
    if (!quoted && typeof value === 'string') {
      const continuation = [];
      while (i < lines.length) {
        const l = lines[i];
        if (!l.trim()) break;
        if (!/^\s/.test(l)) break;
        continuation.push(l.trim());
        i += 1;
      }
      if (continuation.length) {
        value = `${value}${value ? ' ' : ''}${continuation.join(' ')}`.trim();
      }
    }
    data[key] = value;
  }
  return data;
}

function parseFrontmatter(text) {
  let source = String(text ?? '');
  if (source.charCodeAt(0) === 0xFEFF) source = source.slice(1);
  const lines = source.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    return { hasFrontmatter: false, hasOpening: false, data: {}, body: source, error: null };
  }
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) {
    return { hasFrontmatter: false, hasOpening: true, data: {}, body: source, error: 'unterminated-frontmatter' };
  }
  const data = parseYamlMappingLines(lines.slice(1, end));
  const body = lines.slice(end + 1).join('\n');
  return { hasFrontmatter: true, hasOpening: true, data, body, error: null };
}

function frontmatterBoolean(value) {
  if (value === true) return true;
  if (value === false) return false;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (['true', 'yes', 'on', '1'].includes(normalized)) return true;
  if (['false', 'no', 'off', '0'].includes(normalized)) return false;
  return undefined;
}

function parseSimpleYaml(text) {
  let source = String(text ?? '');
  if (source.charCodeAt(0) === 0xFEFF) source = source.slice(1);
  return parseYamlMappingLines(source.split(/\r?\n/));
}

function makeRadar(installTier) {
  return {
    reserved: true,
    installState: 'installed',
    installTier,
    sourceUrl: null,
    sourceTrust: 'local-installed',
    fetchedAt: null,
    recommendationState: 'installed',
    lastRecommendedAt: null,
    ignoredAt: null,
  };
}

function makeCard(now, fields) {
  const reasons = uniqueStrings(fields.recommendationReasons ?? []);
  return {
    id: fields.id,
    type: fields.type,
    name: fields.name,
    title: fields.title,
    purpose: fields.purpose,
    triggers: fields.triggers,
    invocation: fields.invocation,
    permissions: fields.permissions,
    sourcePath: fields.sourcePath,
    sourceKind: fields.sourceKind,
    contentHash: fields.contentHash,
    lastVerifiedAt: now,
    verified: true,
    recommendable: reasons.length === 0,
    metadata: { ...fields.metadata, recommendationReasons: reasons },
    radar: makeRadar(fields.installTier),
  };
}

function makeInvalid({ id, type, name, sourcePath, reason, detail }) {
  const out = {};
  if (id) out.id = id;
  out.type = type;
  if (name) out.name = name;
  if (sourcePath) out.sourcePath = sourcePath;
  out.reason = reason;
  if (detail) out.detail = detail;
  return out;
}

function defaultProfileDir(dshHome) {
  const candidates = [];
  if (process.env.DSH_PROFILE_DIR) candidates.push(path.resolve(process.env.DSH_PROFILE_DIR));
  if (process.env.DSH_PROFILE) candidates.push(path.join(dshHome, 'profiles', process.env.DSH_PROFILE));
  candidates.push(path.join(dshHome, 'profiles', 'desktop'));
  const profilesRoot = path.join(dshHome, 'profiles');
  try {
    for (const ent of fs.readdirSync(profilesRoot, { withFileTypes: true }).sort((a, b) => compareStr(a.name, b.name))) {
      if (ent.isDirectory()) candidates.push(path.join(profilesRoot, ent.name));
    }
  } catch {
    // no profiles directory
  }
  const existing = candidates.filter((p) => isDir(p));
  const withModules = existing.find((p) => isDir(path.join(p, 'node_modules')));
  return withModules ?? existing[0] ?? null;
}

function resolveConfig(config = {}) {
  const dshHome = path.resolve(config.dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'));
  const skillRepoDir = path.resolve(config.skillRepoDir ?? path.join(dshHome, 'skill-repo'));
  const sharedToolsDir = path.resolve(config.sharedToolsDir ?? path.join(dshHome, 'shared-tools'));
  const agentsSkillsDir = path.resolve(config.agentsSkillsDir ?? path.join(os.homedir(), '.agents', 'skills'));
  const agentPresetsDir = path.resolve(config.agentPresetsDir ?? path.join(dshHome, '.agent-presets'));
  const dshInstallDir = path.resolve(
    config.dshInstallDir ?? process.env.DSH_INSTALL_DIR ?? path.join(dshHome, 'dsh-install'),
  );
  const readableInstallDir = resolveReadableInstallDir(dshInstallDir);
  let profileDir;
  if (Object.hasOwn(config, 'profileDir')) {
    profileDir = config.profileDir ? path.resolve(config.profileDir) : null;
  } else {
    profileDir = defaultProfileDir(dshHome);
  }
  let builtinPresetDirs;
  if (Array.isArray(config.builtinPresetDirs)) {
    builtinPresetDirs = config.builtinPresetDirs.map((p) => path.resolve(p));
  } else {
    const installBase = readableInstallDir ?? dshInstallDir;
    builtinPresetDirs = [path.resolve(installBase, '../dsh-web-app/presets')];
  }
  let promptTemplateDirs;
  if (Array.isArray(config.promptTemplateDirs)) {
    promptTemplateDirs = config.promptTemplateDirs.map((p) => path.resolve(p));
  } else {
    promptTemplateDirs = [
      path.join(dshHome, 'prompt-templates'),
      path.join(skillRepoDir, 'prompts'),
      path.join(sharedToolsDir, 'prompts'),
    ];
  }
  return {
    dshHome,
    skillRepoDir,
    sharedToolsDir,
    agentsSkillsDir,
    agentPresetsDir,
    dshInstallDir,
    readableInstallDir,
    profileDir,
    builtinPresetDirs,
    promptTemplateDirs,
    pathCommands: config.pathCommands === true,
    nativeToolsSnapshot: config.nativeToolsSnapshot ? path.resolve(config.nativeToolsSnapshot) : null,
  };
}

function skillSourceKind(entry, origin) {
  if (origin === 'repo') return 'repo';
  if (origin === 'external') return 'external';
  return entry?.provenance?.kind === 'plugin' ? 'plugin' : 'dsh-bundled';
}

function resolveSkillEntryPath(entry) {
  const raws = [];
  if (typeof entry?.realPath === 'string' && entry.realPath) raws.push(entry.realPath);
  if (typeof entry?.path === 'string' && entry.path) raws.push(entry.path);
  const prov = entry?.provenance;
  if (prov && typeof prov.archive === 'string' && typeof prov.entry === 'string') {
    const unpacked = replaceAsarArchive(prov.archive);
    raws.push(path.join(unpacked, ...prov.entry.split('/')));
  }
  for (const raw of raws) {
    const resolved = resolveExistingPath(raw);
    if (resolved) return { exists: true, path: resolved };
  }
  const fallback = raws.length ? mapFsPath(raws[0]) : null;
  return { exists: false, path: fallback };
}

function scanSkillDir(rootDir, origin) {
  const base = origin === 'repo' ? path.join(rootDir, 'skills') : rootDir;
  if (!isDir(base)) return [];
  const entries = [];
  for (const ent of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => compareStr(a.name, b.name))) {
    if (ent.name.startsWith('.')) continue;
    const dir = path.join(base, ent.name);
    if (!isDir(dir)) continue;
    const file = path.join(dir, 'SKILL.md');
    if (!isFile(file)) continue;
    entries.push({
      name: ent.name,
      description: '',
      origin,
      layout: 'bundle',
      path: file,
      realPath: file,
      valid: true,
      warnings: [],
      flags: {},
      provenance: { kind: origin, writable: origin === 'repo' },
    });
  }
  return entries;
}

function indexSkills(ctx) {
  const { cfg, now } = ctx;
  const groups = {
    repo: {
      root: cfg.skillRepoDir,
      warnings: [],
      invalidCount: 0,
      count: 0,
    },
    external: {
      root: cfg.agentsSkillsDir,
      warnings: [],
      invalidCount: 0,
      count: 0,
    },
    system: {
      root: cfg.readableInstallDir ?? cfg.dshInstallDir,
      warnings: [],
      invalidCount: 0,
      count: 0,
    },
  };
  const registryPath = path.join(cfg.skillRepoDir, 'registry', 'skills.json');
  let registry = null;
  let registryProblem = null;
  if (isFile(registryPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      if (parsed && typeof parsed === 'object') registry = parsed;
      else registryProblem = 'registry root is not an object';
    } catch (err) {
      registryProblem = `registry parse failed: ${err.message}`;
    }
  } else {
    registryProblem = 'registry/skills.json not found';
  }
  if (registryProblem) {
    groups.repo.warnings.push(registryProblem);
    if (isFile(registryPath)) {
      ctx.invalid.push(makeInvalid({
        type: 'skill',
        sourcePath: safeRealpath(registryPath),
        reason: 'parse-error',
        detail: registryProblem,
      }));
    }
  }

  const processEntry = (entry, forcedOrigin) => {
    if (!entry || typeof entry !== 'object') return;
    const origin = forcedOrigin
      ?? (entry.origin === 'external' ? 'external' : entry.origin === 'system' ? 'system' : 'repo');
    const group = groups[origin];
    group.count += 1;
    const entryName = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : '';
    const resolved = resolveSkillEntryPath(entry);
    if (!resolved.exists) {
      group.invalidCount += 1;
      ctx.invalid.push(makeInvalid({
        id: entryName ? `skill:${origin}:${entryName}` : undefined,
        type: 'skill',
        name: entryName || undefined,
        sourcePath: resolved.path || undefined,
        reason: 'source-missing',
        detail: 'skill file does not exist',
      }));
      return;
    }
    const filePath = resolved.path;
    const registryWarnings = [];
    if (entry.valid === false) registryWarnings.push(`skill ${entryName || path.basename(filePath)}: registry marks valid=false`);
    if (Array.isArray(entry.warnings)) {
      for (const w of entry.warnings) registryWarnings.push(`skill ${entryName || path.basename(filePath)}: ${String(w)}`);
    }
    for (const w of registryWarnings) group.warnings.push(w);

    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      group.invalidCount += 1;
      ctx.invalid.push(makeInvalid({
        id: entryName ? `skill:${origin}:${entryName}` : undefined,
        type: 'skill',
        name: entryName || undefined,
        sourcePath: filePath,
        reason: 'source-missing',
        detail: `cannot read skill file: ${err.message}`,
      }));
      return;
    }

    const fm = parseFrontmatter(text);
    let parsedName = '';
    let parsedDescription = '';
    let fallbackSystemAsset = false;
    if (!fm.hasFrontmatter) {
      if (fm.error) {
        group.invalidCount += 1;
        ctx.invalid.push(makeInvalid({
          id: entryName ? `skill:${origin}:${entryName}` : undefined,
          type: 'skill',
          name: entryName || undefined,
          sourcePath: filePath,
          reason: 'parse-error',
          detail: fm.error,
        }));
        return;
      }
      const allowFallback = origin === 'system' && entry.layout === 'asset';
      if (allowFallback) {
        parsedName = typeof entry.name === 'string' ? entry.name.trim() : '';
        parsedDescription = typeof entry.description === 'string' ? entry.description.trim() : '';
        fallbackSystemAsset = true;
      }
      if (!parsedName || !parsedDescription) {
        group.invalidCount += 1;
        ctx.invalid.push(makeInvalid({
          id: entryName ? `skill:${origin}:${entryName}` : undefined,
          type: 'skill',
          name: entryName || undefined,
          sourcePath: filePath,
          reason: 'parse-error',
          detail: !parsedName ? 'missing frontmatter/name' : 'missing frontmatter/description',
        }));
        return;
      }
    } else {
      parsedName = typeof fm.data.name === 'string' ? fm.data.name.trim() : '';
      parsedDescription = typeof fm.data.description === 'string' ? fm.data.description.trim() : '';
      if (!parsedName || !parsedDescription) {
        group.invalidCount += 1;
        ctx.invalid.push(makeInvalid({
          id: entryName ? `skill:${origin}:${entryName}` : undefined,
          type: 'skill',
          name: entryName || undefined,
          sourcePath: filePath,
          reason: 'parse-error',
          detail: !parsedName ? 'frontmatter missing name' : 'frontmatter missing description',
        }));
        return;
      }
    }

    if (origin !== 'system') {
      const dirName = path.basename(path.dirname(filePath));
      if (dirName !== parsedName) {
        group.invalidCount += 1;
        ctx.invalid.push(makeInvalid({
          id: entryName ? `skill:${origin}:${entryName}` : undefined,
          type: 'skill',
          name: entryName || parsedName,
          sourcePath: filePath,
          reason: 'name-mismatch',
          detail: `directory "${dirName}" does not match frontmatter name "${parsedName}"`,
        }));
        return;
      }
    }

    const registryFlags = entry.flags && typeof entry.flags === 'object' ? entry.flags : {};
    const frontmatterDisable = frontmatterBoolean(fm.data['disable-model-invocation'])
      ?? frontmatterBoolean(fm.data.disableModelInvocation)
      ?? false;
    const frontmatterUserInvocable = frontmatterBoolean(fm.data['user-invocable'])
      ?? frontmatterBoolean(fm.data.userInvocable);
    const disableModelInvocation = registryFlags.disableModelInvocation === true || frontmatterDisable;
    const modelInvocable = typeof registryFlags.modelInvocable === 'boolean'
      ? registryFlags.modelInvocable
      : !disableModelInvocation;
    const userInvocable = typeof registryFlags.userInvocable === 'boolean'
      ? registryFlags.userInvocable
      : frontmatterUserInvocable !== false;
    const argumentHint = typeof fm.data['argument-hint'] === 'string' && fm.data['argument-hint'].trim()
      ? fm.data['argument-hint'].trim()
      : null;
    const flags = {
      disableModelInvocation,
      userInvocable,
      modelInvocable,
      argumentHint,
    };
    const writable = origin === 'repo';
    const recommendationReasons = [];
    if (!modelInvocable && !userInvocable) recommendationReasons.push('not-invocable');
    const permissions = [writable ? 'writable' : 'read-only'];
    if (disableModelInvocation) {
      permissions.push('non-model-invocable');
    }
    if (userInvocable) {
      permissions.push('user-invocable');
    } else {
      permissions.push('model-only-invocation');
    }
    if (userInvocable && !modelInvocable) {
      permissions.push('user-only-invocation', 'requires-user-manual-invocation');
    }
    const metadata = {
      origin,
      writable,
      flags,
      invocationPolicy: { modelInvocable, userInvocable },
      argumentHint,
      layout: entry.layout ?? 'bundle',
      package: entry.provenance?.package ?? null,
      skillDir: path.dirname(filePath),
    };
    if (registryWarnings.length) metadata.registryWarnings = registryWarnings.slice();
    if (fallbackSystemAsset) metadata.systemAssetFallback = true;
    const title = typeof fm.data.title === 'string' && fm.data.title.trim()
      ? fm.data.title.trim()
      : parsedName;
    ctx.cards.push(makeCard(now, {
      id: `skill:${origin}:${parsedName}`,
      type: 'skill',
      name: parsedName,
      title,
      purpose: truncate(parsedDescription, 240),
      triggers: [parsedName],
      invocation: userInvocable
        ? `/${parsedName}`
        : modelInvocable
          ? `skill tool: skill(name="${parsedName}")`
          : `unavailable: ${parsedName}`,
      permissions,
      sourcePath: filePath,
      sourceKind: skillSourceKind(entry, origin),
      contentHash: hashSkillSource(filePath),
      installTier: origin === 'system' ? 'system' : 'text-asset',
      metadata,
      recommendationReasons,
    }));
  };

  if (registry) {
    const skills = Array.isArray(registry.skills) ? registry.skills : [];
    for (const entry of skills) {
      const origin = entry?.origin === 'external' ? 'external' : entry?.origin === 'system' ? 'system' : 'repo';
      processEntry(entry, origin);
    }
    const systemSkills = Array.isArray(registry.systemSkills) ? registry.systemSkills : [];
    for (const entry of systemSkills) processEntry(entry, 'system');
  } else {
    for (const entry of scanSkillDir(cfg.skillRepoDir, 'repo')) processEntry(entry, 'repo');
    for (const entry of scanSkillDir(cfg.agentsSkillsDir, 'external')) processEntry(entry, 'external');
  }

  for (const origin of ['repo', 'external', 'system']) {
    const group = groups[origin];
    const rootExists = isDir(group.root);
    const rootPath = path.resolve(group.root);
    const warnings = group.warnings.slice();
    if (!rootExists) warnings.push(`source root not found: ${rootPath}`);
    let status;
    if (!rootExists && group.count === 0) status = 'missing';
    else if (!rootExists || group.invalidCount > 0 || warnings.length > 0) status = 'partial';
    else status = 'ok';
    ctx.sources.push({
      type: 'skill',
      root: rootPath,
      status,
      count: group.count,
      warnings,
    });
  }
}

function validateSharedToolDirectory({ toolDir, name, registryEntry, sharedToolsDir }) {
  const errors = [];
  let manifest = null;
  const manifestPath = path.join(toolDir, 'manifest.json');
  if (!isFile(manifestPath)) {
    errors.push({ reason: 'parse-error', detail: 'manifest.json not found' });
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed;
      else errors.push({ reason: 'parse-error', detail: 'manifest.json root is not an object' });
    } catch (err) {
      errors.push({ reason: 'parse-error', detail: `manifest.json parse failed: ${err.message}` });
    }
  }
  if (manifest) {
    if (typeof manifest.name !== 'string' || manifest.name !== name) {
      errors.push({
        reason: 'name-mismatch',
        detail: `manifest name "${manifest.name ?? ''}" does not match "${name}"`,
      });
    }
    const status = manifest.status ?? registryEntry?.status;
    if (status !== 'active') {
      errors.push({ reason: 'entry-invalid', detail: `status is not active: ${status ?? 'missing'}` });
    }
    const entries = [];
    if (registryEntry && registryEntry.entry !== undefined) {
      entries.push({ label: 'registry.entry', value: registryEntry.entry, base: sharedToolsDir ?? path.dirname(toolDir) });
    }
    if (manifest.entry !== undefined) {
      entries.push({ label: 'manifest.entry', value: manifest.entry, base: toolDir });
    }
    if (entries.length === 0) {
      errors.push({ reason: 'entry-invalid', detail: 'no entry declared in registry or manifest' });
    }
    for (const item of entries) {
      if (typeof item.value !== 'string' || !item.value.trim()) {
        errors.push({ reason: 'entry-invalid', detail: `${item.label} is not a non-empty string` });
        continue;
      }
      let candidate = path.resolve(item.base, item.value);
      if (!isInside(toolDir, candidate)) {
        const alternate = path.resolve(toolDir, item.value);
        if (isInside(toolDir, alternate) && fs.existsSync(alternate)) candidate = alternate;
      }
      if (!isInside(toolDir, candidate)) {
        errors.push({ reason: 'entry-invalid', detail: `${item.label} is outside the tool directory: ${item.value}` });
      } else if (!fs.existsSync(candidate)) {
        errors.push({ reason: 'entry-invalid', detail: `${item.label} does not exist: ${item.value}` });
      }
    }
    if (registryEntry && registryEntry.invoke !== undefined && !Array.isArray(registryEntry.invoke)) {
      errors.push({ reason: 'entry-invalid', detail: 'registry invoke is not an array' });
    }
    if (manifest.invoke === undefined || !Array.isArray(manifest.invoke)) {
      errors.push({ reason: 'entry-invalid', detail: 'manifest invoke is not an array' });
    }
    if (manifest.selfcheck === undefined || !Array.isArray(manifest.selfcheck)) {
      errors.push({ reason: 'entry-invalid', detail: 'manifest selfcheck is not an array' });
    }
  }
  return { ok: errors.length === 0, errors, manifest };
}

function sharedToolInvocation(registryTool, manifest, name) {
  const source = Array.isArray(registryTool?.invoke) && registryTool.invoke.length > 0
    ? registryTool.invoke
    : (Array.isArray(manifest?.invoke) ? manifest.invoke : []);
  const parts = source.map((token, index) => {
    let value = String(token);
    if (
      index === 1
      && typeof token === 'string'
      && !path.isAbsolute(token)
      && !token.startsWith('tools/')
      && !token.startsWith('./')
    ) {
      value = `tools/${name}/${token}`;
    }
    return value;
  });
  if (parts.length === 0) return `node tools/${name}/${manifest?.entry ?? 'main.mjs'}`;
  return `${parts.join(' ')} ...`;
}

function indexSharedTools(ctx) {
  const { cfg, now } = ctx;
  const root = cfg.sharedToolsDir;
  const rootExists = isDir(root);
  const warnings = [];
  let processed = 0;
  let invalidCount = 0;
  const pushInvalid = (entry) => {
    invalidCount += 1;
    ctx.invalid.push(makeInvalid(entry));
  };

  if (!rootExists) {
    warnings.push(`source root not found: ${path.resolve(root)}`);
    ctx.sources.push({
      type: 'shared-tool',
      root: path.resolve(root),
      status: 'missing',
      count: 0,
      warnings,
    });
    return;
  }

  const registryPath = path.join(root, 'registry.json');
  let registryTools = [];
  if (isFile(registryPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      if (parsed && Array.isArray(parsed.tools)) registryTools = parsed.tools;
      else {
        warnings.push('registry.json has no tools[] array');
        pushInvalid({
          type: 'shared-tool',
          sourcePath: safeRealpath(registryPath),
          reason: 'parse-error',
          detail: 'registry.json has no tools[] array',
        });
      }
    } catch (err) {
      warnings.push(`registry.json parse failed: ${err.message}`);
      pushInvalid({
        type: 'shared-tool',
        sourcePath: safeRealpath(registryPath),
        reason: 'parse-error',
        detail: `registry.json parse failed: ${err.message}`,
      });
    }
  } else {
    warnings.push('registry.json not found');
  }

  const toolsRoot = path.join(root, 'tools');
  const registeredNames = new Set();
  for (const tool of registryTools) {
    processed += 1;
    const name = tool && typeof tool.name === 'string' ? tool.name.trim() : '';
    if (!name) {
      pushInvalid({
        type: 'shared-tool',
        sourcePath: safeRealpath(registryPath),
        reason: 'parse-error',
        detail: 'registry.json tools[] entry is missing name',
      });
      continue;
    }
    if (registeredNames.has(name)) {
      pushInvalid({
        id: `tool:shared:${name}`,
        type: 'shared-tool',
        name,
        sourcePath: safeRealpath(registryPath),
        reason: 'duplicate-id',
        detail: `duplicate registry entry for shared tool ${name}`,
      });
      continue;
    }
    registeredNames.add(name);
    const toolDirRaw = path.join(toolsRoot, name);
    if (!isDir(toolDirRaw)) {
      pushInvalid({
        id: `tool:shared:${name}`,
        type: 'shared-tool',
        name,
        sourcePath: path.resolve(toolDirRaw),
        reason: 'source-missing',
        detail: 'tool directory not found',
      });
      continue;
    }
    const toolDir = safeRealpath(toolDirRaw);
    const validation = validateSharedToolDirectory({
      toolDir,
      name,
      registryEntry: tool,
      sharedToolsDir: root,
    });
    if (!validation.ok) {
      pushInvalid({
        id: `tool:shared:${name}`,
        type: 'shared-tool',
        name,
        sourcePath: toolDir,
        reason: validation.errors[0].reason,
        detail: validation.errors.map((e) => e.detail).join('; '),
      });
      continue;
    }
    const manifest = validation.manifest;
    const tags = Array.isArray(tool.tags) ? tool.tags.filter((t) => typeof t === 'string') : [];
    const invoke = Array.isArray(manifest.invoke) ? manifest.invoke.slice() : [];
    const envVars = Array.isArray(manifest.envVars) ? manifest.envVars.slice() : [];
    const dependencies = Array.isArray(manifest.dependencies) ? manifest.dependencies.slice() : [];
    const permissions = Array.isArray(manifest.permissions) && manifest.permissions.length
      ? manifest.permissions.filter((p) => typeof p === 'string')
      : ['registered-shared-tool'];
    const description = manifest.description ?? tool.description ?? '';
    ctx.cards.push(makeCard(now, {
      id: `tool:shared:${name}`,
      type: 'shared-tool',
      name,
      title: typeof manifest.title === 'string' && manifest.title.trim() ? manifest.title.trim() : name,
      purpose: truncate(description, 240) || name,
      triggers: uniqueStrings([name, ...tags]),
      invocation: sharedToolInvocation(tool, manifest, name),
      permissions,
      sourcePath: toolDir,
      sourceKind: 'local',
      contentHash: hashDirectory(toolDir),
      installTier: 'system',
      metadata: {
        version: manifest.version ?? tool.version ?? null,
        runtime: manifest.runtime ?? tool.runtime ?? null,
        entry: tool.entry ?? manifest.entry ?? null,
        invoke,
        selfcheck: Array.isArray(manifest.selfcheck) ? manifest.selfcheck.slice() : [],
        envVars,
        dependencies,
        tags,
        registered: true,
      },
      recommendationReasons: [],
    }));
  }

  if (isDir(toolsRoot)) {
    const dirs = fs.readdirSync(toolsRoot, { withFileTypes: true })
      .filter((ent) => !ent.name.startsWith('.'))
      .map((ent) => ent.name)
      .sort(compareStr);
    for (const dirName of dirs) {
      const dirPath = path.join(toolsRoot, dirName);
      if (!isDir(dirPath)) continue;
      if (registeredNames.has(dirName)) continue;
      processed += 1;
      pushInvalid({
        id: `tool:shared:${dirName}`,
        type: 'shared-tool',
        name: dirName,
        sourcePath: safeRealpath(dirPath),
        reason: 'unregistered',
        detail: 'tool directory is not listed in registry.json tools[]',
      });
    }
  }

  const status = warnings.length > 0 || invalidCount > 0 ? 'partial' : 'ok';
  ctx.sources.push({
    type: 'shared-tool',
    root: path.resolve(root),
    status,
    count: processed,
    warnings,
  });
}

function listPackageDirs(nodeModulesDir) {
  if (!isDir(nodeModulesDir)) return [];
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(nodeModulesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => compareStr(a.name, b.name));
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(nodeModulesDir, ent.name);
    if (!isDir(full)) continue;
    if (ent.name.startsWith('@')) {
      let scoped = [];
      try {
        scoped = fs.readdirSync(full, { withFileTypes: true });
      } catch {
        scoped = [];
      }
      scoped.sort((a, b) => compareStr(a.name, b.name));
      for (const inner of scoped) {
        if (inner.name.startsWith('.')) continue;
        const innerFull = path.join(full, inner.name);
        if (isDir(innerFull)) out.push(innerFull);
      }
    } else {
      out.push(full);
    }
  }
  return out;
}

function readJsonSafe(filePath) {
  if (!isFile(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function loadProfilePlugins(ctx) {
  if (ctx._profilePlugins) return ctx._profilePlugins;
  const plugins = [];
  const profileDir = ctx.cfg.profileDir;
  if (profileDir && isDir(profileDir)) {
    const nodeModules = path.join(profileDir, 'node_modules');
    const seen = new Set();
    for (const pkgDirRaw of listPackageDirs(nodeModules)) {
      const dir = safeRealpath(pkgDirRaw);
      if (seen.has(dir)) continue;
      seen.add(dir);
      const packageJson = readJsonSafe(path.join(dir, 'package.json'));
      const packageName = packageJson && typeof packageJson.name === 'string'
        ? packageJson.name
        : path.relative(nodeModules, pkgDirRaw).split(path.sep).join('/');
      const dshPlugin = readJsonSafe(path.join(dir, 'dsh-plugin.json'));
      const presetsDirRaw = path.join(dir, 'presets');
      const hasPresets = isDir(presetsDirRaw);
      let presetPatchFiles = [];
      let presetDirNames = [];
      if (hasPresets) {
        try {
          const entries = fs.readdirSync(presetsDirRaw, { withFileTypes: true })
            .filter((e) => !e.name.startsWith('.'))
            .sort((a, b) => compareStr(a.name, b.name));
          for (const e of entries) {
            const full = path.join(presetsDirRaw, e.name);
            if (e.name.endsWith('.patch.yml') && isFile(full)) presetPatchFiles.push(full);
            else if (isDir(full)) presetDirNames.push(e.name);
          }
        } catch {
          presetPatchFiles = [];
          presetDirNames = [];
        }
      }
      const promptsDirRaw = path.join(dir, 'prompts');
      const hasPrompts = isDir(promptsDirRaw);
      let promptFiles = [];
      if (hasPrompts) {
        try {
          promptFiles = fs.readdirSync(promptsDirRaw, { withFileTypes: true })
            .filter((e) => !e.name.startsWith('.') && e.name.toLowerCase().endsWith('.md') && isFile(path.join(promptsDirRaw, e.name)))
            .map((e) => path.join(promptsDirRaw, e.name))
            .sort(compareStr);
        } catch {
          promptFiles = [];
        }
      }
      plugins.push({
        dir,
        packageName,
        packageJson,
        dshPlugin,
        presetsDir: hasPresets ? presetsDirRaw : null,
        presetPatchFiles,
        presetDirNames,
        promptsDir: hasPrompts ? promptsDirRaw : null,
        promptFiles,
      });
    }
  }
  ctx._profilePlugins = plugins;
  return plugins;
}

function resolveCatalogPath(cfg, options) {
  if (typeof options.toolCatalogPath === 'string' && options.toolCatalogPath.trim()) {
    return path.resolve(options.toolCatalogPath);
  }
  const installBase = cfg.readableInstallDir ?? cfg.dshInstallDir;
  return path.join(installBase, 'docs', 'tool-catalog.md');
}

function parseCatalogPackageMap(text) {
  const map = new Map();
  const lines = String(text).split(/\r?\n/);
  let inSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+Tool Package Map\s*$/.test(trimmed)) {
      inSection = true;
      continue;
    }
    if (!inSection) continue;
    if (/^##\s+/.test(trimmed)) break;
    if (!trimmed.startsWith('|')) continue;
    const rawCells = trimmed.split('|');
    if (rawCells[0] === '') rawCells.shift();
    if (rawCells[rawCells.length - 1] === '') rawCells.pop();
    const cells = rawCells.map((c) => c.trim());
    if (cells.length < 2) continue;
    const pkgMatch = cells[0].match(/^`([^`]+)`$/);
    if (!pkgMatch) continue;
    const packageName = pkgMatch[1];
    const names = [...cells[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    for (const name of names) {
      if (!map.has(name)) map.set(name, packageName);
    }
  }
  return map;
}

function findCatalogPackageDir(cfg, packageName) {
  const installBase = cfg.readableInstallDir ?? cfg.dshInstallDir;
  const candidates = [];
  let cur = installBase;
  while (cur) {
    if (path.basename(cur) === 'node_modules') {
      candidates.push(path.join(cur, packageName));
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  candidates.push(path.join(installBase, 'node_modules', packageName));
  for (const candidate of candidates) {
    if (isDir(candidate)) return safeRealpath(candidate);
  }
  return null;
}

function collectContributionTools(value, out) {
  if (value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectContributionTools(item, out);
    return;
  }
  if (typeof value !== 'object') return;
  const prefix = typeof value.publicPrefix === 'string' ? value.publicPrefix : '';
  if (Array.isArray(value.tools)) {
    for (const tool of value.tools) {
      if (typeof tool === 'string') out.push({ tool, prefix });
    }
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === 'tools') continue;
    if (child && typeof child === 'object') collectContributionTools(child, out);
  }
}

function findPluginForTool(plugins, toolName) {
  for (const plugin of plugins) {
    const contributes = plugin.dshPlugin?.contributes;
    if (contributes && typeof contributes === 'object') {
      const contributed = [];
      collectContributionTools(contributes['x-tool-namespaces'], contributed);
      collectContributionTools(contributes['x-components'], contributed);
      for (const item of contributed) {
        if (item.tool === toolName) return plugin;
        if (item.prefix && `${item.prefix}${item.tool}` === toolName) return plugin;
      }
    }
    const pkgName = plugin.packageName;
    if (typeof pkgName === 'string' && pkgName) {
      const base = pkgName
        .replace(/^@[^/]+\//, '')
        .replace(/^dsh-/i, '')
        .replace(/-/g, '_');
      if (base && toolName.startsWith(`${base}_`)) return plugin;
    }
  }
  return null;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function searchInstalledLib(cfg, toolName) {
  const installBase = cfg.readableInstallDir ?? cfg.dshInstallDir;
  let nodeModulesRoot = null;
  let cur = installBase;
  while (cur) {
    if (path.basename(cur) === 'node_modules') {
      nodeModulesRoot = cur;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!nodeModulesRoot) nodeModulesRoot = path.join(installBase, 'node_modules');
  const packageDirs = [];
  const seen = new Set();
  for (const dir of [installBase, ...listPackageDirs(nodeModulesRoot)]) {
    const canonical = safeRealpath(dir);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    if (isDir(canonical)) packageDirs.push(canonical);
  }
  const pattern = new RegExp(`name\\s*:\\s*['"]${escapeRegExp(toolName)}['"]`);
  for (const pkgDir of packageDirs) {
    const libDir = path.join(pkgDir, 'lib');
    if (!isDir(libDir)) continue;
    let files;
    try {
      files = fs.readdirSync(libDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.') && e.name.endsWith('.js') && isFile(path.join(libDir, e.name)))
        .map((e) => e.name)
        .sort(compareStr);
    } catch {
      continue;
    }
    for (const fileName of files) {
      const full = path.join(libDir, fileName);
      let text;
      try {
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      if (pattern.test(text)) {
        const pkg = readJsonSafe(path.join(pkgDir, 'package.json'));
        const packageName = pkg && typeof pkg.name === 'string' ? pkg.name : path.basename(pkgDir);
        return { file: safeRealpath(full), packageName };
      }
    }
  }
  return null;
}

function summarizeParameters(parameters) {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return 'type: unknown';
  }
  const props = parameters.properties && typeof parameters.properties === 'object' && !Array.isArray(parameters.properties)
    ? parameters.properties
    : null;
  if (props) {
    const required = Array.isArray(parameters.required) ? parameters.required : [];
    const parts = Object.keys(props).map((key) => {
      const prop = props[key];
      const type = prop && typeof prop === 'object' && typeof prop.type === 'string' ? prop.type : 'any';
      return `${key}${required.includes(key) ? ' (required)' : ''}: ${type}`;
    });
    return truncate(`properties: ${parts.join(', ')}`, 240);
  }
  return truncate(`type: ${typeof parameters.type === 'string' ? parameters.type : 'object'}`, 240);
}

function hashNativeDefinition(def) {
  const canonical = stableStringify({
    name: def.name,
    description: def.description,
    parameters: def.parameters,
  });
  return `sha256:${sha256Hex(Buffer.from(canonical, 'utf8'))}`;
}

function indexNativeTools(ctx) {
  const { cfg, options, now } = ctx;
  const root = cfg.readableInstallDir ?? cfg.dshInstallDir;
  const nativeTools = options.nativeTools;
  if (!Array.isArray(nativeTools)) {
    ctx.sources.push({
      type: 'native-tool',
      root: path.resolve(root),
      status: 'missing',
      count: 0,
      warnings: ['nativeTools not provided; native tools were skipped'],
    });
    return;
  }
  const warnings = [];
  let processed = 0;
  let invalidCount = 0;
  let catalogMap = new Map();
  let catalogExists = false;
  const catalogPath = resolveCatalogPath(cfg, options);
  if (catalogPath && isFile(catalogPath)) {
    catalogExists = true;
    try {
      catalogMap = parseCatalogPackageMap(fs.readFileSync(catalogPath, 'utf8'));
    } catch (err) {
      warnings.push(`tool catalog parse failed: ${err.message}`);
    }
  }
  const plugins = loadProfilePlugins(ctx);
  const catalogReal = catalogExists ? safeRealpath(catalogPath) : null;

  for (const tool of nativeTools) {
    processed += 1;
    if (!tool || typeof tool !== 'object') {
      invalidCount += 1;
      ctx.invalid.push(makeInvalid({
        type: 'native-tool',
        reason: 'parse-error',
        detail: 'native tool entry is not an object',
      }));
      continue;
    }
    const name = typeof tool.name === 'string' ? tool.name.trim() : '';
    const description = typeof tool.description === 'string' ? tool.description.trim() : '';
    const parameters = tool.parameters;
    const missing = [];
    if (!name) missing.push('name');
    if (!description) missing.push('description');
    if (parameters === undefined || parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
      missing.push('parameters');
    }
    if (missing.length > 0) {
      invalidCount += 1;
      ctx.invalid.push(makeInvalid({
        id: name ? `tool:native:${name}` : undefined,
        type: 'native-tool',
        name: name || undefined,
        sourcePath: typeof tool.sourcePath === 'string' && tool.sourcePath ? mapFsPath(tool.sourcePath) ?? undefined : undefined,
        reason: 'parse-error',
        detail: `native tool definition is missing or has invalid fields: ${missing.join(', ')}`,
      }));
      continue;
    }

    let resolved = null;
    if (typeof tool.sourcePath === 'string' && tool.sourcePath.trim()) {
      const explicit = resolveExistingPath(tool.sourcePath);
      if (explicit) {
        resolved = { sourcePath: explicit, sourceKind: 'runtime', metadata: {} };
      }
    }
    if (!resolved) {
      const pkg = catalogMap.get(name);
      if (pkg) {
        const packageDir = findCatalogPackageDir(cfg, pkg);
        if (packageDir) {
          const meta = { packageName: pkg };
          if (catalogReal) meta.catalogPath = catalogReal;
          resolved = { sourcePath: packageDir, sourceKind: 'dsh-bundled', metadata: meta };
        }
      }
    }
    if (!resolved) {
      const plugin = findPluginForTool(plugins, name);
      if (plugin) {
        resolved = {
          sourcePath: plugin.dir,
          sourceKind: 'plugin',
          metadata: { packageName: plugin.packageName },
        };
      }
    }
    if (!resolved) {
      const found = searchInstalledLib(cfg, name);
      if (found) {
        resolved = {
          sourcePath: found.file,
          sourceKind: 'dsh-bundled',
          metadata: { packageName: found.packageName },
        };
      }
    }
    if (!resolved && catalogReal) {
      resolved = {
        sourcePath: catalogReal,
        sourceKind: 'dsh-bundled',
        metadata: { catalogPath: catalogReal },
      };
    }
    if (!resolved) {
      invalidCount += 1;
      ctx.invalid.push(makeInvalid({
        id: `tool:native:${name}`,
        type: 'native-tool',
        name,
        reason: 'source-missing',
        detail: 'native tool source could not be resolved from sourcePath, catalog package map, profile plugins, installed lib files, or catalog file',
      }));
      continue;
    }

    const metadata = {
      ...resolved.metadata,
      parametersSummary: summarizeParameters(parameters),
    };
    ctx.cards.push(makeCard(now, {
      id: `tool:native:${name}`,
      type: 'native-tool',
      name,
      title: typeof tool.title === 'string' && tool.title.trim() ? tool.title.trim() : name,
      purpose: truncate(description, 240),
      triggers: [name],
      invocation: `native tool call: ${name}`,
      permissions: ['runtime-provided'],
      sourcePath: resolved.sourcePath,
      sourceKind: resolved.sourceKind,
      contentHash: hashNativeDefinition({ name, description, parameters }),
      installTier: 'system',
      metadata,
      recommendationReasons: [],
    }));
  }

  const status = warnings.length > 0 || invalidCount > 0 ? 'partial' : 'ok';
  ctx.sources.push({
    type: 'native-tool',
    root: path.resolve(root),
    status,
    count: processed,
    warnings,
  });
}

function indentOf(line) {
  return (line.match(/^(\s*)/) || [''])[0].length;
}

function dedentLines(lines, baseIndent) {
  return lines.map((line) => {
    if (!line.trim()) return '';
    const ind = indentOf(line);
    return ind >= baseIndent ? line.slice(baseIndent) : line;
  });
}

function extractPresetDeclarations(text) {
  let source = String(text ?? '');
  if (source.charCodeAt(0) === 0xFEFF) source = source.slice(1);
  const lines = source.split(/\r?\n/);
  const declarations = [];
  const nameLineRe = /^(\s*)name\s*:\s*(['"]?)@deepseek-ai\/dsh-agent-preset\2\s*(?:#.*)?$/;
  const processedRows = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(nameLineRe);
    if (!match) continue;
    const nameIndent = match[1].length;
    let rowStart = i;
    let rowIndent = Math.max(0, nameIndent - 2);
    for (let j = i - 1; j >= 0; j -= 1) {
      const line = lines[j];
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const ind = indentOf(line);
      if (ind < nameIndent && /^\s*-\s+/.test(line)) {
        rowStart = j;
        rowIndent = ind;
        break;
      }
      if (ind < nameIndent) {
        rowStart = j + 1;
        rowIndent = nameIndent;
        break;
      }
    }
    let rowEnd = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const ind = indentOf(line);
      if (ind <= rowIndent && (/^\s*-\s/.test(line) || ind < rowIndent)) {
        rowEnd = j;
        break;
      }
    }
    const rowKey = `${rowStart}:${rowEnd}`;
    if (processedRows.has(rowKey)) continue;
    processedRows.add(rowKey);

    let configLine = -1;
    let configIndent = -1;
    for (let j = rowStart; j < rowEnd; j += 1) {
      const line = lines[j];
      if (!line.trim()) continue;
      const cm = line.match(/^(\s*)config\s*:\s*$/);
      if (cm && cm[1].length > rowIndent) {
        configLine = j;
        configIndent = cm[1].length;
        break;
      }
    }
    if (configLine < 0) {
      declarations.push({ error: 'preset declaration has no config block' });
      continue;
    }
    let blockEnd = configLine + 1;
    while (blockEnd < rowEnd) {
      const line = lines[blockEnd];
      if (!line.trim() || line.trim().startsWith('#')) {
        blockEnd += 1;
        continue;
      }
      if (indentOf(line) <= configIndent) break;
      blockEnd += 1;
    }
    const blockLines = lines.slice(configLine + 1, blockEnd);
    let childIndent = null;
    for (const line of blockLines) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const ind = indentOf(line);
      if (ind > configIndent && (childIndent === null || ind < childIndent)) childIndent = ind;
    }
    let configData = {};
    if (childIndent !== null) {
      configData = parseYamlMappingLines(dedentLines(blockLines, childIndent));
    }
    const id = typeof configData.id === 'string' ? configData.id.trim() : '';
    if (!id) {
      declarations.push({ error: 'preset config missing id' });
      continue;
    }
    declarations.push({
      id,
      name: typeof configData.name === 'string' ? configData.name.trim() : '',
      description: typeof configData.description === 'string' ? configData.description.trim() : '',
      order: typeof configData.order === 'number' ? configData.order : null,
    });
  }
  return declarations;
}

function readLocalPresetRecord(dirRaw, id) {
  const dir = safeRealpath(dirRaw);
  const presetYml = path.join(dir, 'preset.yml');
  const agentCordis = path.join(dir, 'agent.cordis.yml');
  if (!isFile(presetYml)) {
    return { state: 'invalid', id, dir, reason: 'source-missing', detail: 'preset.yml not found' };
  }
  if (!isFile(agentCordis)) {
    return { state: 'invalid', id, dir, reason: 'entry-invalid', detail: 'agent.cordis.yml not found' };
  }
  let text;
  try {
    text = fs.readFileSync(presetYml, 'utf8');
  } catch (err) {
    return { state: 'invalid', id, dir, reason: 'parse-error', detail: `preset.yml read failed: ${err.message}` };
  }
  const data = parseSimpleYaml(text);
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name) {
    return { state: 'invalid', id, dir, reason: 'parse-error', detail: 'preset.yml missing name' };
  }
  const description = typeof data.description === 'string' ? data.description.trim() : '';
  const order = typeof data.order === 'number' ? data.order : null;
  return {
    state: 'ok',
    id,
    dir,
    ymlName: name,
    description,
    order,
    presetYml: safeRealpath(presetYml),
    agentCordis: safeRealpath(agentCordis),
  };
}

function localPresetDeclared(cfg, id) {
  const file = path.join(cfg.dshHome, id, 'preset-declare.json');
  const data = readJsonSafe(file);
  if (!data) return false;
  if (data.ok !== true || data.phase !== 'registered') return false;
  if (data.id !== undefined && data.id !== id) return false;
  return true;
}

function createPatchPresetCard(ctx, decl, patchFile, sourceKind, pluginName) {
  const title = decl.name || decl.id;
  const metadata = {
    order: decl.order,
    local: false,
    registration: 'registered',
  };
  if (sourceKind === 'builtin') metadata.builtin = true;
  if (sourceKind === 'plugin') metadata.plugin = pluginName;
  const permissions = ['read-only', sourceKind];
  const fallbackPurpose = sourceKind === 'builtin'
    ? `Builtin agent preset ${decl.id}`
    : `Plugin agent preset ${decl.id}`;
  ctx.cards.push(makeCard(ctx.now, {
    id: `preset:${decl.id}`,
    type: 'preset',
    name: decl.id,
    title,
    purpose: truncate(decl.description, 240) || fallbackPurpose,
    triggers: uniqueStrings([decl.id, title]),
    invocation: `agent preset: ${decl.id}`,
    permissions,
    sourcePath: patchFile,
    sourceKind,
    contentHash: hashFileBytes(patchFile),
    installTier: 'text-asset',
    metadata,
    recommendationReasons: [],
  }));
}

function indexPresets(ctx) {
  const { cfg, now, options } = ctx;
  const inferredRegistered = new Set();
  const pushPresetInvalid = (entry) => ctx.invalid.push(makeInvalid({
    type: 'preset',
    ...entry,
  }));

  const localRecords = [];
  const localDir = cfg.agentPresetsDir;
  const localExists = isDir(localDir);
  let localProcessed = 0;
  let localInvalid = 0;
  if (localExists) {
    let entries = [];
    try {
      entries = fs.readdirSync(localDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.') && isDir(path.join(localDir, e.name)))
        .map((e) => e.name)
        .sort(compareStr);
    } catch {
      entries = [];
    }
    for (const dirName of entries) {
      localProcessed += 1;
      const record = readLocalPresetRecord(path.join(localDir, dirName), dirName);
      localRecords.push(record);
      if (record.state === 'invalid') localInvalid += 1;
    }
  }

  // Builtin presets from dsh-web-app style packages.
  for (const builtinDirRaw of cfg.builtinPresetDirs) {
    const dir = path.resolve(builtinDirRaw);
    if (!isDir(dir)) {
      ctx.sources.push({
        type: 'preset',
        root: dir,
        status: 'missing',
        count: 0,
        warnings: [`source root not found: ${dir}`],
      });
      continue;
    }
    const root = safeRealpath(dir);
    const warnings = [];
    let processed = 0;
    let invalidCount = 0;
    const pkgJsonPath = path.join(path.dirname(dir), 'package.json');
    const pkg = readJsonSafe(pkgJsonPath);
    let patchFiles = [];
    if (!pkg) {
      warnings.push(`builtin preset package.json not found or unreadable: ${pkgJsonPath}; scanned presets directory`);
      try {
        patchFiles = fs.readdirSync(dir, { withFileTypes: true })
          .filter((e) => !e.name.startsWith('.') && e.name.endsWith('.patch.yml') && isFile(path.join(dir, e.name)))
          .map((e) => path.join(dir, e.name))
          .sort(compareStr);
      } catch {
        patchFiles = [];
      }
    } else {
      const patchList = pkg?.dsh?.bundle?.patch;
      if (Array.isArray(patchList)) {
        const pkgRoot = path.dirname(dir);
        for (const rel of patchList) {
          if (typeof rel !== 'string') continue;
          let resolved = path.resolve(pkgRoot, rel);
          if (!isInside(dir, resolved) || !isFile(resolved)) {
            const alternate = path.resolve(dir, rel);
            if (isInside(dir, alternate) && isFile(alternate)) resolved = alternate;
          }
          if (!isInside(dir, resolved)) continue;
          if (isFile(resolved) && !patchFiles.includes(resolved)) patchFiles.push(resolved);
        }
        patchFiles.sort(compareStr);
      } else {
        warnings.push(`builtin package.json has no dsh.bundle.patch list: ${pkgJsonPath}`);
        try {
          patchFiles = fs.readdirSync(dir, { withFileTypes: true })
            .filter((e) => !e.name.startsWith('.') && e.name.endsWith('.patch.yml') && isFile(path.join(dir, e.name)))
            .map((e) => path.join(dir, e.name))
            .sort(compareStr);
        } catch {
          patchFiles = [];
        }
      }
    }
    for (const patchRaw of patchFiles) {
      const patchFile = safeRealpath(patchRaw);
      let text;
      try {
        text = fs.readFileSync(patchFile, 'utf8');
      } catch (err) {
        invalidCount += 1;
        pushPresetInvalid({
          sourcePath: patchFile,
          reason: 'parse-error',
          detail: `cannot read builtin preset patch: ${err.message}`,
        });
        continue;
      }
      const decls = extractPresetDeclarations(text);
      for (const decl of decls) {
        processed += 1;
        if (decl.error) {
          invalidCount += 1;
          pushPresetInvalid({
            sourcePath: patchFile,
            reason: 'parse-error',
            detail: decl.error,
          });
          continue;
        }
        inferredRegistered.add(decl.id);
        createPatchPresetCard(ctx, decl, patchFile, 'builtin', null);
      }
    }
    ctx.sources.push({
      type: 'preset',
      root,
      status: warnings.length > 0 || invalidCount > 0 ? 'partial' : 'ok',
      count: processed,
      warnings,
    });
  }

  // Profile plugin preset patches and registration directories.
  const plugins = loadProfilePlugins(ctx);
  let pluginProcessed = 0;
  let pluginInvalid = 0;
  const pluginWarnings = [];
  for (const plugin of plugins) {
    for (const presetDirName of plugin.presetDirNames) inferredRegistered.add(presetDirName);
    for (const patchRaw of plugin.presetPatchFiles) {
      const patchFile = safeRealpath(patchRaw);
      let text;
      try {
        text = fs.readFileSync(patchFile, 'utf8');
      } catch (err) {
        pluginInvalid += 1;
        pushPresetInvalid({
          sourcePath: patchFile,
          reason: 'parse-error',
          detail: `cannot read plugin preset patch: ${err.message}`,
        });
        continue;
      }
      const decls = extractPresetDeclarations(text);
      for (const decl of decls) {
        pluginProcessed += 1;
        if (decl.error) {
          pluginInvalid += 1;
          pushPresetInvalid({
            sourcePath: patchFile,
            reason: 'parse-error',
            detail: decl.error,
          });
          continue;
        }
        inferredRegistered.add(decl.id);
        createPatchPresetCard(ctx, decl, patchFile, 'plugin', plugin.packageName);
      }
    }
  }
  if (cfg.profileDir && isDir(cfg.profileDir)) {
    ctx.sources.push({
      type: 'preset',
      root: safeRealpath(cfg.profileDir),
      status: pluginWarnings.length > 0 || pluginInvalid > 0 ? 'partial' : 'ok',
      count: pluginProcessed,
      warnings: pluginWarnings,
    });
  }

  for (const record of localRecords) {
    if (record.state === 'ok' && localPresetDeclared(cfg, record.id)) inferredRegistered.add(record.id);
  }
  let registeredForLocal = inferredRegistered;
  if (options.registeredPresetIds !== undefined && options.registeredPresetIds !== null) {
    registeredForLocal = new Set(Array.from(options.registeredPresetIds));
  }

  let localInvalidCount = 0;
  for (const record of localRecords) {
    if (record.state === 'invalid') {
      localInvalidCount += 1;
      pushPresetInvalid({
        id: `preset:${record.id}`,
        name: record.id,
        sourcePath: record.dir,
        reason: record.reason,
        detail: record.detail,
      });
      continue;
    }
    const registered = registeredForLocal.has(record.id);
    const reasons = registered ? [] : ['unregistered'];
    const permissions = ['read-only'];
    if (!registered) permissions.push('unregistered');
    ctx.cards.push(makeCard(now, {
      id: `preset:${record.id}`,
      type: 'preset',
      name: record.id,
      title: record.ymlName,
      purpose: truncate(record.description, 240) || `Local agent preset ${record.ymlName}`,
      triggers: uniqueStrings([record.id, record.ymlName]),
      invocation: `agent preset: ${record.id}`,
      permissions,
      sourcePath: record.dir,
      sourceKind: 'local',
      contentHash: hashDirectory(record.dir),
      installTier: 'text-asset',
      metadata: {
        order: record.order,
        local: true,
        registration: registered ? 'registered' : 'unregistered',
        presetYml: record.presetYml,
        agentCordis: record.agentCordis,
      },
      recommendationReasons: reasons,
    }));
  }

  if (!localExists) {
    ctx.sources.push({
      type: 'preset',
      root: path.resolve(localDir),
      status: 'missing',
      count: 0,
      warnings: [`source root not found: ${path.resolve(localDir)}`],
    });
  } else {
    ctx.sources.push({
      type: 'preset',
      root: safeRealpath(localDir),
      status: localInvalidCount > 0 || localInvalid > 0 ? 'partial' : 'ok',
      count: localProcessed,
      warnings: [],
    });
  }
}

function shortPackageName(packageName) {
  return String(packageName ?? '')
    .replace(/^@[^/]+\//, '')
    .replace(/^dsh-/i, '');
}

function promptDirLabel(cfg, dir) {
  const resolved = path.resolve(dir);
  if (resolved === path.resolve(cfg.dshHome, 'prompt-templates')) return 'prompt-templates';
  if (resolved === path.resolve(cfg.skillRepoDir, 'prompts')) return 'skill-repo';
  if (resolved === path.resolve(cfg.sharedToolsDir, 'prompts')) return 'shared-tools';
  return path.basename(resolved) || 'local';
}

function promptDirSourceKind(cfg, dir) {
  if (isInside(cfg.skillRepoDir, dir)) return 'repo';
  return 'local';
}

function parsePromptTemplate(text, fileSlug) {
  const source = String(text ?? '');
  if (!source.replace(/^\uFEFF/, '').trim()) {
    return { error: 'prompt template file is empty' };
  }
  const fm = parseFrontmatter(source);
  const body = fm.hasFrontmatter ? fm.body : source;
  let title = '';
  if (fm.hasFrontmatter) {
    const fmTitle = fm.data.title;
    const fmName = fm.data.name;
    if (typeof fmTitle === 'string' && fmTitle.trim()) title = fmTitle.trim();
    else if (typeof fmName === 'string' && fmName.trim()) title = fmName.trim();
  }
  const lines = body.split(/\r?\n/);
  if (!title) {
    let inFence = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const heading = trimmed.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
      if (heading) {
        title = heading[1].trim();
        break;
      }
    }
  }
  if (!title) title = fileSlug;
  const parts = [];
  let collecting = false;
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      if (collecting) break;
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!trimmed) {
      if (collecting) break;
      continue;
    }
    if (/^#{1,6}\s/.test(trimmed)) {
      if (collecting) break;
      continue;
    }
    collecting = true;
    const cleaned = trimmed.replace(/^[-*+]\s+/, '').replace(/^\d+\.\s+/, '');
    parts.push(cleaned);
    if (parts.join(' ').length > 600) break;
  }
  const paragraph = parts.join(' ');
  return {
    title: normalizeWhitespace(title).slice(0, 200) || fileSlug,
    purpose: truncate(paragraph || title, 240),
  };
}

function indexPromptTemplates(ctx) {
  const { cfg, now } = ctx;
  const scannedRoots = new Set();
  const pushInvalid = (entry) => ctx.invalid.push(makeInvalid({
    type: 'prompt-template',
    ...entry,
  }));

  const processFile = ({ filePathRaw, sourceLabel, cardName, sourceKind, packageName, dirRoot }) => {
    const filePath = safeRealpath(filePathRaw);
    const fileName = path.basename(filePath);
    const fileSlug = fileName.replace(/\.md$/i, '');
    const metadata = { fileName };
    if (packageName) metadata.packageName = packageName;
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      pushInvalid({
        id: `prompt:${sourceLabel}:${cardName}`,
        name: cardName,
        sourcePath: filePath,
        reason: 'source-missing',
        detail: `cannot read prompt template: ${err.message}`,
      });
      return false;
    }
    const parsed = parsePromptTemplate(text, fileSlug);
    if (parsed.error) {
      pushInvalid({
        id: `prompt:${sourceLabel}:${cardName}`,
        name: cardName,
        sourcePath: filePath,
        reason: 'empty-file',
        detail: parsed.error,
      });
      return false;
    }
    ctx.cards.push(makeCard(now, {
      id: `prompt:${sourceLabel}:${cardName}`,
      type: 'prompt-template',
      name: cardName,
      title: parsed.title,
      purpose: parsed.purpose,
      triggers: uniqueStrings([parsed.title, cardName]),
      invocation: `read prompt template file: ${filePath}`,
      permissions: ['read-only'],
      sourcePath: filePath,
      sourceKind,
      contentHash: hashFileBytes(filePath),
      installTier: 'text-asset',
      metadata,
      recommendationReasons: [],
    }));
    return true;
  };

  for (const dirRaw of cfg.promptTemplateDirs) {
    const dir = path.resolve(dirRaw);
    const canonicalKey = isDir(dir) ? safeRealpath(dir) : dir;
    if (scannedRoots.has(canonicalKey)) continue;
    scannedRoots.add(canonicalKey);
    const label = promptDirLabel(cfg, dir);
    const sourceKind = promptDirSourceKind(cfg, dir);
    if (!isDir(dir)) {
      ctx.sources.push({
        type: 'prompt-template',
        root: dir,
        status: 'missing',
        count: 0,
        warnings: [`source root not found: ${dir}`],
      });
      continue;
    }
    const root = safeRealpath(dir);
    let files = [];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => (
          !e.name.startsWith('.')
          && e.name.toLowerCase().endsWith('.md')
          && e.name.toLowerCase() !== 'prompt-inject.md'
          && isFile(path.join(dir, e.name))
        ))
        .map((e) => path.join(dir, e.name))
        .sort(compareStr);
    } catch {
      files = [];
    }
    let count = 0;
    let invalidCount = 0;
    for (const fileRaw of files) {
      count += 1;
      const fileSlug = path.basename(fileRaw).replace(/\.md$/i, '');
      const ok = processFile({
        filePathRaw: fileRaw,
        sourceLabel: label,
        cardName: fileSlug,
        sourceKind,
        packageName: null,
        dirRoot: root,
      });
      if (!ok) invalidCount += 1;
    }
    ctx.sources.push({
      type: 'prompt-template',
      root,
      status: invalidCount > 0 ? 'partial' : 'ok',
      count,
      warnings: [],
    });
  }

  const plugins = loadProfilePlugins(ctx);
  for (const plugin of plugins) {
    if (!plugin.promptsDir || plugin.promptFiles.length === 0) continue;
    const rootKey = safeRealpath(plugin.promptsDir);
    if (scannedRoots.has(rootKey)) continue;
    scannedRoots.add(rootKey);
    const shortPkg = shortPackageName(plugin.packageName) || 'plugin';
    let count = 0;
    let invalidCount = 0;
    for (const fileRaw of plugin.promptFiles) {
      const baseName = path.basename(fileRaw);
      if (baseName.toLowerCase() === 'prompt-inject.md') continue;
      count += 1;
      const fileSlug = baseName.replace(/\.md$/i, '');
      const cardName = `${shortPkg}-${fileSlug}`;
      const ok = processFile({
        filePathRaw: fileRaw,
        sourceLabel: 'plugin',
        cardName,
        sourceKind: 'plugin',
        packageName: plugin.packageName,
        dirRoot: rootKey,
      });
      if (!ok) invalidCount += 1;
    }
    ctx.sources.push({
      type: 'prompt-template',
      root: rootKey,
      status: invalidCount > 0 ? 'partial' : 'ok',
      count,
      warnings: [],
    });
  }
}

function identityKey(card) {
  if (card.type === 'skill') return `skill:${card.name}`;
  if (card.type === 'shared-tool') return `tool:shared:${card.name}`;
  if (card.type === 'native-tool') return `tool:native:${card.name}`;
  if (card.type === 'preset') return `preset:${card.name}`;
  return card.id;
}

function cardPriority(card) {
  if (card.type === 'skill') {
    const origin = card.metadata?.origin ?? card.sourceKind;
    if (origin === 'repo') return 0;
    if (origin === 'external') return 1;
    return 2;
  }
  if (card.type === 'preset') {
    if (card.metadata?.local === true || card.sourceKind === 'local') return 0;
    if (card.sourceKind === 'plugin') return 1;
    return 2;
  }
  if (card.type === 'shared-tool') {
    return card.metadata?.registered === false ? 1 : 0;
  }
  return 0;
}

function sourceRootForCard(card, cfg) {
  if (card.type === 'skill') {
    const origin = card.metadata?.origin ?? card.sourceKind;
    if (origin === 'repo') return cfg.skillRepoDir;
    if (origin === 'external') return cfg.agentsSkillsDir;
    return cfg.readableInstallDir ?? cfg.dshInstallDir;
  }
  if (card.type === 'shared-tool') return cfg.sharedToolsDir;
  if (card.type === 'native-tool') return cfg.readableInstallDir ?? cfg.dshInstallDir;
  if (card.type === 'preset') {
    if (card.metadata?.local === true || card.sourceKind === 'local') return cfg.agentPresetsDir;
    if (card.sourceKind === 'plugin') return cfg.profileDir;
    const builtinRoot = cfg.builtinPresetDirs.find((root) => isInside(root, card.sourcePath))
      ?? cfg.builtinPresetDirs.find((root) => isInside(safeRealpath(root), card.sourcePath))
      ?? cfg.builtinPresetDirs[0]
      ?? null;
    return builtinRoot;
  }
  if (card.type === 'prompt-template') return path.dirname(card.sourcePath);
  return null;
}

function markSourcePartial(ctx, type, root) {
  if (!root) return;
  const target = path.resolve(root);
  for (const source of ctx.sources) {
    if (source.type !== type) continue;
    const same = path.resolve(source.root) === target
      || isInside(source.root, target)
      || isInside(target, source.root);
    if (same && source.status === 'ok') source.status = 'partial';
  }
}

function dedupeCards(ctx) {
  const groups = new Map();
  for (const card of ctx.cards) {
    const key = identityKey(card);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(card);
  }
  const kept = [];
  for (const cards of groups.values()) {
    const sorted = cards.slice().sort((a, b) => (
      cardPriority(a) - cardPriority(b)
      || compareStr(a.sourcePath, b.sourcePath)
      || compareStr(a.id, b.id)
    ));
    const winner = sorted[0];
    kept.push(winner);
    for (const loser of sorted.slice(1)) {
      ctx.invalid.push(makeInvalid({
        id: loser.id,
        type: loser.type,
        name: loser.name,
        sourcePath: loser.sourcePath,
        reason: 'duplicate-id',
        detail: `duplicate of ${winner.id}`,
      }));
      markSourcePartial(ctx, loser.type, sourceRootForCard(loser, ctx.cfg));
    }
  }
  return kept;
}

function invalidSortKey(item) {
  return [
    item.type ?? '',
    item.name ?? '',
    item.reason ?? '',
    item.detail ?? '',
    item.id ?? '',
    item.sourcePath ?? '',
  ];
}

function sortInvalid(items) {
  const seen = new Set();
  const unique = [];
  for (const item of items) {
    const key = JSON.stringify(invalidSortKey(item));
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique.sort((a, b) => (
    compareStr(a.type, b.type)
    || compareStr(a.name, b.name)
    || compareStr(a.reason, b.reason)
    || compareStr(a.detail, b.detail)
    || compareStr(a.id, b.id)
    || compareStr(a.sourcePath, b.sourcePath)
  ));
}

function sortSources(items) {
  return items.slice().sort((a, b) => (
    compareStr(a.type, b.type)
    || compareStr(a.root, b.root)
    || compareStr(a.status, b.status)
  ));
}

function computeStats(capabilities, invalid) {
  const byType = {};
  for (const type of CAPABILITY_TYPES) byType[type] = 0;
  for (const card of capabilities) {
    if (Object.hasOwn(byType, card.type)) byType[card.type] += 1;
  }
  const recommendable = capabilities.filter((c) => c.recommendable === true).length;
  return {
    total: capabilities.length + invalid.length,
    verified: capabilities.length,
    invalid: invalid.length,
    recommendable,
    nonRecommendable: capabilities.length - recommendable,
    byType,
  };
}

function finalizeIndex(ctx, now) {
  const capabilities = dedupeCards(ctx)
    .slice()
    .sort((a, b) => compareStr(a.id, b.id) || compareStr(a.sourcePath, b.sourcePath));
  const invalid = sortInvalid(ctx.invalid);
  const sources = sortSources(ctx.sources);
  return {
    schemaVersion: 1,
    generatedAt: now,
    sources,
    capabilities,
    invalid,
    stats: computeStats(capabilities, invalid),
  };
}

export function buildCapabilityIndex(config = {}, options = {}) {
  const cfg = resolveConfig(config);
  const now = options.now ?? new Date().toISOString();
  const ctx = {
    cfg,
    options,
    now,
    cards: [],
    invalid: [],
    sources: [],
  };
  indexSkills(ctx);
  indexSharedTools(ctx);
  indexNativeTools(ctx);
  indexPresets(ctx);
  indexPromptTemplates(ctx);
  return finalizeIndex(ctx, now);
}

function loadSnapshotTools(snapshotPath) {
  if (!snapshotPath || !isFile(snapshotPath)) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  } catch {
    return null;
  }
  const map = new Map();
  const add = (def, fallbackName) => {
    if (!def || typeof def !== 'object' || Array.isArray(def)) return;
    const name = typeof def.name === 'string' && def.name.trim() ? def.name.trim() : fallbackName;
    if (!name) return;
    if (!map.has(name)) map.set(name, { ...def, name });
  };
  if (Array.isArray(data)) {
    for (const def of data) add(def);
  } else if (data && Array.isArray(data.tools)) {
    for (const def of data.tools) add(def);
  } else if (data && typeof data === 'object') {
    for (const [key, def] of Object.entries(data)) add(def, key);
  } else {
    return null;
  }
  return map;
}

function nativeDefinitionProblems(def) {
  const missing = [];
  if (!def || typeof def !== 'object') return ['object'];
  if (typeof def.name !== 'string' || !def.name.trim()) missing.push('name');
  if (typeof def.description !== 'string' || !def.description.trim()) missing.push('description');
  const parameters = def.parameters;
  if (parameters === undefined || parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    missing.push('parameters');
  }
  return missing;
}

function invalidFromCard(card, reason, detail) {
  return makeInvalid({
    id: card?.id,
    type: typeof card?.type === 'string' ? card.type : 'skill',
    name: card?.name,
    sourcePath: card?.sourcePath,
    reason,
    detail,
  });
}

function verifyCard(card, cfg, options, verifiedAt, snapshotCache) {
  const out = JSON.parse(JSON.stringify(card));
  const fail = (reason, detail) => ({
    ok: false,
    invalid: invalidFromCard(card, reason, detail),
  });
  if (typeof card.sourcePath !== 'string' || !card.sourcePath || !fs.existsSync(card.sourcePath)) {
    return fail('source-missing', `source path not found: ${card.sourcePath ?? ''}`);
  }
  const sourcePath = card.sourcePath;
  const origin = card.metadata?.origin ?? card.sourceKind;
  const compareHash = (actual) => {
    if (actual === card.contentHash) return null;
    return fail('hash-mismatch', `expected ${card.contentHash}, got ${actual}`);
  };

  if (card.type === 'skill') {
    if (!isFile(sourcePath)) return fail('entry-invalid', 'skill source is not a file');
    let text;
    try {
      text = fs.readFileSync(sourcePath, 'utf8');
    } catch (err) {
      return fail('source-missing', `cannot read skill source: ${err.message}`);
    }
    const fm = parseFrontmatter(text);
    if (!fm.hasFrontmatter) {
      if (fm.error) return fail('entry-invalid', fm.error);
      const allowFallback = origin === 'system' && card.metadata?.layout === 'asset';
      if (!allowFallback) return fail('entry-invalid', 'skill file is missing YAML frontmatter');
      if (typeof card.name !== 'string' || !card.name || typeof card.purpose !== 'string' || !card.purpose) {
        return fail('entry-invalid', 'system asset fallback metadata is missing name or purpose');
      }
    } else {
      const nameFromFile = typeof fm.data.name === 'string' ? fm.data.name.trim() : '';
      const descFromFile = typeof fm.data.description === 'string' ? fm.data.description.trim() : '';
      if (!nameFromFile || !descFromFile) {
        return fail('entry-invalid', !nameFromFile ? 'frontmatter missing name' : 'frontmatter missing description');
      }
      if (origin !== 'system') {
        const dirName = path.basename(path.dirname(sourcePath));
        if (dirName !== nameFromFile) {
          return fail('entry-invalid', `directory "${dirName}" does not match frontmatter name "${nameFromFile}"`);
        }
      }
    }
    const mismatch = compareHash(hashSkillSource(sourcePath));
    if (mismatch) return mismatch;
  } else if (card.type === 'shared-tool') {
    if (!isDir(sourcePath)) return fail('entry-invalid', 'shared tool source is not a directory');
    const validation = validateSharedToolDirectory({
      toolDir: sourcePath,
      name: card.name,
      registryEntry: {
        entry: card.metadata?.entry,
        invoke: card.metadata?.invoke,
        status: 'active',
      },
      sharedToolsDir: cfg.sharedToolsDir,
    });
    if (!validation.ok) {
      return fail('entry-invalid', validation.errors.map((e) => e.detail).join('; '));
    }
    const mismatch = compareHash(hashDirectory(sourcePath));
    if (mismatch) return mismatch;
  } else if (card.type === 'preset') {
    const local = card.metadata?.local === true || card.sourceKind === 'local';
    if (local) {
      if (!isDir(sourcePath)) return fail('entry-invalid', 'local preset source is not a directory');
      const record = readLocalPresetRecord(sourcePath, card.name);
      if (record.state !== 'ok') {
        return fail('entry-invalid', record.detail ?? 'local preset validation failed');
      }
      const mismatch = compareHash(hashDirectory(safeRealpath(sourcePath)));
      if (mismatch) return mismatch;
    } else {
      if (!isFile(sourcePath)) return fail('entry-invalid', 'preset patch source is not a file');
      let text;
      try {
        text = fs.readFileSync(sourcePath, 'utf8');
      } catch (err) {
        return fail('source-missing', `cannot read preset patch: ${err.message}`);
      }
      const decls = extractPresetDeclarations(text);
      const found = decls.find((d) => !d.error && d.id === card.name);
      if (!found) {
        return fail('entry-invalid', `preset declaration "${card.name}" not found in patch`);
      }
      const mismatch = compareHash(hashFileBytes(sourcePath));
      if (mismatch) return mismatch;
    }
  } else if (card.type === 'prompt-template') {
    if (!isFile(sourcePath)) return fail('entry-invalid', 'prompt template source is not a file');
    let text;
    try {
      text = fs.readFileSync(sourcePath, 'utf8');
    } catch (err) {
      return fail('source-missing', `cannot read prompt template: ${err.message}`);
    }
    if (!text.replace(/^\uFEFF/, '').trim()) {
      return fail('entry-invalid', 'prompt template file is empty');
    }
    const mismatch = compareHash(hashFileBytes(sourcePath));
    if (mismatch) return mismatch;
  } else if (card.type === 'native-tool') {
    let def = null;
    if (Array.isArray(options.nativeTools)) {
      def = options.nativeTools.find((t) => t && typeof t === 'object' && t.name === card.name) ?? null;
      if (!def) {
        return fail('source-missing', `native tool "${card.name}" is not present in options.nativeTools`);
      }
      const problems = nativeDefinitionProblems(def);
      if (problems.length) {
        return fail('entry-invalid', `native tool definition is missing or has invalid fields: ${problems.join(', ')}`);
      }
      const mismatch = compareHash(hashNativeDefinition(def));
      if (mismatch) return mismatch;
    } else {
      const snapshotPath = cfg.nativeToolsSnapshot;
      if (!snapshotPath) {
        return fail('unverified-native-tool', 'no nativeTools or nativeToolsSnapshot provided');
      }
      if (!snapshotCache.has(snapshotPath)) {
        snapshotCache.set(snapshotPath, loadSnapshotTools(snapshotPath));
      }
      const snapshotTools = snapshotCache.get(snapshotPath);
      if (!snapshotTools) {
        return fail('unverified-native-tool', `nativeToolsSnapshot unavailable or unreadable: ${snapshotPath}`);
      }
      def = snapshotTools.get(card.name) ?? null;
      if (!def) {
        return fail('unverified-native-tool', `native tool "${card.name}" not found in nativeToolsSnapshot`);
      }
      const problems = nativeDefinitionProblems(def);
      if (problems.length) {
        return fail('entry-invalid', `snapshot native tool definition is missing or has invalid fields: ${problems.join(', ')}`);
      }
      const mismatch = compareHash(hashNativeDefinition(def));
      if (mismatch) return mismatch;
    }
  } else {
    return fail('entry-invalid', `unknown capability type: ${card.type}`);
  }

  out.lastVerifiedAt = verifiedAt;
  out.verified = true;
  if (!out.metadata || typeof out.metadata !== 'object') out.metadata = {};
  if (!Array.isArray(out.metadata.recommendationReasons)) out.metadata.recommendationReasons = [];
  if (typeof out.recommendable !== 'boolean') {
    out.recommendable = out.metadata.recommendationReasons.length === 0;
  }
  return { ok: true, card: out };
}

export function verifyCapabilityIndex(index = {}, config = {}, options = {}) {
  const cfg = resolveConfig(config);
  const verifiedAt = options.now ?? new Date().toISOString();
  const inputCapabilities = Array.isArray(index?.capabilities) ? index.capabilities : [];
  const invalid = Array.isArray(index?.invalid) ? JSON.parse(JSON.stringify(index.invalid)) : [];

  const grouped = new Map();
  for (const raw of inputCapabilities) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') {
      invalid.push(makeInvalid({
        type: typeof raw?.type === 'string' ? raw.type : 'skill',
        reason: 'entry-invalid',
        detail: 'capability card is missing a valid id',
      }));
      continue;
    }
    const key = identityKey(raw);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(raw);
  }

  const candidates = [];
  for (const cards of grouped.values()) {
    const sorted = cards.slice().sort((a, b) => (
      cardPriority(a) - cardPriority(b)
      || compareStr(a.sourcePath, b.sourcePath)
      || compareStr(a.id, b.id)
    ));
    const winner = sorted[0];
    candidates.push(winner);
    for (const loser of sorted.slice(1)) {
      invalid.push(invalidFromCard(loser, 'duplicate-id', `duplicate of ${winner.id}`));
    }
  }

  const snapshotCache = new Map();
  const capabilities = [];
  for (const card of candidates) {
    const result = verifyCard(card, cfg, options, verifiedAt, snapshotCache);
    if (result.ok) capabilities.push(result.card);
    else invalid.push(result.invalid);
  }
  const sortedCapabilities = capabilities
    .slice()
    .sort((a, b) => compareStr(a.id, b.id) || compareStr(a.sourcePath, b.sourcePath));
  const sortedInvalid = sortInvalid(invalid);
  return {
    verifiedAt,
    capabilities: sortedCapabilities,
    invalid: sortedInvalid,
    stats: computeStats(sortedCapabilities, sortedInvalid),
  };
}

/**
 * Merge runtime-only capability sources (DSH slash commands and the session's
 * authoritative user-invocable skill catalog) into a verified file-backed
 * index. The returned object is a new index suitable for suggestions; the
 * persisted index.json stays file-backed so offline verification remains
 * reproducible.
 */
export function mergeRuntimeCapabilities(index = {}, options = {}) {
  const cfg = resolveConfig(options.config ?? {});
  const now = options.now ?? new Date().toISOString();
  const invalid = Array.isArray(index?.invalid) ? index.invalid : [];
  const capabilities = (Array.isArray(index?.capabilities) ? index.capabilities : [])
    .map((card) => ({
      ...card,
      permissions: Array.isArray(card.permissions) ? card.permissions.slice() : [],
      metadata: { ...(card.metadata ?? {}) },
    }));
  const skillIndex = new Map();
  capabilities.forEach((card, i) => {
    if (card.type === 'skill' && typeof card.name === 'string') skillIndex.set(card.name, i);
  });

  const sourceRoot = cfg.readableInstallDir ?? cfg.dshInstallDir ?? cfg.dshHome;
  const commandNames = new Set();
  for (const raw of Array.isArray(options.commands) ? options.commands : []) {
    const name = typeof raw?.name === 'string' ? raw.name.trim().replace(/^\//, '') : '';
    if (!name || commandNames.has(name)) continue;
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const input = raw.input && typeof raw.input === 'object'
      ? {
          hint: typeof raw.input.hint === 'string' ? raw.input.hint : '',
          attachments: raw.input.attachments === true,
        }
      : null;
    commandNames.add(name);
    capabilities.push(makeCard(now, {
      id: `command:${name}`,
      type: 'command',
      name,
      title: `/${name}`,
      purpose: truncate(description || `/${name}`, 240),
      triggers: uniqueStrings([name, `/${name}`]),
      invocation: `/${name}`,
      permissions: ['runtime-command'],
      sourcePath: sourceRoot,
      sourceKind: 'runtime-command',
      contentHash: `sha256:${sha256Hex(stableStringify({ type: 'command', name, description, input }))}`,
      installTier: 'system',
      metadata: {
        runtimeCommand: true,
        inputHint: input?.hint ?? null,
        inputAttachments: input?.attachments === true,
      },
      recommendationReasons: [],
    }));
  }

  const seenUserSkills = new Set();
  for (const raw of Array.isArray(options.userSkills) ? options.userSkills : []) {
    const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
    if (!name || seenUserSkills.has(name)) continue;
    seenUserSkills.add(name);
    const description = typeof raw?.description === 'string' ? raw.description.trim() : '';
    const whenToUse = typeof raw?.whenToUse === 'string' && raw.whenToUse.trim() ? raw.whenToUse.trim() : null;
    const modelInvocable = raw?.modelInvocable !== false;
    const existingIndex = skillIndex.get(name);
    if (existingIndex !== undefined) {
      const existing = capabilities[existingIndex];
      const meta = { ...(existing.metadata ?? {}) };
      meta.flags = { ...(meta.flags ?? {}), userInvocable: true, modelInvocable };
      meta.invocationPolicy = { modelInvocable, userInvocable: true };
      meta.recommendationReasons = [];
      if (whenToUse) meta.whenToUse = whenToUse;
      const extraPermissions = ['user-invocable'];
      if (!modelInvocable) extraPermissions.push('non-model-invocable', 'user-only-invocation', 'requires-user-manual-invocation');
      capabilities[existingIndex] = {
        ...existing,
        invocation: `/${name}`,
        permissions: uniqueStrings([...(existing.permissions ?? []), ...extraPermissions]),
        metadata: meta,
        recommendable: true,
        verified: true,
        lastVerifiedAt: now,
      };
      continue;
    }
    let realPath = null;
    if (typeof raw?.path === 'string' && raw.path.trim()) {
      try {
        realPath = fs.realpathSync(raw.path.trim());
      } catch {
        realPath = null;
      }
    }
    let contentHash;
    if (realPath && isFile(realPath)) {
      try {
        contentHash = `sha256:${sha256Hex(fs.readFileSync(realPath))}`;
      } catch {
        contentHash = `sha256:${sha256Hex(stableStringify({ type: 'skill', name, description, whenToUse }))}`;
      }
    } else {
      contentHash = `sha256:${sha256Hex(stableStringify({ type: 'skill', name, description, whenToUse }))}`;
    }
    const flags = { disableModelInvocation: !modelInvocable, userInvocable: true, modelInvocable, argumentHint: null };
    const permissions = ['read-only', 'user-invocable'];
    if (!modelInvocable) permissions.push('non-model-invocable', 'user-only-invocation', 'requires-user-manual-invocation');
    const card = makeCard(now, {
      id: `skill:runtime:${name}`,
      type: 'skill',
      name,
      title: name,
      purpose: truncate(description || name, 240),
      triggers: [name],
      invocation: `/${name}`,
      permissions,
      sourcePath: realPath ?? sourceRoot,
      sourceKind: 'runtime-skill',
      contentHash,
      installTier: 'text-asset',
      metadata: {
        origin: 'runtime',
        writable: false,
        flags,
        invocationPolicy: { modelInvocable, userInvocable: true },
        whenToUse,
        skillDir: realPath ? path.dirname(realPath) : null,
      },
      recommendationReasons: [],
    });
    capabilities.push(card);
    skillIndex.set(name, capabilities.length - 1);
  }

  const sortedCapabilities = capabilities
    .slice()
    .sort((a, b) => compareStr(a.id, b.id) || compareStr(a.sourcePath, b.sourcePath));
  const byType = {};
  for (const type of [...CAPABILITY_TYPES, 'command']) byType[type] = 0;
  for (const card of sortedCapabilities) {
    if (Object.hasOwn(byType, card.type)) byType[card.type] += 1;
  }
  const recommendable = sortedCapabilities.filter((card) => card.recommendable === true).length;
  const sources = Array.isArray(index?.sources) ? index.sources.slice() : [];
  if (Array.isArray(options.commands) && options.commands.length > 0) {
    sources.push({ type: 'command', root: path.resolve(sourceRoot), status: 'ok', count: commandNames.size, warnings: [] });
  }
  if (seenUserSkills.size > 0) {
    sources.push({ type: 'skill', root: 'runtime:user-invocable', status: 'ok', count: seenUserSkills.size, warnings: [] });
  }
  return {
    ...index,
    generatedAt: index?.generatedAt ?? now,
    sources: sortSources(sources),
    capabilities: sortedCapabilities,
    invalid,
    stats: {
      total: sortedCapabilities.length + invalid.length,
      verified: sortedCapabilities.length,
      invalid: invalid.length,
      recommendable,
      nonRecommendable: sortedCapabilities.length - recommendable,
      byType,
    },
  };
}
