/**
 * Offline harness for dsh-session-peek's fold + render logic.
 *
 * Builds a fake ctx (tools / agents / sessionProjections registries), drives the
 * projection with a synthetic session log, then exercises every action of the
 * registered tool. No Harness process, no imports from dsh packages.
 */

const mod = await import('../index.js')

/** Minimal projection registry stand-in: one unit, folded on demand. */
function makeProjections() {
  let definition
  return {
    async register(def) {
      definition = def
      return {
        stateOf(session) {
          let state = def.init(session.header, 0)
          for (const event of session.events) state = def.apply(state, event)
          return state
        },
      }
    },
    get definition() {
      return definition
    },
  }
}

/** Fake agent set with one session per entry. */
function makeAgents(sessions) {
  return { list: () => sessions.map(session => ({ id: session.id, session, status: session.status })) }
}

let registrations = []
const handlers = new Map()
const ctx = {
  sessionProjections: makeProjections(),
  agents: null,
  tools: { register: def => { registrations.push(def); return () => {} } },
  on(event, listener) {
    const list = handlers.get(event) ?? []
    list.push(listener)
    handlers.set(event, list)
    return () => {
      const current = handlers.get(event) ?? []
      handlers.set(event, current.filter(entry => entry !== listener))
    }
  },
}

const now = Date.now()
const events = [
  ['turn/start', { turn: 1 }],
  ['step/start', { turn: 1, step: 1 }],
  ['user/message', { content: [{ type: 'text', text: '看看别的会话在干什么' }] }],
  ['assistant/message', {
    turn: 1,
    step: 1,
    message: { content: [{ type: 'tool-call', id: 'c1', name: 'session_peek', arguments: '{}' }] },
    usage: { inputTokens: 1200, outputTokens: 40 },
  }],
  ['tool/call', { turn: 1, step: 1, callId: 'c1', name: 'session_peek', arguments: '{"action":"list"}' }],
].map(([type, data], index) => ({ type, seq: index, time: now - 5000 + index * 100, data }))

const failing = [
  ['turn/start', { turn: 2 }],
  ['step/start', { turn: 2, step: 1 }],
  ['tool/call', { turn: 2, step: 1, callId: 'c9', name: 'ops_bash', arguments: '{"command":"ls"}' }],
  ['tool/result', {
    turn: 2,
    step: 1,
    message: { content: [{ type: 'text', text: 'boom' }], toolCallId: 'c9', isError: true },
    error: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL', reason: 'no such tool' },
  }],
  ['assistant/message', {
    turn: 2,
    step: 1,
    message: { content: [{ type: 'text', text: '工具没找到，我换个办法。' }] },
    usage: { inputTokens: 900, outputTokens: 120 },
  }],
].map(([type, data], index) => ({ type, seq: index + 20, time: now - 2000 + index * 100, data }))

const sessions = [
  {
    id: 'session-aaaa1111-0000-0000-0000-000000000000',
    status: 'running',
    events,
    header: { cwd: 'C:/work', createdAt: now - 600000, agentPreset: 'cordis', delegationDepth: 0 },
    requestContext: () => ({ provider: 'trae', model: 'deepseek-v4.1-flash', contextWindow: 1048576 }),
  },
  {
    id: 'session-bbbb2222-0000-0000-0000-000000000000',
    status: 'idle',
    events: failing,
    header: { cwd: 'C:/work', createdAt: now - 1200000, delegationDepth: 1, parentSession: 'session-aaaa1111-0000-0000-0000-000000000000' },
    requestContext: () => ({ provider: 'trae', model: 'deepseek-v4.1-flash' }),
  },
]
ctx.agents = makeAgents(sessions)

await mod.apply(ctx, {})
const tool = registrations[0]
if (tool === undefined) throw new Error('tool was not registered')

const selfId = sessions[0].id
const run = (args, agent = { id: selfId }) => tool.execute(args, { agent, signal: new AbortController().signal })

