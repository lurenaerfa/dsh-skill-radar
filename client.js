// DSH Teleprompter client module: context-aware capability suggestions in the
// right sidebar. Loaded by DSH's hand-written ModuleLoader; only `react` may be
// required. This module never replaces the composer, never sends messages and
// never calls session.prompt.
window.__ModuleLoader__.load({
  id: '@local/dsh-teleprompter',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    function isPlainObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    function createSnapshotStore(initial) {
      let state = initial
      const listeners = new Set()
      function notify() {
        for (const listener of [...listeners]) {
          try {
            listener(state)
          } catch {
            // A faulty listener must never stop later listeners.
          }
        }
      }
      function set(next) {
        if (Object.is(next, state)) return false
        state = next
        notify()
        return true
      }
      function update(updater) {
        let next
        if (typeof updater === 'function') next = updater(state)
        else if (isPlainObject(updater) && isPlainObject(state)) next = { ...state, ...updater }
        else next = updater
        if (Object.is(next, state)) return false
        state = next
        notify()
        return true
      }
      return {
        getSnapshot() {
          return state
        },
        subscribe(listener) {
          if (typeof listener !== 'function') return () => {}
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        set,
        update,
      }
    }

    function toReadableErrorMessage(error, fallback = '操作失败，请重试') {
      if (typeof error === 'string' && error.trim()) return error.trim()
      if (error && typeof error === 'object') {
        if (typeof error.message === 'string' && error.message.trim()) return error.message.trim()
        if (typeof error.error === 'string' && error.error.trim()) return error.error.trim()
      }
      return fallback
    }

    function swallowThenable(value) {
      try {
        if (value && typeof value.then === 'function') value.catch(() => {})
      } catch {
        // ignore
      }
    }

    const LOCALE_NS = 'teleprompter'
    const TAB_ID = '@local/dsh-teleprompter'
    const TAB_KIND = 'teleprompter'
    const RPC_CHANNEL = '/teleprompter'
    const STYLE_PLUGIN_ID = '@local/dsh-teleprompter'
    const SLOT_ID_DOCK = 'teleprompter-suggestions-dock'
    const SLOT_ID_HERO = 'teleprompter-suggestions-hero'
    const SUGGEST_TIMEOUT_MS = 20000
    const EVENT_TIMEOUT_MS = 5000
    const DEFAULT_POLL_MS = 1500
    const DEFAULT_DEBOUNCE_MS = 350

    const LOCALES = {
      zh: {
        'dock.label': '提词器建议',
        'dock.tooltip': '查看根据当前会话和本机已安装能力生成的调用建议',
        'dock.countAria': '提词器建议，共 {count} 条',
        'panel.title': '提词器建议',
        'panel.guideDescription': '根据会话内容与本机已安装的技能、命令、工具、预设和提示词模板，提示下一步可以调用的能力',
        'panel.empty': '开始输入需求或进行对话后，这里会根据会话内容推荐可用的技能、命令、工具或预设。',
        'panel.loading': '正在分析会话与本地能力…',
        'panel.refresh': '刷新',
        'panel.refreshing': '刷新中…',
        'panel.context': '已索引 {total} 项能力 · {turns} 轮对话 · 约 {chars} 字符',
        'panel.contextLong': '上下文较长',
        'panel.kind.skill': '技能',
        'panel.kind.command': '命令',
        'panel.kind.tool': '工具',
        'panel.kind.preset': '预设',
        'panel.kind.prompt-template': '提示词模板',
        'panel.kind.capability': '能力',
        'panel.howItWorks': '作用',
        'panel.whyNow': '为什么现在推荐',
        'panel.copy': '复制',
        'panel.copied': '已复制',
        'panel.fill': '填入输入框',
        'panel.filled': '已填入',
        'panel.selectorHint': '请在输入框上方选择此预设',
        'panel.source': '来源：{path}',
        'panel.footer': '建议只会复制或填入输入框，不会自动发送，也不会修改会话内容。',
        'panel.errorRetry': '重试',
        'panel.noSession': '没有活动的会话',
        'panel.copyFailed': '复制失败，请手动选择文本复制',
        'panel.fillFailed': '无法写入输入框，请手动复制建议文本',
      },
      en: {
        'dock.label': 'Teleprompter',
        'dock.tooltip': 'View usage suggestions based on this conversation and installed local capabilities',
        'dock.countAria': 'Teleprompter suggestions, {count} available',
        'panel.title': 'Teleprompter suggestions',
        'panel.guideDescription': 'Suggests which installed skill, command, tool, preset or prompt template fits this conversation and when to use it',
        'panel.empty': 'Type a request or start a conversation; suggestions for installed skills, commands, tools and presets will appear here.',
        'panel.loading': 'Analyzing the conversation and local capabilities…',
        'panel.refresh': 'Refresh',
        'panel.refreshing': 'Refreshing…',
        'panel.context': '{total} indexed capabilities · {turns} turns · ~{chars} chars',
        'panel.contextLong': 'Long context',
        'panel.kind.skill': 'Skill',
        'panel.kind.command': 'Command',
        'panel.kind.tool': 'Tool',
        'panel.kind.preset': 'Preset',
        'panel.kind.prompt-template': 'Prompt template',
        'panel.kind.capability': 'Capability',
        'panel.howItWorks': 'What it does',
        'panel.whyNow': 'Why now',
        'panel.copy': 'Copy',
        'panel.copied': 'Copied',
        'panel.fill': 'Fill composer',
        'panel.filled': 'Filled',
        'panel.selectorHint': 'Select this preset above the composer',
        'panel.source': 'Source: {path}',
        'panel.footer': 'Suggestions only copy or fill text into the composer; nothing is sent automatically and the conversation is not modified.',
        'panel.errorRetry': 'Retry',
        'panel.noSession': 'No active session',
        'panel.copyFailed': 'Copy failed; select and copy the text manually',
        'panel.fillFailed': 'Could not write to the composer; copy the suggestion manually',
      },
    }

    function fallbackTranslate(key, params = {}) {
      const template = LOCALES.zh[key] ?? LOCALES.en[key] ?? key
      return String(template).replace(/\{(\w+)\}/g, (_m, name) => (
        params && Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : `{${name}}`
      ))
    }

    const STYLE_TEXT = `
.dsh-tp-dock-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 4px 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.dsh-tp-dock-button:hover {
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08));
}
.dsh-tp-dock-button[data-has-suggestions="true"] {
  color: var(--dsw-alias-label-primary, inherit);
  border-color: var(--dsw-alias-state-business-primary, #4176e6);
}
.dsh-tp-dock-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--dsw-alias-label-primary, #0f1115);
  color: var(--dsw-alias-label-primary-inverted, #fff);
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
}
.dsh-tp-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  height: 100%;
  box-sizing: border-box;
  overflow: auto;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-tp-panel-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.dsh-tp-panel-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-tp-panel-title { margin: 0; font-size: 14px; font-weight: 600; }
.dsh-tp-panel-subtitle { margin: 0; font-size: 12px; line-height: 1.45; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-context {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-tp-long-badge {
  padding: 1px 6px;
  border: 1px solid var(--dsw-alias-state-business-primary, #4176e6);
  border-radius: var(--dsw-radius-sm, 6px);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 11px;
}
.dsh-tp-list { display: flex; flex-direction: column; gap: 10px; }
.dsh-tp-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-2, transparent);
}
.dsh-tp-card-header { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dsh-tp-kind {
  padding: 1px 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-sm, 6px);
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11px;
  line-height: 1.5;
}
.dsh-tp-card-title { margin: 0; font-size: 13px; font-weight: 600; word-break: break-word; }
.dsh-tp-suggestion-line {
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  user-select: all;
}
.dsh-tp-field { display: flex; flex-direction: column; gap: 4px; }
.dsh-tp-field-label {
  display: inline-flex;
  align-items: center;
  align-self: flex-start;
  padding: 2px 9px;
  border: 1px solid #b9d0ff;
  border-radius: 999px;
  background: #edf4ff;
  color: #1746a8;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.5;
  letter-spacing: 0.01em;
}
body[data-ds-dark-theme] .dsh-tp-field-label,
html[data-ds-dark-theme] .dsh-tp-field-label {
  border-color: #3b5b93;
  background: #16233f;
  color: #b7d2ff;
}
.dsh-tp-description { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-primary, inherit); }
.dsh-tp-why { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-source { margin: 0; font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-secondary, inherit); word-break: break-all; }
.dsh-tp-card-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.dsh-tp-button {
  min-height: 30px;
  padding: 6px 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-2, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.dsh-tp-button-primary {
  border-color: var(--dsw-alias-label-primary, #0f1115);
  background: var(--dsw-alias-label-primary, #0f1115);
  color: var(--dsw-alias-label-primary-inverted, #fff);
  font-weight: 600;
}
.dsh-tp-button:disabled { opacity: 0.5; cursor: default; }
.dsh-tp-refresh-button { flex: none; }
.dsh-tp-empty { margin: 0; font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-footer { margin: 2px 0 0; font-size: 11px; line-height: 1.45; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-error {
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-state-error-primary, #e03131);
  border-left-width: 3px;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-2, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12px;
  line-height: 1.45;
}
.dsh-tp-toggle:focus-visible,
.dsh-tp-dock-button:focus-visible,
.dsh-tp-button:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, #4176e6);
  outline-offset: 2px;
}
`

    function unwrapRpcResult(result, endpoint) {
      if (result && typeof result === 'object' && result.ok === true) return result.value
      const error = result && typeof result === 'object' && result.error && typeof result.error === 'object'
        ? result.error
        : { code: 'rpc-error', message: `RPC ${endpoint} failed` }
      const out = new Error(typeof error.message === 'string' && error.message ? error.message : `RPC ${endpoint} failed`)
      if (typeof error.code === 'string') out.code = error.code
      out.details = error.details && typeof error.details === 'object' ? error.details : {}
      throw out
    }

    function callRpc(connection, endpoint, payload, timeoutMs, outerSignal) {
      return new Promise((resolve, reject) => {
        let settled = false
        let timer = null
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        const finish = (fn, value) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          if (outerSignal && typeof outerSignal.removeEventListener === 'function') {
            outerSignal.removeEventListener('abort', onOuterAbort)
          }
          fn(value)
        }
        const onOuterAbort = () => {
          try {
            controller?.abort?.()
          } catch {
            // ignore
          }
          const error = new Error('RPC aborted')
          error.code = 'aborted'
          finish(reject, error)
        }
        if (outerSignal && outerSignal.aborted) {
          const error = new Error('RPC aborted')
          error.code = 'aborted'
          reject(error)
          return
        }
        if (outerSignal && typeof outerSignal.addEventListener === 'function') {
          outerSignal.addEventListener('abort', onOuterAbort, { once: true })
        }
        timer = setTimeout(() => {
          try {
            controller?.abort?.()
          } catch {
            // ignore
          }
          const error = new Error(`RPC ${endpoint} timed out`)
          error.code = 'timeout'
          finish(reject, error)
        }, timeoutMs)
        try {
          const result = connection.rpc.call(RPC_CHANNEL, endpoint, payload, controller?.signal)
          Promise.resolve(result).then(
            (value) => finish(resolve, value),
            (error) => finish(reject, error),
          )
        } catch (error) {
          finish(reject, error)
        }
      })
    }

    function getDraftFromInput(input) {
      try {
        const snapshot = input && input.state && typeof input.state.getSnapshot === 'function'
          ? input.state.getSnapshot()
          : (input && typeof input.getSnapshot === 'function' ? input.getSnapshot() : null)
        if (snapshot && typeof snapshot.draft === 'string') return snapshot.draft
      } catch {
        // ignore
      }
      return ''
    }

    function subscribeInput(input, listener) {
      try {
        if (input && input.state && typeof input.state.subscribe === 'function') {
          return input.state.subscribe(listener) || (() => {})
        }
        if (input && typeof input.subscribe === 'function') {
          return input.subscribe(listener) || (() => {})
        }
      } catch {
        // ignore
      }
      return () => {}
    }

    function createSuggestionController(options = {}) {
      const sessionId = options.sessionId
      const api = options.api
      const getInput = typeof options.getInput === 'function' ? options.getInput : () => undefined
      const openPanel = typeof options.openPanel === 'function' ? options.openPanel : () => {}
      const writeClipboard = options.writeClipboard
      const log = typeof options.log === 'function' ? options.log : () => {}
      const pollIntervalMs = typeof options.pollIntervalMs === 'number' ? options.pollIntervalMs : DEFAULT_POLL_MS
      const draftDebounceMs = typeof options.debounceMs === 'number' ? options.debounceMs : DEFAULT_DEBOUNCE_MS

      const store = createSnapshotStore({
        status: 'idle',
        suggestions: [],
        context: null,
        inventory: null,
        error: null,
        refreshing: false,
        copiedId: null,
        filledId: null,
      })

      let disposed = false
      let active = false
      let subscribers = 0
      let inputUnsubscribe = () => {}
      let inputAttached = false
      let pollTimer = null
      let debounceTimer = null
      let inFlight = null
      let pendingRefresh = false
      let lastSignature = ''
      let lastDraft = null
      const autoOpened = { initial: false, longContext: false }

      function setState(patch) {
        if (disposed) return
        store.update((previous) => ({ ...previous, ...patch }))
      }

      function ensureInputSubscription() {
        if (inputAttached) return
        const input = getInput()
        if (!input) return
        inputAttached = true
        lastDraft = getDraftFromInput(input)
        inputUnsubscribe = subscribeInput(input, () => {
          if (disposed) return
          const next = getDraftFromInput(input)
          if (next === lastDraft) return
          lastDraft = next
          if (debounceTimer) clearTimeout(debounceTimer)
          debounceTimer = setTimeout(() => {
            debounceTimer = null
            if (!disposed) void refresh({ reason: 'draft' })
          }, draftDebounceMs)
          if (debounceTimer && typeof debounceTimer.unref === 'function') debounceTimer.unref()
        })
      }

      function stopTimers() {
        if (pollTimer) {
          clearInterval(pollTimer)
          pollTimer = null
        }
        if (debounceTimer) {
          clearTimeout(debounceTimer)
          debounceTimer = null
        }
      }

      function detachInput() {
        try {
          inputUnsubscribe()
        } catch {
          // ignore
        }
        inputUnsubscribe = () => {}
        inputAttached = false
      }

      function start() {
        if (disposed || active) return
        active = true
        ensureInputSubscription()
        if (pollIntervalMs > 0) {
          pollTimer = setInterval(() => {
            if (!disposed) void refresh({ reason: 'poll' })
          }, pollIntervalMs)
          if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref()
        }
        void refresh({ reason: 'start' })
      }

      function stop() {
        active = false
        stopTimers()
        detachInput()
      }

      function suggestionSignature(suggestions) {
        return suggestions.map((item) => `${item.id}\u0000${item.suggestionText}`).join('\u0001')
      }

      function maybeAutoOpen(context) {
        if (!context) return
        let opened = false
        if (!autoOpened.initial && (context.hasDraft || context.turnCount > 0 || context.latestMessageRole === 'user')) {
          autoOpened.initial = true
          try {
            openPanel()
            opened = true
          } catch {
            // Opening the sidebar is best-effort.
          }
        }
        if (!opened && !autoOpened.longContext && context.longContext) {
          autoOpened.longContext = true
          try {
            openPanel()
          } catch {
            // Opening the sidebar is best-effort.
          }
        }
      }

      async function performRefresh(reason) {
        if (disposed) return null
        if (!api || typeof api.suggest !== 'function') {
          setState({ status: 'error', error: 'suggestion service unavailable', refreshing: false })
          return null
        }
        ensureInputSubscription()
        const input = getInput()
        const draftText = getDraftFromInput(input)
        lastDraft = draftText
        setState({ refreshing: true })
        if (store.getSnapshot().suggestions.length === 0) setState({ status: 'loading', error: null })
        let result
        try {
          result = await api.suggest({ sessionId, draftText })
        } catch (error) {
          if (disposed) return null
          const message = toReadableErrorMessage(error, '加载建议失败，请重试')
          setState({
            refreshing: false,
            status: store.getSnapshot().suggestions.length > 0 ? 'ready' : 'error',
            error: message,
          })
          return null
        }
        if (disposed) return null
        const suggestions = Array.isArray(result && result.suggestions) ? result.suggestions : []
        const context = result && result.context && typeof result.context === 'object' ? result.context : null
        const inventory = result && result.inventory && typeof result.inventory === 'object' ? result.inventory : null
        const signature = suggestionSignature(suggestions)
        const changed = signature !== lastSignature
        const previous = store.getSnapshot()
        setState({
          status: 'ready',
          suggestions,
          context,
          inventory,
          error: null,
          refreshing: false,
          ...(changed ? { copiedId: null, filledId: null } : {}),
        })
        if (changed) {
          lastSignature = signature
          if (suggestions.length > 0) {
            log({
              type: 'suggestions_shown',
              suggestionIds: suggestions.map((item) => item.id).slice(0, 12),
              suggestionKinds: suggestions.map((item) => item.kind).slice(0, 12),
              trigger: suggestions[0].trigger || '',
              suggestedCount: suggestions.length,
              turnCount: context ? Number(context.turnCount) || 0 : 0,
              messageCount: context ? Number(context.messageCount) || 0 : 0,
              totalChars: context ? Number(context.totalChars) || 0 : 0,
              longContext: Boolean(context && context.longContext),
              hadDraft: Boolean(context && context.hasDraft),
            })
          }
          maybeAutoOpen(context)
        }
        if (previous.status === 'loading' && suggestions.length === 0) {
          // keep ready + empty state
        }
        return result
      }

      function refresh(opts = {}) {
        if (disposed) return Promise.resolve(null)
        if (inFlight) {
          pendingRefresh = true
          return inFlight
        }
        inFlight = performRefresh(opts.reason || 'manual').finally(() => {
          inFlight = null
          if (pendingRefresh && !disposed && active) {
            pendingRefresh = false
            void refresh({ reason: 'queued' })
          }
        })
        return inFlight
      }

      function findSuggestion(id) {
        return store.getSnapshot().suggestions.find((item) => item && item.id === id) || null
      }

      async function copy(id) {
        const suggestion = findSuggestion(id)
        if (!suggestion) return { ok: false, reason: 'missing' }
        const text = typeof suggestion.suggestionText === 'string' ? suggestion.suggestionText : ''
        if (!text) {
          setState({ error: fallbackTranslate('panel.copyFailed') })
          return { ok: false, reason: 'empty' }
        }
        if (typeof writeClipboard !== 'function') {
          setState({ error: fallbackTranslate('panel.copyFailed') })
          return { ok: false, reason: 'clipboard-unavailable' }
        }
        try {
          const copied = await writeClipboard(text)
          if (copied === false) throw new Error('copy failed')
        } catch {
          setState({ error: fallbackTranslate('panel.copyFailed') })
          return { ok: false, reason: 'copy-failed' }
        }
        setState({ copiedId: id, filledId: null, error: null })
        log({
          type: 'suggestion_copied',
          suggestionId: suggestion.id,
          kind: suggestion.kind,
          trigger: suggestion.trigger,
          length: text.length,
        })
        return { ok: true }
      }

      function fill(id) {
        const suggestion = findSuggestion(id)
        if (!suggestion) return { ok: false, reason: 'missing' }
        if (suggestion.actionable === 'selector') {
          return { ok: false, reason: 'selector' }
        }
        const text = typeof suggestion.suggestionText === 'string' ? suggestion.suggestionText : ''
        if (!text) return { ok: false, reason: 'empty' }
        const input = getInput()
        if (!input || typeof input.setDraft !== 'function') {
          setState({ error: fallbackTranslate('panel.fillFailed') })
          return { ok: false, reason: 'input-unavailable' }
        }
        try {
          input.setDraft(text)
          lastDraft = text
        } catch {
          setState({ error: fallbackTranslate('panel.fillFailed') })
          return { ok: false, reason: 'fill-failed' }
        }
        setState({ filledId: id, copiedId: null, error: null })
        log({
          type: 'suggestion_filled',
          suggestionId: suggestion.id,
          kind: suggestion.kind,
          trigger: suggestion.trigger,
          length: text.length,
        })
        return { ok: true }
      }

      function openPanelAndRefresh() {
        try {
          openPanel()
        } catch {
          // best-effort
        }
        void refresh({ reason: 'open' })
      }

      function dispose() {
        if (disposed) return
        disposed = true
        stopTimers()
        detachInput()
        if (inFlight) {
          try {
            // The in-flight RPC resolves later; its result is ignored.
          } catch {
            // ignore
          }
        }
      }

      const subscribedStore = {
        getSnapshot: () => store.getSnapshot(),
        subscribe(listener) {
          if (typeof listener !== 'function') return () => {}
          const unsubscribe = store.subscribe(listener)
          subscribers += 1
          if (subscribers === 1) start()
          return () => {
            unsubscribe()
            subscribers = Math.max(0, subscribers - 1)
            if (subscribers === 0) stop()
          }
        },
      }

      return {
        sessionId,
        subscribe: subscribedStore.subscribe,
        getSnapshot: subscribedStore.getSnapshot,
        refresh,
        copy,
        fill,
        openPanel: openPanelAndRefresh,
        dispose,
        get disposed() {
          return disposed
        },
        __test: {
          autoOpened,
          get lastSignature() { return lastSignature },
        },
      }
    }

    function createSessionManager(ctx, options = {}) {
      const controllers = new Map()
      let disposed = false

      function resolveService(name) {
        try {
          if (options[name] !== undefined) return options[name]
          if (ctx && ctx[name] !== undefined) return ctx[name]
          if (ctx && typeof ctx.get === 'function') return ctx.get(name)
        } catch {
          return undefined
        }
        return undefined
      }

      function getSessions() { return resolveService('sessions') }
      function getConversation() { return resolveService('conversation') }
      function getSidebar() { return resolveService('sidebarRight') }
      function getConnection() { return resolveService('connection') }

      function openPanelFor() {
        const sidebar = getSidebar()
        if (!sidebar || typeof sidebar.openTab !== 'function') return
        try {
          swallowThenable(sidebar.openTab(TAB_KIND))
        } catch {
          // Without a mounted Session the sidebar cannot open a page.
        }
      }

      function getInputFor(sessionId) {
        try {
          const sessions = getSessions()
          if (!sessions || typeof sessions.scope !== 'function') return undefined
          const actx = sessions.scope(sessionId)
          if (!actx) return undefined
          const conversation = getConversation()
          if (!conversation || !conversation.input || typeof conversation.input.for !== 'function') {
            return undefined
          }
          return conversation.input.for(actx)
        } catch {
          return undefined
        }
      }

      function writeClipboardDefault(text) {
        let nav
        try {
          nav = typeof navigator !== 'undefined' ? navigator : undefined
        } catch {
          nav = undefined
        }
        if (!nav || !nav.clipboard || typeof nav.clipboard.writeText !== 'function') {
          throw new Error('clipboard unavailable')
        }
        return nav.clipboard.writeText(String(text))
      }

      function createApi() {
        return {
          async suggest(payload, callOptions = {}) {
            const connection = getConnection()
            if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') {
              const error = new Error('connection unavailable')
              error.code = 'rpc-transport'
              throw error
            }
            try {
              const result = await callRpc(connection, 'suggest', payload, SUGGEST_TIMEOUT_MS, callOptions.signal)
              return unwrapRpcResult(result, 'suggest')
            } catch (error) {
              if (error && typeof error === 'object') {
                if (error.code === 'timeout') throw error
                if (error.code === 'aborted' || error.name === 'AbortError') {
                  const aborted = new Error('请求已取消')
                  aborted.code = 'aborted'
                  throw aborted
                }
                if (typeof error.message === 'string' && error.message.trim()) throw error
              }
              throw new Error('无法加载提词器建议，请重试')
            }
          },
          async event(payload) {
            try {
              const connection = getConnection()
              if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') return undefined
              const result = await callRpc(connection, 'event', payload, EVENT_TIMEOUT_MS, undefined)
              return result && result.ok === true ? result.value : undefined
            } catch {
              return undefined
            }
          },
        }
      }

      function get(sessionId) {
        if (disposed || typeof sessionId !== 'string' || !sessionId) return undefined
        const existing = controllers.get(sessionId)
        if (existing) return existing
        const api = createApi()
        const controller = createSuggestionController({
          sessionId,
          api,
          getInput: () => getInputFor(sessionId),
          openPanel: openPanelFor,
          writeClipboard: options.writeClipboard || writeClipboardDefault,
          log: (event) => {
            try {
              swallowThenable(api.event({ sessionId, event }))
            } catch {
              // Event logging is fire-and-forget.
            }
          },
          pollIntervalMs: options.pollIntervalMs,
          debounceMs: options.debounceMs,
          now: options.now,
        })
        controllers.set(sessionId, controller)
        return controller
      }

      function peek(sessionId) {
        return controllers.get(sessionId)
      }

      function dispose() {
        if (disposed) return
        disposed = true
        for (const controller of controllers.values()) {
          try {
            controller.dispose()
          } catch {
            // ignore
          }
        }
        controllers.clear()
      }

      return { get, peek, dispose }
    }

    function createComponents(manager) {
      function useControllerState(sessionId) {
        const controller = sessionId && manager ? manager.get(sessionId) : null
        const subscribe = React.useCallback((listener) => (
          controller ? controller.subscribe(listener) : () => {}
        ), [controller])
        const getSnapshot = React.useCallback(() => (
          controller ? controller.getSnapshot() : {
            status: 'idle',
            suggestions: [],
            context: null,
            inventory: null,
            error: null,
            refreshing: false,
            copiedId: null,
            filledId: null,
          }
        ), [controller])
        return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      }

      function kindLabel(translate, kind) {
        const key = `panel.kind.${kind}`
        const value = translate(key)
        return value === key ? translate('panel.kind.capability') : value
      }

      function makeDockButton(scope) {
        return function DockButton(props) {
          const sessionId = props && props.sessionId
          const translate = props && typeof props.t === 'function' ? props.t : fallbackTranslate
          const state = useControllerState(sessionId)
          if (!sessionId) return null
          const count = state.suggestions.length
          const controller = manager.peek(sessionId)
          return h('button', {
            type: 'button',
            className: 'dsh-tp-dock-button',
            'data-tp-dock': '',
            'data-tp-dock-scope': scope,
            'data-tp-count': String(count),
            'data-has-suggestions': count > 0 ? 'true' : 'false',
            title: translate('dock.tooltip'),
            'aria-label': count > 0 ? translate('dock.countAria', { count }) : translate('dock.tooltip'),
            onClick: () => {
              if (controller) controller.openPanel()
            },
          },
            h('span', null, translate('dock.label')),
            count > 0 ? h('span', { className: 'dsh-tp-dock-count' }, String(count)) : null,
          )
        }
      }

      function SuggestionsPanel(props) {
        const sessionId = props && props.sessionId
        const translate = props && typeof props.t === 'function' ? props.t : fallbackTranslate
        const state = useControllerState(sessionId)
        if (!sessionId) {
          return h('div', { className: 'dsh-tp-panel', 'data-tp-panel': '', 'data-tp-panel-status': 'no-session' },
            h('div', { className: 'dsh-tp-empty', role: 'status' }, translate('panel.noSession')),
          )
        }
        const controller = manager.peek(sessionId)
        const suggestions = Array.isArray(state.suggestions) ? state.suggestions : []
        const context = state.context && typeof state.context === 'object' ? state.context : null
        const inventory = state.inventory && typeof state.inventory === 'object' ? state.inventory : null
        const status = state.status || 'idle'
        const count = suggestions.length

        const header = h('div', { className: 'dsh-tp-panel-header' },
          h('div', { className: 'dsh-tp-panel-heading' },
            h('h2', { className: 'dsh-tp-panel-title' }, translate('panel.title')),
            h('p', { className: 'dsh-tp-panel-subtitle' }, translate('panel.guideDescription')),
          ),
          h('button', {
            type: 'button',
            className: 'dsh-tp-button dsh-tp-refresh-button',
            'data-tp-refresh': '',
            disabled: status === 'loading' || state.refreshing === true,
            onClick: () => {
              if (controller) void controller.refresh({ reason: 'manual' })
            },
          }, state.refreshing ? translate('panel.refreshing') : translate('panel.refresh')),
        )

        const contextLine = context
          ? h('div', { className: 'dsh-tp-context', 'data-tp-context': '' },
              h('span', null, translate('panel.context', {
                total: inventory && typeof inventory.total === 'number' ? inventory.total : 0,
                turns: typeof context.turnCount === 'number' ? context.turnCount : 0,
                chars: typeof context.totalChars === 'number' ? context.totalChars : 0,
              })),
              context.longContext ? h('span', { className: 'dsh-tp-long-badge', 'data-tp-long-context': '' }, translate('panel.contextLong')) : null,
            )
          : null

        const progress = status === 'loading'
          ? h('div', { className: 'dsh-tp-empty', 'data-tp-status': 'loading', role: 'status', 'aria-live': 'polite' }, translate('panel.loading'))
          : null

        const errorBox = state.error
          ? h('div', { className: 'dsh-tp-error', 'data-tp-error': '', role: 'alert' }, state.error)
          : null

        const cards = suggestions.map((suggestion) => {
          const item = suggestion && typeof suggestion === 'object' ? suggestion : {}
          const id = typeof item.id === 'string' ? item.id : ''
          const kind = typeof item.kind === 'string' ? item.kind : 'capability'
          const text = typeof item.suggestionText === 'string' ? item.suggestionText : ''
          const copied = state.copiedId === id
          const filled = state.filledId === id
          const selector = item.actionable === 'selector'
          return h('article', {
            key: id || `${kind}:${item.name || text}`,
            className: 'dsh-tp-card',
            'data-tp-suggestion': '',
            'data-tp-suggestion-id': id,
            'data-tp-suggestion-kind': kind,
            'data-tp-trigger': typeof item.trigger === 'string' ? item.trigger : '',
          },
            h('div', { className: 'dsh-tp-card-header' },
              h('span', { className: 'dsh-tp-kind', 'data-tp-suggestion-kind-label': '' }, kindLabel(translate, kind)),
              h('h3', { className: 'dsh-tp-card-title' }, typeof item.title === 'string' && item.title ? item.title : (item.name || id)),
            ),
            text
              ? h('pre', { className: 'dsh-tp-suggestion-line', 'data-tp-suggestion-text': '' }, text)
              : null,
            h('div', { className: 'dsh-tp-field' },
              h('span', { className: 'dsh-tp-field-label', 'data-tp-field-label': '' }, translate('panel.howItWorks')),
              h('p', { className: 'dsh-tp-description', 'data-tp-description': '' }, typeof item.description === 'string' ? item.description : ''),
            ),
            typeof item.whyNow === 'string' && item.whyNow
              ? h('div', { className: 'dsh-tp-field' },
                  h('span', { className: 'dsh-tp-field-label', 'data-tp-field-label': '' }, translate('panel.whyNow')),
                  h('p', { className: 'dsh-tp-why', 'data-tp-why': '' }, item.whyNow),
                )
              : null,
            selector
              ? h('p', { className: 'dsh-tp-why', 'data-tp-selector-hint': '' }, translate('panel.selectorHint'))
              : h('div', { className: 'dsh-tp-card-actions' },
                  h('button', {
                    type: 'button',
                    className: 'dsh-tp-button',
                    'data-tp-copy': '',
                    onClick: () => {
                      if (controller) void controller.copy(id)
                    },
                  }, copied ? translate('panel.copied') : translate('panel.copy')),
                  h('button', {
                    type: 'button',
                    className: 'dsh-tp-button dsh-tp-button-primary',
                    'data-tp-fill': '',
                    onClick: () => {
                      if (controller) controller.fill(id)
                    },
                  }, filled ? translate('panel.filled') : translate('panel.fill')),
                ),
            typeof item.sourcePath === 'string' && item.sourcePath
              ? h('p', { className: 'dsh-tp-source', 'data-tp-source': '', title: item.sourcePath }, translate('panel.source', { path: item.sourcePath }))
              : null,
          )
        })

        const empty = status === 'ready' && count === 0 && !state.error
          ? h('p', { className: 'dsh-tp-empty', 'data-tp-empty': '', role: 'status' }, translate('panel.empty'))
          : null

        return h('div', {
          className: 'dsh-tp-panel',
          'data-tp-panel': '',
          'data-tp-panel-status': status,
          'data-tp-suggestion-count': String(count),
        },
          header,
          contextLine,
          progress,
          errorBox,
          cards.length > 0 ? h('div', { className: 'dsh-tp-list', 'data-tp-suggestion-list': '' }, cards) : empty,
          h('p', { className: 'dsh-tp-footer', 'data-tp-footer': '' }, translate('panel.footer')),
        )
      }

      return {
        DockButton: makeDockButton('dock'),
        HeroButton: makeDockButton('hero'),
        SuggestionsPanel,
      }
    }

    function apply(ctx) {
      const localeService = ctx && ctx.locale
      if (localeService && typeof localeService.register === 'function') {
        ctx.effect(() => localeService.register(LOCALE_NS, LOCALES), 'teleprompter: labels')
      }
      const translate = localeService && typeof localeService.bind === 'function'
        ? localeService.bind(LOCALE_NS)
        : fallbackTranslate

      const manager = createSessionManager(ctx, { t: translate })
      ctx.effect(() => () => manager.dispose(), 'teleprompter: session manager')

      ctx.effect(() => {
        if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') {
          return () => {}
        }
        const target = document.head || document.documentElement || null
        if (!target || typeof target.appendChild !== 'function') return () => {}
        const style = document.createElement('style')
        if (style && typeof style.setAttribute === 'function') {
          style.setAttribute('data-plugin', STYLE_PLUGIN_ID)
        }
        style.textContent = STYLE_TEXT
        target.appendChild(style)
        return () => {
          try {
            if (typeof style.remove === 'function') style.remove()
            else if (style.parentNode && typeof style.parentNode.removeChild === 'function') {
              style.parentNode.removeChild(style)
            }
          } catch {
            // Style cleanup is best-effort.
          }
        }
      }, 'teleprompter: styles')

      if (ctx.sidebarRightTabs && typeof ctx.sidebarRightTabs.register === 'function') {
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          title: () => translate('panel.title'),
          guide: [
            {
              id: 'teleprompter',
              order: 40,
              title: () => translate('panel.title'),
              description: () => translate('panel.guideDescription'),
            },
          ],
        }), 'teleprompter: sidebar tab type')
      }

      const components = createComponents(manager)
      const slots = ctx.slots
      if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
        slots.inject('conversation.composer.dock', () => slots.register({
          name: 'conversation.composer.dock',
          id: SLOT_ID_DOCK,
          order: 50,
          locale: LOCALE_NS,
        }, components.DockButton))
        slots.inject('conversation.input.left', () => slots.register({
          name: 'conversation.input.left',
          id: SLOT_ID_HERO,
          order: 50,
          locale: LOCALE_NS,
        }, components.HeroButton))
        slots.inject('sidebar.right.pane.tab', () => slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: LOCALE_NS,
        }, components.SuggestionsPanel))
      }
    }

    return {
      inject: [
        'slots',
        'locale',
        'uiSession',
        'sessions',
        'connection',
        'conversation',
        'sidebarRight',
        'sidebarRightTabs',
      ],
      apply,
      __test: {
        createSnapshotStore,
        createSuggestionController,
        createSessionManager,
        locales: LOCALES,
        styleText: STYLE_TEXT,
        toReadableErrorMessage,
      },
    }
  },
})
