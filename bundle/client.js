// DSH Teleprompter client module: browser UI + pure state machine.
// Loaded by DSH's hand-written ModuleLoader; only `react` may be required.
window.__ModuleLoader__.load({
  id: '@local/dsh-teleprompter',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    function isPlainObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    function shallowEqualObjects(left, right) {
      if (Object.is(left, right)) return true
      if (!isPlainObject(left) || !isPlainObject(right)) return false
      const leftKeys = Object.keys(left)
      const rightKeys = Object.keys(right)
      if (leftKeys.length !== rightKeys.length) return false
      for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key)) return false
        if (!Object.is(left[key], right[key])) return false
      }
      return true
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
        if (typeof updater === 'function') {
          next = updater(state)
        } else if (isPlainObject(updater) && isPlainObject(state)) {
          next = { ...state, ...updater }
        } else {
          next = updater
        }
        if (Object.is(next, state) || shallowEqualObjects(next, state)) return false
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
          return () => {
            listeners.delete(listener)
          }
        },
        set,
        update,
      }
    }

    function computeEditDistance(a, b) {
      const left = typeof a === 'string' ? a : String(a ?? '')
      const right = typeof b === 'string' ? b : String(b ?? '')
      if (left === right) return 0
      if (left.length === 0) return right.length
      if (right.length === 0) return left.length

      // Trim the shared prefix/suffix to keep the DP small for ordinary edits.
      let start = 0
      while (start < left.length && start < right.length && left[start] === right[start]) start += 1
      let leftEnd = left.length
      let rightEnd = right.length
      while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) {
        leftEnd -= 1
        rightEnd -= 1
      }
      const leftPart = left.slice(start, leftEnd)
      const rightPart = right.slice(start, rightEnd)
      if (leftPart.length === 0) return rightPart.length
      if (rightPart.length === 0) return leftPart.length
      // Degrade for pathologically long inputs instead of allocating huge matrices.
      if (leftPart.length * rightPart.length > 4000000) {
        return Math.max(leftPart.length, rightPart.length)
      }

      const rows = leftPart.length
      const cols = rightPart.length
      let previous = new Array(cols + 1)
      let current = new Array(cols + 1)
      for (let j = 0; j <= cols; j += 1) previous[j] = j
      for (let i = 1; i <= rows; i += 1) {
        current[0] = i
        const leftChar = leftPart[i - 1]
        for (let j = 1; j <= cols; j += 1) {
          const cost = leftChar === rightPart[j - 1] ? 0 : 1
          const deletion = previous[j] + 1
          const insertion = current[j - 1] + 1
          const substitution = previous[j - 1] + cost
          current[j] = Math.min(deletion, insertion, substitution)
        }
        const swap = previous
        previous = current
        current = swap
      }
      return previous[cols]
    }

    function countChars(text) {
      return typeof text === 'string' ? text.length : 0
    }

    const ENABLED_STORAGE_PREFIX = 'dsh.teleprompter.enabled.'
    const GENERATE_TIMEOUT_MS = 90000
    const EVENT_TIMEOUT_MS = 5000
    const LOCALE_NS = 'teleprompter'
    const TAB_ID = '@local/dsh-teleprompter'
    const TAB_KIND = 'teleprompter'
    const RPC_CHANNEL = '/teleprompter'
    const STYLE_PLUGIN_ID = '@local/dsh-teleprompter'
    const SLOT_ID_DOCK = 'teleprompter-toggle'
    const SLOT_ID_HERO = 'teleprompter-hero-toggle'

    const LOCALES = {
      zh: {
        'toggle.label': '提词器',
        'toggle.on': '已开启',
        'toggle.off': '已关闭',
        'toggle.title': '开启后发送只生成可编辑草稿，确认前不执行任务；关闭后恢复默认输入框',
        'composer.ariaLabel': '提词器输入',
        'composer.hint': '提词器已开启：发送只生成草稿，不执行任务',
        'composer.inputAria': '提词器请求输入框',
        'composer.placeholder': '描述你想让 DSH 做的事…',
        'composer.generate': '生成草稿',
        'composer.generating': '生成中…',
        'panel.title': '提词器草稿',
        'panel.guideDescription': '生成可编辑的任务草稿，确认后再执行',
        'panel.empty': '还没有草稿。在输入框提交请求即可生成可编辑草稿，确认前不会执行任务。',
        'panel.generating': '正在生成草稿…',
        'panel.ready': '草稿已生成，可编辑后采用。',
        'panel.badge.fallback': '本地回退',
        'panel.badge.llm': '模型生成',
        'panel.badge.adopted': '已采用',
        'panel.capabilitiesTitle': '推荐能力',
        'panel.noCapabilities': '未匹配到已安装能力',
        'panel.noSession': '没有活动的会话',
        'panel.generateFailed': '没有生成草稿，请在输入框重试或重新生成。',
        'panel.editorAria': '可编辑的提词器草稿',
        'panel.copy': '复制',
        'panel.copied': '已复制',
        'panel.adopt': '采用并执行',
        'panel.adopting': '发送中…',
        'panel.adopted': '已采用',
        'panel.regenerate': '重新生成',
        'panel.adoptedHint': '已发送一次并跳过提词器改写。',
        'panel.progressAria': '正在生成提词器草稿',
        'panel.meta': '候选 {candidateCount} · 耗时 {latencyMs} ms · Token {tokens} · 未知引用 {unknown}',
        'panel.capabilityType': '类型：{type}',
        'panel.capabilityReason': '理由：{reason}',
        'panel.capabilityInvocation': '调用：{invocation}',
        'panel.capabilityPurpose': '用途：{purpose}',
      },
      en: {
        'toggle.label': 'Teleprompter',
        'toggle.on': 'On',
        'toggle.off': 'Off',
        'toggle.title': 'When on, sending only drafts an editable instruction and nothing runs before you confirm; turning it off restores the normal composer',
        'composer.ariaLabel': 'Teleprompter input',
        'composer.hint': 'Teleprompter is on: sending only drafts an instruction and does not run the task',
        'composer.inputAria': 'Teleprompter request input',
        'composer.placeholder': 'Describe what you want DSH to do…',
        'composer.generate': 'Generate draft',
        'composer.generating': 'Generating…',
        'panel.title': 'Teleprompter draft',
        'panel.guideDescription': 'Draft an editable task instruction and confirm before it runs',
        'panel.empty': 'No draft yet. Submit a request in the composer to generate an editable draft; nothing runs before you confirm.',
        'panel.generating': 'Generating draft…',
        'panel.ready': 'Draft ready. Edit it, then adopt when satisfied.',
        'panel.badge.fallback': 'Local fallback',
        'panel.badge.llm': 'Model draft',
        'panel.badge.adopted': 'Adopted',
        'panel.capabilitiesTitle': 'Selected capabilities',
        'panel.noCapabilities': 'No installed capabilities matched',
        'panel.noSession': 'No active session',
        'panel.generateFailed': 'No draft was generated. Retry from the composer or regenerate.',
        'panel.editorAria': 'Editable teleprompter draft',
        'panel.copy': 'Copy',
        'panel.copied': 'Copied',
        'panel.adopt': 'Adopt & Execute',
        'panel.adopting': 'Sending…',
        'panel.adopted': 'Adopted',
        'panel.regenerate': 'Regenerate',
        'panel.adoptedHint': 'Sent once and the teleprompter rewrite was skipped.',
        'panel.progressAria': 'Generating teleprompter draft',
        'panel.meta': 'Candidates {candidateCount} · Latency {latencyMs} ms · Tokens {tokens} · Unknown refs {unknown}',
        'panel.capabilityType': 'Type: {type}',
        'panel.capabilityReason': 'Reason: {reason}',
        'panel.capabilityInvocation': 'Invocation: {invocation}',
        'panel.capabilityPurpose': 'Purpose: {purpose}',
      },
    }

    const STYLE_TEXT = `
.dsh-tp-toggle {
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
.dsh-tp-toggle:hover {
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08));
}
.dsh-tp-toggle[aria-pressed="true"] {
  color: var(--dsw-alias-label-primary, inherit);
  border-color: var(--dsw-alias-state-business-primary, #4176e6);
  background: var(--dsw-alias-state-business-tertiary, rgba(65, 118, 230, 0.1));
}
.dsh-tp-toggle-state { color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-dock { display: flex; justify-content: flex-end; }
.dsh-tp-composer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
  box-sizing: border-box;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-tp-composer-hint { font-size: 12px; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-composer-input,
.dsh-tp-draft {
  width: 100%;
  box-sizing: border-box;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
}
.dsh-tp-composer-input {
  min-height: 78px;
  padding: 4px 2px;
  border: 0;
  background: transparent;
  resize: none;
}
.dsh-tp-composer-input:focus-visible,
.dsh-tp-draft:focus-visible,
.dsh-tp-button:focus-visible,
.dsh-tp-send:focus-visible,
.dsh-tp-toggle:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, #4176e6);
  outline-offset: 2px;
}
.dsh-tp-draft {
  flex: 1 1 260px;
  min-height: 240px;
  resize: vertical;
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-size: 12px;
  line-height: 1.5;
}
.dsh-tp-draft[readonly] {
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-tp-composer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh-tp-send,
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
.dsh-tp-send {
  border-color: var(--dsw-alias-label-primary, #0f1115);
  color: var(--dsw-alias-label-primary-inverted, #fff);
  background: var(--dsw-alias-label-primary, #0f1115);
}
.dsh-tp-adopt {
  border-color: var(--dsw-alias-label-primary, #0f1115);
  color: var(--dsw-alias-label-primary-inverted, #fff);
  background: var(--dsw-alias-label-primary, #0f1115);
  font-weight: 600;
}
.dsh-tp-send:disabled,
.dsh-tp-button:disabled { opacity: 0.5; cursor: default; }
.dsh-tp-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px;
  height: 100%;
  box-sizing: border-box;
  overflow: auto;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-tp-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh-tp-panel-title { margin: 0; font-size: 14px; font-weight: 600; }
.dsh-tp-badges { display: inline-flex; gap: 6px; flex-wrap: wrap; }
.dsh-tp-badge {
  padding: 2px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.1));
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11px;
}
.dsh-tp-badge-adopted {
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-bg-layer-2, transparent);
  border: 1px solid var(--dsw-alias-state-success-primary, #2f9e44);
}
.dsh-tp-feedback { font-size: 12px; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-progress {
  width: 100%;
  height: 4px;
  overflow: hidden;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.15));
}
.dsh-tp-progress-fill {
  width: 35%;
  height: 100%;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-state-business-primary, #4176e6);
  animation: dsh-tp-progress-slide 1.2s ease-in-out infinite;
}
@keyframes dsh-tp-progress-slide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(300%); }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-tp-progress-fill {
    width: 100%;
    animation: none;
    opacity: 0.6;
  }
}
.dsh-tp-capabilities { display: flex; flex-direction: column; gap: 8px; }
.dsh-tp-section-title { margin: 0; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-capability {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-2, transparent);
}
.dsh-tp-capability-name { font-size: 12px; font-weight: 600; }
.dsh-tp-capability-meta,
.dsh-tp-capability-invocation { font-size: 11px; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-capability-invocation { font-family: var(--ds-font-family-code, ui-monospace, monospace); }
.dsh-tp-capabilities-empty { font-size: 12px; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-meta { font-size: 12px; color: var(--dsw-alias-label-secondary, inherit); }
.dsh-tp-error {
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-state-error-primary, #e03131);
  border-left-width: 3px;
  border-radius: var(--dsw-radius-md, 8px);
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-bg-layer-2, transparent);
  font-size: 12px;
}
.dsh-tp-actions { display: flex; flex-wrap: wrap; gap: 8px; }
`

    const EMPTY_CONTROLLER_SNAPSHOT = Object.freeze({
      enabled: false,
      status: 'idle',
      requestText: '',
      mode: null,
      draft: null,
      generatedText: '',
      editedText: '',
      adoptRequestId: null,
      copied: false,
      error: null,
      editCount: 0,
      adopted: false,
    })

    function selectComposerTakeover(owner) {
      return owner && owner.pendingInteraction && owner.pendingInteraction.kind === 'teleprompter'
        ? owner.pendingInteraction
        : null
    }

    function tokenTotal(draft) {
      const tokens = draft && draft.tokens
      if (typeof tokens === 'number' && Number.isFinite(tokens)) return tokens
      if (tokens && typeof tokens === 'object') {
        for (const key of ['totalTokens', 'total', 'total_tokens']) {
          if (typeof tokens[key] === 'number' && Number.isFinite(tokens[key])) return tokens[key]
        }
        const input = typeof tokens.prompt === 'number'
          ? tokens.prompt
          : (typeof tokens.inputTokens === 'number' ? tokens.inputTokens : 0)
        const output = typeof tokens.completion === 'number'
          ? tokens.completion
          : (typeof tokens.outputTokens === 'number' ? tokens.outputTokens : 0)
        return input + output
      }
      return 0
    }

    function fallbackTranslate(key, params) {
      const template = LOCALES.zh[key] ?? key
      if (!params || typeof template !== 'string') return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (
        params[name] === undefined ? '' : String(params[name])
      ))
    }

    function enabledStorageKey(sessionId) {
      return `${ENABLED_STORAGE_PREFIX}${sessionId}`
    }

    let sharedMemoryStorage = null

    function getSharedMemoryStorage() {
      if (!sharedMemoryStorage) {
        const map = new Map()
        sharedMemoryStorage = {
          getItem(key) {
            return map.has(key) ? map.get(key) : null
          },
          setItem(key, value) {
            map.set(key, String(value))
          },
          removeItem(key) {
            map.delete(key)
          },
        }
      }
      return sharedMemoryStorage
    }

    function createDefaultStorage() {
      const memory = getSharedMemoryStorage()
      function getLocal() {
        try {
          if (typeof localStorage !== 'undefined' && localStorage) return localStorage
        } catch {
          // Access can throw under privacy/sandbox policies.
        }
        return null
      }
      return {
        getItem(key) {
          try {
            const local = getLocal()
            if (local && typeof local.getItem === 'function') {
              const value = local.getItem(key)
              return value === undefined ? null : value
            }
          } catch {
            // Fall through to memory.
          }
          return memory.getItem(key)
        },
        setItem(key, value) {
          try {
            const local = getLocal()
            if (local && typeof local.setItem === 'function') {
              local.setItem(key, String(value))
              return
            }
          } catch {
            // Fall through to memory.
          }
          memory.setItem(key, value)
        },
        removeItem(key) {
          try {
            const local = getLocal()
            if (local && typeof local.removeItem === 'function') {
              local.removeItem(key)
              return
            }
          } catch {
            // Fall through to memory.
          }
          memory.removeItem(key)
        },
      }
    }

    function readEnabledFromStorage(storage, sessionId) {
      try {
        if (!storage || typeof storage.getItem !== 'function') return false
        const raw = storage.getItem(enabledStorageKey(sessionId))
        if (typeof raw !== 'string') return false
        const normalized = raw.trim().toLowerCase()
        return normalized === '1' || normalized === 'true'
      } catch {
        return false
      }
    }

    function writeEnabledToStorage(storage, sessionId, enabled) {
      try {
        if (!storage || typeof storage.setItem !== 'function') return
        storage.setItem(enabledStorageKey(sessionId), enabled ? '1' : '0')
      } catch {
        // Storage unavailability is non-fatal; runtime state still updates.
      }
    }

    function defaultRandomUUID() {
      try {
        if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
          return crypto.randomUUID()
        }
      } catch {
        // Fall back to a time-based id.
      }
      return `tp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }

    function toReadableErrorMessage(error, fallback) {
      const fallbackMessage = fallback || '请求失败，请重试'
      if (typeof error === 'string') {
        return error.trim() ? error : fallbackMessage
      }
      if (error && typeof error === 'object') {
        if (error.code === 'timeout' || error.name === 'AbortError' || error.name === 'TimeoutError') {
          if (typeof error.message === 'string' && error.message.trim() && error.code !== 'timeout') {
            return '请求超时或已取消，请重试'
          }
        }
        if (typeof error.message === 'string' && error.message.trim()) return error.message
        if (typeof error.code === 'string' && error.code.trim()) {
          return `${fallbackMessage}（${error.code}）`
        }
      }
      return fallbackMessage
    }

    function swallowThenable(result) {
      if (result && typeof result.then === 'function') {
        try {
          result.then(undefined, () => {})
        } catch {
          // Ignore secondary failures.
        }
      }
    }

    function makeRpcError(code, message, details) {
      const error = new Error(message || code || '请求失败')
      error.code = code || 'rpc-failed'
      if (details !== undefined) error.details = details
      return error
    }

    function callWithTimeout(connection, endpoint, payload, timeoutMs, outerSignal) {
      return new Promise((resolve, reject) => {
        if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') {
          reject(makeRpcError('unavailable', '连接服务不可用，请检查 DSH 连接'))
          return
        }
        const controller = typeof AbortController === 'function'
          ? new AbortController()
          : { signal: undefined, abort() {} }
        let settled = false
        let timer = null
        let onOuterAbort = null

        function cleanup() {
          if (timer !== null) {
            clearTimeout(timer)
            timer = null
          }
          if (outerSignal && onOuterAbort && typeof outerSignal.removeEventListener === 'function') {
            try {
              outerSignal.removeEventListener('abort', onOuterAbort)
            } catch {
              // Ignore listener cleanup failures.
            }
          }
        }

        function finishResolve(value) {
          if (settled) return
          settled = true
          cleanup()
          resolve(value)
        }

        function finishReject(error) {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        }

        if (outerSignal) {
          if (outerSignal.aborted) {
            finishReject(makeRpcError('aborted', '请求已取消，请重试'))
            return
          }
          if (typeof outerSignal.addEventListener === 'function') {
            onOuterAbort = () => {
              try {
                controller.abort()
              } catch {
                // The controller may already be aborted.
              }
              finishReject(makeRpcError('aborted', '请求已取消，请重试'))
            }
            outerSignal.addEventListener('abort', onOuterAbort, { once: true })
          }
        }

        const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : (endpoint === 'event' ? EVENT_TIMEOUT_MS : GENERATE_TIMEOUT_MS)
        timer = setTimeout(() => {
          try {
            controller.abort()
          } catch {
            // Ignore abort failures.
          }
          finishReject(makeRpcError(
            'timeout',
            endpoint === 'generate' ? '生成请求超时，请重试' : '事件请求超时',
          ))
        }, effectiveTimeout)

        let callResult
        try {
          callResult = connection.rpc.call(RPC_CHANNEL, endpoint, payload, controller.signal)
        } catch (error) {
          finishReject(error)
          return
        }
        Promise.resolve(callResult).then(
          (result) => finishResolve(result),
          (error) => finishReject(error),
        )
      })
    }

    function unwrapRpcResult(result, endpoint) {
      if (result && result.ok === true) return result.value
      const error = result && result.error && typeof result.error === 'object' ? result.error : {}
      const fallback = endpoint === 'generate' ? '生成失败，请重试' : '事件上报失败'
      const code = typeof error.code === 'string' && error.code ? error.code : `${endpoint || 'rpc'}-failed`
      const message = toReadableErrorMessage(error, fallback)
      throw makeRpcError(code, message, error.details)
    }

    function createDraftController(options = {}) {
      const sessionId = options.sessionId
      const api = options.api || {}
      const openPanel = options.openPanel
      const sendPrompt = options.sendPrompt
      const clearInput = options.clearInput
      const writeClipboard = options.writeClipboard
      const randomUUID = options.randomUUID
      const onEnabledChange = options.onEnabledChange
      const storage = options.storage && typeof options.storage.getItem === 'function'
        ? options.storage
        : createDefaultStorage()

      const snapshotStore = createSnapshotStore({
        enabled: readEnabledFromStorage(storage, sessionId),
        status: 'idle',
        requestText: '',
        mode: null,
        draft: null,
        generatedText: '',
        editedText: '',
        adoptRequestId: null,
        copied: false,
        error: null,
        editCount: 0,
        adopted: false,
      })
      let operationSeq = 0

      function setState(patch) {
        const current = snapshotStore.getSnapshot()
        let changed = false
        const next = { ...current }
        for (const key of Object.keys(patch)) {
          if (!Object.is(current[key], patch[key])) {
            next[key] = patch[key]
            changed = true
          }
        }
        if (!changed) return false
        snapshotStore.set(next)
        return true
      }

      function log(event) {
        if (typeof options.log === 'function') {
          try {
            swallowThenable(options.log(event))
          } catch {
            // Logging must never disturb UI state.
          }
          return
        }
        if (!api || typeof api.event !== 'function') return
        try {
          swallowThenable(api.event({ sessionId, event }))
        } catch {
          // Logging must never disturb UI state.
        }
      }

      function invokeOpenPanel() {
        if (typeof openPanel !== 'function') return
        try {
          swallowThenable(openPanel())
        } catch {
          // Opening the panel is best-effort.
        }
      }

      function invokeClearInput() {
        if (typeof clearInput !== 'function') return
        try {
          swallowThenable(clearInput())
        } catch {
          // Clearing the composer draft is best-effort.
        }
      }

      function getSnapshot() {
        return snapshotStore.getSnapshot()
      }

      function subscribe(listener) {
        return snapshotStore.subscribe(listener)
      }

      function isEnabled() {
        return snapshotStore.getSnapshot().enabled
      }

      function setEnabled(enabled, optionsArg = {}) {
        const next = Boolean(enabled)
        const current = snapshotStore.getSnapshot()
        if (current.enabled === next) {
          return { ok: true, enabled: next }
        }
        setState({ enabled: next })
        writeEnabledToStorage(storage, sessionId, next)
        if (typeof onEnabledChange === 'function') {
          try {
            swallowThenable(onEnabledChange(next, optionsArg))
          } catch {
            // Manager-side pending publication is resilient.
          }
        }
        return { ok: true, enabled: next }
      }

      async function submit(requestText, mode = 'generate') {
        const text = typeof requestText === 'string' ? requestText.trim() : ''
        if (!text) return { ok: false, reason: 'empty' }
        const requestMode = mode === 'regenerate' ? 'regenerate' : 'generate'
        const current = snapshotStore.getSnapshot()
        if (current.status === 'generating' || current.status === 'adopting') {
          return { ok: false, reason: 'busy' }
        }
        const oldDraft = current.draft
        if (requestMode === 'generate' && oldDraft && current.status !== 'adopted') {
          log({ type: 'draft_abandoned', draftId: oldDraft.draftId, reason: 'replaced' })
        }
        invokeOpenPanel()

        const patch = {
          status: 'generating',
          requestText: text,
          mode: requestMode,
          error: null,
          copied: false,
        }
        if (requestMode === 'generate') {
          patch.draft = null
          patch.generatedText = ''
          patch.editedText = ''
          patch.adoptRequestId = null
          patch.editCount = 0
          patch.adopted = false
        } else {
          patch.adopted = false
        }
        setState(patch)

        const token = (operationSeq += 1)
        const payload = { sessionId, requestText: text, mode: requestMode }
        if (oldDraft && oldDraft.draftId) payload.previousDraftId = oldDraft.draftId

        let result
        try {
          if (!api || typeof api.generate !== 'function') throw new Error('生成服务不可用')
          const abortController = typeof AbortController === 'function' ? new AbortController() : null
          result = await api.generate(payload, { signal: abortController ? abortController.signal : undefined })
        } catch (error) {
          if (token !== operationSeq) return { ok: false, reason: 'stale' }
          const message = toReadableErrorMessage(error, '生成失败，请重试')
          if (requestMode === 'regenerate' && oldDraft) {
            setState({ status: 'ready', error: message })
          } else {
            setState({ status: 'error', error: message })
          }
          return { ok: false, error: message }
        }
        if (token !== operationSeq) return { ok: false, reason: 'stale' }

        const draft = result && result.draft
        if (!draft || typeof draft !== 'object') {
          const message = result && result.error
            ? toReadableErrorMessage(result.error, '生成失败，请重试')
            : '生成失败：响应为空'
          if (requestMode === 'regenerate' && oldDraft) {
            setState({ status: 'ready', error: message })
          } else {
            setState({ status: 'error', error: message })
          }
          return { ok: false, error: message }
        }

        const draftText = typeof draft.draftText === 'string' ? draft.draftText : ''
        setState({
          status: 'ready',
          draft,
          generatedText: draftText,
          editedText: draftText,
          requestText: typeof draft.requestText === 'string' && draft.requestText ? draft.requestText : text,
          adoptRequestId: null,
          copied: false,
          error: null,
          adopted: false,
          editCount: 0,
        })
        return { ok: true, draft }
      }

      async function regenerate() {
        const current = snapshotStore.getSnapshot()
        if (current.status === 'generating' || current.status === 'adopting') {
          return { ok: false, reason: 'busy' }
        }
        const requestText = typeof current.requestText === 'string' ? current.requestText.trim() : ''
        if (!requestText) return { ok: false, reason: 'empty' }
        return submit(requestText, 'regenerate')
      }

      function updateEditedText(text) {
        const current = snapshotStore.getSnapshot()
        if (!current.draft) return { ok: false }
        const nextText = typeof text === 'string' ? text : ''
        if (nextText === current.editedText) return { ok: true }
        setState({
          editedText: nextText,
          copied: false,
          editCount: current.editCount + 1,
        })
        return { ok: true }
      }

      async function copy() {
        const current = snapshotStore.getSnapshot()
        if (!current.draft) return { ok: false }
        if (typeof writeClipboard !== 'function') {
          const message = '剪贴板不可用，请手动复制'
          setState({ copied: false, error: message })
          return { ok: false, error: message }
        }
        try {
          const copied = await writeClipboard(current.editedText)
          if (copied === false) throw new Error('剪贴板不可用，请手动复制')
        } catch (error) {
          const message = toReadableErrorMessage(error, '复制失败，请手动复制')
          setState({ copied: false, error: message })
          return { ok: false, error: message }
        }
        setState({ copied: true, error: null })
        log({
          type: 'draft_copied',
          draftId: current.draft.draftId,
          length: countChars(current.editedText),
        })
        return { ok: true }
      }

      function clearCopied() {
        if (snapshotStore.getSnapshot().copied) setState({ copied: false })
        return { ok: true }
      }

      async function adopt() {
        const current = snapshotStore.getSnapshot()
        if (current.status === 'adopting') return { ok: false, reason: 'busy' }
        if (current.status === 'adopted') return { ok: false, reason: 'already-adopted' }
        if (current.status !== 'ready') return { ok: false, reason: 'not-ready' }
        if (!current.draft) return { ok: false, reason: 'no-draft' }
        const text = typeof current.editedText === 'string' ? current.editedText : ''
        if (!text.trim()) return { ok: false, reason: 'empty' }

        let requestId = current.adoptRequestId
        if (!requestId) {
          try {
            requestId = typeof randomUUID === 'function' ? randomUUID() : defaultRandomUUID()
          } catch {
            requestId = defaultRandomUUID()
          }
          if (typeof requestId !== 'string' || !requestId) requestId = defaultRandomUUID()
        }

        const generatedText = typeof current.generatedText === 'string' ? current.generatedText : ''
        const editDistance = computeEditDistance(generatedText, text)
        const generatedLength = countChars(generatedText)
        const adoptedLength = countChars(text)

        // Synchronous lock: a second click observes 'adopting' before any await.
        setState({ status: 'adopting', adoptRequestId: requestId, error: null })

        let result
        try {
          if (typeof sendPrompt !== 'function') throw new Error('发送服务不可用')
          result = await sendPrompt({ sessionId, text, requestId })
        } catch (error) {
          result = {
            ok: false,
            error: { code: 'exception', message: toReadableErrorMessage(error, '发送失败，请重试') },
          }
        }

        if (!result || result.ok !== true) {
          const errorInfo = result && result.error && typeof result.error === 'object' ? result.error : {}
          const code = typeof errorInfo.code === 'string' && errorInfo.code ? errorInfo.code : 'send-failed'
          const message = toReadableErrorMessage(errorInfo.message || errorInfo, '发送失败，请重试')
          setState({ status: 'ready', error: message, adopted: false })
          log({
            type: 'draft_adopt_failed',
            draftId: current.draft.draftId,
            requestId,
            errorCode: code,
            errorMessage: message,
          })
          return { ok: false, error: { code, message } }
        }

        setState({ status: 'adopted', adopted: true, copied: false, error: null })
        log({
          type: 'draft_adopted',
          draftId: current.draft.draftId,
          requestId,
          editDistance,
          generatedLength,
          adoptedLength,
          bypass: true,
          generationMode: current.draft.generationMode,
        })
        invokeClearInput()
        return { ok: true, requestId }
      }

      function reset() {
        operationSeq += 1
        setState({
          status: 'idle',
          requestText: '',
          mode: null,
          draft: null,
          generatedText: '',
          editedText: '',
          adoptRequestId: null,
          copied: false,
          error: null,
          editCount: 0,
          adopted: false,
        })
        return { ok: true }
      }

      return {
        getSnapshot,
        subscribe,
        setEnabled,
        isEnabled,
        submit,
        regenerate,
        updateEditedText,
        copy,
        adopt,
        clearCopied,
        reset,
      }
    }

    function createSessionManager(ctx, options = {}) {
      const createController = typeof options.createController === 'function'
        ? options.createController
        : createDraftController
      const storage = options.storage && typeof options.storage.getItem === 'function'
        ? options.storage
        : createDefaultStorage()
      const now = typeof options.now === 'function' ? options.now : () => Date.now()
      const generateTimeoutMs = typeof options.generateTimeoutMs === 'number' && options.generateTimeoutMs > 0
        ? options.generateTimeoutMs
        : GENERATE_TIMEOUT_MS
      const eventTimeoutMs = typeof options.eventTimeoutMs === 'number' && options.eventTimeoutMs > 0
        ? options.eventTimeoutMs
        : EVENT_TIMEOUT_MS
      const controllers = new Map()
      const pendingBySession = new Map()
      let pendingCounter = 0
      let disposed = false

      function resolveService(name) {
        try {
          const direct = ctx ? ctx[name] : undefined
          if (direct !== undefined) return direct
        } catch {
          // A proxy ctx may throw on absent services.
        }
        try {
          if (ctx && typeof ctx.get === 'function') return ctx.get(name)
        } catch {
          // Treat lookup failures as an unavailable service.
        }
        return undefined
      }

      function getConnection() {
        return options.connection !== undefined ? options.connection : resolveService('connection')
      }

      function getSidebarRight() {
        return options.sidebarRight !== undefined ? options.sidebarRight : resolveService('sidebarRight')
      }

      function getSessions() {
        return options.sessions !== undefined ? options.sessions : resolveService('sessions')
      }

      function getConversation() {
        return options.conversation !== undefined ? options.conversation : resolveService('conversation')
      }

      function createApi(sessionId) {
        return {
          async generate(payload, callOptions = {}) {
            const outerSignal = callOptions && callOptions.signal
            let result
            try {
              result = await callWithTimeout(
                getConnection(),
                'generate',
                payload,
                generateTimeoutMs,
                outerSignal,
              )
            } catch (error) {
              if (error && typeof error === 'object') {
                if (error.code === 'timeout') throw error
                if (error.code === 'aborted' || error.name === 'AbortError') {
                  throw makeRpcError('aborted', '请求超时或已取消，请重试')
                }
                if (typeof error.message === 'string' && error.message.trim()) {
                  if (typeof error.code !== 'string') {
                    try {
                      error.code = 'rpc-transport'
                    } catch {
                      // Frozen error objects are rethrown as-is.
                    }
                  }
                  throw error
                }
              }
              throw makeRpcError('rpc-transport', toReadableErrorMessage(error, '生成失败，请重试'))
            }
            return unwrapRpcResult(result, 'generate')
          },
          async event(payload) {
            try {
              const result = await callWithTimeout(
                getConnection(),
                'event',
                payload,
                eventTimeoutMs,
                undefined,
              )
              return result && result.ok === true ? result.value : undefined
            } catch {
              return undefined
            }
          },
        }
      }

      function openPanelFor() {
        const sidebar = getSidebarRight()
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

      function clearInputFor(sessionId) {
        try {
          const input = getInputFor(sessionId)
          if (input && typeof input.setDraft === 'function') input.setDraft('')
        } catch {
          // The composer may already be gone.
        }
      }

      async function sendPromptFor(request) {
        const sessionId = request && request.sessionId
        const text = request && request.text
        const requestId = request && request.requestId
        const sessions = getSessions()
        if (!sessions || typeof sessions.using !== 'function') {
          return { ok: false, error: { code: 'unavailable', message: 'sessions service unavailable' } }
        }
        const abortController = typeof AbortController === 'function' ? new AbortController() : null
        const signal = abortController ? abortController.signal : undefined
        try {
          return await sessions.using(
            sessionId,
            { source: 'teleprompter', signal },
            async ({ ready }) => {
              const { session } = await ready
              const snapshot = session && typeof session.getSnapshot === 'function'
                ? session.getSnapshot()
                : undefined
              if (snapshot && snapshot.removed) {
                return { ok: false, error: { code: 'session-removed', message: 'session removed' } }
              }
              if (!session || typeof session.prompt !== 'function') {
                return { ok: false, error: { code: 'prompt-failed', message: 'prompt failed' } }
              }
              const result = await session.prompt([{ type: 'text', text }], 'queue', signal, requestId)
              if (result && result.ok) return { ok: true }
              const error = result && result.error && typeof result.error === 'object' ? result.error : {}
              return {
                ok: false,
                error: {
                  code: error.code !== undefined ? error.code : 'prompt-failed',
                  message: error.message !== undefined ? error.message : 'prompt failed',
                },
              }
            },
          )
        } catch (error) {
          return {
            ok: false,
            error: { code: 'send-failed', message: toReadableErrorMessage(error, '发送失败，请重试') },
          }
        }
      }

      async function writeClipboardDefault(text) {
        let nav
        try {
          nav = typeof navigator !== 'undefined' ? navigator : undefined
        } catch {
          nav = undefined
        }
        if (!nav || !nav.clipboard || typeof nav.clipboard.writeText !== 'function') {
          throw new Error('剪贴板不可用，请手动复制')
        }
        await nav.clipboard.writeText(String(text))
      }

      const registerPending = typeof options.registerPending === 'function'
        ? options.registerPending
        : (precedence) => {
            const uiSession = resolveService('uiSession')
            if (!uiSession || typeof uiSession.registerPendingInteraction !== 'function') return null
            return uiSession.registerPendingInteraction(precedence)
          }
      let publishPending = null
      try {
        const publisher = registerPending(() => -1)
        if (typeof publisher === 'function') publishPending = publisher
      } catch {
        publishPending = null
      }

      function ensurePendingInternal(sessionId, controller) {
        if (disposed || !sessionId || !controller || !publishPending) return false
        if (typeof controller.isEnabled !== 'function' || !controller.isEnabled()) return false
        if (pendingBySession.has(sessionId)) return true
        const key = `teleprompter:${sessionId}:${pendingCounter + 1}`
        pendingCounter += 1
        try {
          const disposer = publishPending({ key, kind: 'teleprompter', sessionId }, async () => {})
          pendingBySession.set(sessionId, {
            key,
            disposer: typeof disposer === 'function' ? disposer : () => {},
          })
          return true
        } catch {
          return false
        }
      }

      function removePending(sessionId) {
        if (!sessionId) return false
        const entry = pendingBySession.get(sessionId)
        if (!entry) return false
        pendingBySession.delete(sessionId)
        try {
          entry.disposer()
        } catch {
          // The publisher may already be gone.
        }
        return true
      }

      function fireEvent(sessionId, event) {
        if (!sessionId) return
        try {
          const api = createApi(sessionId)
          swallowThenable(api.event({ sessionId, event }))
        } catch {
          // Event logging is fire-and-forget.
        }
      }

      function getOrCreateController(sessionId) {
        if (disposed || !sessionId) return undefined
        const existing = controllers.get(sessionId)
        if (existing) return existing
        const api = createApi(sessionId)
        const log = (event) => {
          try {
            swallowThenable(api.event({ sessionId, event }))
          } catch {
            // Logging is fire-and-forget.
          }
        }
        const controller = createController({
          sessionId,
          api,
          log,
          openPanel: openPanelFor,
          sendPrompt: sendPromptFor,
          clearInput: () => clearInputFor(sessionId),
          writeClipboard: options.writeClipboard || writeClipboardDefault,
          randomUUID: options.randomUUID || defaultRandomUUID,
          storage,
          now,
        })
        controllers.set(sessionId, controller)
        return controller
      }

      function get(sessionId) {
        if (disposed || !sessionId) return undefined
        const controller = getOrCreateController(sessionId)
        if (!controller) return undefined
        if (typeof controller.isEnabled === 'function' && controller.isEnabled()) {
          ensurePendingInternal(sessionId, controller)
        }
        return controller
      }

      function peek(sessionId) {
        if (disposed || !sessionId) return undefined
        return getOrCreateController(sessionId)
      }

      function ensurePending(sessionId) {
        if (disposed || !sessionId) return false
        const controller = getOrCreateController(sessionId)
        if (!controller) return false
        return ensurePendingInternal(sessionId, controller)
      }

      function setEnabled(sessionId, enabled) {
        if (disposed || !sessionId) return false
        const next = Boolean(enabled)
        const controller = getOrCreateController(sessionId)
        if (!controller) return false
        if (typeof controller.setEnabled === 'function') controller.setEnabled(next)
        if (next) ensurePendingInternal(sessionId, controller)
        else removePending(sessionId)
        fireEvent(sessionId, { type: 'teleprompter_toggled', enabled: next })
        return next
      }

      function toggle(sessionId) {
        if (disposed || !sessionId) return false
        const controller = getOrCreateController(sessionId)
        if (!controller) return false
        const current = typeof controller.isEnabled === 'function' ? controller.isEnabled() : false
        return setEnabled(sessionId, !current)
      }

      function dispose() {
        if (disposed) return
        disposed = true
        for (const sessionId of [...pendingBySession.keys()]) {
          const entry = pendingBySession.get(sessionId)
          pendingBySession.delete(sessionId)
          try {
            entry.disposer()
          } catch {
            // Best-effort teardown.
          }
        }
        pendingBySession.clear()
        controllers.clear()
      }

      return {
        get,
        peek,
        ensurePending,
        removePending,
        setEnabled,
        toggle,
        dispose,
      }
    }

    function createComponents(manager) {
      function useControllerState(sessionId) {
        const controller = sessionId && manager ? manager.peek(sessionId) : null
        const subscribe = React.useCallback((listener) => {
          if (!controller) return () => {}
          return controller.subscribe(listener)
        }, [controller])
        const getSnapshot = React.useCallback(() => (
          controller ? controller.getSnapshot() : EMPTY_CONTROLLER_SNAPSHOT
        ), [controller])
        return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      }

      function useEnsurePending(sessionId, enabled) {
        React.useEffect(() => {
          if (!sessionId || !manager) return undefined
          if (enabled) manager.ensurePending(sessionId)
          else manager.removePending(sessionId)
          return undefined
        }, [sessionId, enabled])
      }

      function buildToggleElement(sessionId, translate, enabled, extraClass, scope) {
        const label = translate('toggle.label')
        const stateLabel = translate(enabled ? 'toggle.on' : 'toggle.off')
        return h('button', {
          type: 'button',
          className: `dsh-tp-toggle${extraClass ? ` ${extraClass}` : ''}`,
          'data-tp-toggle': '',
          'data-tp-enabled': enabled ? 'true' : 'false',
          'data-tp-toggle-scope': scope || '',
          'aria-pressed': enabled,
          title: `${label} — ${translate('toggle.title')}`,
          onClick: () => manager.toggle(sessionId),
        },
          h('span', { className: 'dsh-tp-toggle-label' }, label),
          h('span', { className: 'dsh-tp-toggle-state' }, stateLabel),
        )
      }

      function DockToggle(props) {
        const sessionId = props && props.sessionId
        const translate = props && typeof props.t === 'function' ? props.t : fallbackTranslate
        const state = useControllerState(sessionId)
        useEnsurePending(sessionId, state.enabled)
        if (!sessionId) return null
        return buildToggleElement(sessionId, translate, state.enabled, 'dsh-tp-dock-toggle', 'dock')
      }

      function HeroToggle(props) {
        const sessionId = props && props.sessionId
        const translate = props && typeof props.t === 'function' ? props.t : fallbackTranslate
        const useSession = props && props.useSession
        const state = useControllerState(sessionId)
        const blank = typeof useSession === 'function'
          ? useSession((session) => Boolean(session && session.blank))
          : false
        useEnsurePending(sessionId, state.enabled)
        if (!sessionId || !blank) return null
        return buildToggleElement(sessionId, translate, state.enabled, 'dsh-tp-hero-toggle', 'hero')
      }

      function TeleprompterComposer(props) {
        const sessionId = props && props.sessionId
        const translate = props && typeof props.t === 'function' ? props.t : fallbackTranslate
        const useInput = props && props.useInput
        const inputActions = props && props.inputActions
        const state = useControllerState(sessionId)
        const draft = typeof useInput === 'function'
          ? useInput((input) => (input && typeof input.draft === 'string' ? input.draft : ''))
          : ''
        const [text, setText] = React.useState(() => (typeof draft === 'string' ? draft : ''))
        const composingRef = React.useRef(false)
        useEnsurePending(sessionId, state.enabled)
        if (!sessionId) return null

        const controller = manager.peek(sessionId)
        const busy = state.status === 'generating' || state.status === 'adopting'

        async function submitCurrent() {
          if (!controller || busy) return
          if (typeof text !== 'string' || !text.trim()) return
          const result = await controller.submit(text, 'generate')
          if (result && result.ok) {
            setText('')
            try {
              if (inputActions && typeof inputActions.setDraft === 'function') inputActions.setDraft('')
            } catch {
              // Mirroring the draft is best-effort.
            }
          }
        }

        function handleChange(event) {
          const value = event && event.target && typeof event.target.value === 'string'
            ? event.target.value
            : ''
          setText(value)
          try {
            if (inputActions && typeof inputActions.setDraft === 'function') inputActions.setDraft(value)
          } catch {
            // Mirroring the draft is best-effort.
          }
        }

        function handleKeyDown(event) {
          if (!event || event.key !== 'Enter' || event.shiftKey) return
          const native = event.nativeEvent
          if (composingRef.current || event.isComposing || (native && native.isComposing)) return
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (busy) return
          void submitCurrent()
        }

        const toggle = buildToggleElement(sessionId, translate, state.enabled, 'dsh-tp-composer-toggle', 'composer')
        const sendDisabled = busy || !text.trim()
        const hintId = 'dsh-tp-composer-hint'
        const showComposerError = Boolean(state.error && !state.draft)

        return h('div', {
          className: 'dsh-tp-composer',
          'data-tp-composer': '',
          role: 'group',
          'aria-label': translate('composer.ariaLabel'),
        },
          h('div', { className: 'dsh-tp-composer-hint', id: hintId }, translate('composer.hint')),
          h('textarea', {
            className: 'dsh-tp-composer-input',
            'data-tp-input': '',
            'aria-label': translate('composer.inputAria'),
            'aria-describedby': hintId,
            autoFocus: true,
            placeholder: translate('composer.placeholder'),
            rows: 3,
            value: text,
            onChange: handleChange,
            onKeyDown: handleKeyDown,
            onCompositionStart: () => { composingRef.current = true },
            onCompositionEnd: () => { composingRef.current = false },
          }),
          h('div', { className: 'dsh-tp-composer-row' },
            toggle,
            h('button', {
              type: 'button',
              className: 'dsh-tp-send',
              'data-tp-send': '',
              disabled: sendDisabled,
              'aria-busy': busy ? 'true' : 'false',
              onClick: () => { void submitCurrent() },
            }, state.status === 'generating' ? translate('composer.generating') : translate('composer.generate')),
          ),
          showComposerError
            ? h('div', { className: 'dsh-tp-error', 'data-tp-composer-error': '', role: 'alert' }, state.error)
            : null,
        )
      }

      function TeleprompterPanel(props) {
        const sessionId = props && props.sessionId
        const translate = props && typeof props.t === 'function' ? props.t : fallbackTranslate
        const state = useControllerState(sessionId)
        useEnsurePending(sessionId, state.enabled)

        if (!sessionId) {
          return h('div', { className: 'dsh-tp-panel', 'data-tp-panel': '' },
            h('div', { className: 'dsh-tp-panel-header' },
              h('h2', { className: 'dsh-tp-panel-title' }, translate('panel.title')),
            ),
            h('div', {
              className: 'dsh-tp-feedback',
              'data-tp-status': 'no-session',
              role: 'status',
              'aria-live': 'polite',
            }, translate('panel.noSession')),
          )
        }

        const controller = manager.peek(sessionId)
        const status = state.status
        const draft = state.draft
        const hasDraft = Boolean(draft)
        const isDraftView = hasDraft && (status === 'ready' || status === 'adopting' || status === 'adopted')

        const badges = []
        if (isDraftView) {
          const fallback = draft.generationMode === 'fallback'
          badges.push(h('span', {
            key: 'generation-mode',
            className: 'dsh-tp-badge',
            'data-tp-badge': 'generation-mode',
          }, fallback ? translate('panel.badge.fallback') : translate('panel.badge.llm')))
          if (status === 'adopted') {
            badges.push(h('span', {
              key: 'adopted',
              className: 'dsh-tp-badge dsh-tp-badge-adopted',
              'data-tp-badge': 'adopted',
            }, translate('panel.badge.adopted')))
          }
        }

        let feedbackText = ''
        if (status === 'idle') feedbackText = translate('panel.empty')
        else if (status === 'generating') feedbackText = translate('panel.generating')
        else if (status === 'adopted') feedbackText = translate('panel.adoptedHint')
        else if (status === 'adopting') feedbackText = translate('panel.adopting')
        else if (status === 'ready') feedbackText = state.copied ? translate('panel.copied') : translate('panel.ready')
        else if (status === 'error') feedbackText = translate('panel.generateFailed')

        const progress = status === 'generating'
          ? h('div', {
              className: 'dsh-tp-progress',
              'data-tp-progress': '',
              role: 'progressbar',
              'aria-label': translate('panel.progressAria'),
            }, h('div', { className: 'dsh-tp-progress-fill' }))
          : null

        let capabilitiesElement = null
        let draftTextarea = null
        let metaElement = null
        if (isDraftView) {
          const capabilities = Array.isArray(draft.selectedCapabilities) ? draft.selectedCapabilities : []
          const capabilityCards = capabilities.length === 0
            ? [h('div', {
                key: 'empty',
                className: 'dsh-tp-capabilities-empty',
                'data-tp-capabilities-empty': '',
              }, translate('panel.noCapabilities'))]
            : capabilities.map((capability, index) => {
                const cap = capability && typeof capability === 'object' ? capability : {}
                return h('div', {
                  key: cap.id || `capability-${index}`,
                  className: 'dsh-tp-capability',
                  'data-tp-capability-id': cap.id || '',
                },
                  h('div', { className: 'dsh-tp-capability-name' }, cap.name || cap.id || ''),
                  cap.type
                    ? h('div', { className: 'dsh-tp-capability-meta' }, translate('panel.capabilityType', { type: cap.type }))
                    : null,
                  cap.reason
                    ? h('div', { className: 'dsh-tp-capability-meta' }, translate('panel.capabilityReason', { reason: cap.reason }))
                    : null,
                  cap.purpose
                    ? h('div', { className: 'dsh-tp-capability-meta' }, translate('panel.capabilityPurpose', { purpose: cap.purpose }))
                    : null,
                  cap.invocation
                    ? h('div', { className: 'dsh-tp-capability-invocation' }, translate('panel.capabilityInvocation', { invocation: cap.invocation }))
                    : null,
                )
              })
          capabilitiesElement = h('section', {
            className: 'dsh-tp-capabilities',
            'data-tp-capabilities': '',
          },
            h('h3', { className: 'dsh-tp-section-title' }, translate('panel.capabilitiesTitle')),
            capabilityCards,
          )

          draftTextarea = h('textarea', {
            className: 'dsh-tp-draft',
            'data-tp-draft': '',
            'aria-label': translate('panel.editorAria'),
            rows: 12,
            autoFocus: status === 'ready',
            value: state.editedText,
            readOnly: status === 'adopting' || status === 'adopted',
            onChange: (event) => {
              if (!controller) return
              const value = event && event.target && typeof event.target.value === 'string'
                ? event.target.value
                : ''
              controller.updateEditedText(value)
            },
          })

          const candidateCount = draft.retrieval && typeof draft.retrieval.candidateCount === 'number'
            ? draft.retrieval.candidateCount
            : 0
          const latencyMs = typeof draft.latencyMs === 'number' ? draft.latencyMs : 0
          const tokens = tokenTotal(draft)
          const unknown = Array.isArray(draft.unknownCapabilityReferences)
            ? draft.unknownCapabilityReferences.length
            : 0
          metaElement = h('div', { className: 'dsh-tp-meta', 'data-tp-meta': '' },
            translate('panel.meta', { candidateCount, latencyMs, tokens, unknown }),
          )
        }

        const errorBox = hasDraft && state.error
          ? h('div', {
              className: 'dsh-tp-error',
              'data-tp-error': '',
              role: 'alert',
            }, state.error)
          : null

        const canCopy = hasDraft && status !== 'generating'
        const canAdopt = status === 'ready' && hasDraft && typeof state.editedText === 'string' && state.editedText.trim().length > 0
        const canRegenerate = Boolean(state.requestText && String(state.requestText).trim())
          && status !== 'generating'
          && status !== 'adopting'
          && status !== 'adopted'

        const actions = (isDraftView || status === 'error')
          ? h('div', { className: 'dsh-tp-actions' },
              h('button', {
                type: 'button',
                className: 'dsh-tp-button',
                'data-tp-copy': '',
                disabled: !canCopy,
                onClick: () => {
                  if (controller) void controller.copy()
                },
              }, state.copied ? translate('panel.copied') : translate('panel.copy')),
              h('button', {
                type: 'button',
                className: 'dsh-tp-button dsh-tp-adopt',
                'data-tp-adopt': '',
                disabled: !canAdopt,
                onClick: () => {
                  if (controller) void controller.adopt()
                },
              }, status === 'adopting'
                ? translate('panel.adopting')
                : status === 'adopted'
                  ? translate('panel.adopted')
                  : translate('panel.adopt')),
              h('button', {
                type: 'button',
                className: 'dsh-tp-button',
                'data-tp-regenerate': '',
                disabled: !canRegenerate,
                onClick: () => {
                  if (controller) void controller.regenerate()
                },
              }, translate('panel.regenerate')),
            )
          : null

        return h('div', {
          className: 'dsh-tp-panel',
          'data-tp-panel': '',
          'data-tp-panel-status': status,
        },
          h('div', { className: 'dsh-tp-panel-header' },
            h('h2', { className: 'dsh-tp-panel-title' }, translate('panel.title')),
            badges.length > 0 ? h('div', { className: 'dsh-tp-badges' }, badges) : null,
          ),
          progress,
          h('div', {
            className: 'dsh-tp-feedback',
            'data-tp-status': status,
            role: 'status',
            'aria-live': 'polite',
          }, feedbackText),
          draftTextarea,
          metaElement,
          errorBox,
          actions,
          capabilitiesElement,
        )
      }

      return {
        DockToggle,
        HeroToggle,
        TeleprompterComposer,
        TeleprompterPanel,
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
        }, components.DockToggle))
        slots.inject('conversation.input.left', () => slots.register({
          name: 'conversation.input.left',
          id: SLOT_ID_HERO,
          order: 50,
          locale: LOCALE_NS,
        }, components.HeroToggle))
        slots.inject('conversation.composer', () => slots.register({
          name: 'conversation.composer',
          priority: 2,
          select: selectComposerTakeover,
          locale: LOCALE_NS,
        }, components.TeleprompterComposer))
        slots.inject('sidebar.right.pane.tab', () => slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: LOCALE_NS,
        }, components.TeleprompterPanel))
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
        computeEditDistance,
        countChars,
        createDraftController,
        createSessionManager,
        selectComposerTakeover,
        locales: LOCALES,
        styleText: STYLE_TEXT,
        enabledStorageKey,
        toReadableErrorMessage,
        tokenTotal,
      },
    }
  },
})