const failures = []
const expect = (label, text, needle) => {
  if (!text.includes(needle)) failures.push(`${label}: expected ${JSON.stringify(needle)}\n--- got ---\n${text}`)
}
const forbid = (label, text, needle) => {
  if (text.includes(needle)) failures.push(`${label}: must not contain ${JSON.stringify(needle)}\n--- got ---\n${text}`)
}

// list
const list = (await run({ action: 'list' })).report
console.log('===== LIST =====\n' + list + '\n')
expect('list', list, 'aaaa1111')
expect('list', list, 'trae/deepseek-v4.1-flash')
expect('list', list, '1 tool error')
expect('list', list, '(no text, called session_peek)')
forbid('list', list, 'undefined')
forbid('list', list, 'NaN')
forbid('list', list, 'null')

// detail
const detail = (await run({ action: 'detail', session: 'bbbb2222' })).report
console.log('===== DETAIL =====\n' + detail + '\n')
expect('detail', detail, 'parent: `aaaa1111`')
expect('detail', detail, 'ops_bash')
expect('detail', detail, 'ToolNotFoundError UNKNOWN_TOOL')
expect('detail', detail, 'step 2.1')
expect('detail', detail, 'started:')
expect('detail', detail, 'last 5 of 5 retained events')
forbid('detail', detail, 'undefined')
forbid('detail', detail, 'NaN')
forbid('detail', detail, '""')
// No contextWindow in this session's request context, so no percentage is claimed.
forbid('detail', detail, '% of a')

// An error with no classification must still name a cause, never a blank field.
const bare = [
  ['tool/call', { turn: 3, step: 1, callId: 'c10', name: 'mcp__x__y', arguments: '{}' }],
  ['tool/result', {
    turn: 3,
    step: 1,
    message: { content: [{ type: 'text', text: 'upstream refused' }], toolCallId: 'c10', isError: true },
  }],
].map(([type, data], index) => ({ type, seq: index + 40, time: now - 1000 + index * 100, data }))
sessions.push({
  id: 'session-cccc3333-0000-0000-0000-000000000000',
  status: 'idle',
  events: bare,
  header: { cwd: 'C:/work', createdAt: now - 90000000, delegationDepth: 0 },
  requestContext: () => ({}),
})
const bareDetail = (await run({ action: 'detail', session: 'cccc3333' })).report
console.log('===== DETAIL (unclassified error, day-scale age) =====\n' + bareDetail + '\n')
expect('detail-bare', bareDetail, 'mcp__x__y')
expect('detail-bare', bareDetail, 'upstream refused')
expect('detail-bare', bareDetail, 'model unknown')
expect('detail-bare', bareDetail, 'd ago')

// A clean session claims no tool errors at all.
forbid('detail-bare', bareDetail, 'tool errors: 0')

// A long reason must be trimmed inside the parenthesis so the clause stays closed.
const longReason = 'Error: ' + 'x'.repeat(600)
const noisy = [
  ['tool/call', { turn: 4, step: 1, callId: 'c11', name: 'mcp__drawio__create_new_diagram', arguments: '{}' }],
  ['tool/result', {
    turn: 4,
    step: 1,
    message: { content: [{ type: 'text', text: 'failed' }], toolCallId: 'c11', isError: true },
    error: { name: 'Error', code: 'E_LONG', reason: longReason },
  }],
].map(([type, data], index) => ({ type, seq: index + 50, time: now + index * 10, data }))
sessions.push({
  id: 'session-dddd4444-0000-0000-0000-000000000000',
  status: 'idle',
  events: noisy,
  header: { cwd: 'C:/work', createdAt: now - 60000, delegationDepth: 0 },
  requestContext: () => ({ provider: 'trae', model: 'm' }),
})
const noisyDetail = (await run({ action: 'detail', session: 'dddd4444' })).report
const errorLine = noisyDetail.split('\n').find(line => line.startsWith('tool errors:')) ?? ''
console.log('===== ERROR LINE (long reason) =====\n' + errorLine + '\n')
// The cause is separated by an em dash, so a reason full of brackets cannot leave
// an unbalanced clause behind.
const cause = errorLine.slice(errorLine.indexOf(' — ') + 3)
const opens = (cause.match(/\(/gu) ?? []).length
const closes = (cause.match(/\)/gu) ?? []).length
if (!errorLine.includes(' — ')) failures.push(`detail-long: cause must follow an em dash — got: ${errorLine}`)
if (cause.endsWith('…') === false) failures.push(`detail-long: long cause was not trimmed — got: ${cause}`)
if (opens !== closes) failures.push(`detail-long: unbalanced brackets in cause (${opens} open, ${closes} close) — got: ${cause}`)
if (errorLine.length > 340) failures.push(`detail-long: line too long (${errorLine.length})`)

