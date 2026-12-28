import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClientModule } from './fixtures/client/load-client.mjs'

function getTestExports() {
  const { exports } = loadClientModule()
  assert.equal(typeof exports.__test, 'object', 'client module must export __test helpers')
  return exports.__test
}

// Objects/arrays created inside the vm context have a different realm prototype,
// so normalize them before deepStrictEqual assertions.
function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

test('client module loads through __ModuleLoader__ and exports inject/apply/__test', () => {
  const { definition, exports, requireCalls } = loadClientModule()
  assert.equal(definition.id, '@local/dsh-teleprompter')
  assert.equal(typeof definition.factory, 'function')
  assert.ok(Array.isArray(exports.inject))
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(requireCalls, ['react'], 'only react may be required')
})

test('computeEditDistance: 普通中英文与边界用例', () => {
  const { computeEditDistance } = getTestExports()

  assert.equal(computeEditDistance('', ''), 0)
  assert.equal(computeEditDistance('abc', ''), 3)
  assert.equal(computeEditDistance('', 'abc'), 3)
  assert.equal(computeEditDistance('abc', 'abc'), 0)
  assert.equal(computeEditDistance('kitten', 'sitting'), 3)
  assert.equal(computeEditDistance('flaw', 'lawn'), 2)
  assert.equal(computeEditDistance('你好世界', '你好世界！'), 1)
  assert.equal(computeEditDistance('生成草稿', '生成一份草稿'), 2)
  assert.equal(computeEditDistance('请用 TDD 写测试', '请用 TDD 写单元测试'), 2)
  assert.equal(computeEditDistance('abc', 'xyz'), 3)
})

test('computeEditDistance: 超长文本仍返回非负数值（不抛异常）', () => {
  const { computeEditDistance } = getTestExports()
  const a = 'a'.repeat(600)
  const b = `${'a'.repeat(590)}${'b'.repeat(10)}`
  const distance = computeEditDistance(a, b)
  assert.equal(typeof distance, 'number')
  assert.ok(distance >= 0)
  assert.equal(distance, 10)
})

test('countChars: 统计字符长度并安全处理非字符串', () => {
  const { countChars } = getTestExports()
  assert.equal(countChars('abc'), 3)
  assert.equal(countChars('你好'), 2)
  assert.equal(countChars(''), 0)
  assert.equal(countChars(null), 0)
  assert.equal(countChars(undefined), 0)
})

test('tokenTotal: 识别 totalTokens/total/input+output 与数值', () => {
  const { tokenTotal } = getTestExports()
  assert.equal(tokenTotal({ tokens: { inputTokens: 4, outputTokens: 660, totalTokens: 2032 } }), 2032)
  assert.equal(tokenTotal({ tokens: { prompt: 10, completion: 20, total: 30 } }), 30)
  assert.equal(tokenTotal({ tokens: { inputTokens: 4, outputTokens: 660 } }), 664)
  assert.equal(tokenTotal({ tokens: 42 }), 42)
  assert.equal(tokenTotal({ tokens: null }), 0)
})

