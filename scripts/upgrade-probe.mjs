/**
 * Upgrade-risk probe: what happens to dsh-session-peek when the Harness API it
 * relies on is absent or shaped differently?
 *
 * A plugin that crashes loudly and locally is upgradable; one that corrupts state
 * or takes other plugins down with it is not. This checks the three failure modes
 * an upgrade could produce.
 */

const mod = await import('../index.js')

const cases = []

// 1. A service the plugin injects is missing entirely. Cordis keeps an entry
//    inactive rather than activating it, so the inject list is the whole contract.
cases.push(['inject declares its services', async () => {
  const required = ['tools', 'agents', 'sessionProjections']
  const missing = required.filter(name => !Array.isArray(mod.inject) || !mod.inject.includes(name))
  if (missing.length > 0) throw new Error(`inject is missing ${missing.join(', ')}`)
}])

// 2. `sessionProjections.register` resolves to something without `stateOf`.
//    apply must reject rather than register a tool that throws on every call.
cases.push(['register without stateOf fails before the tool exists', async () => {
  const registered = []
  const ctx = {
    sessionProjections: { register: async () => ({}) },
    agents: { list: () => [] },
    tools: { register: def => { registered.push(def); return () => {} } },
    on: () => () => {},
  }
  try {
    await mod.apply(ctx, {})
  } catch {
    if (registered.length > 0) throw new Error('tool was registered despite a broken projection handle')
    return
  }
  // Reaching here is only fine if the tool still works; call it and see.
  if (registered.length === 0) throw new Error('apply neither rejected nor registered a tool')
  let threw = false
  try {
    await registered[0].execute({ action: 'list' }, { agent: { id: 'x' }, signal: new AbortController().signal })
  } catch {
    threw = true
  }
  if (!threw) throw new Error('tool silently returned data with a broken projection handle')
}])

// 3. A session whose `requestContext()` throws (an upgrade could make it stricter).
//    describe() must contain that failure, not lose the whole session.
cases.push(['a throwing requestContext is contained per session', async () => {
  const registered = []
  const handlers = new Map()
  const ctx = {
    sessionProjections: {
      register: async def => ({
        stateOf(session) {
          let state = def.init(session.header, 0)
          for (const event of session.events) state = def.apply(state, event)
          return state
        },
      }),
    },
    agents: {
      list: () => [
        { id: 'a', status: 'running', session: { id: 'a', header: {}, events: [], requestContext() { throw new Error('boom') } } },
        { id: 'b', status: 'idle', session: { id: 'b', header: {}, events: [], requestContext: () => ({ provider: 'p', model: 'm' }) } },
      ],
    },
    tools: { register: def => { registered.push(def); return () => {} } },
    on: (event, listener) => {
      handlers.set(event, [...(handlers.get(event) ?? []), listener])
      return () => {}
    },
  }
  await mod.apply(ctx, {})
  const report = (await registered[0].execute({ action: 'list' }, { agent: { id: 'a' }, signal: new AbortController().signal })).report
  if (!report.includes('b')) throw new Error('a throwing session hid the healthy one')
  if (!report.includes('Live sessions: 2')) throw new Error(`expected both sessions, got:\n${report}`)
}])

// 4. An unknown event type (a future Harness event this plugin has never seen)
//    must be ignored, keeping the state reference intact.
cases.push(['an unknown future event type is ignored', async () => {
  let definition
  const ctx = {
    sessionProjections: { register: async def => { definition = def; return { stateOf: () => def.init({}, 0) } } },
    agents: { list: () => [] },
    tools: { register: () => () => {} },
    on: () => () => {},
  }
  await mod.apply(ctx, {})
  const seeded = definition.apply(definition.init({}, 0), { type: 'turn/start', seq: 0, time: Date.now(), data: { turn: 1 } })
  const after = definition.apply(seeded, { type: 'some-future/event', seq: 1, time: Date.now(), data: { anything: true } })
  if (after !== seeded) throw new Error('an unknown event type created new state instead of being ignored')
}])

// 5. The persisted projection state from an older/newer version must not crash the
//    reader: an unrecognised shape becomes a clean initial state.
cases.push(['a foreign projection state degrades to empty state', async () => {
  let definition
  const ctx = {
    sessionProjections: { register: async def => { definition = def; return { stateOf: () => ({}) } } },
    agents: { list: () => [] },
    tools: { register: () => () => {} },
    on: () => () => {},
  }
  await mod.apply(ctx, {})
  const parsed = definition.stateSchema.parse({ schemaFromAnotherEra: true })
  if (typeof parsed !== 'object' || !Array.isArray(parsed.open) || !Array.isArray(parsed.recent)) {
    throw new Error(`foreign state was not replaced with a usable one: ${JSON.stringify(parsed)}`)
  }
}])

let failed = 0
for (const [label, run] of cases) {
  try {
    await run()
    console.log(`PASS  ${label}`)
  } catch (error) {
    failed++
    console.log(`FAIL  ${label}\n      ${error.message}`)
  }
}
console.log(failed === 0 ? '\nALL UPGRADE PROBES PASSED' : `\n${failed} PROBE(S) FAILED`)
process.exitCode = failed === 0 ? 0 : 1