// A reason with its own brackets, short enough to stay whole, must survive intact.
const bracketed = [
  ['tool/call', { turn: 5, step: 1, callId: 'c12', name: 'ops_bash', arguments: '{}' }],
  ['tool/result', {
    turn: 5,
    step: 1,
    message: { content: [{ type: 'text', text: 'no' }], toolCallId: 'c12', isError: true },
    error: { name: 'ToolError', code: 'E_DENIED', reason: 'denied by policy (workspace-write)' },
  }],
].map(([type, data], index) => ({ type, seq: index + 60, time: now + index * 10, data }))
sessions.push({
  id: 'session-eeee5555-0000-0000-0000-000000000000',
  status: 'idle',
  events: bracketed,
  header: { cwd: 'C:/work', createdAt: now - 60000, delegationDepth: 0 },
  requestContext: () => ({ provider: 'trae', model: 'm' }),
})
const bracketedLine = (await run({ action: 'detail', session: 'eeee5555' })).report
  .split('\n').find(line => line.startsWith('tool errors:')) ?? ''
console.log('===== ERROR LINE (bracketed reason) =====\n' + bracketedLine + '\n')
expect('detail-bracketed', bracketedLine, 'denied by policy (workspace-write)')

// A reason whose own parentheses straddle the cut must be trimmed back to a
// balanced prefix — the exact shape that produced `(the Sess…` before the fix.
const straddling = 'No active session. Call start_session first. To continue an earlier diagram, pass its session_id (the Session ID of an earlier session)'
const straddleLine = (() => {
  const events = [
    ['tool/call', { turn: 6, step: 1, callId: 'c13', name: 'mcp__drawio__create_new_diagram', arguments: '{}' }],
    ['tool/result', {
      turn: 6,
      step: 1,
      message: { content: [{ type: 'text', text: 'no' }], toolCallId: 'c13', isError: true },
      error: { name: 'Error', code: 'E_NO_SESSION', reason: straddling },
    }],
  ].map(([type, data], index) => ({ type, seq: index + 70, time: now + index * 10, data }))
  sessions.push({
    id: 'session-ffff6666-0000-0000-0000-000000000000',
    status: 'idle',
    events,
    header: { cwd: 'C:/work', createdAt: now - 60000, delegationDepth: 0 },
    requestContext: () => ({ provider: 'trae', model: 'm' }),
  })
  return sessions
})()
const straddleDetail = (await run({ action: 'detail', session: 'ffff6666' })).report
const straddleErrLine = straddleDetail.split('\n').find(line => line.startsWith('tool errors:')) ?? ''
console.log('===== ERROR LINE (brackets straddling the cut) =====\n' + straddleErrLine + '\n')
const straddleCause = straddleErrLine.slice(straddleErrLine.indexOf('step 6.1 — ') + 11)
const openCount = (straddleCause.match(/\(/gu) ?? []).length
const closeCount = (straddleCause.match(/\)/gu) ?? []).length
if (openCount !== closeCount) {
  failures.push(`detail-straddle: unbalanced brackets (${openCount} open, ${closeCount} close) — got: ${straddleCause}`)
}
if (straddleCause.endsWith('…') === false) failures.push(`detail-straddle: expected an ellipsis — got: ${straddleCause}`)
void straddleLine

