// Loads bundle/client.js in an isolated vm context with a fake DSH ModuleLoader
// and fake React. Tests inject fake dependencies instead of touching real DOM/DSH.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const CLIENT_PATH = fileURLToPath(new URL('../../../bundle/client.js', import.meta.url))

export function createFakeReact() {
  let hookRuntime = null
  const React = {
    createElement(type, props, ...children) {
      let normalized
      if (children.length === 0) normalized = undefined
      else if (children.length === 1) normalized = children[0]
      else normalized = children
      const nextProps = { ...(props || {}) }
      if (normalized !== undefined) nextProps.children = normalized
      return { type, props: nextProps }
    },
  }

  // Lightweight hook runtime used only by component markup tests. Each call to
  // renderFakeComponent creates one persistent instance state; rerender() runs
  // queued effects and calls the component function again.
  React.__setHookRuntime = (runtime) => { hookRuntime = runtime }
  React.__hooks = {
    useState(initial) {
      const rt = requireRuntime()
      const index = rt.cursor++
      if (!(index in rt.cells)) {
        rt.cells[index] = { value: typeof initial === 'function' ? initial() : initial }
      }
      const cell = rt.cells[index]
      const setter = (next) => {
        const value = typeof next === 'function' ? next(cell.value) : next
        if (!Object.is(value, cell.value)) {
          cell.value = value
          rt.dirty = true
        }
      }
      return [cell.value, setter]
    },
    useRef(initial) {
      const rt = requireRuntime()
      const index = rt.cursor++
      if (!(index in rt.cells)) rt.cells[index] = { current: initial }
      return rt.cells[index]
    },
    useEffect(effect, deps) {
      const rt = requireRuntime()
      const index = rt.cursor++
      const previous = rt.cells[index]
      const changed = !previous
        || deps === undefined
        || !Array.isArray(deps)
        || !Array.isArray(previous.deps)
        || deps.length !== previous.deps.length
        || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))
      if (changed) {
        rt.cells[index] = { deps, effect }
        rt.pendingEffects.push(index)
      }
    },
    useCallback(fn, deps) {
      return React.__hooks.useMemo(() => fn, deps)
    },
    useMemo(factory, deps) {
      const rt = requireRuntime()
      const index = rt.cursor++
      const previous = rt.cells[index]
      const changed = !previous
        || deps === undefined
        || !Array.isArray(deps)
        || !Array.isArray(previous.deps)
        || deps.length !== previous.deps.length
        || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))
      if (changed) rt.cells[index] = { deps, value: factory() }
      return rt.cells[index].value
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const rt = requireRuntime()
      const index = rt.cursor++
      const previous = rt.cells[index]
      if (!previous) {
        rt.cells[index] = { subscribe, subscribedSubscribe: subscribe }
        // Defer subscription until effects so tests control teardown.
        rt.pendingSubscriptions.push(index)
      } else if (previous.subscribe !== subscribe) {
        previous.subscribe = subscribe
        rt.pendingSubscriptions.push(index)
      }
      return getSnapshot()
    },
  }

  function requireRuntime() {
    if (!hookRuntime) throw new Error('hook called outside renderFakeComponent')
    return hookRuntime
  }

  for (const [name, fn] of Object.entries(React.__hooks)) React[name] = fn

  React.__render = (Component, props) => {
    const instance = {
      cells: [],
      cursor: 0,
      dirty: false,
      pendingEffects: [],
      pendingSubscriptions: [],
      cleanups: new Map(),
      subscriptions: new Map(),
    }
    const render = () => {
      instance.cursor = 0
      React.__setHookRuntime(instance)
      let element
      try {
        element = Component(props)
      } finally {
        React.__setHookRuntime(null)
      }
      // Commit: subscriptions then effects.
      for (const index of instance.pendingSubscriptions.splice(0)) {
        const cell = instance.cells[index]
        const old = instance.subscriptions.get(index)
        if (old) old()
        if (typeof cell.subscribe === 'function') {
          instance.subscriptions.set(index, cell.subscribe(() => { instance.dirty = true }))
        }
      }
      for (const index of instance.pendingEffects.splice(0)) {
        const oldCleanup = instance.cleanups.get(index)
        if (typeof oldCleanup === 'function') oldCleanup()
        const cell = instance.cells[index]
        const cleanup = cell.effect()
        if (typeof cleanup === 'function') instance.cleanups.set(index, cleanup)
        else instance.cleanups.delete(index)
      }
      instance.dirty = false
      return element
    }
    const view = {
      tree: null,
      rerender(extraProps = {}) {
        Object.assign(props, extraProps)
        view.tree = render()
        return view.tree
      },
      unmount() {
        for (const unsubscribe of instance.subscriptions.values()) unsubscribe()
        instance.subscriptions.clear()
        for (const cleanup of instance.cleanups.values()) if (typeof cleanup === 'function') cleanup()
        instance.cleanups.clear()
      },
    }
    view.tree = render()
    return view
  }

  return React
}

function defaultCrypto() {
  let counter = 0
  return { randomUUID: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}` }
}

export function loadClientModule(options = {}) {
  const react = options.react || createFakeReact()
  const source = readFileSync(options.clientPath || CLIENT_PATH, 'utf8')
  const loaded = []
  const window = { __ModuleLoader__: { load(def) { loaded.push(def) } } }
  const sandbox = {
    window,
    console,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    ...(options.globals || {}),
  }
  if (!('crypto' in sandbox)) sandbox.crypto = options.crypto || defaultCrypto()
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'bundle/client.js' })
  if (loaded.length !== 1) throw new Error(`expected one module load, got ${loaded.length}`)
  const definition = loaded[0]
  const requireCalls = []
  const require = (id) => {
    requireCalls.push(id)
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  }
  const exports = definition.factory(require)
  return { definition, exports, sandbox, react, loaded, requireCalls }
}

// Recursively find elements of a type (or matching predicate) in a fake React tree.
export function findElements(node, predicate) {
  const found = []
  const visit = (value) => {
    if (value === null || value === undefined) return
    if (Array.isArray(value)) { for (const item of value) visit(item); return }
    if (typeof value !== 'object') return
    if (value.type !== undefined && value.props !== undefined) {
      if (predicate(value)) found.push(value)
      visit(value.props.children)
      return
    }
    if (value.children !== undefined) visit(value.children)
  }
  visit(node)
  return found
}

export function textContent(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  if (typeof node === 'object' && node.props && node.props.children !== undefined) {
    return textContent(node.props.children)
  }
  return ''
}
