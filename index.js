// DSH teleprompter host plugin entry: wires the local capability index,
// session context reader, user-invocable skill/command catalogs and the
// authenticated RPC channel. It only reads local data and suggests
// capabilities; it never submits prompts, runs agents, or executes tools.

import {
  resolveHostConfig,
  createTeleprompterRuntime,
  createTeleprompterRpcHandler,
} from './lib/host/runtime.mjs';

function runEffect(scope, fn, label) {
  if (scope && typeof scope.effect === 'function') {
    return scope.effect(fn, label);
  }
  return fn();
}

function resolve(scope, name) {
  try {
    return scope[name] ?? (typeof scope.get === 'function' ? scope.get(name) : undefined);
  } catch {
    return undefined;
  }
}

function wait(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('operation timed out')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function apply(ctx, config = {}) {
  const rawConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const resolvedConfig = resolveHostConfig(rawConfig);
  let logger;
  try {
    logger = (typeof ctx.get === 'function' ? ctx.get('logger') : undefined) ?? ctx.logger;
  } catch {
    logger = ctx.logger;
  }

  const runtime = createTeleprompterRuntime({ config: resolvedConfig, logger });

  if (typeof ctx.inject === 'function') {
    // Native tools visible to the current Agent/preset.
    ctx.inject(['tools', 'agents', 'agentPresets'], (scope) => {
      runEffect(
        scope,
        () => {
          runtime.setNativeToolsProvider(async (sessionId) => {
            const toolService = resolve(scope, 'tools');
            if (!toolService || typeof toolService.getAll !== 'function') return [];
            let fallback = [];
            try {
              fallback = toolService.getAll() ?? [];
            } catch {
              fallback = [];
            }
            try {
              const agents = resolve(scope, 'agents');
              const live = sessionId && typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
              if (live !== undefined) {
                const visible = toolService.getAll(live);
                if (Array.isArray(visible) && visible.length > 0) return visible;
              }
            } catch {
              // Fall through to the preset scope.
            }
            try {
              const presets = resolve(scope, 'agentPresets');
              if (presets && typeof presets.acquireScope === 'function') {
                let presetId;
                try {
                  const sessions = resolve(scope, 'sessions');
                  const session = sessionId && typeof sessions?.get === 'function'
                    ? sessions.get(sessionId)
                    : undefined;
                  if (session && typeof presets.presetForSession === 'function') {
                    presetId = presets.presetForSession(session) ?? undefined;
                  }
                } catch {
                  presetId = undefined;
                }
                let lease;
                try {
                  lease = presetId === undefined
                    ? await presets.acquireScope()
                    : await presets.acquireScope(presetId);
                  if (lease && lease.key !== undefined) {
                    const visible = toolService.getAll(lease.key);
                    if (Array.isArray(visible) && visible.length > 0) return visible;
                  }
                } finally {
                  if (lease && typeof lease[Symbol.asyncDispose] === 'function') {
                    try {
                      await lease[Symbol.asyncDispose]();
                    } catch {
                      // Best-effort lease cleanup.
                    }
                  }
                }
              }
            } catch {
              // Fall through to the unscoped view.
            }
            return fallback;
          });
          return () => runtime.setNativeToolsProvider(() => []);
        },
        'teleprompter: native tools',
      );
    });

    // Slash commands currently registered for the live Agent (e.g. /compact).
    ctx.inject(['commands', 'agents'], (scope) => {
      runEffect(
        scope,
        () => {
          runtime.setCommandsProvider(async (sessionId) => {
            const commands = resolve(scope, 'commands');
            if (!commands || typeof commands.list !== 'function') return [];
            const agents = resolve(scope, 'agents');
            const agent = sessionId && typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
            if (agent === undefined) return [];
            try {
              const listed = await withTimeout(Promise.resolve(commands.list(agent)), 5000);
              return Array.isArray(listed) ? listed : [];
            } catch {
              return [];
            }
          });
          return () => runtime.setCommandsProvider(async () => []);
        },
        'teleprompter: commands',
      );
    });

    // User-invocable skills visible to this session (authoritative catalog).
    ctx.inject(['sessionSkillCatalog'], (scope) => {
      runEffect(
        scope,
        () => {
          runtime.setUserSkillsProvider(async (sessionId) => {
            const catalog = resolve(scope, 'sessionSkillCatalog');
            if (!catalog || typeof catalog.list !== 'function') return [];
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 5000);
            try {
              const listed = await catalog.list({ sessionId }, controller.signal);
              if (Array.isArray(listed?.skills)) return listed.skills;
              return Array.isArray(listed) ? listed : [];
            } catch {
              return [];
            } finally {
              clearTimeout(timer);
            }
          });
          return () => runtime.setUserSkillsProvider(async () => []);
        },
        'teleprompter: user skills',
      );
    });

    // Session history/context reader, cold-readable through sessionQuery.
    ctx.inject(['sessionQuery', 'sessions'], (scope) => {
      runEffect(
        scope,
        () => {
          runtime.setSessionContextProvider(async (sessionId) => {
            const query = resolve(scope, 'sessionQuery');
            if (query && typeof query.readSession === 'function') {
              const snapshot = await withTimeout(Promise.resolve(query.readSession(sessionId)), 5000);
              return {
                events: Array.isArray(snapshot?.events) ? snapshot.events : [],
                header: snapshot?.header && typeof snapshot.header === 'object' ? snapshot.header : null,
              };
            }
            const sessions = resolve(scope, 'sessions');
            const live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined;
            if (live && typeof live.snapshotEvents === 'function') {
              return { events: live.snapshotEvents(), header: live.header ?? null };
            }
            return { events: [], header: live?.header ?? null };
          });
          return () => runtime.setSessionContextProvider(async () => ({ events: [], header: null }));
        },
        'teleprompter: session context',
      );
    });

    // Authenticated RPC channel under /teleprompter.
    ctx.inject(['connection', 'webServer'], (scope) => {
      const handler = createTeleprompterRpcHandler(runtime);
      runEffect(
        scope,
        () => {
          try {
            const rpc = scope.connection?.rpc;
            if (!rpc || typeof rpc.handle !== 'function') return () => {};
            const disposer = rpc.handle('/teleprompter', handler);
            return typeof disposer === 'function' ? disposer : () => {};
          } catch {
            return () => {};
          }
        },
        'teleprompter: rpc channel',
      );
    });
  }

  runEffect(
    ctx,
    () => () => {
      try {
        runtime.dispose();
      } catch {
        // Disposal is best-effort and must not throw during host teardown.
      }
    },
    'teleprompter: runtime',
  );
}