test('createSnapshotStore: getSnapshot/subscribe/set/update 与未变不通知', () => {
  const { createSnapshotStore } = getTestExports()
  const store = createSnapshotStore({ count: 0, label: 'a' })
  const initial = store.getSnapshot()
  assert.deepEqual(plain(initial), { count: 0, label: 'a' })

  const seen = []
  const unsubscribe = store.subscribe((snapshot) => seen.push(snapshot))

  assert.equal(store.set(initial), false, 'set with identical reference must not notify')
  assert.equal(seen.length, 0)

  const next = { count: 1, label: 'a' }
  assert.equal(store.set(next), true)
  assert.equal(store.getSnapshot(), next)
  assert.equal(seen.length, 1)

  assert.equal(store.update({ count: 1 }), false, 'update with unchanged fields must not notify or replace snapshot')
  assert.equal(store.getSnapshot(), next)
  assert.equal(seen.length, 1)

  assert.equal(store.update({ count: 2 }), true)
  assert.deepEqual(plain(store.getSnapshot()), { count: 2, label: 'a' })
  assert.notEqual(store.getSnapshot(), next, 'changed update must produce a new object')
  assert.equal(seen.length, 2)

  assert.equal(store.update((current) => ({ ...current, label: 'b' })), true)
  assert.deepEqual(plain(store.getSnapshot()), { count: 2, label: 'b' })
  assert.equal(seen.length, 3)

  unsubscribe()
  store.set({ count: 9, label: 'z' })
  assert.equal(seen.length, 3, 'unsubscribed listener must not be called')
})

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

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeDraft(overrides = {}) {
  return {
    draftId: 'draft-1',
    generatedAt: 1700000000000,
    requestText: '帮我写测试',
    draftText: '原始草稿',
    structured: { goal: '目标' },
    selectedCapabilities: [
      {
        id: 'cap-1',
        type: 'skill',
        name: 'TDD',
        purpose: '测试驱动开发',
        invocation: '/tdd',
        reason: '与请求匹配',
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

function createControllerHarness(overrides = {}) {
  const calls = {
    generate: [],
    event: [],
    openPanel: 0,
    sendPrompt: [],
    clearInput: 0,
    clipboard: [],
    randomUUID: 0,
  }
  const storage = overrides.storage || createMemoryStorage(overrides.storageInit || {})
  const api = {
    async generate(payload, opts) {
      calls.generate.push({ payload: plain(payload), signal: opts && opts.signal })
      if (overrides.generate) return overrides.generate(payload, opts, calls.generate.length)
      return { draft: makeDraft(), indexStats: { candidates: 2 } }
    },
    async event(payload) {
      calls.event.push(plain(payload))
      if (overrides.event) return overrides.event(payload, calls.event.length)
      return { recorded: true }
    },
  }
  const deps = {
    sessionId: overrides.sessionId || 'sess-1',
    api,
    openPanel: () => {
      calls.openPanel += 1
      if (overrides.openPanel) return overrides.openPanel()
    },
    sendPrompt: async (request) => {
      calls.sendPrompt.push(plain(request))
      if (overrides.sendPrompt) return overrides.sendPrompt(request, calls.sendPrompt.length)
      return { ok: true }
    },
    clearInput: () => {
      calls.clearInput += 1
      if (overrides.clearInput) return overrides.clearInput()
    },
    writeClipboard: async (text) => {
      calls.clipboard.push(text)
      if (overrides.writeClipboard) return overrides.writeClipboard(text)
      return undefined
    },
    randomUUID: () => {
      calls.randomUUID += 1
      if (overrides.randomUUID) return overrides.randomUUID(calls.randomUUID)
      return `req-${calls.randomUUID}`
    },
    storage,
    now: () => 1700000000000,
  }
  if (overrides.omitStorage) delete deps.storage
  if (overrides.onEnabledChange) deps.onEnabledChange = overrides.onEnabledChange
  if (overrides.log) deps.log = overrides.log
  return { deps, calls, storage, api }
}

function createController(overrides = {}) {
  const { createDraftController } = getTestExports()
  const harness = createControllerHarness(overrides)
  const controller = createDraftController(harness.deps)
  return { controller, ...harness }
}

function eventTypes(calls) {
  return calls.event.map((entry) => entry.event && entry.event.type)
}

test('createDraftController: 初始 snapshot 与 storage enabled 读取', () => {
  const { createDraftController } = getTestExports()

  const disabled = createDraftController(createControllerHarness().deps)
  assert.deepEqual(plain(disabled.getSnapshot()), {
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
  assert.equal(disabled.isEnabled(), false)

  for (const raw of ['1', 'true', 'TRUE', ' true ']) {
    const storage = createMemoryStorage({ 'dsh.teleprompter.enabled.sess-1': raw })
    const controller = createDraftController(createControllerHarness({ storage }).deps)
    assert.equal(controller.isEnabled(), true, `storage value ${JSON.stringify(raw)} enables teleprompter`)
  }

  for (const raw of ['0', 'false', '', 'nope']) {
    const storage = createMemoryStorage({ 'dsh.teleprompter.enabled.sess-1': raw })
    const controller = createDraftController(createControllerHarness({ storage }).deps)
    assert.equal(controller.isEnabled(), false)
  }

  const throwingStorage = {
    getItem() { throw new Error('storage blocked') },
    setItem() { throw new Error('storage blocked') },
    removeItem() { throw new Error('storage blocked') },
  }
  const resilient = createDraftController(createControllerHarness({ storage: throwingStorage }).deps)
  assert.equal(resilient.isEnabled(), false)
})

test('createDraftController: setEnabled 持久化与订阅通知（未变不通知）', () => {
  const { controller, storage, calls } = createController()
  const seen = []
  const unsubscribe = controller.subscribe((snapshot) => seen.push(snapshot))

  controller.setEnabled(true)
  assert.equal(controller.isEnabled(), true)
  assert.equal(controller.getSnapshot().enabled, true)
  assert.equal(storage.dump()['dsh.teleprompter.enabled.sess-1'], '1')
  assert.equal(seen.length, 1)

  controller.setEnabled(true)
  assert.equal(seen.length, 1, 'setting the same enabled state must not notify')
  assert.equal(storage.writes.length, 1)

  controller.setEnabled(false)
  assert.equal(controller.isEnabled(), false)
  assert.equal(storage.dump()['dsh.teleprompter.enabled.sess-1'], '0')
  assert.equal(seen.length, 2)
  assert.equal(calls.event.length, 0)

  unsubscribe()
  controller.setEnabled(true)
  assert.equal(seen.length, 2, 'unsubscribed listener must not be called')

  // Recreate with the same storage to prove persistence across controller instances.
  const { createDraftController } = getTestExports()
  const restored = createDraftController(createControllerHarness({ storage }).deps)
  assert.equal(restored.isEnabled(), true)
})

test('createDraftController: 默认存储不可用时降级为内存', () => {
  const { createDraftController } = getTestExports()
  const harness = createControllerHarness({ omitStorage: true })
  const first = createDraftController(harness.deps)
  first.setEnabled(true)
  assert.equal(first.isEnabled(), true)
  const second = createDraftController(createControllerHarness({ omitStorage: true, sessionId: 'sess-1' }).deps)
  assert.equal(second.isEnabled(), true, 'memory fallback should be shared by controllers in the same runtime')
})

test('createDraftController.submit: 空文本返回 empty 且不改变状态', async () => {
  const { controller, calls, storage } = createController()
  controller.setEnabled(true)
  const before = controller.getSnapshot()
  const seen = []
  controller.subscribe((snapshot) => seen.push(snapshot))

  for (const value of ['', '   ', '\n\t', null, undefined]) {
    const result = await controller.submit(value)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'empty')
  }
  assert.equal(controller.getSnapshot(), before)
  assert.equal(seen.length, 0)
  assert.equal(calls.generate.length, 0)
  assert.equal(calls.openPanel, 0)
  assert.equal(storage.dump()['dsh.teleprompter.enabled.sess-1'], '1')
})

test('createDraftController.submit: 成功流程、generating 中间态、打开面板与 payload', async () => {
  const gate = createDeferred()
  const { controller, calls } = createController({
    generate: async () => gate.promise,
  })
  const seen = []
  controller.subscribe((snapshot) => seen.push(snapshot))

  const pending = controller.submit('  帮我写测试  ', 'generate')
  const during = controller.getSnapshot()
  assert.equal(during.status, 'generating')
  assert.equal(during.requestText, '帮我写测试')
  assert.equal(during.mode, 'generate')
  assert.equal(during.error, null)
  assert.equal(calls.openPanel, 1)
  assert.equal(calls.generate.length, 1)
  assert.deepEqual(calls.generate[0].payload, {
    sessionId: 'sess-1',
    requestText: '帮我写测试',
    mode: 'generate',
  })
  assert.ok(calls.generate[0].signal !== undefined, 'generate must receive an AbortSignal')

  // Busy while generating: no second generate call and no state change.
  const busy = await controller.submit('另一个请求')
  assert.deepEqual(plain(busy), { ok: false, reason: 'busy' })
  const busyRegen = await controller.regenerate()
  assert.deepEqual(plain(busyRegen), { ok: false, reason: 'busy' })
  assert.equal(calls.generate.length, 1)

  const draft = makeDraft({ draftText: '新的草稿正文' })
  gate.resolve({ draft, indexStats: {} })
  const result = await pending
  assert.equal(result.ok, true)
  assert.deepEqual(plain(result.draft), plain(draft))

  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.requestText, '帮我写测试')
  assert.equal(snapshot.mode, 'generate')
  assert.deepEqual(plain(snapshot.draft), plain(draft))
  assert.equal(snapshot.generatedText, '新的草稿正文')
  assert.equal(snapshot.editedText, '新的草稿正文')
  assert.equal(snapshot.adoptRequestId, null)
  assert.equal(snapshot.copied, false)
  assert.equal(snapshot.error, null)
  assert.equal(snapshot.adopted, false)
  assert.equal(snapshot.editCount, 0)
  assert.ok(seen.length >= 2, 'subscribers should see generating then ready snapshots')
  assert.equal(seen[0].status, 'generating')
  assert.equal(seen[seen.length - 1].status, 'ready')
})

test('createDraftController.submit: openPanel 抛错/拒绝不影响生成', async () => {
  for (const openPanel of [
    () => { throw new Error('no sidebar') },
    () => Promise.reject(new Error('no sidebar')),
  ]) {
    const { controller } = createController({ openPanel })
    const result = await controller.submit('生成一个草稿')
    assert.equal(result.ok, true)
    assert.equal(controller.getSnapshot().status, 'ready')
  }
})

test('createDraftController.submit: 生成失败进入 error 状态并保留 requestText', async () => {
  const { controller, calls } = createController({
    generate: async () => { throw new Error('网关失败') },
  })
  const result = await controller.submit('请求内容')
  assert.equal(result.ok, false)
  assert.equal(result.error, '网关失败')
  assert.equal(calls.generate.length, 1)
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.status, 'error')
  assert.equal(snapshot.error, '网关失败')
  assert.equal(snapshot.draft, null)
  assert.equal(snapshot.generatedText, '')
  assert.equal(snapshot.editedText, '')
  assert.equal(snapshot.requestText, '请求内容')
})

test('createDraftController.submit(regenerate): 失败时保留旧草稿与编辑文本', async () => {
  let mode = 'ok'
  const { controller, calls } = createController({
    generate: async (payload) => {
      if (mode === 'ok') return { draft: makeDraft({ draftId: 'draft-1', draftText: '旧草稿', requestText: '初始请求' }) }
      throw new Error('模型超时')
    },
  })
  await controller.submit('初始请求')
  controller.updateEditedText('旧草稿（改）')

  mode = 'fail'
  const result = await controller.regenerate()
  assert.equal(result.ok, false)
  assert.equal(result.error, '模型超时')
  assert.equal(calls.generate.length, 2)
  assert.equal(calls.generate[1].payload.mode, 'regenerate')
  assert.equal(calls.generate[1].payload.requestText, '初始请求')
  assert.equal(calls.generate[1].payload.previousDraftId, 'draft-1')
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.error, '模型超时')
  assert.equal(snapshot.draft.draftId, 'draft-1')
  assert.equal(snapshot.generatedText, '旧草稿')
  assert.equal(snapshot.editedText, '旧草稿（改）')
  assert.deepEqual(eventTypes(calls), [], 'regenerate failure must not log draft_abandoned')
})

test('createDraftController.regenerate: 保留旧草稿直到新草稿成功并重置 adoptRequestId', async () => {
  const gate = createDeferred()
  let call = 0
  const { controller, calls } = createController({
    generate: async () => {
      call += 1
      if (call === 1) return { draft: makeDraft({ draftId: 'draft-1', draftText: '第一版' }) }
      return gate.promise
    },
  })
  await controller.submit('初始请求')
  controller.updateEditedText('第一版（改）')
  const before = controller.getSnapshot()

  const pending = controller.regenerate()
  const during = controller.getSnapshot()
  assert.equal(during.status, 'generating')
  assert.equal(during.mode, 'regenerate')
  assert.equal(during.draft.draftId, 'draft-1')
  assert.equal(during.editedText, '第一版（改）')
  assert.equal(calls.generate.length, 2)
  assert.equal(calls.generate[1].payload.previousDraftId, 'draft-1')
  assert.equal(calls.openPanel, 2)

  const secondDraft = makeDraft({ draftId: 'draft-2', draftText: '第二版', requestText: '初始请求' })
  gate.resolve({ draft: secondDraft })
  const result = await pending
  assert.equal(result.ok, true)
  const after = controller.getSnapshot()
  assert.equal(after.status, 'ready')
  assert.equal(after.draft.draftId, 'draft-2')
  assert.equal(after.generatedText, '第二版')
  assert.equal(after.editedText, '第二版')
  assert.equal(after.adoptRequestId, null)
  assert.equal(after.editCount, 0)
  assert.equal(after.error, null)
  assert.notEqual(before.draft, after.draft)
  assert.ok(!eventTypes(calls).includes('draft_abandoned'))
})

test('createDraftController.regenerate: 没有 requestText 或 busy 时返回失败', async () => {
  const { controller, calls } = createController()
  const fresh = await controller.regenerate()
  assert.equal(fresh.ok, false)
  assert.equal(calls.generate.length, 0)

  const gate = createDeferred()
  const harness = createController({
    generate: async (payload) => {
      if (payload.mode === 'generate') return { draft: makeDraft() }
      return gate.promise
    },
  })
  await harness.controller.submit('请求')
  const pending = harness.controller.regenerate()
  const busy = await harness.controller.regenerate()
  assert.equal(busy.ok, false)
  assert.equal(busy.reason, 'busy')
  assert.equal(harness.calls.generate.length, 2)
  gate.resolve({ draft: makeDraft({ draftId: 'draft-2' }) })
  await pending
})

test('createDraftController: generate 模式替换未采用草稿时记录 draft_abandoned', async () => {
  const { controller, calls } = createController({
    generate: async (payload) => ({
      draft: makeDraft({
        draftId: payload.requestText === '第二次' ? 'draft-2' : 'draft-1',
        draftText: payload.requestText === '第二次' ? '第二份' : '第一份',
        requestText: payload.requestText,
      }),
    }),
  })
  await controller.submit('第一次')
  assert.equal(calls.openPanel, 1)
  await controller.submit('第二次')
  assert.equal(calls.generate[1].payload.previousDraftId, 'draft-1')
  assert.deepEqual(plain(calls.event[0]), {
    sessionId: 'sess-1',
    event: { type: 'draft_abandoned', draftId: 'draft-1', reason: 'replaced' },
  })
  assert.equal(controller.getSnapshot().draft.draftId, 'draft-2')
})

test('createDraftController: 已采用草稿后再提交新请求不记录 draft_abandoned', async () => {
  const { controller, calls } = createController()
  await controller.submit('第一次')
  const adopted = await controller.adopt()
  assert.equal(adopted.ok, true)
  const eventsBefore = calls.event.length
  await controller.submit('第二次')
  assert.ok(!eventTypes(calls).slice(eventsBefore).includes('draft_abandoned'))
})

test('createDraftController.updateEditedText: 编辑计数、copied 复位且不改 generatedText', async () => {
  const { controller } = createController()
  const noDraft = controller.updateEditedText('abc')
  assert.equal(noDraft.ok, false)
  assert.equal(controller.getSnapshot().editedText, '')

  await controller.submit('请求')
  const seen = []
  controller.subscribe((snapshot) => seen.push(snapshot))

  controller.updateEditedText('新的内容')
  let snapshot = controller.getSnapshot()
  assert.equal(snapshot.editedText, '新的内容')
  assert.equal(snapshot.generatedText, '原始草稿')
  assert.equal(snapshot.editCount, 1)
  const ref = snapshot
  controller.updateEditedText('新的内容')
  assert.equal(controller.getSnapshot(), ref, 'unchanged text must not notify or replace snapshot')
  assert.equal(seen.length, 1)

  controller.updateEditedText('再改一次')
  snapshot = controller.getSnapshot()
  assert.equal(snapshot.editCount, 2)
  assert.equal(snapshot.copied, false)
})

test('createDraftController.copy: 成功复制并记录事件，clearCopied 复位', async () => {
  const { controller, calls } = createController()
  assert.equal((await controller.copy()).ok, false)
  assert.equal(calls.clipboard.length, 0)

  await controller.submit('请求')
  controller.updateEditedText('复制我的文本')
  const result = await controller.copy()
  assert.equal(result.ok, true)
  assert.deepEqual(calls.clipboard, ['复制我的文本'])
  assert.equal(controller.getSnapshot().copied, true)
  const copiedEvent = calls.event.find((entry) => entry.event.type === 'draft_copied')
  assert.ok(copiedEvent)
  assert.deepEqual(plain(copiedEvent.event), {
    type: 'draft_copied',
    draftId: 'draft-1',
    length: 6,
  })
  controller.clearCopied()
  assert.equal(controller.getSnapshot().copied, false)
  const count = calls.event.length
  controller.clearCopied()
  assert.equal(calls.event.length, count)
})

test('createDraftController.copy: 剪贴板失败不改变草稿', async () => {
  const { controller, calls } = createController({
    writeClipboard: async () => { throw new Error('剪贴板不可用') },
  })
  await controller.submit('请求')
  const before = controller.getSnapshot()
  const result = await controller.copy()
  assert.equal(result.ok, false)
  assert.equal(result.error, '剪贴板不可用')
  const after = controller.getSnapshot()
  assert.equal(after.draft.draftId, before.draft.draftId)
  assert.equal(after.editedText, before.editedText)
  assert.equal(after.copied, false)
  assert.equal(after.error, '剪贴板不可用')
  assert.equal(calls.clipboard.length, 1)
  assert.ok(!eventTypes(calls).includes('draft_copied'))
})

test('createDraftController.adopt: 完整流程、双击只发送一次、adopted 后拒绝再次采用', async () => {
  const gate = createDeferred()
  const { controller, calls } = createController({
    sendPrompt: async () => gate.promise,
  })
  await controller.submit('原始请求')
  controller.updateEditedText('原始草稿！')

  const first = controller.adopt()
  const during = controller.getSnapshot()
  assert.equal(during.status, 'adopting')
  assert.equal(during.error, null)
  assert.equal(during.adoptRequestId, 'req-1')
  assert.equal(calls.sendPrompt.length, 1)
  assert.deepEqual(calls.sendPrompt[0], {
    sessionId: 'sess-1',
    text: '原始草稿！',
    requestId: 'req-1',
  })
  const busySubmit = await controller.submit('新请求')
  assert.equal(busySubmit.ok, false)
  assert.equal(busySubmit.reason, 'busy')
  assert.equal(calls.sendPrompt.length, 1)

  // Double click before the first send settles must not send twice.
  const second = await controller.adopt()
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'busy')
  assert.equal(calls.sendPrompt.length, 1)

  gate.resolve({ ok: true })
  const result = await first
  assert.deepEqual(plain(result), { ok: true, requestId: 'req-1' })
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.status, 'adopted')
  assert.equal(snapshot.adopted, true)
  assert.equal(snapshot.copied, false)
  assert.equal(snapshot.error, null)
  assert.equal(calls.clearInput, 1)
  assert.equal(calls.randomUUID, 1)
  const adoptedEvent = calls.event.find((entry) => entry.event.type === 'draft_adopted')
  assert.ok(adoptedEvent)
  assert.deepEqual(plain(adoptedEvent.event), {
    type: 'draft_adopted',
    draftId: 'draft-1',
    requestId: 'req-1',
    editDistance: 1,
    generatedLength: 4,
    adoptedLength: 5,
    bypass: true,
    generationMode: 'llm',
  })

  const again = await controller.adopt()
  assert.equal(again.ok, false)
  assert.equal(again.reason, 'already-adopted')
  assert.equal(calls.sendPrompt.length, 1)
})

