// DSH teleprompter host plugin entry: wires the runtime into the host's
// session/event observer, optional services, RPC channel and cleanup lifecycle.
// It never submits prompts, runs agents, or executes tools.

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

export function apply(ctx, config = {}) {
  const rawConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const resolvedConfig = resolveHostConfig(rawConfig);
  let logger;
  try {
    logger = (typeof ctx.get === 'function' ? ctx.get('logger') : undefined) ?? ctx.logger;
  } catch {
    logger = ctx.logger;
  }

  const runtime = createTeleprompterRuntime({
    config: resolvedConfig,
    logger,
  });

  // Session event observer (root context). It records only interesting events
  // for sessions that asked the teleprompter for a draft.
  if (typeof ctx.on === 'function') {
    runEffect(
      ctx,
      () =>
        ctx.on('session/event', (session, event) => {
          const sessionId = typeof session === 'string'
            ? session
            : session?.id ?? session?.sessionId;
          if (typeof sessionId !== 'string' || sessionId.length === 0) return;
          try {
            runtime.observeSessionEvent(sessionId, event);
          } catch {
            // Observability must never break the host's session event flow.
          }
        }),
      'teleprompter: session observer',
    );
  }

  if (typeof ctx.inject === 'function') {
    // Optional LLM + default model route. Injected lazily so the plugin still
    // activates in profiles without llm/agentDefaultModel.
    ctx.inject(['llm', 'agentDefaultModel'], (scope) => {
      runEffect(
        scope,
        () => {
          runtime.setLlmProvider(() => {
            try {
              return (typeof scope.get === 'function' ? scope.get('llm') : undefined) ?? scope.llm;
            } catch {
              return undefined;
            }
          });
          runtime.setRouteProvider(() => {
            try {
              const modelService = scope.agentDefaultModel
                ?? (typeof scope.get === 'function' ? scope.get('agentDefaultModel') : undefined);
              const selection = modelService?.currentSelection?.();
              return selection ?? undefined;
            } catch {
              return undefined;
            }
          });
          return () => {
            runtime.setLlmProvider(() => undefined);
            runtime.setRouteProvider(() => undefined);
          };
        },
        'teleprompter: llm services',
      );
    });

    // Native tool definitions (metadata only; the runtime strips execute etc.).
    ctx.inject(['tools'], (scope) => {
      runEffect(
        scope,
        () => {
          runtime.setNativeToolsProvider(() => {
            try {
              const toolsService = scope.tools
                ?? (typeof scope.get === 'function' ? scope.get('tools') : undefined);
              if (!toolsService || typeof toolsService.getAll !== 'function') return [];
              const all = toolsService.getAll();
              return all ?? [];
            } catch {
              return [];
            }
          });
          return () => {
            runtime.setNativeToolsProvider(() => []);
          };
        },
        'teleprompter: native tools',
      );
    });

    // Session sequence lookup for observer-side context (best effort).
    ctx.inject(['sessions'], (scope) => {
      runEffect(
        scope,
        () => {
          runtime.setSessionSeqProvider((sessionId) => {
            try {
              const sessionsService = scope.sessions
                ?? (typeof scope.get === 'function' ? scope.get('sessions') : undefined);
              if (!sessionsService || typeof sessionsService.get !== 'function') return undefined;
              const session = sessionsService.get(sessionId);
              return typeof session?.seq === 'number' ? session.seq : undefined;
            } catch {
              return undefined;
            }
          });
          return () => {
            runtime.setSessionSeqProvider(() => undefined);
          };
        },
        'teleprompter: sessions',
      );
    });

    // Session-scoped native tools: prefer the live Agent's selected tool root,
    // then the session/default Agent preset, then the unscoped view. The
    // unscoped view alone misses preset-mounted tools (read/write/pwsh/...).
    ctx.inject(['tools', 'agents', 'agentPresets', 'sessions'], (scope) => {
      runEffect(
        scope,
        () => {
          runtime.setNativeToolsProvider(async (sessionId) => {
            const toolService = scope.tools
              ?? (typeof scope.get === 'function' ? scope.get('tools') : undefined);
            if (!toolService || typeof toolService.getAll !== 'function') return [];
            let fallback = [];
            try {
              fallback = toolService.getAll() ?? [];
            } catch {
              fallback = [];
            }
            try {
              const agents = scope.agents
                ?? (typeof scope.get === 'function' ? scope.get('agents') : undefined);
              const live = sessionId && typeof agents?.get === 'function'
                ? agents.get(sessionId)
                : undefined;
              if (live !== undefined) {
                const visible = toolService.getAll(live);
                if (Array.isArray(visible) && visible.length > 0) return visible;
              }
            } catch {
              // Fall through to the preset scope.
            }
            try {
              const presets = scope.agentPresets
                ?? (typeof scope.get === 'function' ? scope.get('agentPresets') : undefined);
              if (presets && typeof presets.acquireScope === 'function') {
                let presetId;
                try {
                  const sessions = scope.sessions
                    ?? (typeof scope.get === 'function' ? scope.get('sessions') : undefined);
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
                      // Disposing a read lease is best-effort.
                    }
                  }
                }
              }
            } catch {
              // Fall through to the unscoped view.
            }
            return fallback;
          });
          return () => {
            runtime.setNativeToolsProvider(() => []);
          };
        },
        'teleprompter: scoped native tools',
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