// The fold's own budget must be bracket-balanced too: a reason long enough to be
// trimmed at fold time must not hand a half-open parenthesis to the renderer.
const foldCut = `${'y'.repeat(280)}(the Session ID of an earlier session) and then more text`
const foldEvents = [
  ['tool/call', { turn: 7, step: 1, callId: 'c14', name: 'drawio_tool', arguments: '{}' }],
  ['tool/result', {
    turn: 7,
    step: 1,
    message: { content: [{ type: 'text', text: 'no' }], toolCallId: 'c14', isError: true },
    error: { name: 'Error', code: 'E_FOLD', reason: foldCut },
  }],
].map(([type, data], index) => ({ type, seq: index + 80, time: now + index * 10, data }))
sessions.push({
  id: 'session-aaaa7777-0000-0000-0000-000000000000',
  status: 'idle',
  events: foldEvents,
  header: { cwd: 'C:/work', createdAt: now - 60000, delegationDepth: 0 },
  requestContext: () => ({ provider: 'trae', model: 'm' }),
})
const foldErrLine = (await run({ action: 'detail', session: 'aaaa7777' })).report
  .split('\n').find(line => line.startsWith('tool errors:')) ?? ''
console.log('===== ERROR LINE (fold budget straddles a bracket) =====\n' + foldErrLine + '\n')
const foldCause = foldErrLine.slice(foldErrLine.indexOf('step 7.1 — ') + 11)
const foldOpen = (foldCause.match(/\(/gu) ?? []).length
const foldClose = (foldCause.match(/\)/gu) ?? []).length
if (foldOpen !== foldClose) {
  failures.push(`detail-fold: unbalanced brackets after the fold budget (${foldOpen} open, ${foldClose} close) — got: ${foldCause}`)
}

// The real-world case: an MCP tool whose failure carries NO `error` object, only
// message text with parentheses in it. This is what produced `(the Sess…` live.
const mcpText = 'Error: No active session. Call start_session first. To continue an earlier diagram, pass its session_id (the Session ID of an earlier session) to resume that diagram.'
const mcpEvents = [
  ['tool/call', { turn: 8, step: 1, callId: 'c15', name: 'mcp__drawio__create_new_diagram', arguments: '{}' }],
  ['tool/result', {
    turn: 8,
    step: 1,
    message: { content: [{ type: 'text', text: mcpText }], toolCallId: 'c15', isError: true },
  }],
].map(([type, data], index) => ({ type, seq: index + 90, time: now + index * 10, data }))
sessions.push({
  id: 'session-bbbb8888-0000-0000-0000-000000000000',
  status: 'idle',
  events: mcpEvents,
  header: { cwd: 'C:/work', createdAt: now - 60000, delegationDepth: 0 },
  requestContext: () => ({ provider: 'trae', model: 'm' }),
})
const mcpErrLine = (await run({ action: 'detail', session: 'bbbb8888' })).report
  .split('\n').find(line => line.startsWith('tool errors:')) ?? ''
console.log('===== ERROR LINE (MCP text, no error object) =====\n' + mcpErrLine + '\n')
const mcpCause = mcpErrLine.slice(mcpErrLine.indexOf('step 8.1 — ') + 11)
const mcpOpen = (mcpCause.match(/\(/gu) ?? []).length
const mcpClose = (mcpCause.match(/\)/gu) ?? []).length
if (mcpOpen !== mcpClose) {
  failures.push(`detail-mcp: unbalanced brackets (${mcpOpen} open, ${mcpClose} close) — got: ${mcpCause}`)
}
if (mcpCause.includes('(the Sess…')) {
  failures.push(`detail-mcp: reproduced the original bug — got: ${mcpCause}`)
}

// A session that does report a context window gets the share of it.
const withWindow = (await run({ action: 'detail', session: 'this' })).report
expect('detail-window', withWindow, '% of a 1049k window')