test('createDraftController.adopt: 空文本、无草稿时拒绝；clearInput 异常被吞掉', async () => {
  const { controller, calls } = createController({
    clearInput: () => { throw new Error('input gone') },
  })
  const idle = await controller.adopt()
  assert.equal(idle.ok, false)
  assert.equal(calls.sendPrompt.length, 0)

  await controller.submit('请求')
  controller.updateEditedText('   ')
  const empty = await controller.adopt()
  assert.equal(empty.ok, false)
  assert.equal(calls.sendPrompt.length, 0)
  assert.equal(calls.randomUUID, 0)

  controller.updateEditedText('有效内容')
  const result = await controller.adopt()
  assert.equal(result.ok, true)
  assert.equal(calls.clearInput, 1)
})

test('createDraftController.adopt: 失败保留草稿/文本并复用同一 requestId 重试', async () => {
  let attempt = 0
  const { controller, calls } = createController({
    sendPrompt: async () => {
      attempt += 1
      if (attempt === 1) return { ok: false, error: { code: 'prompt-failed', message: '网络错误' } }
      return { ok: true }
    },
  })
  await controller.submit('请求')
  controller.updateEditedText('原始草稿（修改）')

  const failed = await controller.adopt()
  assert.equal(failed.ok, false)
  assert.deepEqual(plain(failed.error), { code: 'prompt-failed', message: '网络错误' })
  let snapshot = controller.getSnapshot()
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.error, '网络错误')
  assert.equal(snapshot.draft.draftId, 'draft-1')
  assert.equal(snapshot.editedText, '原始草稿（修改）')
  assert.equal(snapshot.adoptRequestId, 'req-1')
  assert.equal(snapshot.adopted, false)
  assert.equal(calls.clearInput, 0)
  assert.equal(calls.randomUUID, 1)
  const failedEvent = calls.event.find((entry) => entry.event.type === 'draft_adopt_failed')
  assert.ok(failedEvent)
  assert.deepEqual(plain(failedEvent.event), {
    type: 'draft_adopt_failed',
    draftId: 'draft-1',
    requestId: 'req-1',
    errorCode: 'prompt-failed',
    errorMessage: '网络错误',
  })

  const retried = await controller.adopt()
  assert.equal(retried.ok, true)
  assert.equal(retried.requestId, 'req-1')
  assert.equal(calls.sendPrompt.length, 2)
  assert.equal(calls.sendPrompt[1].requestId, 'req-1')
  assert.equal(calls.randomUUID, 1, 'retry must reuse the same requestId')
  snapshot = controller.getSnapshot()
  assert.equal(snapshot.status, 'adopted')
  assert.equal(snapshot.adopted, true)
  assert.equal(calls.clearInput, 1)
})

