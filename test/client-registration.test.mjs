import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClientModule, findElements, textContent } from './fixtures/client/load-client.mjs'

function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  const writes = []
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null
    },
    setItem(key, value) {
      writes.push([key, String(value)])
      map.set(key, String(value))
    },
    removeItem(key) {
      map.delete(key)
    },
    dump() {
      return Object.fromEntries(map)
    },
    writes,
  }
}

function createFakeDocument() {
  const created = []
  const head = {
    children: [],
    appendChild(element) {
      this.children.push(element)
      element.parentNode = this
      return element
    },
    removeChild(element) {
      const index = this.children.indexOf(element)
      if (index >= 0) this.children.splice(index, 1)
      element.parentNode = null
      return element
    },
  }
  return {
    head,
    created,
    createElement(tag) {
      const element = {
        tagName: String(tag).toUpperCase(),
        attributes: {},
        textContent: '',
        parentNode: null,
        setAttribute(name, value) {
          this.attributes[name] = String(value)
        },
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this)
        },
      }
      created.push(element)
      return element
    },
  }
}

function createFakeCtx(options = {}) {
  const state = {
    effects: [],
    localeRegistrations: [],
    localeDisposers: [],
    slotInjections: [],
    slotRegistrations: [],
    tabDefinitions: [],
    tabDisposers: [],
    openTabCalls: [],
    pendingDomains: [],
    pendingPublished: [],
    activePendingKeys: new Map(),
    rpcCalls: [],
    usingCalls: [],
    scopeCalls: [],
    promptCalls: [],
    inputForCalls: [],
    setDraftCalls: [],
    writeTextCalls: [],
    errors: [],
  }
  const localeDicts = new Map()
  const services = {}

  services.locale = {
    register(ns, dicts) {
      state.localeRegistrations.push({ ns, dicts })
      localeDicts.set(ns, dicts)
      const disposer = () => { state.localeDisposers.push(ns) }
      return disposer
    },
    bind(ns) {
      return (key, params) => {
        const dicts = localeDicts.get(ns) || {}
        let template = (dicts.zh && dicts.zh[key]) ?? key
        if (params && typeof template === 'string') {
          template = template.replace(/\{(\w+)\}/g, (_, name) => (params[name] === undefined ? '' : String(params[name])))
        }
        return template
      }
    },
  }

  services.slots = {
    inject(name, factory) {
      const injection = { name, registrations: [], disposed: false }
      state.slotInjections.push(injection)
      const before = state.slotRegistrations.length
      let disposer = () => {}
      try {
        const result = factory()
        if (typeof result === 'function') disposer = result
      } catch (error) {
        state.errors.push(error)
        throw error
      }
      for (let i = before; i < state.slotRegistrations.length; i += 1) {
        injection.registrations.push(state.slotRegistrations[i])
      }
      return () => {
        injection.disposed = true
        try { disposer() } catch (error) { state.errors.push(error) }
      }
    },
    register(registrationOptions, component) {
      const registration = {
        options: registrationOptions,
        component,
        disposed: false,
      }
      registration.dispose = () => { registration.disposed = true }
      state.slotRegistrations.push(registration)
      return registration.dispose
    },
  }

  services.uiSession = {
    registerPendingInteraction(precedence) {
      const domain = {
        precedence,
        published: [],
        publish(interaction, delegate) {
          if (state.activePendingKeys.has(interaction.key)) {
            throw new Error(`ui-session: duplicate pending interaction key '${interaction.key}'`)
          }
          const entry = { interaction, delegate, active: true }
          state.activePendingKeys.set(interaction.key, entry)
          domain.published.push(entry)
          state.pendingPublished.push(entry)
          return () => {
            if (!entry.active) return
            entry.active = false
            if (state.activePendingKeys.get(interaction.key) === entry) {
              state.activePendingKeys.delete(interaction.key)
            }
          }
        },
      }
      state.pendingDomains.push(domain)
      return (interaction, delegate) => domain.publish(interaction, delegate)
    },
  }

  services.sidebarRightTabs = {
    register(definition) {
      state.tabDefinitions.push(definition)
      const disposer = () => { definition.__disposed = true }
      state.tabDisposers.push(disposer)
      return disposer
    },
  }

  services.sidebarRight = options.sidebarRight || {
    mounted: { getSnapshot: () => 'sess-1', subscribe: () => () => {} },
    openTab(kind) {
      state.openTabCalls.push(kind)
      if (typeof options.openTabImpl === 'function') return options.openTabImpl(kind)
      return undefined
    },
  }

  const fakeSession = options.fakeSession || {}
  const promptImpl = typeof fakeSession.prompt === 'function'
    ? fakeSession.prompt
    : async () => ({ ok: true, value: { accepted: true } })
  // Ensure the fake session getSnapshot is synchronous (DSH contract).
  if (typeof fakeSession.getSnapshot !== 'function') {
    fakeSession.getSnapshot = () => ({ removed: false })
  }
  fakeSession.prompt = async (...args) => {
    state.promptCalls.push(args)
    return promptImpl.apply(fakeSession, args)
  }

  services.sessions = options.sessions || {
    scope(sessionId) {
      state.scopeCalls.push(sessionId)
      return { actxFor: sessionId }
    },
    async using(sessionId, retainOptions, operation) {
      state.usingCalls.push({ sessionId, options: retainOptions })
      const ready = Promise.resolve({ session: fakeSession })
      return operation({ ready, sessionId })
    },
  }

  const fakeInput = options.fakeInput || {
    setDraft(value) {
      state.setDraftCalls.push(value)
    },
  }
  services.conversation = options.conversation || {
    input: {
      for(actx) {
        state.inputForCalls.push(actx)
        if (typeof options.inputForImpl === 'function') return options.inputForImpl(actx)
        return fakeInput
      },
    },
  }

  services.connection = options.connection || {
    state: { getSnapshot: () => 'connected', subscribe: () => () => {} },
    rpc: {
      async call(channel, endpoint, payload, signal) {
        state.rpcCalls.push({ channel, endpoint, payload: plain(payload), hasSignal: signal && typeof signal.aborted === 'boolean' })
        if (typeof options.rpcHandler === 'function') {
          return options.rpcHandler(channel, endpoint, payload, signal)
        }
        return { ok: true, value: {} }
      },
    },
  }

  if (options.services) Object.assign(services, options.services)

  const ctx = {
    ...services,
    effect(fn, label) {
      let cleanup
      try {
        cleanup = fn()
      } catch (error) {
        state.errors.push(error)
        throw error
      }
      const record = { label, cleanup, disposed: false }
      state.effects.push(record)
      return () => {
        if (record.disposed) return
        record.disposed = true
        if (typeof record.cleanup === 'function') record.cleanup()
      }
    },
    get(name) {
      if (options.getOnly && !options.getOnly.includes(name)) return undefined
      return services[name]
    },
  }
  if (options.getOnly) {
    // Simulate a ctx whose services are reachable only through ctx.get().
    for (const name of Object.keys(services)) {
      if (!options.getOnly.includes(name)) delete ctx[name]
    }
  }

  function runCleanups() {
    for (const record of state.effects) {
      if (record.disposed) continue
      record.disposed = true
      if (typeof record.cleanup === 'function') record.cleanup()
    }
  }

  return { ctx, state, fakeSession, fakeInput, runCleanups }
}

