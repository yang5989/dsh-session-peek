/**
 * dsh-session-peek — live cross-session view.
 *
 * Gives the agent one tool (`session_peek`) that reports what every live DSH
 * session is doing right now: status, turn/step, in-flight tool calls, the
 * latest user/assistant text, and the token stream currently arriving from the
 * model. `action: "wait"` blocks until a watched session produces activity,
 * which turns repeated peeks into an actual live feed instead of polling.
 *
 * Design notes:
 * - Per-session state is a `sessionProjections` unit: a pure fold over committed
 *   events, so reads are incremental and never rescan a session log.
 * - Streamed text cannot come from the log (it is committed only at
 *   `assistant/message`), so `agent/assistant-stream` frames are folded into a
 *   small bounded buffer per session.
 * - No imports: the tool is a raw `ToolDefinition`, so this bundle needs no
 *   dependency, no peer install, and no build step.
 */

/** Model-facing tool name. */
const TOOL_NAME = 'session_peek'
/** Projection key owned by this plugin (host-only; no client view). */
const PROJECTION_KEY = 'session-peek/live'
/** Committed events kept per session for the detail view. */
const RECENT_CAP = 40
/** Characters of streamed assistant text kept per session. */
const STREAM_CAP = 4000
/** In-flight tool calls tracked per session. */
const OPEN_CAP = 24

/** Deployment defaults; every value can be overridden by the row's config. */
const DEFAULTS = {
  waitMs: 5000,
  maxWaitMs: 30000,
  excerptChars: 240,
  listLimit: 12,
}

/** Build identity shown in reports, so a running plugin can be matched to its code. */
const BUILD = '0.2.6'

/** Cordis plugin name. */
export const name = 'session-peek'
/** Services this plugin needs to activate. */
export const inject = ['tools', 'agents', 'sessionProjections']

/* ------------------------------------------------------------------ *
 * text helpers
 * ------------------------------------------------------------------ */

/**
 * Flatten and bound one text excerpt.
 * @param {unknown} value - candidate text.
 * @param {number} max - maximum characters.
 * @returns {string} single-line excerpt.
 */
function clip(value, max) {
  const flat = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/**
 * Join the text blocks of a message content array.
 * @param {unknown} content - message content.
 * @returns {string} concatenated visible text.
 */
function textOf(content) {
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out += block.text
  }
  return out
}

/**
 * List the tool names a message requests.
 * @param {unknown} content - message content.
 * @returns {string[]} tool-call names in order.
 */
function callsOf(content) {
  if (!Array.isArray(content)) return []
  const names = []
  for (const block of content) {
    if (block && block.type === 'tool-call' && typeof block.name === 'string') names.push(block.name)
  }
  return names
}

/**
 * Compact a session id to its stable short form.
 * @param {string} id - full session id such as `session-ced3338e-…`.
 * @returns {string} first 8 characters of the uuid part.
 */
function shortId(id) {
  return String(id).replace(/^session-/u, '').slice(0, 8)
}

/**
 * Trim text to a budget without leaving brackets unbalanced.
 *
 * A failure message often carries its own parentheses (`… pass its session_id
 * (the Session ID…)`). Cutting such text mid-group leaves an open bracket that
 * reads as a rendering bug, so the cut point is moved back to the last position
 * where every opened group is also closed; the ellipsis then marks the omission.
 *
 * @param {string} text - candidate text.
 * @param {number} max - maximum characters.
 * @returns {string} text of at most `max` characters with balanced brackets.
 */
function trimBalanced(text, max) {
  const source = String(text ?? '')
  if (source.length <= max) return source
  // Walk up to the budget, tracking the last index at which every opened group
  // is closed again.
  let depth = 0
  let safe = 0
  for (let index = 0; index < max - 1; index++) {
    const char = source[index]
    if (char === '(') depth++
    else if (char === ')') depth = Math.max(0, depth - 1)
    if (depth === 0) safe = index + 1
  }
  // A group opened before the cut and never closed inside the budget is dropped
  // whole; when that is the only group, fall back to the text before its `(`.
  let body = source.slice(0, safe === 0 ? max - 1 : safe).trimEnd()
  if (safe === 0) {
    const open = body.lastIndexOf('(')
    if (open > 0) body = body.slice(0, open).trimEnd()
    else if (open === 0) body = ''
  }
  // Trailing punctuation reads badly before an ellipsis.
  body = body.replace(/[\s,;:—–-]+$/u, '')
  return body === '' ? '…' : `${body}…`
}