// detail by full id and by `this`
expect('detail-this', (await run({ action: 'detail', session: 'this' })).report, '`aaaa1111`')
expect('detail-full', (await run({ action: 'detail', session: sessions[1].id })).report, '`bbbb2222`')
expect('detail-miss', (await run({ action: 'detail', session: 'zzzz' })).report, 'No live session matches')

// wait: no activity, short timeout
const startedQuiet = Date.now()
const quiet = (await run({ action: 'wait', wait_ms: 400 })).report
const quietMs = Date.now() - startedQuiet
console.log('===== WAIT (quiet) =====\n' + quiet + `\n(took ${quietMs}ms)\n`)
expect('wait-quiet', quiet, 'No activity in')
if (quietMs < 350) failures.push(`wait-quiet returned too early: ${quietMs}ms`)

// wait: woken by a committed event on another session
const startedWake = Date.now()
const wakePromise = run({ action: 'wait', wait_ms: 5000 })
setTimeout(() => {
  const next = { type: 'step/start', seq: 99, time: Date.now(), data: { turn: 2, step: 2 } }
  sessions[1].events = [...sessions[1].events, next]
  for (const listener of handlers.get('session/event') ?? []) listener(sessions[1], next)
}, 300)
const wake = (await wakePromise).report
const wakeMs = Date.now() - startedWake
console.log('===== WAIT (woken) =====\n' + wake + `\n(took ${wakeMs}ms)\n`)
expect('wait-wake', wake, 'Activity after')
expect('wait-wake', wake, 'bbbb2222')
expect('wait-wake', wake, 'new event')
forbid('wait-wake', wake, '0 new events')
if (wakeMs > 4000) failures.push(`wait-wake did not wake promptly: ${wakeMs}ms`)

// wait: woken by a live-only stream frame (no committed event)
const streamPromise = run({ action: 'wait', wait_ms: 5000 })
setTimeout(() => {
  for (const listener of handlers.get('agent/assistant-stream') ?? []) {
    listener({ agent: { id: sessions[1].id }, frame: { type: 'start', attemptId: 'a:1', turn: 2, step: 3 } })
    listener({
      agent: { id: sessions[1].id },
      frame: { type: 'chunk', attemptId: 'a:1', index: 0, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: '正在想办法' } },
    })
  }
}, 300)
const streamWake = (await streamPromise).report
console.log('===== WAIT (stream-only) =====\n' + streamWake + '\n')
expect('wait-stream', streamWake, '+5 streamed chars')
expect('wait-stream', streamWake, 'streaming: "正在想办法"')
forbid('wait-stream', streamWake, '0 new event')

// wait: woken by a pure status flip (no event, no stream) — the note must say so
const statusPromise = run({ action: 'wait', wait_ms: 5000 })
setTimeout(() => {
  for (const listener of handlers.get('agent/status') ?? []) listener({ agent: { id: sessions[1].id }, status: 'running' })
}, 300)
const statusWake = (await statusPromise).report
console.log('===== WAIT (status-only) =====\n' + statusWake + '\n')
expect('wait-status', statusWake, 'live-only')

// streaming must never appear as committed text, and must clear on `end`
for (const listener of handlers.get('agent/assistant-stream') ?? []) {
  listener({ agent: { id: sessions[1].id }, frame: { type: 'end', attemptId: 'a:1', index: 1, outcome: { kind: 'abandoned' } } })
}
const afterEnd = (await run({ action: 'detail', session: 'bbbb2222' })).report
forbid('stream-end', afterEnd, '正在想办法')

// wait on itself is refused
expect('wait-self', (await run({ action: 'wait', sessions: ['this'], wait_ms: 200 })).report, 'cannot observe its own activity')

console.log(failures.length === 0 ? '\nALL CHECKS PASSED' : `\n${failures.length} CHECK(S) FAILED\n\n${failures.join('\n\n')}`)
process.exitCode = failures.length === 0 ? 0 : 1