function findSlotRegistration(state, name) {
  const found = state.slotRegistrations.filter((registration) => registration.options.name === name)
  assert.equal(found.length, 1, `expected exactly one registration for ${name}`)
  return found[0]
}

const REQUIRED_LOCALE_KEYS = [
  'toggle.label',
  'toggle.on',
  'toggle.off',
  'toggle.title',
  'composer.hint',
  'composer.placeholder',
  'composer.generate',
  'composer.generating',
  'composer.inputAria',
  'composer.ariaLabel',
  'panel.title',
  'panel.guideDescription',
  'panel.empty',
  'panel.generating',
  'panel.ready',
  'panel.badge.fallback',
  'panel.badge.llm',
  'panel.badge.adopted',
  'panel.noCapabilities',
  'panel.noSession',
  'panel.generateFailed',
  'panel.editorAria',
  'panel.copy',
  'panel.copied',
  'panel.adopt',
  'panel.adopting',
  'panel.adopted',
  'panel.regenerate',
  'panel.adoptedHint',
  'panel.progressAria',
  'panel.meta',
]

test('exports.inject declares every required client service', () => {
  const { exports } = loadClientModule()
  assert.deepEqual(
    [...exports.inject].sort(),
    ['slots', 'locale', 'uiSession', 'sessions', 'connection', 'conversation', 'sidebarRight', 'sidebarRightTabs'].sort(),
  )
})

test('apply 注册 locale zh/en 字典且键集合一致、值非空', () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx()
  exports.apply(ctx)

  const registration = state.localeRegistrations.find((entry) => entry.ns === 'teleprompter')
  assert.ok(registration, 'locale namespace teleprompter must be registered')
  const { zh, en } = registration.dicts
  assert.equal(typeof zh, 'object')
  assert.equal(typeof en, 'object')
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.ok(zhKeys.length > 0)
  assert.deepEqual(zhKeys, enKeys, 'zh/en dictionaries must have identical key sets')
  for (const key of REQUIRED_LOCALE_KEYS) {
    assert.ok(zhKeys.includes(key), `missing locale key: ${key}`)
  }
  for (const key of zhKeys) {
    assert.equal(typeof zh[key], 'string', `zh[${key}] must be a string`)
    assert.equal(typeof en[key], 'string', `en[${key}] must be a string`)
    assert.ok(zh[key].trim().length > 0, `zh[${key}] must be non-empty`)
    assert.ok(en[key].trim().length > 0, `en[${key}] must be non-empty`)
  }
  assert.equal(state.localeDisposers.length, 0, 'locale disposer runs on effect cleanup, not apply time')
  for (const effect of state.effects) {
    if (typeof effect.cleanup === 'function') effect.cleanup()
  }
  assert.ok(state.localeDisposers.includes('teleprompter'), 'locale registration must be held in ctx.effect')
})

test('apply 注册 sidebarRightTabs kind=teleprompter 与 guide 元数据', () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx()
  exports.apply(ctx)

  assert.equal(state.tabDefinitions.length, 1)
  const definition = state.tabDefinitions[0]
  assert.equal(definition.id, '@local/dsh-teleprompter')
  assert.equal(definition.kind, 'teleprompter')
  assert.equal(definition.priority, 'extension')
  assert.equal(typeof definition.title, 'function')
  const title = definition.title()
  assert.equal(typeof title, 'string')
  assert.ok(title.trim().length > 0)
  assert.ok(Array.isArray(definition.guide))
  assert.equal(definition.guide.length, 1)
  const guide = definition.guide[0]
  assert.equal(guide.id, 'teleprompter')
  assert.equal(guide.order, 40)
  assert.equal(typeof guide.title, 'function')
  assert.equal(typeof guide.description, 'function')
  assert.ok(guide.title().trim().length > 0)
  assert.ok(guide.description().trim().length > 0)

  assert.equal(state.tabDefinitions[0].__disposed, undefined)
  for (const effect of state.effects) {
    if (typeof effect.cleanup === 'function') effect.cleanup()
  }
  assert.equal(definition.__disposed, true, 'tab definition must be disposed with its effect')
})

test('apply 通过 ctx.slots.inject 注册 composer/dock/input.left/panel 四个 slot', () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx()
  exports.apply(ctx)

  const injectedNames = state.slotInjections.map((entry) => entry.name).sort()
  assert.deepEqual(injectedNames, [
    'conversation.composer',
    'conversation.composer.dock',
    'conversation.input.left',
    'sidebar.right.pane.tab',
  ])
  assert.equal(state.errors.length, 0)
  assert.equal(state.slotRegistrations.length, 4)

  const dock = findSlotRegistration(state, 'conversation.composer.dock')
  assert.equal(typeof dock.options.id, 'string')
  assert.ok(dock.options.id.length > 0)
  assert.equal(typeof dock.options.order, 'number')
  assert.equal(dock.options.locale, 'teleprompter')
  assert.equal(typeof dock.component, 'function')

  const hero = findSlotRegistration(state, 'conversation.input.left')
  assert.equal(typeof hero.options.id, 'string')
  assert.ok(hero.options.id.length > 0)
  assert.equal(typeof hero.options.order, 'number')
  assert.equal(hero.options.locale, 'teleprompter')
  assert.equal(typeof hero.component, 'function')

  const panel = findSlotRegistration(state, 'sidebar.right.pane.tab')
  assert.equal(panel.options.key, '@local/dsh-teleprompter')
  assert.equal(panel.options.locale, 'teleprompter')
  assert.equal(typeof panel.component, 'function')

  const composer = findSlotRegistration(state, 'conversation.composer')
  assert.equal(composer.options.priority, 2)
  assert.equal(composer.options.locale, 'teleprompter')
  assert.equal(typeof composer.options.select, 'function')
  assert.equal(typeof composer.component, 'function')
})

test('conversation.composer select 是纯函数，仅匹配 kind===teleprompter', () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx()
  exports.apply(ctx)
  const composer = findSlotRegistration(state, 'conversation.composer')
  const { select } = composer.options

  assert.equal(select({}), null)
  assert.equal(select({ pendingInteraction: undefined }), null)
  assert.equal(select({ pendingInteraction: null }), null)
  assert.equal(select({ pendingInteraction: { key: 'a', kind: 'approval', sessionId: 's1' } }), null)
  assert.equal(select({ pendingInteraction: { key: 'b', kind: 'question', sessionId: 's1' } }), null)
  assert.equal(select({ sessionId: 's1', pendingInteraction: { key: 'c', kind: 'other', sessionId: 's1' } }), null)

  const interaction = Object.freeze({ key: 'teleprompter:s1:1', kind: 'teleprompter', sessionId: 's1' })
  const owner = Object.freeze({ sessionId: 's1', pendingInteraction: interaction })
  assert.equal(select(owner), interaction)
  assert.equal(select(owner), interaction)
  assert.deepEqual(plain(owner), plain({ sessionId: 's1', pendingInteraction: interaction }))
})