/**
 * Humanize an elapsed duration.
 * @param {number} ms - elapsed milliseconds.
 * @returns {string} such as `4s`, `3m`, `2h`.
 */
function age(ms) {
  const s = Math.max(0, Math.round(Number(ms) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h`
  return `${Math.round(h / 24)}d`
}

/**
 * Local wall-clock label for one timestamp.
 * @param {number} time - epoch milliseconds.
 * @returns {string} `HH:MM:SS`.
 */
function clock(time) {
  const d = new Date(Number.isFinite(time) ? time : Date.now())
  const pad = n => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/* ------------------------------------------------------------------ *
 * projection state
 * ------------------------------------------------------------------ */

/**
 * Empty per-session state.
 * @returns {object} fresh fold state.
 */
function emptyState() {
  return {
    turn: 0,
    step: 0,
    title: null,
    lastSeq: -1,
    lastTime: 0,
    stepStart: null,
    userCount: 0,
    lastUser: null,
    lastAssistant: null,
    open: [],
    callNames: {},
    handled: 0,
    recent: [],
    waiting: null,
    tokens: null,
    errors: 0,
    lastError: null,
  }
}

/**
 * Append one entry to a bounded ring.
 * @param {object[]} ring - current entries.
 * @param {object} entry - new entry.
 * @param {number} cap - maximum entries kept.
 * @returns {object[]} next ring.
 */
function pushBounded(ring, entry, cap) {
  const next = ring.length >= cap ? ring.slice(ring.length - cap + 1) : [...ring]
  next.push(entry)
  return next
}

/**
 * Fold state validator. The unit owns this shape and versions it with
 * `stateVersion`, so a persisted row from a different version is rejected by
 * the reader rather than silently misread; anything unexpected becomes a clean
 * initial state.
 */
const stateSchema = {
  parse(value) {
    return value && typeof value === 'object' && Array.isArray(value.open) && Array.isArray(value.recent)
      ? value
      : emptyState()
  },
}

/**
 * Build the projection definition.
 * @returns {object} definition registered on `ctx.sessionProjections`.
 */
function projectionDefinition() {
  return {
    key: PROJECTION_KEY,
    stateSchema,
    init: () => emptyState(),
    apply(state, event) {
      const time = typeof event.time === 'number' ? event.time : Date.now()
      /**
       * Sequence the state to this event. `handled` is a monotonic count of the
       * events this unit folded, so callers can report a real "N events since
       * last peek" instead of diffing a capped ring.
       */
      const touch = () => ({
        ...state,
        lastSeq: event.seq,
        lastTime: time,
        handled: (Number(state.handled) || 0) + 1,
      })
      switch (event.type) {
        case 'turn/start': {
          const next = touch()
          next.turn = event.data.turn
          next.step = 0
          next.stepStart = null
          next.recent = pushBounded(state.recent, { seq: event.seq, time, type: event.type, label: `turn ${event.data.turn}` }, RECENT_CAP)
          return next
        }
        case 'turn/end': {
          const next = touch()
          next.stepStart = null
          next.waiting = null
          next.open = []
          const reason = event.data?.reason?.kind ?? 'end'
          next.recent = pushBounded(state.recent, { seq: event.seq, time, type: event.type, label: `turn ${event.data.turn} ${reason}` }, RECENT_CAP)
          return next
        }
        case 'step/start': {
          const next = touch()
          next.step = event.data.step
          next.stepStart = time
          next.recent = pushBounded(state.recent, { seq: event.seq, time, type: event.type, label: `step ${event.data.turn}.${event.data.step}` }, RECENT_CAP)
          return next
        }
        case 'step/end': {
          const next = touch()
          next.stepStart = null
          next.recent = pushBounded(state.recent, { seq: event.seq, time, type: event.type, label: `step ${event.data.turn}.${event.data.step} end` }, RECENT_CAP)
          return next
        }
        case 'user/message': {
          const next = touch()
          next.userCount = state.userCount + 1
          next.lastUser = { seq: event.seq, time, text: textOf(event.data?.content) }
          next.waiting = null
          next.recent = pushBounded(state.recent, { seq: event.seq, time, type: event.type, label: 'user' }, RECENT_CAP)
          return next
        }
        case 'assistant/message': {
          const next = touch()
          const calls = callsOf(event.data?.message?.content)
          next.lastAssistant = { seq: event.seq, time, text: textOf(event.data?.message?.content), calls }
          const usage = event.data?.usage
          if (usage !== undefined && usage !== null) {
            next.tokens = { input: Number(usage.inputTokens) || 0, output: Number(usage.outputTokens) || 0 }
          }
          next.recent = pushBounded(state.recent, {
            seq: event.seq,
            time,
            type: event.type,
            label: calls.length > 0 ? `assistant → ${calls.join(', ')}` : 'assistant',
          }, RECENT_CAP)
          return next
        }
        case 'tool/call': {
          const next = touch()
          const call = event.data ?? {}
          const id = String(call.callId ?? '')
          next.open = pushBounded(state.open, {
            id,
            name: String(call.name ?? 'tool'),
            args: clip(call.arguments, 160),
            at: time,
            turn: Number(call.turn) || state.turn,
            step: Number(call.step) || state.step,
          }, OPEN_CAP)
          // Remember the call id → name mapping so a bare `tool/result` can name its tool.
          next.callNames = id === '' ? state.callNames : { ...state.callNames, [id]: String(call.name ?? 'tool') }
          next.recent = pushBounded(state.recent, { seq: event.seq, time, type: event.type, label: String(call.name ?? 'tool') }, RECENT_CAP)
          return next
        }
        case 'tool/result': {
          const next = touch()
          const message = event.data?.message ?? {}
          const callId = String(message.toolCallId ?? '')
          const name = state.callNames[callId] ?? null
          if (callId !== '') next.open = state.open.filter(entry => entry.id !== callId)
          const failed = message.isError === true || event.data?.error !== undefined
          if (failed) {
            next.errors = state.errors + 1
            // Not every failure is classified: an MCP tool or a thrown error may
            // carry only message text, so fall back to it rather than a blank field.
            const classified = [event.data?.error?.name, event.data?.error?.code]
              .filter(part => typeof part === 'string' && part !== '')
              .join(' ')
            // Many tools (MCP ones especially) carry no `error` object at all and
            // only leave their message text in the result content, so that text is
            // the fallback cause. It gets the same bracket-safe trim as `reason`:
            // clamping it with a plain slice is what truncated `(the Session ID…)`
            // into `(the Sess…` before.
            next.lastError = {
              seq: event.seq,
              time,
              name: name ?? 'unknown tool',
              failure: trimBalanced(classified !== '' ? classified : textOf(message.content), 200),
              reason: trimBalanced(event.data?.error?.reason ?? '', 240),
              turn: Number(event.data?.turn) || state.turn,
              step: Number(event.data?.step) || state.step,
            }
          }
          next.recent = pushBounded(state.recent, {
            seq: event.seq,
            time,
            type: event.type,
            label: `${name ?? 'tool'} ${failed ? 'error' : 'result'}`,
          }, RECENT_CAP)
          return next
        }
        case 'approval/asked': {
          // `waiting` is the durable marker for "blocked on the human".
          const next = touch()
          next.waiting = 'approval'
          next.recent = pushBounded(state.recent, { seq: event.seq, time, type: event.type, label: 'approval asked' }, RECENT_CAP)
          return next
        }
        case 'approval/decided': {
          const next = touch()
          next.waiting = null
          next.recent = pushBounded(state.recent, { seq: event.seq, time, type: event.type, label: 'approval decided' }, RECENT_CAP)
          return next
        }
        case 'session/title': {
          const title = typeof event.data?.title === 'string' ? event.data.title : state.title
          return { ...touch(), title }
        }
        default:
          return state
      }
    },
    stateVersion: 7,
  }
}

/* ------------------------------------------------------------------ *
 * plugin
 * ------------------------------------------------------------------ */

/**
 * Register the projection, the live-stream buffers, and the tool.
 * @param {object} ctx - plugin context.
 * @param {object} [config] - row config overrides.
 * @returns {Promise<void>} resolves once the projection is registered.
 */
export async function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  const excerpt = Math.max(40, Number(cfg.excerptChars) || DEFAULTS.excerptChars)
  /** sessionId → { attemptId, turn, step, text, calls, updatedAt }. */
  const streams = new Map()

  const handle = await ctx.sessionProjections.register(projectionDefinition())
  // Fail loudly here if a Harness upgrade changes the registration contract. Left
  // unchecked, a handle without `stateOf` makes every later read throw inside the
  // per-session try/catch, so `list` would report "no live sessions" instead of
  // showing that the plugin is broken — a silent wrong answer, which is worse than
  // an inactive plugin row.
  if (typeof handle?.stateOf !== 'function') {
    throw new Error('dsh-session-peek: this Harness version returned a projection handle without stateOf(); the plugin needs updating for it')
  }

  // Live model output: process-local frames that never enter a session log.
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const id = agent?.id
    if (id === undefined || frame === undefined || frame === null) return
    const current = streams.get(id)
    if (frame.type === 'start') {
      streams.set(id, {
        attemptId: frame.attemptId,
        turn: frame.turn,
        step: frame.step,
        text: '',
        calls: [],
        updatedAt: Date.now(),
      })
      return
    }
    if (frame.type === 'end') {
      if (current !== undefined && current.attemptId === frame.attemptId) streams.delete(id)
      return
    }
    if (frame.type !== 'chunk') return
    const seed = current?.attemptId === frame.attemptId
      ? current
      : { attemptId: frame.attemptId, turn: frame.turn, step: frame.step, text: '', calls: [], updatedAt: 0 }
    const chunk = frame.chunk ?? {}
    let text = seed.text
    let calls = seed.calls
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text = `${seed.text}${chunk.text}`
      if (text.length > STREAM_CAP) text = text.slice(text.length - STREAM_CAP)
    } else if (chunk.type === 'tool-call-delta') {
      const index = calls.findIndex(call => call.id === chunk.id)
      if (index >= 0) {
        calls = calls.map((call, i) => (i === index
          ? { ...call, name: chunk.name ?? call.name, args: call.args + (chunk.argumentsDelta ?? '') }
          : call))
      } else {
        calls = [...calls, { id: chunk.id, name: chunk.name ?? 'tool', args: chunk.argumentsDelta ?? '' }]
      }
    }
    streams.set(id, { ...seed, text, calls, updatedAt: Date.now() })
  })
  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.id !== undefined) streams.delete(agent.id)
  })

  /**
   * Describe one live agent.
   * @param {object} agent - live agent.
   * @param {object} handle - projection handle.
   * @returns {object} report entry.
   */
  function describe(agent, handle) {
    const session = agent.session
    const state = handle.stateOf(session) ?? emptyState()
    const header = session.header ?? {}
    let context
    try {
      context = session.requestContext()
    } catch {
      context = undefined
    }
    const stream = streams.get(session.id)
    const now = Date.now()
    const asking = state.open.some(entry => entry.name === 'ask_user_question')
    const status = agent.status ?? 'unknown'
    const model = context?.model ?? null
    const provider = context?.provider ?? null
    return {
      id: String(session.id),
      short: shortId(session.id),
      title: state.title ?? null,
      status,
      waiting: asking ? 'question' : state.waiting,
      turn: state.turn,
      step: state.step,
      // A step that never closed keeps its start time; only claim it is running
      // while the agent is actually running.
      stepAge: state.stepStart === null || status !== 'running' ? null : now - state.stepStart,
      lastTime: state.lastTime,
      idleFor: state.lastTime > 0 ? now - state.lastTime : null,
      open: state.open,
      recent: state.recent,
      handled: Number(state.handled) || 0,
      lastSeq: state.lastSeq,
      lastUser: state.lastUser,
      lastAssistant: state.lastAssistant,
      tokens: state.tokens,
      errors: state.errors,
      lastError: state.lastError,
      stream: stream && stream.text !== '' ? stream.text : null,
      streamCalls: stream?.calls ?? [],
      model,
      provider,
      route: model === null ? 'model unknown' : provider === null ? model : `${provider}/${model}`,
      contextWindow: Number(context?.contextWindow) > 0 ? Number(context.contextWindow) : null,
      cwd: header.cwd ?? null,
      parent: header.parentSession ?? null,
      depth: header.delegationDepth ?? 0,
      preset: header.agentPreset ?? null,
      createdAt: Number(header.createdAt) > 0 ? Number(header.createdAt) : null,
    }
  }

  /**
   * Every live session, newest activity first.
   * @param {object} handle - projection handle.
   * @returns {object[]} entries.
   */
  function entries(handle) {
    const list = []
    for (const agent of ctx.agents.list()) {
      try {
        list.push(describe(agent, handle))
      } catch {
        // A session mid-disposal can lose its fold; skip it instead of failing the call.
      }
    }
    list.sort((a, b) => (b.lastTime ?? 0) - (a.lastTime ?? 0))
    return list
  }

  /**
   * Resolve a session selector.
   * @param {string} spec - full id, unique prefix, short id, `this`, or `me`.
   * @param {object[]} list - current entries.
   * @param {string} selfId - calling session id.
   * @returns {object|undefined} the matched entry.
   */
  function resolve(spec, list, selfId) {
    const wanted = String(spec ?? '').trim()
    if (wanted === '') return undefined
    if (wanted === 'this' || wanted === 'me') return list.find(entry => entry.id === selfId)
    const exact = list.find(entry => entry.id === wanted)
    if (exact !== undefined) return exact
    const byShort = list.find(entry => entry.short === wanted)
    if (byShort !== undefined) return byShort
    const matches = list.filter(entry => entry.id.startsWith(wanted))
    return matches.length === 1 ? matches[0] : undefined
  }

  /**
   * One status phrase.
   * @param {object} entry - report entry.
   * @returns {string} status label.
   */
  function statusOf(entry) {
    if (entry.waiting === 'approval') return 'waiting for an approval'
    if (entry.waiting === 'question') return 'waiting for an answer'
    if (entry.status === 'running') return 'running'
    if (entry.status === 'idle') return 'idle'
    return String(entry.status)
  }

  /**
   * The one-line "what is it doing" clause.
   * @param {object} entry - report entry.
   * @returns {string} activity clause.
   */
  function activityOf(entry) {
    const now = Date.now()
    if (entry.open.length > 0) {
      return entry.open
        .map(call => `tool \`${call.name}\` for ${age(now - call.at)}${call.args ? ` — ${clip(call.args, 100)}` : ''}`)
        .join(' · ')
    }
    if (entry.stream !== null) return 'writing a reply'
    if (entry.status === 'running') return 'thinking'
    return 'between turns'
  }

  /**
   * Render a reply for display, naming the tools it requested when it carries
   * no text of its own (a pure tool-call turn otherwise renders as `""`).
   * @param {object} assistant - `{ text, calls }` snapshot.
   * @param {number} textMax - character budget for the quoted text.
   * @param {number} callsMax - character budget applied to the call list.
   * @returns {string} display text, never empty.
   */
  function replyText(assistant, textMax, callsMax) {
    const text = clip(assistant.text, textMax)
    const calls = assistant.calls.length === 0 ? '' : `called ${clip(assistant.calls.join(', '), callsMax)}`
    if (text !== '' && calls !== '') return `${text}" [${calls}]`
    if (text !== '') return text
    return calls === '' ? '(empty reply)' : `(no text, ${calls})`
  }

  /**
   * Render the `list` report.
   * @param {object[]} list - current entries.
   * @param {string} selfId - calling session id.
   * @returns {string} markdown report.
   */
  function renderList(list, selfId) {
    const now = Date.now()
    const active = list.filter(entry => entry.status === 'running' || entry.waiting !== null).length
    const lines = [`Live sessions: ${list.length} total, ${active} active — ${clock(now)} · v${BUILD}`, '']
    if (list.length === 0) {
      lines.push('No live sessions. A session appears here while its agent is loaded in this Harness process.')
      return lines.join('\n')
    }
    const limit = Math.max(1, Number(cfg.listLimit) || DEFAULTS.listLimit)
    const shown = list.slice(0, limit)
    shown.forEach((entry, index) => {
      const self = entry.id === selfId ? ' ← this session' : ''
      const title = entry.title === null ? '' : ` · ${clip(entry.title, 48)}`
      const problems = entry.errors > 0 ? ` · ${entry.errors} tool error${entry.errors === 1 ? '' : 's'}` : ''
      lines.push(`${index + 1}. \`${entry.short}\` — **${statusOf(entry)}**${self}${title}`)
      lines.push(`   turn ${entry.turn} step ${entry.step} · ${entry.route}` +
        (entry.idleFor === null ? '' : ` · last activity ${age(entry.idleFor)} ago`) + problems)
      lines.push(`   now: ${activityOf(entry)}`)
      if (entry.stream !== null) {
        lines.push(`   streaming: "${clip(entry.stream, Math.max(80, Math.floor(excerpt / 2)))}"`)
      } else if (entry.lastAssistant !== null) {
        lines.push(`   last reply: "${replyText(entry.lastAssistant, Math.floor(excerpt / 2), excerpt)}"`)
      } else if (entry.lastUser !== null && entry.lastUser.text !== '') {
        lines.push(`   last input: "${clip(entry.lastUser.text, excerpt)}"`)
      }
    })
    if (list.length > shown.length) {
      lines.push('', `…and ${list.length - shown.length} more; use action=detail with a short id.`)
    }
    lines.push('', 'Use action=detail with a short id to inspect one session, or action=wait to block until something moves.')
    return lines.join('\n')
  }

  /**
   * Render the `detail` report for one session.
   * @param {object} entry - report entry.
   * @param {object[]} list - all entries, for parent lookup.
   * @param {number} recentCount - recent events to show.
   * @returns {string} markdown report.
   */
  function renderDetail(entry, list, recentCount) {
    const now = Date.now()
    const lines = [`\`${entry.short}\` — ${entry.title ?? '(untitled)'}`, `id: ${entry.id}`]
    lines.push(`status: ${statusOf(entry)} · turn ${entry.turn} step ${entry.step}` +
      (entry.stepAge === null ? '' : ` · step running ${age(entry.stepAge)}`) +
      (entry.idleFor === null ? '' : ` · last activity ${age(entry.idleFor)} ago`))
    lines.push(`model: ${entry.route}` + (entry.preset === null ? '' : ` · preset ${entry.preset}`))
    if (entry.createdAt !== null) lines.push(`started: ${clock(entry.createdAt)} (${age(now - entry.createdAt)} ago)`)
    if (entry.depth > 0) lines.push(`subagent depth ${entry.depth}`)
    if (entry.parent !== null) {
      const parent = list.find(candidate => candidate.id === entry.parent)
      lines.push(`parent: ${parent === undefined ? entry.parent : `\`${parent.short}\``}`)
    }
    const children = list.filter(candidate => candidate.parent === entry.id)
    if (children.length > 0) lines.push(`children: ${children.map(child => `\`${child.short}\``).join(', ')}`)
    if (entry.cwd !== null) lines.push(`cwd: ${entry.cwd}`)
    if (entry.tokens !== null) {
      const total = entry.tokens.input + entry.tokens.output
      const share = entry.contextWindow === null
        ? ''
        : ` (${Math.round((total / entry.contextWindow) * 100)}% of a ${Math.round(entry.contextWindow / 1000)}k window)`
      lines.push(`last request: ${entry.tokens.input} in / ${entry.tokens.output} out tokens${share}`)
    } else if (entry.contextWindow !== null) {
      lines.push(`context window: ${Math.round(entry.contextWindow / 1000)}k tokens`)
    }
    if (entry.errors > 0) {
      const last = entry.lastError
      if (last === null) lines.push(`tool errors: ${entry.errors}`)
      else {
        // Report the cause after a separator, not inside parentheses: failure
        // messages routinely contain their own parentheses, and truncating such a
        // nested clause leaves an unbalanced bracket that reads like a bug.
        const kind = typeof last.failure === 'string' && last.failure !== '' ? last.failure : 'unclassified failure'
        const cause = last.reason === '' ? kind : `${kind} — ${last.reason}`
        lines.push(`tool errors: ${entry.errors} · last \`${last.name}\` at ${clock(last.time)} in step ${last.turn}.${last.step}` +
          ` — ${trimBalanced(cause, 150)}`)
      }
    }
    lines.push('', `open tool calls: ${entry.open.length === 0 ? 'none' : String(entry.open.length)}`)
    for (const call of entry.open) {
      lines.push(`- \`${call.name}\` running ${age(now - call.at)}` +
        (call.args === '' ? '' : ` — ${clip(call.args, excerpt)}`))
    }
    for (const call of entry.streamCalls) {
      lines.push(`- \`${call.name}\` streaming arguments — ${clip(call.args, excerpt)}`)
    }
    if (entry.stream !== null) {
      lines.push('', `streaming text (${entry.stream.length} chars): "${clip(entry.stream, excerpt * 2)}"`)
    }
    if (entry.lastUser !== null && entry.lastUser.text !== '') {
      lines.push('', `last input (${age(now - entry.lastUser.time)} ago): "${clip(entry.lastUser.text, excerpt)}"`)
    }
    if (entry.lastAssistant !== null) {
      lines.push('', `last reply (${age(now - entry.lastAssistant.time)} ago): "${replyText(entry.lastAssistant, excerpt, 120)}"`)
    }
    const wanted = Math.max(1, recentCount)
    const recent = entry.recent.slice(-wanted)
    if (recent.length > 0) {
      lines.push('', `last ${recent.length} of ${entry.recent.length} retained events (seq is the session log position, so gaps mean events this view does not track):`)
      for (const event of recent) {
        lines.push(`  ${String(event.seq).padEnd(5)} ${clock(event.time)}  ${event.type}  ${event.label}`)
      }
    }
    return lines.join('\n')
  }

  /**
   * Block until a watched session emits activity, or the deadline passes.
   * @param {Set<string>} targets - session ids to watch; empty watches all.
   * @param {number} timeoutMs - maximum wait.
   * @param {AbortSignal} [signal] - caller cancellation.
   * @returns {Promise<{changed: Set<string>, elapsed: number, timeout: boolean}>} outcome.
   */
  function waitForActivity(targets, timeoutMs, signal) {
    const started = Date.now()
    const changed = new Set()
    return new Promise(resolve => {
      let settled = false
      const disposers = []
      const finish = (timeout) => {
        if (settled) return
        settled = true
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            // Releasing an already-unwound registration is not an error here.
          }
        }
        resolve({ changed, elapsed: Date.now() - started, timeout })
      }
      const note = (id) => {
        if (id === undefined || id === null) return
        const key = String(id)
        if (targets.size > 0 && !targets.has(key)) return
        changed.add(key)
        finish(false)
      }
      disposers.push(ctx.on('session/event', session => note(session?.id)))
      disposers.push(ctx.on('agent/status', ({ agent }) => note(agent?.id)))
      disposers.push(ctx.on('agent/assistant-stream', ({ agent }) => note(agent?.id)))
      disposers.push(ctx.on('agent/disposed', ({ agent }) => note(agent?.id)))
      const timer = setTimeout(() => finish(true), Math.max(0, timeoutMs))
      disposers.push(() => clearTimeout(timer))
      if (signal !== undefined) {
        const onAbort = () => finish(true)
        if (signal.aborted) finish(true)
        else {
          signal.addEventListener('abort', onAbort, { once: true })
          disposers.push(() => signal.removeEventListener('abort', onAbort))
        }
      }
    })
  }

  ctx.tools.register({
    name: TOOL_NAME,
    description:
      'Inspect every live DeepSeek Harness session in this process, including sessions that are not yours. '
      + 'Reports status, turn/step, in-flight tool calls, the latest user and assistant text, and the text the model is streaming right now. '
      + 'Use it to follow parallel work, watch a subagent, or check whether another session is still busy. '
      + 'action=list summarizes all live sessions (the default); action=detail inspects one by id (a short id such as `ced3338e` is accepted); '
      + 'action=wait blocks until a watched session moves, then reports what changed.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'detail', 'wait'],
          description: 'list (default) summarizes live sessions; detail inspects one; wait blocks until activity arrives.',
        },
        session: {
          type: 'string',
          description: 'detail only: full session id, a unique prefix, its short 8-character id, or `this`.',
        },
        sessions: {
          type: 'array',
          items: { type: 'string' },
          description: 'wait only: ids to watch; omit to watch every live session. A session cannot watch itself.',
        },
        wait_ms: {
          type: 'integer',
          description: `wait only: maximum blocking time in milliseconds (default ${DEFAULTS.waitMs}, capped by the plugin config).`,
        },
        events: {
          type: 'integer',
          description: 'detail only: how many recent events to list (default 8).',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          report: { type: 'string' },
        },
        required: ['report'],
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    presentCall: args => ({
      card: 'generic',
      title: args?.action === 'wait' ? 'Watch sessions' : args?.action === 'detail' ? 'Inspect session' : 'Peek sessions',
      kind: 'other',
    }),
    async execute(args, exec) {
      const input = args ?? {}
      const action = typeof input.action === 'string' ? input.action : 'list'
      const selfId = exec.agent?.id === undefined ? '' : String(exec.agent.id)

      if (action === 'detail') {
        const list = entries(handle)
        if (typeof input.session !== 'string' || input.session.trim() === '') {
          return { report: 'detail needs `session`: a session id, a short id, or `this`.' }
        }
        const entry = resolve(input.session, list, selfId)
        if (entry === undefined) {
          return {
            report: `No live session matches \`${input.session}\`. Live ids: ${list.map(item => item.short).join(', ') || '(none)'}.`,
          }
        }
        const recentCount = Number.isFinite(input.events) ? Math.min(40, Math.max(1, Number(input.events))) : 8
        return { report: renderDetail(entry, list, recentCount) }
      }

      if (action === 'wait') {
        const list = entries(handle)
        const targets = new Set()
        if (Array.isArray(input.sessions) && input.sessions.length > 0) {
          for (const spec of input.sessions) {
            const entry = resolve(String(spec), list, selfId)
            if (entry !== undefined && entry.id !== selfId) targets.add(entry.id)
          }
          if (targets.size === 0) {
            const onlySelf = list.some(entry => entry.id === selfId
              && input.sessions.some(spec => resolve(String(spec), list, selfId)?.id === selfId))
            return {
              report: onlySelf
                ? 'A session cannot observe its own activity while it is blocked: its own turn only continues after this call returns. Watch another session instead.'
                : `None of the requested sessions are live: ${input.sessions.join(', ')}. Live ids: ${list.map(item => item.short).join(', ') || '(none)'}.`,
            }
          }
        }
        const maxWait = Math.max(0, Number(cfg.maxWaitMs) || DEFAULTS.maxWaitMs)
        const requested = Number.isFinite(input.wait_ms) ? Number(input.wait_ms) : Number(cfg.waitMs) || DEFAULTS.waitMs
        const waitMs = Math.min(maxWait, Math.max(0, requested))
        const before = new Map(list.map(entry => [entry.id, entry]))
        const outcome = await waitForActivity(targets, waitMs, exec.signal)
        const after = entries(handle)
        const lines = [
          outcome.timeout
            ? `No activity in ${(outcome.elapsed / 1000).toFixed(1)}s.`
            : `Activity after ${(outcome.elapsed / 1000).toFixed(1)}s.`,
        ]
        const changed = after.filter(entry => outcome.changed.has(entry.id))
        if (changed.length === 0 && outcome.timeout) {
          lines.push('', `Everything is still. Still live: ${after.map(item => `\`${item.short}\` ${statusOf(item)}`).join(', ') || '(none)'}.`)
        }
        for (const entry of changed) {
          const previous = before.get(entry.id)
          const newEvents = previous === undefined
            ? entry.handled
            : Math.max(0, entry.handled - previous.handled)
          const streamDelta = entry.stream === null
            ? 0
            : Math.max(0, entry.stream.length - (previous?.stream?.length ?? 0))
          const statusChanged = previous === undefined || previous.status !== entry.status
          const wake = [
            newEvents > 0 ? `${newEvents} new event${newEvents === 1 ? '' : 's'}` : '',
            streamDelta > 0 ? `+${streamDelta} streamed chars` : '',
            statusChanged && previous !== undefined ? `status ${previous.status} → ${entry.status}` : '',
          ].filter(Boolean)
          lines.push('', `\`${entry.short}\` ${statusOf(entry)} · turn ${entry.turn} step ${entry.step}` +
            (wake.length === 0 ? '' : ` · ${wake.join(' · ')}`))
          // The waking signal can be a stream frame that commits no event, so name
          // what is happening now instead of implying a durable change.
          if (newEvents === 0 && streamDelta === 0) lines.push('  the change was live-only, with no new committed event')
          lines.push(`now: ${activityOf(entry)}`)
          if (entry.stream !== null) lines.push(`streaming: "${clip(entry.stream, Math.max(80, Math.floor(excerpt / 2)))}"`)
        }
        if (!outcome.timeout && changed.length === 0) {
          lines.push('', 'A watched session changed but is no longer live (it was disposed).')
        }
        return { report: lines.join('\n') }
      }

      return { report: renderList(entries(handle), selfId) }
    },
  })
}

