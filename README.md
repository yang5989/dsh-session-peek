# dsh-session-peek

Live cross-session view for DeepSeek Harness: one agent tool that reports what
every running session in this Harness process is doing right now.

## Install

```sh
dsh plugin --profile web add github:yang5989/dsh-session-peek
```

Restart the harness afterwards; the tool is registered on mount. There are no
dependencies to install and no build step.

## What it adds

A single tool, `session_peek`, with three actions:

| action | result |
| --- | --- |
| `list` (default) | every live session, newest activity first: status, turn/step, `provider/model`, in-flight tool calls, last input/reply, streaming text, tool-error count. The header carries the build id (`· v0.2.6`) so a running plugin can be matched to its code |
| `detail` | one session by full id, unique prefix, short 8-character id, or `this`: start time, parent/child sessions, cwd, context-window share, open calls, last error with its tool/step/cause, and recent events |
| `wait` | blocks until a watched session emits activity, then reports what changed — committed events, streamed characters, or a status flip |

`wait` is what makes a watch loop live: the agent asks once and gets an answer
when something actually happens, instead of polling.

## Where the data comes from

- **Committed events.** A `sessionProjections` unit folds each session's log into
  a compact snapshot (turn, step, open tool calls, last user/assistant text,
  usage, errors, title). Reads are incremental and never rescan the log.
- **Live stream.** `agent/assistant-stream` frames hold the text the model is
  producing before it commits. They live only in this process, capped at 4000
  characters per session, and disappear when the session unloads.

Nothing is written to any session log, and no state leaves this machine.

## Configuration

All fields are optional; the row accepts them in `cordis.patch.yml`:

```yaml
- id: dsh-session-peek
  name: dsh-session-peek
  config:
    waitMs: 5000        # default block time for action=wait
    maxWaitMs: 30000    # hard cap for a single wait
    excerptChars: 240   # characters kept per pasted excerpt
    listLimit: 12       # sessions shown by action=list
```

## Limitations

- Only sessions loaded in the same Harness process are visible; persisted but
  unloaded sessions are not resumed just to be inspected.
- Streamed text is a live buffer, not a transcript; after the attempt settles the
  durable `assistant/message` in the log takes over.
- Tool arguments shown for in-flight calls are a prefix of the streamed JSON, so
  they can be incomplete while the model is still writing them.
- Event sequence numbers come from the session log, so a gap in the `detail`
  event list means events this view does not fold — not lost history.
- `action: wait` cannot be woken by the calling session's own activity: its turn
  only continues after the call returns.
- A tool failure's cause is trimmed at a bracket-balanced boundary, so a long
  message ends at a clean `…` instead of a half-open `(the Session…`.

## Staying compatible across DSH upgrades

This bundle has **no dependencies and no imports**. It reaches the Harness only
through the plugin context, so it cannot be broken by a package that changed
shape elsewhere. The whole surface it uses is:

| surface | used for |
| --- | --- |
| `ctx.tools.register` | publishing `session_peek` |
| `ctx.agents.list` | enumerating live agents |
| `ctx.sessionProjections.register` | the per-session fold |
| `ctx.on` × 4 | `session/event`, `agent/status`, `agent/assistant-stream`, `agent/disposed` |
| `agent.status`, `agent.session`, `session.id`, `session.header`, `session.requestContext()` | reading one session |

Two guards make an upgrade visible instead of silent:

- `engines.dsh` in `package.json` declares `>=0.2.2-rc.5 <0.3.0`. DSH evaluates
  that field alone before activation, so an incompatible runtime **inactivates
  the row and says why** rather than running the plugin half-broken.
- `apply()` rejects if the projection handle lacks `stateOf()`. Without that
  check a changed registration contract would make every read throw inside the
  per-session guard, and `list` would answer "no live sessions" — a wrong answer
  that looks like a healthy empty result. It now fails loudly instead.

`npm run probe` exercises exactly these upgrade failure modes: a missing
service, a changed projection handle, a session whose `requestContext()` throws,
an event type this plugin has never seen, and persisted state from another
version. All five must pass.

When DSH changes an API these guards name, the row goes inactive with a message
naming the unmet range — update `engines.dsh` after checking the changed service,
then re-test with `npm test && npm run probe`.

## Development

`npm test` runs `scripts/selftest.mjs`, which drives the registered tool against
a fake context and a synthetic session log — no Harness process needed. It
covers the fold (tool-call pairing, error attribution, usage, titles), every
action's rendering, the three ways `wait` can be woken (a committed event, a
streamed token, a status flip), and the error-message trimming cases that
regressed during development: an unclassified failure, a reason full of
brackets, and an MCP tool whose message is the only cause available.