test('apply 注入样式：无 document 不抛错；有 document 创建 data-plugin style 并在清理时移除', () => {
  const noDoc = loadClientModule()
  const fake1 = createFakeCtx()
  noDoc.exports.apply(fake1.ctx)
  fake1.runCleanups()
  assert.equal(fake1.state.errors.length, 0)

  const fakeDocument = createFakeDocument()
  const withDoc = loadClientModule({ globals: { document: fakeDocument } })
  const fake2 = createFakeCtx()
  withDoc.exports.apply(fake2.ctx)

  const style = fakeDocument.created.find((element) => element.tagName === 'STYLE')
  assert.ok(style, 'apply must create a style element')
  assert.equal(style.attributes['data-plugin'], '@local/dsh-teleprompter')
  assert.ok(fakeDocument.head.children.includes(style), 'style must be attached to document.head')
  assert.match(style.textContent, /--dsw-alias-/)
  assert.match(style.textContent, /--dsw-radius-/)
  assert.match(style.textContent, /--ds-font-family-code/)
  assert.match(style.textContent, /\.dsh-tp-/)

  fake2.runCleanups()
  assert.equal(fakeDocument.head.children.includes(style), false, 'cleanup must remove the style element')
})

test('apply 不 require 任何 @deepseek-ai 包（仅 require react）', () => {
  const { exports, requireCalls } = loadClientModule()
  const { ctx } = createFakeCtx()
  exports.apply(ctx)
  assert.deepEqual(requireCalls, ['react'])
  assert.equal(typeof exports.apply, 'function')
})

test('createSessionManager: get 懒创建并复用 controller，注入真实依赖形状', () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx()
  const created = []
  const storage = createMemoryStorage()
  const manager = exports.__test.createSessionManager(ctx, {
    t: (key) => key,
    storage,
    createController(deps) {
      const controller = {
        deps,
        enabled: false,
        getSnapshot: () => ({ enabled: controller.enabled }),
        subscribe: () => () => {},
        isEnabled: () => controller.enabled,
        setEnabled(enabled) { controller.enabled = Boolean(enabled) },
      }
      created.push(controller)
      return controller
    },
  })

  assert.equal(state.pendingDomains.length, 1)
  const precedence = state.pendingDomains[0].precedence
  assert.equal(precedence({ key: 'k', kind: 'teleprompter', sessionId: 's1' }), -1)

  assert.equal(typeof manager.get, 'function')
  assert.equal(typeof manager.ensurePending, 'function')
  assert.equal(typeof manager.removePending, 'function')
  assert.equal(typeof manager.setEnabled, 'function')
  assert.equal(typeof manager.toggle, 'function')
  assert.equal(typeof manager.dispose, 'function')

  const first = manager.get('s1')
  const second = manager.get('s1')
  assert.equal(first, second)
  assert.equal(created.length, 1)
  const deps = first.deps
  assert.equal(deps.sessionId, 's1')
  assert.equal(typeof deps.api.generate, 'function')
  assert.equal(typeof deps.api.event, 'function')
  assert.equal(typeof deps.openPanel, 'function')
  assert.equal(typeof deps.sendPrompt, 'function')
  assert.equal(typeof deps.clearInput, 'function')
  assert.equal(typeof deps.writeClipboard, 'function')
  assert.equal(typeof deps.randomUUID, 'function')
  assert.equal(deps.storage, storage)
  assert.equal(typeof deps.now, 'function')
  assert.equal(state.pendingPublished.length, 0, 'disabled controller must not publish pending interaction')

  assert.equal(manager.get(''), undefined)
  assert.equal(manager.get(undefined), undefined)
  assert.equal(manager.get(null), undefined)
  manager.dispose()
})

test('createSessionManager: toggle 发布/释放 pending interaction，key 唯一且事件 fire-and-forget', async () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx({
    rpcHandler: async (channel, endpoint) => {
      if (channel === '/teleprompter' && endpoint === 'event') return { ok: true, value: { recorded: true } }
      return { ok: true, value: {} }
    },
  })
  const storage = createMemoryStorage()
  const manager = exports.__test.createSessionManager(ctx, { t: (key) => key, storage })

  assert.equal(manager.setEnabled('', true), false)
  assert.equal(manager.toggle(''), false)
  assert.equal(state.pendingPublished.length, 0)

  const controller = manager.get('s1')
  assert.equal(controller.getSnapshot().enabled, false)

  const toggledOn = manager.toggle('s1')
  assert.equal(toggledOn, true)
  assert.equal(controller.getSnapshot().enabled, true)
  assert.equal(storage.dump()['dsh.teleprompter.enabled.s1'], '1')
  assert.equal(state.pendingPublished.length, 1)
  const entry = state.pendingPublished[0]
  assert.deepEqual(plain(entry.interaction), {
    key: 'teleprompter:s1:1',
    kind: 'teleprompter',
    sessionId: 's1',
  })
  assert.equal(typeof entry.delegate, 'function')
  assert.equal(entry.delegate, entry.delegate)
  await entry.delegate()
  assert.equal(state.activePendingKeys.has('teleprompter:s1:1'), true)

  // Calling ensurePending again while already published must not duplicate.
  assert.equal(manager.ensurePending('s1'), true)
  assert.equal(state.pendingPublished.length, 1)

  await new Promise((resolve) => setTimeout(resolve, 0))
  const toggleEvent = state.rpcCalls.find((call) => call.endpoint === 'event')
  assert.ok(toggleEvent, 'toggle must send teleprompter_toggled event')
  assert.equal(toggleEvent.channel, '/teleprompter')
  assert.deepEqual(toggleEvent.payload, {
    sessionId: 's1',
    event: { type: 'teleprompter_toggled', enabled: true },
  })

  const toggledOff = manager.toggle('s1')
  assert.equal(toggledOff, false)
  assert.equal(controller.getSnapshot().enabled, false)
  assert.equal(storage.dump()['dsh.teleprompter.enabled.s1'], '0')
  assert.equal(entry.active, false)
  assert.equal(state.activePendingKeys.size, 0)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const events = state.rpcCalls.filter((call) => call.endpoint === 'event')
  assert.equal(events.length, 2)
  assert.deepEqual(events[1].payload.event, { type: 'teleprompter_toggled', enabled: false })

  // Turning back on publishes a fresh key (never duplicates a disposed one).
  manager.setEnabled('s1', true)
  assert.equal(state.pendingPublished.length, 2)
  assert.equal(state.pendingPublished[1].interaction.key, 'teleprompter:s1:2')
  assert.equal(manager.ensurePending('s1'), true)
  assert.equal(state.pendingPublished.length, 2)

  manager.dispose()
  assert.equal(state.activePendingKeys.size, 0)
  assert.equal(manager.ensurePending('s1'), false)
  manager.dispose()
})

test('createSessionManager: reload 后 storage enabled=true 时 get 立即发布 pending', async () => {
  const { exports } = loadClientModule()
  const storage = createMemoryStorage({ 'dsh.teleprompter.enabled.sess-r': '1' })
  const { ctx, state } = createFakeCtx()
  const manager = exports.__test.createSessionManager(ctx, { t: (key) => key, storage })

  const controller = manager.get('sess-r')
  assert.equal(controller.isEnabled(), true)
  assert.equal(state.pendingPublished.length, 1)
  const entry = state.pendingPublished[0]
  assert.deepEqual(plain(entry.interaction), {
    key: 'teleprompter:sess-r:1',
    kind: 'teleprompter',
    sessionId: 'sess-r',
  })
  assert.equal(manager.ensurePending('sess-r'), true)
  assert.equal(state.pendingPublished.length, 1)
  manager.dispose()
})