test('createDraftController.adopt: sendPrompt 抛异常被转换为错误并恢复 ready', async () => {
  const { controller } = createController({
    sendPrompt: async () => { throw new Error('连接断开') },
  })
  await controller.submit('请求')
  const result = await controller.adopt()
  assert.equal(result.ok, false)
  assert.equal(result.error.message, '连接断开')
  assert.equal(controller.getSnapshot().status, 'ready')
  assert.equal(controller.getSnapshot().error, '连接断开')
})

test('createDraftController: 新草稿重新生成 adoptRequestId', async () => {
  const { controller, calls } = createController()
  await controller.submit('请求一')
  assert.equal((await controller.adopt()).ok, true)

  await controller.submit('请求二')
  assert.equal((await controller.adopt()).ok, true)
  assert.equal(calls.randomUUID, 2)
  assert.equal(calls.sendPrompt[0].requestId, 'req-1')
  assert.equal(calls.sendPrompt[1].requestId, 'req-2')
})

test('createDraftController.adopt: 采用后仍可编辑文本但不能再次采用', async () => {
  const { controller, calls } = createController()
  await controller.submit('请求')
  await controller.adopt()
  controller.updateEditedText('采用后编辑')
  assert.equal(controller.getSnapshot().editedText, '采用后编辑')
  assert.equal(controller.getSnapshot().status, 'adopted')
  const again = await controller.adopt()
  assert.equal(again.ok, false)
  assert.equal(again.reason, 'already-adopted')
  assert.equal(calls.sendPrompt.length, 1)
})