test('createSessionManager: dispose 释放所有会话 pending 并清空 map', () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx()
  const manager = exports.__test.createSessionManager(ctx, { t: (key) => key, storage: createMemoryStorage() })
  manager.setEnabled('a', true)
  manager.setEnabled('b', true)
  assert.equal(state.activePendingKeys.size, 2)
  const createdA = manager.get('a')
  manager.dispose()
  assert.equal(state.activePendingKeys.size, 0)
  assert.equal(manager.ensurePending('a'), false)
  manager.dispose()
  assert.equal(state.activePendingKeys.size, 0)
  assert.notEqual(manager.get('a'), createdA, 'dispose clears controller map')
  manager.dispose()
  assert.equal(state.activePendingKeys.size, 0)
})

test('createSessionManager: 事件调用失败不阻塞 toggle 或状态', async () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx({
    rpcHandler: async (channel, endpoint) => {
      if (endpoint === 'event') throw new Error('event transport down')
      return { ok: true, value: {} }
    },
  })
  const storage = createMemoryStorage()
  const manager = exports.__test.createSessionManager(ctx, { t: (key) => key, storage })
  assert.equal(manager.toggle('s1'), true)
  assert.equal(manager.get('s1').isEnabled(), true)
  assert.equal(state.pendingPublished.length, 1)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(state.rpcCalls.some((call) => call.endpoint === 'event'), true)
  manager.dispose()
})

test('manager 注入的 api.generate 调用 /teleprompter generate 并解包 value', async () => {
  const { exports } = loadClientModule()
  const draft = { draftId: 'draft-rpc', draftText: 'RPC 草稿' }
  const { ctx, state } = createFakeCtx({
    rpcHandler: async (channel, endpoint, payload) => {
      if (channel === '/teleprompter' && endpoint === 'generate') {
        assert.equal(payload.requestText, '帮我写测试')
        return { ok: true, value: { draft, indexStats: { candidates: 1 } } }
      }
      return { ok: true, value: {} }
    },
  })
  let deps
  const manager = exports.__test.createSessionManager(ctx, {
    t: (key) => key,
    storage: createMemoryStorage(),
    createController(injected) {
      deps = injected
      return {
        getSnapshot: () => ({ enabled: false }),
        subscribe: () => () => {},
        isEnabled: () => false,
        setEnabled() {},
      }
    },
  })
  manager.get('s1')
  assert.ok(deps)
  const outer = new AbortController()
  const value = await deps.api.generate(
    { sessionId: 's1', requestText: '帮我写测试', mode: 'generate' },
    { signal: outer.signal },
  )
  assert.deepEqual(plain(value), { draft, indexStats: { candidates: 1 } })
  assert.equal(state.rpcCalls.length, 1)
  const call = state.rpcCalls[0]
  assert.equal(call.channel, '/teleprompter')
  assert.equal(call.endpoint, 'generate')
  assert.deepEqual(call.payload, { sessionId: 's1', requestText: '帮我写测试', mode: 'generate' })
  assert.equal(call.hasSignal, true)
  manager.dispose()
})

test('manager 注入的 api.generate 将 Host error 转为可读 rejection', async () => {
  const { exports } = loadClientModule()
  const { ctx } = createFakeCtx({
    rpcHandler: async () => ({
      ok: false,
      error: { code: 'validation-failed', message: '草稿校验失败', details: { field: 'goal' } },
    }),
  })
  let deps
  const manager = exports.__test.createSessionManager(ctx, {
    t: (key) => key,
    storage: createMemoryStorage(),
    createController(injected) {
      deps = injected
      return { getSnapshot: () => ({ enabled: false }), subscribe: () => () => {}, isEnabled: () => false, setEnabled() {} }
    },
  })
  manager.get('s1')
  await assert.rejects(
    () => deps.api.generate({ sessionId: 's1', requestText: 'x', mode: 'generate' }, { signal: new AbortController().signal }),
    (error) => {
      assert.equal(error.message, '草稿校验失败')
      assert.equal(error.code, 'validation-failed')
      return true
    },
  )
  manager.dispose()
})

test('manager api.generate 使用 AbortController 超时并转为可读错误', async () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx({
    rpcHandler: (channel, endpoint, payload, signal) => new Promise((resolve, reject) => {
      if (!signal) return
      signal.addEventListener('abort', () => {
        const error = new Error('aborted by timeout')
        error.name = 'AbortError'
        reject(error)
      }, { once: true })
    }),
  })
  let deps
  const manager = exports.__test.createSessionManager(ctx, {
    t: (key) => key,
    storage: createMemoryStorage(),
    generateTimeoutMs: 20,
    createController(injected) {
      deps = injected
      return { getSnapshot: () => ({ enabled: false }), subscribe: () => () => {}, isEnabled: () => false, setEnabled() {} }
    },
  })
  manager.get('s1')
  const started = Date.now()
  await assert.rejects(
    () => deps.api.generate({ sessionId: 's1', requestText: 'x', mode: 'generate' }, { signal: new AbortController().signal }),
    (error) => {
      assert.match(error.message, /超时|取消/)
      return true
    },
  )
  assert.ok(Date.now() - started < 1000)
  assert.equal(state.rpcCalls.length, 1)
  manager.dispose()
})

test('manager api.event 成功/失败/超时均静默，不向调用方抛错', async () => {
  const { exports } = loadClientModule()
  const outcomes = []
  const { ctx, state } = createFakeCtx({
    rpcHandler: (channel, endpoint, payload, signal) => {
      outcomes.push(endpoint)
      if (outcomes.length === 1) return { ok: true, value: { recorded: true } }
      if (outcomes.length === 2) throw new Error('event failed')
      if (outcomes.length === 3) return { ok: false, error: { code: 'x', message: 'bad' } }
      return new Promise(() => {
        if (signal) signal.addEventListener('abort', () => {}, { once: true })
      })
    },
  })
  let deps
  const manager = exports.__test.createSessionManager(ctx, {
    t: (key) => key,
    storage: createMemoryStorage(),
    eventTimeoutMs: 20,
    createController(injected) {
      deps = injected
      return { getSnapshot: () => ({ enabled: false }), subscribe: () => () => {}, isEnabled: () => false, setEnabled() {} }
    },
  })
  manager.get('s1')
  assert.deepEqual(plain(await deps.api.event({ sessionId: 's1', event: { type: 'draft_copied' } })), { recorded: true })
  assert.equal(await deps.api.event({ sessionId: 's1', event: { type: 'draft_copied' } }), undefined)
  assert.equal(await deps.api.event({ sessionId: 's1', event: { type: 'draft_copied' } }), undefined)
  const started = Date.now()
  assert.equal(await deps.api.event({ sessionId: 's1', event: { type: 'draft_copied' } }), undefined)
  assert.ok(Date.now() - started < 1000)
  assert.equal(state.rpcCalls.length, 4)
  manager.dispose()
})

test('manager sendPrompt 走 sessions.using + session.prompt(queue, requestId) 且不调用主 agent 工具', async () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx()
  let deps
  const manager = exports.__test.createSessionManager(ctx, {
    t: (key) => key,
    storage: createMemoryStorage(),
    createController(injected) {
      deps = injected
      return { getSnapshot: () => ({ enabled: false }), subscribe: () => () => {}, isEnabled: () => false, setEnabled() {} }
    },
  })
  manager.get('sess-p')
  const result = await deps.sendPrompt({ sessionId: 'sess-p', text: '最终草稿', requestId: 'req-42' })
  assert.deepEqual(plain(result), { ok: true })
  assert.equal(state.usingCalls.length, 1)
  assert.equal(state.usingCalls[0].sessionId, 'sess-p')
  assert.equal(state.usingCalls[0].options.source, 'teleprompter')
  assert.equal(typeof state.usingCalls[0].options.signal, 'object')
  assert.equal(state.promptCalls.length, 1)
  const args = state.promptCalls[0]
  assert.deepEqual(plain(args[0]), [{ type: 'text', text: '最终草稿' }])
  assert.equal(args[1], 'queue')
  assert.equal(typeof args[2].aborted, 'boolean')
  assert.equal(args[3], 'req-42')
  manager.dispose()
})

test('manager sendPrompt 处理 session-removed、prompt 失败与异常', async () => {
  const { exports } = loadClientModule()
  let scenario = 'removed'
  const usingCalls = []
  const fakeSession = {
    getSnapshot: () => ({ removed: scenario === 'removed' }),
    prompt: async () => {
      if (scenario === 'fail') return { ok: false, error: { code: 'prompt-failed', message: 'host refused' } }
      if (scenario === 'nofields') return { ok: false, error: null }
      return { ok: true }
    },
  }
  const { ctx, state } = createFakeCtx({
    fakeSession,
    sessions: {
      scope: () => ({ actx: true }),
      async using(sessionId, options, operation) {
        usingCalls.push({ sessionId, options })
        if (scenario === 'throw') throw new Error('session open failed')
        return operation({ ready: Promise.resolve({ session: fakeSession }) })
      },
    },
  })
  let deps
  const manager = exports.__test.createSessionManager(ctx, {
    t: (key) => key,
    storage: createMemoryStorage(),
    createController(injected) {
      deps = injected
      return { getSnapshot: () => ({ enabled: false }), subscribe: () => () => {}, isEnabled: () => false, setEnabled() {} }
    },
  })
  manager.get('sess-e')

  scenario = 'removed'
  let result = await deps.sendPrompt({ sessionId: 'sess-e', text: 'x', requestId: 'r1' })
  assert.equal(result.ok, false)
  assert.deepEqual(plain(result.error), { code: 'session-removed', message: 'session removed' })
  assert.equal(state.promptCalls.length, 0)

  scenario = 'fail'
  result = await deps.sendPrompt({ sessionId: 'sess-e', text: 'x', requestId: 'r1' })
  assert.equal(result.ok, false)
  assert.deepEqual(plain(result.error), { code: 'prompt-failed', message: 'host refused' })

  scenario = 'nofields'
  result = await deps.sendPrompt({ sessionId: 'sess-e', text: 'x', requestId: 'r1' })
  assert.equal(result.ok, false)
  assert.deepEqual(plain(result.error), { code: 'prompt-failed', message: 'prompt failed' })

  scenario = 'throw'
  result = await deps.sendPrompt({ sessionId: 'sess-e', text: 'x', requestId: 'r1' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'send-failed')
  assert.match(result.error.message, /session open failed/)
  assert.equal(usingCalls.length, 4)
  manager.dispose()
})

test('manager openPanel/clearInput/writeClipboard/navigator 接线', async () => {
  const writeCalls = []
  const { exports } = loadClientModule({
    globals: {
      navigator: {
        clipboard: {
          async writeText(text) {
            writeCalls.push(text)
          },
        },
      },
    },
  })
  let openTabImpl = () => undefined
  const { ctx, state } = createFakeCtx({
    openTabImpl: (kind) => openTabImpl(kind),
  })
  let deps
  const manager = exports.__test.createSessionManager(ctx, {
    t: (key) => key,
    storage: createMemoryStorage(),
    createController(injected) {
      deps = injected
      return { getSnapshot: () => ({ enabled: false }), subscribe: () => () => {}, isEnabled: () => false, setEnabled() {} }
    },
  })
  manager.get('sess-ui')

  deps.openPanel()
  assert.deepEqual(state.openTabCalls, ['teleprompter'])
  openTabImpl = () => { throw new Error('no mounted session') }
  assert.doesNotThrow(() => deps.openPanel())

  deps.clearInput()
  assert.equal(state.scopeCalls.includes('sess-ui'), true)
  assert.equal(state.inputForCalls.length, 1)
  assert.deepEqual(state.setDraftCalls, [''])

  // Missing scope or throwing input.for is swallowed.
  ctx.sessions.scope = () => undefined
  assert.doesNotThrow(() => deps.clearInput())
  ctx.sessions.scope = () => ({ actx: true })
  ctx.conversation.input.for = () => { throw new Error('input unavailable') }
  assert.doesNotThrow(() => deps.clearInput())
  state.inputForCalls.length = 0

  await deps.writeClipboard('复制我')
  assert.deepEqual(writeCalls, ['复制我'])

  manager.dispose()
})

test('manager 支持仅通过 ctx.get 获取 connection/conversation/sessions', async () => {
  const { exports } = loadClientModule()
  const { ctx, state } = createFakeCtx({ getOnly: ['connection', 'conversation', 'sessions', 'sidebarRight', 'uiSession'] })
  const manager = exports.__test.createSessionManager(ctx, {
    t: (key) => key,
    storage: createMemoryStorage(),
  })
  const controller = manager.get('sess-get')
  assert.equal(controller.isEnabled(), false)
  manager.setEnabled('sess-get', true)
  assert.equal(state.pendingPublished.length, 1)
  assert.equal(state.pendingPublished[0].interaction.sessionId, 'sess-get')
  assert.equal(typeof manager.setEnabled, 'function')
  manager.dispose()
})

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeClientDraft(overrides = {}) {
  return {
    draftId: 'draft-ui-1',
    generatedAt: 1700000000000,
    requestText: '帮我写一个测试',
    draftText: '请按 TDD 为模块补测试并运行。',
    structured: { goal: '目标' },
    selectedCapabilities: [
      {
        id: 'cap-1',
        type: 'skill',
        name: 'TDD',
        purpose: '测试驱动开发',
        invocation: '/tdd',
        reason: '请求要求先写测试',
      },
    ],
    constraints: ['不要改其他文件'],
    recommendedSteps: ['先写失败测试'],
    acceptanceCriteria: ['测试通过'],
    gaps: [],
    generationMode: 'llm',
    latencyMs: 120,
    tokens: { prompt: 10, completion: 20, total: 30 },
    retrieval: { candidateCount: 2, candidateIds: ['cap-1'], topScores: [0.9] },
    unknownCapabilityReferences: [],
    schemaValid: true,
    validation: { valid: true, errors: [] },
    ...overrides,
  }
}

function setupAppliedApp(ctxOptions = {}) {
  const clipboardWrites = []
  const loader = loadClientModule({
    globals: {
      navigator: {
        clipboard: {
          async writeText(text) {
            clipboardWrites.push(text)
          },
        },
      },
    },
  })
  const fake = createFakeCtx(ctxOptions)
  loader.exports.apply(fake.ctx)
  const components = {
    dock: findSlotRegistration(fake.state, 'conversation.composer.dock').component,
    hero: findSlotRegistration(fake.state, 'conversation.input.left').component,
    composer: findSlotRegistration(fake.state, 'conversation.composer').component,
    panel: findSlotRegistration(fake.state, 'sidebar.right.pane.tab').component,
  }
  const t = fake.ctx.locale.bind('teleprompter')
  return { ...loader, ...fake, components, t, clipboardWrites }
}

function findOne(node, predicate, message) {
  const found = findElements(node, predicate)
  assert.equal(found.length, 1, message || 'expected exactly one matching element')
  return found[0]
}

test('DockToggle: data 属性、aria-pressed、点击切换并发布/释放 pending interaction', async () => {
  const rpcHandler = async (channel, endpoint) => {
    if (channel === '/teleprompter' && endpoint === 'event') return { ok: true, value: { recorded: true } }
    return { ok: true, value: {} }
  }
  const app = setupAppliedApp({ rpcHandler })
  const props = { sessionId: 'sess-toggle', t: app.t }
  const view = app.react.__render(app.components.dock, props)

  let button = findOne(view.tree, (el) => el.type === 'button' && 'data-tp-toggle' in el.props)
  assert.equal(button.props['data-tp-enabled'], 'false')
  assert.equal(button.props['aria-pressed'], false)
  assert.match(button.props.className, /dsh-tp-toggle/)
  assert.match(textContent(button), new RegExp(app.t('toggle.label')))
  assert.match(textContent(button), new RegExp(app.t('toggle.off')))
  assert.equal(app.state.pendingPublished.length, 0)

  button.props.onClick()
  await tick()
  assert.equal(app.state.pendingPublished.length, 1)
  assert.deepEqual(plain(app.state.pendingPublished[0].interaction), {
    key: 'teleprompter:sess-toggle:1',
    kind: 'teleprompter',
    sessionId: 'sess-toggle',
  })
  assert.equal(app.state.openTabCalls.length, 0, 'toggle alone must not open the sidebar')

  view.rerender()
  button = findOne(view.tree, (el) => el.type === 'button' && 'data-tp-toggle' in el.props)
  assert.equal(button.props['data-tp-enabled'], 'true')
  assert.equal(button.props['aria-pressed'], true)
  assert.match(textContent(button), new RegExp(app.t('toggle.on')))
  assert.equal(app.state.pendingPublished.length, 1, 'ensurePending effect must not duplicate publication')

  const events = app.state.rpcCalls.filter((call) => call.endpoint === 'event')
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].payload, {
    sessionId: 'sess-toggle',
    event: { type: 'teleprompter_toggled', enabled: true },
  })

  button.props.onClick()
  await tick()
  view.rerender()
  button = findOne(view.tree, (el) => el.type === 'button' && 'data-tp-toggle' in el.props)
  assert.equal(button.props['data-tp-enabled'], 'false')
  assert.equal(app.state.pendingPublished[0].active, false)
  assert.equal(app.state.pendingPublished.length, 1)
  assert.equal(app.state.activePendingKeys.size, 0)

  view.unmount()
  app.runCleanups()
})