test('createDraftController: event 调用失败（同步抛出或异步拒绝）不影响状态', async () => {
  const throwing = createController({
    event: () => { throw new Error('event sync fail') },
  })
  const submitResult = await throwing.controller.submit('请求')
  assert.equal(submitResult.ok, true)
  throwing.controller.updateEditedText('内容')
  const copyResult = await throwing.controller.copy()
  assert.equal(copyResult.ok, true)
  assert.equal(throwing.controller.getSnapshot().copied, true)
  const adoptResult = await throwing.controller.adopt()
  assert.equal(adoptResult.ok, true)
  assert.equal(throwing.controller.getSnapshot().status, 'adopted')

  const rejecting = createController({
    event: async () => { throw new Error('event async fail') },
  })
  assert.equal((await rejecting.controller.submit('请求')).ok, true)
  const rejectCopy = await rejecting.controller.copy()
  assert.equal(rejectCopy.ok, true)
  assert.equal(rejecting.controller.getSnapshot().status, 'ready')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(rejecting.controller.getSnapshot().copied, true)
})

test('createDraftController.reset: 清空草稿与错误但保留 enabled 与存储', async () => {
  const { controller, storage } = createController()
  controller.setEnabled(true)
  await controller.submit('请求')
  controller.updateEditedText('编辑')
  controller.reset()
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.enabled, true)
  assert.equal(snapshot.status, 'idle')
  assert.equal(snapshot.draft, null)
  assert.equal(snapshot.generatedText, '')
  assert.equal(snapshot.editedText, '')
  assert.equal(snapshot.requestText, '')
  assert.equal(snapshot.adoptRequestId, null)
  assert.equal(snapshot.error, null)
  assert.equal(snapshot.copied, false)
  assert.equal(snapshot.editCount, 0)
  assert.equal(storage.dump()['dsh.teleprompter.enabled.sess-1'], '1')
})