test('HeroToggle: 仅在空白会话 blank=true 渲染，并带相同 data 属性', async () => {
  const app = setupAppliedApp()
  const makeProps = (blank) => ({
    sessionId: 'sess-hero',
    t: app.t,
    useSession: (selector) => selector({ blank }),
  })

  const hidden = app.react.__render(app.components.hero, makeProps(false))
  assert.equal(hidden.tree, null)
  hidden.unmount()

  const shown = app.react.__render(app.components.hero, makeProps(true))
  const button = findOne(shown.tree, (el) => el.type === 'button' && 'data-tp-toggle' in el.props)
  assert.equal(button.props['data-tp-enabled'], 'false')
  assert.equal(button.props['aria-pressed'], false)
  assert.match(textContent(button), new RegExp(app.t('toggle.label')))
  assert.match(button.props.className, /dsh-tp-toggle/)
  shown.unmount()
  app.runCleanups()
})

test('TeleprompterComposer: 布局 data 属性、镜像草稿、IME/Shift+Enter 不提交、成功清空并生成草稿', async () => {
  const gate = createDeferred()
  const rpcHandler = async (channel, endpoint, payload) => {
    if (endpoint === 'generate') return gate.promise
    if (endpoint === 'event') return { ok: true, value: { recorded: true } }
    return { ok: true, value: {} }
  }
  const app = setupAppliedApp({ rpcHandler })
  const toggleView = app.react.__render(app.components.dock, { sessionId: 'sess-compose', t: app.t })
  const toggleButton = findOne(toggleView.tree, (el) => 'data-tp-toggle' in (el.props || {}))
  toggleButton.props.onClick()
  await tick()

  let inputDraft = ''
  const inputDraftHistory = []
  const inputActions = {
    setDraft(value) {
      inputDraft = value
      inputDraftHistory.push(value)
    },
  }
  const props = {
    sessionId: 'sess-compose',
    matched: { key: 'teleprompter:sess-compose:1', kind: 'teleprompter', sessionId: 'sess-compose' },
    t: app.t,
    useInput: (selector) => selector({ draft: inputDraft }),
    inputActions,
    useSession: (selector) => selector({ blank: false }),
  }
  const view = app.react.__render(app.components.composer, props)

  const root = findOne(view.tree, (el) => 'data-tp-composer' in (el.props || {}))
  assert.match(root.props.className, /dsh-tp-composer/)
  assert.match(textContent(view.tree), new RegExp(app.t('composer.hint')))
  let textarea = findOne(view.tree, (el) => el.type === 'textarea' && 'data-tp-input' in el.props)
  assert.equal(textarea.props.value, '')
  let send = findOne(view.tree, (el) => el.type === 'button' && 'data-tp-send' in el.props)
  assert.equal(send.props.disabled, true)
  assert.equal(textContent(send), app.t('composer.generate'))
  const composerToggle = findOne(view.tree, (el) => el.type === 'button' && 'data-tp-toggle' in el.props)
  assert.equal(composerToggle.props['data-tp-enabled'], 'true')

  // Typing mirrors into both local state and default draft.
  textarea.props.onChange({ target: { value: '帮我写一个测试' } })
  view.rerender()
  textarea = findOne(view.tree, (el) => el.type === 'textarea' && 'data-tp-input' in el.props)
  assert.equal(textarea.props.value, '帮我写一个测试')
  assert.equal(inputDraft, '帮我写一个测试')
  assert.deepEqual(inputDraftHistory, ['帮我写一个测试'])
  send = findOne(view.tree, (el) => el.type === 'button' && 'data-tp-send' in el.props)
  assert.equal(send.props.disabled, false)

  // Shift+Enter inserts a newline: no preventDefault, no submit.
  let prevented = 0
  textarea.props.onKeyDown({ key: 'Enter', shiftKey: true, preventDefault: () => { prevented += 1 } })
  assert.equal(prevented, 0)
  assert.equal(app.state.rpcCalls.filter((call) => call.endpoint === 'generate').length, 0)

  // IME composition must not submit.
  textarea.props.onCompositionStart()
  textarea.props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented += 1 } })
  assert.equal(prevented, 0)
  textarea.props.onKeyDown({ key: 'Enter', isComposing: true, preventDefault: () => { prevented += 1 } })
  assert.equal(prevented, 0)
  textarea.props.onCompositionEnd()
  assert.equal(app.state.rpcCalls.filter((call) => call.endpoint === 'generate').length, 0)

  // Enter submits once and opens the sidebar panel.
  textarea.props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented += 1 } })
  assert.equal(prevented, 1)
  await tick()
  const generateCalls = app.state.rpcCalls.filter((call) => call.endpoint === 'generate')
  assert.equal(generateCalls.length, 1)
  assert.deepEqual(generateCalls[0].payload, {
    sessionId: 'sess-compose',
    requestText: '帮我写一个测试',
    mode: 'generate',
  })
  assert.equal(app.state.openTabCalls.length, 1)
  assert.equal(app.state.openTabCalls[0], 'teleprompter')
  assert.equal(app.state.promptCalls.length, 0, 'generation must not call session.prompt')

  view.rerender()
  send = findOne(view.tree, (el) => el.type === 'button' && 'data-tp-send' in el.props)
  assert.equal(send.props.disabled, true)
  assert.equal(textContent(send), app.t('composer.generating'))

  // Second Enter while generating is ignored (no second generate).
  textarea = findOne(view.tree, (el) => el.type === 'textarea' && 'data-tp-input' in el.props)
  textarea.props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
  await tick()
  assert.equal(app.state.rpcCalls.filter((call) => call.endpoint === 'generate').length, 1)

  gate.resolve({ ok: true, value: { draft: makeClientDraft(), indexStats: { candidates: 2 } } })
  await tick()
  await tick()
  view.rerender()
  textarea = findOne(view.tree, (el) => el.type === 'textarea' && 'data-tp-input' in el.props)
  assert.equal(textarea.props.value, '', 'successful generation clears the composer text')
  assert.equal(inputDraft, '', 'successful generation clears the default draft mirror')
  assert.equal(inputDraftHistory[inputDraftHistory.length - 1], '')
  send = findOne(view.tree, (el) => el.type === 'button' && 'data-tp-send' in el.props)
  assert.equal(textContent(send), app.t('composer.generate'))
  assert.equal(app.state.promptCalls.length, 0)

  view.unmount()
  toggleView.unmount()
  app.runCleanups()
})

test('TeleprompterComposer: 生成失败保留输入并显示错误', async () => {
  const rpcHandler = async (channel, endpoint) => {
    if (endpoint === 'generate') return { ok: false, error: { code: 'llm-failed', message: '模型不可用' } }
    return { ok: true, value: { recorded: true } }
  }
  const app = setupAppliedApp({ rpcHandler })
  let inputDraft = '保留我'
  const props = {
    sessionId: 'sess-fail',
    matched: { kind: 'teleprompter' },
    t: app.t,
    useInput: (selector) => selector({ draft: inputDraft }),
    inputActions: { setDraft: (value) => { inputDraft = value } },
    useSession: (selector) => selector({ blank: false }),
  }
  const view = app.react.__render(app.components.composer, props)
  const send = findOne(view.tree, (el) => 'data-tp-send' in (el.props || {}))
  send.props.onClick()
  await tick()
  await tick()
  view.rerender()
  const textarea = findOne(view.tree, (el) => 'data-tp-input' in (el.props || {}))
  assert.equal(textarea.props.value, '保留我')
  assert.equal(inputDraft, '保留我')
  const error = findOne(view.tree, (el) => 'data-tp-composer-error' in (el.props || {}))
  assert.equal(textContent(error), '模型不可用')
  view.unmount()
  app.runCleanups()
})

test('TeleprompterPanel: idle/generating/ready/adopted 稳定文本与 data 属性、复制与采用流程', async () => {
  const gate = createDeferred()
  const rpcHandler = async (channel, endpoint) => {
    if (endpoint === 'generate') return gate.promise
    if (endpoint === 'event') return { ok: true, value: { recorded: true } }
    return { ok: true, value: {} }
  }
  const app = setupAppliedApp({ rpcHandler })
  const t = app.t
  const panelProps = { sessionId: 'sess-panel', t }
  const panelView = app.react.__render(app.components.panel, panelProps)

  const root = findOne(panelView.tree, (el) => 'data-tp-panel' in (el.props || {}))
  assert.match(root.props.className, /dsh-tp-panel/)
  assert.match(textContent(panelView.tree), new RegExp(t('panel.title')))
  let status = findOne(panelView.tree, (el) => el.props && el.props['data-tp-status'] === 'idle')
  assert.equal(status.props.role, 'status')
  assert.equal(status.props['aria-live'], 'polite')
  assert.equal(textContent(status), t('panel.empty'))
  assert.equal(findElements(panelView.tree, (el) => el.props && 'data-tp-draft' in el.props).length, 0)
  assert.equal(findElements(panelView.tree, (el) => el.props && 'data-tp-progress' in el.props).length, 0)

  // Start generation through the composer.
  const toggleView = app.react.__render(app.components.dock, { sessionId: 'sess-panel', t })
  findOne(toggleView.tree, (el) => 'data-tp-toggle' in (el.props || {})).props.onClick()
  await tick()
  let inputDraft = ''
  const composerView = app.react.__render(app.components.composer, {
    sessionId: 'sess-panel',
    matched: { kind: 'teleprompter' },
    t,
    useInput: (selector) => selector({ draft: inputDraft }),
    inputActions: { setDraft: (value) => { inputDraft = value } },
    useSession: (selector) => selector({ blank: false }),
  })
  const textarea = findOne(composerView.tree, (el) => 'data-tp-input' in (el.props || {}))
  textarea.props.onChange({ target: { value: '帮我写一个测试' } })
  composerView.rerender()
  findOne(composerView.tree, (el) => 'data-tp-send' in (el.props || {})).props.onClick()
  await tick()

  panelView.rerender()
  const progress = findOne(panelView.tree, (el) => 'data-tp-progress' in (el.props || {}))
  assert.equal(progress.props.role, 'progressbar')
  status = findOne(panelView.tree, (el) => el.props && el.props['data-tp-status'] === 'generating')
  assert.equal(textContent(status), t('panel.generating'))
  assert.equal(findElements(panelView.tree, (el) => el.props && 'data-tp-draft' in el.props).length, 0)

  const draft = makeClientDraft({ unknownCapabilityReferences: ['unknown-1', 'unknown-2'] })
  gate.resolve({ ok: true, value: { draft, indexStats: { candidates: 2 } } })
  await tick()
  await tick()
  panelView.rerender()

  assert.equal(findElements(panelView.tree, (el) => el.props && 'data-tp-progress' in el.props).length, 0)
  status = findOne(panelView.tree, (el) => el.props && el.props['data-tp-status'] === 'ready')
  assert.equal(textContent(status), t('panel.ready'))
  const badges = findElements(panelView.tree, (el) => el.props && el.props['data-tp-badge'] === 'generation-mode')
  assert.equal(badges.length, 1)
  assert.equal(textContent(badges[0]), t('panel.badge.llm'))
  const caps = findOne(panelView.tree, (el) => 'data-tp-capabilities' in (el.props || {}))
  assert.match(textContent(caps), /TDD/)
  assert.match(textContent(caps), /请求要求先写测试/)
  assert.match(textContent(caps), /\/tdd/)
  assert.match(textContent(caps), /skill/)
  let draftArea = findOne(panelView.tree, (el) => el.type === 'textarea' && 'data-tp-draft' in el.props)
  assert.equal(draftArea.props.value, draft.draftText)
  assert.equal(draftArea.props.readOnly, false)
  assert.equal(draftArea.props['aria-label'], t('panel.editorAria'))
  const metaText = textContent(findOne(panelView.tree, (el) => 'data-tp-meta' in (el.props || {})))
  assert.match(metaText, /候选 2/)
  assert.match(metaText, /120 ms/)
  assert.match(metaText, /Token 30/)
  assert.match(metaText, /未知引用 2/)
  assert.equal(findElements(panelView.tree, (el) => el.props && 'data-tp-error' in el.props).length, 0)

  let copyButton = findOne(panelView.tree, (el) => 'data-tp-copy' in (el.props || {}))
  let adoptButton = findOne(panelView.tree, (el) => 'data-tp-adopt' in (el.props || {}))
  let regenerateButton = findOne(panelView.tree, (el) => 'data-tp-regenerate' in (el.props || {}))
  assert.equal(copyButton.props.disabled, false)
  assert.equal(adoptButton.props.disabled, false)
  assert.equal(regenerateButton.props.disabled, false)
  assert.equal(textContent(copyButton), t('panel.copy'))
  assert.equal(textContent(adoptButton), t('panel.adopt'))
  assert.equal(textContent(regenerateButton), t('panel.regenerate'))

  // Edit draft before copy/adopt.
  draftArea.props.onChange({ target: { value: '修改后的草稿' } })
  panelView.rerender()
  draftArea = findOne(panelView.tree, (el) => 'data-tp-draft' in (el.props || {}))
  assert.equal(draftArea.props.value, '修改后的草稿')

  // Copy.
  copyButton = findOne(panelView.tree, (el) => 'data-tp-copy' in (el.props || {}))
  copyButton.props.onClick()
  await tick()
  panelView.rerender()
  assert.deepEqual(app.clipboardWrites, ['修改后的草稿'])
  assert.match(textContent(findOne(panelView.tree, (el) => 'data-tp-status' in (el.props || {}))), new RegExp(t('panel.copied')))
  assert.equal(textContent(findOne(panelView.tree, (el) => 'data-tp-copy' in (el.props || {}))), t('panel.copied'))

  // Adopt & Execute: exactly one session.prompt, input cleared, adopted feedback.
  adoptButton = findOne(panelView.tree, (el) => 'data-tp-adopt' in (el.props || {}))
  adoptButton.props.onClick()
  await tick()
  await tick()
  panelView.rerender()
  assert.equal(app.state.promptCalls.length, 1)
  const promptArgs = app.state.promptCalls[0]
  assert.deepEqual(plain(promptArgs[0]), [{ type: 'text', text: '修改后的草稿' }])
  assert.equal(promptArgs[1], 'queue')
  assert.equal(typeof promptArgs[3], 'string')
  assert.ok(promptArgs[3].length > 0)
  assert.equal(app.state.setDraftCalls.includes(''), true, 'clearInput must clear the default draft')
  status = findOne(panelView.tree, (el) => el.props && el.props['data-tp-status'] === 'adopted')
  assert.equal(textContent(status), t('panel.adoptedHint'))
  assert.match(textContent(panelView.tree), new RegExp(t('panel.adoptedHint')))
  const adoptedBadge = findOne(panelView.tree, (el) => el.props && el.props['data-tp-badge'] === 'adopted')
  assert.equal(textContent(adoptedBadge), t('panel.badge.adopted'))
  draftArea = findOne(panelView.tree, (el) => 'data-tp-draft' in (el.props || {}))
  assert.equal(draftArea.props.readOnly, true)
  adoptButton = findOne(panelView.tree, (el) => 'data-tp-adopt' in (el.props || {}))
  assert.equal(adoptButton.props.disabled, true)
  assert.equal(textContent(adoptButton), t('panel.adopted'))
  regenerateButton = findOne(panelView.tree, (el) => 'data-tp-regenerate' in (el.props || {}))
  assert.equal(regenerateButton.props.disabled, true)
  assert.equal(findElements(panelView.tree, (el) => el.props && 'data-tp-error' in el.props).length, 0)

  panelView.unmount()
  composerView.unmount()
  toggleView.unmount()
  app.runCleanups()
})

test('TeleprompterPanel: fallback/noCapabilities 展示与采用失败显示错误后可重试', async () => {
  let generateResponse = { ok: true, value: { draft: makeClientDraft({ generationMode: 'fallback', selectedCapabilities: [] }), indexStats: {} } }
  let promptAttempt = 0
  const rpcHandler = async (channel, endpoint) => {
    if (endpoint === 'generate') return generateResponse
    if (endpoint === 'event') return { ok: true, value: { recorded: true } }
    return { ok: true, value: {} }
  }
  const app = setupAppliedApp({
    rpcHandler,
    fakeSession: {
      getSnapshot: () => ({ removed: false }),
      prompt: async () => {
        promptAttempt += 1
        if (promptAttempt === 1) return { ok: false, error: { code: 'prompt-failed', message: '发送被拒绝' } }
        return { ok: true, value: { accepted: true } }
      },
    },
  })
  const t = app.t
  const panelView = app.react.__render(app.components.panel, { sessionId: 'sess-fallback', t })

  // Start generation through controller via composer, then inspect fallback UI.
  let inputDraft = ''
  const composerView = app.react.__render(app.components.composer, {
    sessionId: 'sess-fallback',
    matched: { kind: 'teleprompter' },
    t,
    useInput: (selector) => selector({ draft: inputDraft }),
    inputActions: { setDraft: (value) => { inputDraft = value } },
    useSession: (selector) => selector({ blank: false }),
  })
  const textarea = findOne(composerView.tree, (el) => 'data-tp-input' in (el.props || {}))
  textarea.props.onChange({ target: { value: '帮我写一个测试' } })
  composerView.rerender()
  findOne(composerView.tree, (el) => 'data-tp-send' in (el.props || {})).props.onClick()
  await tick()
  await tick()
  panelView.rerender()

  const badge = findOne(panelView.tree, (el) => el.props && el.props['data-tp-badge'] === 'generation-mode')
  assert.equal(textContent(badge), t('panel.badge.fallback'))
  const caps = findOne(panelView.tree, (el) => 'data-tp-capabilities' in (el.props || {}))
  assert.equal(textContent(caps).includes(t('panel.noCapabilities')), true)

  // First adopt attempt fails: error shown, ready restored, button re-enabled.
  let adoptButton = findOne(panelView.tree, (el) => 'data-tp-adopt' in (el.props || {}))
  adoptButton.props.onClick()
  await tick()
  await tick()
  panelView.rerender()
  const errorBox = findOne(panelView.tree, (el) => 'data-tp-error' in (el.props || {}))
  assert.equal(textContent(errorBox), '发送被拒绝')
  const status = findOne(panelView.tree, (el) => el.props && el.props['data-tp-status'] === 'ready')
  assert.equal(textContent(status), t('panel.ready'))
  adoptButton = findOne(panelView.tree, (el) => 'data-tp-adopt' in (el.props || {}))
  assert.equal(adoptButton.props.disabled, false)
  assert.equal(textContent(adoptButton), t('panel.adopt'))
  assert.equal(app.state.promptCalls.length, 1)

  // Retry reuses the same requestId and succeeds.
  adoptButton.props.onClick()
  await tick()
  await tick()
  panelView.rerender()
  assert.equal(app.state.promptCalls.length, 2)
  assert.equal(app.state.promptCalls[0][3], app.state.promptCalls[1][3])
  assert.equal(findElements(panelView.tree, (el) => el.props && 'data-tp-error' in el.props).length, 0)
  assert.equal(
    textContent(findOne(panelView.tree, (el) => el.props && el.props['data-tp-status'] === 'adopted')),
    t('panel.adoptedHint'),
  )

  panelView.unmount()
  composerView.unmount()
  app.runCleanups()
})
