import type { EngineInterface, Register, RenderElement, TurnUsage } from 'claude-code'

// One row per session, shared through $.store (a JSON file every session of this mod reads).
// ponytail: last write wins per key; two sessions writing at the same instant is harmless here.
type Row = {
  id: string
  label: string
  at: number // when the last request that read or wrote the cache started
  ttl: '5m' | '1h'
  tokens: number
  rate?: number // learned $ per uncached input token, so a rewrite is priced without a price list
  keepUntil?: number // auto keep-warm runs until this time
  warmAsked?: boolean // another session asked this one to refresh itself
  breakUsd?: number // ping spend since the last real turn (the idle break)
  lastPingUsd?: number
}

const KEY = (id: string) => `s:${id}`
const TTL_MS = { '5m': 300_000, '1h': 3_600_000 } as const
const WRITE_X = { '5m': 1.25, '1h': 2 } as const // cache-write price as a multiple of input price
const KEEP_MARGIN_MS = 90_000 // refresh a kept session this long before it goes cold
const KEEP_FOR_MS = 3 * 3_600_000 // one press of "keep" lasts this long
const PING_FLOOR = 2 // from cache-tax: an idle break's pings stay under rewrite / this
const BROKEN_WRITE_SHARE = 0.1 // from cache-tax: a ping writing this share of its read means the cache broke
const DROP_AFTER_MS = 24 * 3_600_000
const BOARD_MAX_ROWS = 8
const LIMIT_NAMES: Record<string, string> = { five_hour: '5h', seven_day: 'week' }
const HASTE = 'Cache keep-alive ping. You have no tools. Reply with the single word: ok'
const MEM_HANDOFF = 'claude-mem:handoff'
// claude-mem installed: its own handoff, told to check the memory first.
const memArgs = (path: string) =>
  `First check that claude-mem holds this session's latest decisions, results and open work, and save whatever is missing. Then write the handoff to ${path}. Stop there: the chat is cleared and continued automatically.`
// No claude-mem: the file alone has to carry everything.
const filePrompt = (path: string) =>
  `Write a handoff to ${path}, replacing any old one, for a fresh session that has seen none of this chat. Cover: the goal; the current state (what works, what is broken, exact errors); the files that matter and why; what was tried and why it failed; the next steps in order; and any constraints I gave. Be specific, and leave out keys and passwords. Stop there: the chat is cleared and continued automatically.`
const pickup = (path: string) => `Read ${path} (written by the handoff just before /clear) and continue from where it leaves off.`

export const register: Register = on => {
  // Handoff button: set on press, `isRunning` once the handoff turn starts, then /clear + pickup when it ends
  // with a freshly written file. /clear keeps the old chat: "Undo clear" in the app, /resume in the terminal.
  let handoff: { path: string; since: number; isRunning: boolean } | undefined
  let seenModel = '' // model and effort of the last main-thread request (effort also from tool hooks)
  let seenEffort = ''
  let boardOpen = false // /board toggles every session's list inside the band

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'board', description: 'Show or hide every session\'s prompt cache above the prompt' })

    // Every 15 s: redraw countdowns, and answer a refresh request or a lapsing keep-warm for this session.
    $.clock.every(15_000, () => {
      $.ui.invalidate('ui.render')
      void (async () => {
        const me = await $.session.id() // read each time: /clear gives the session a new id
        const row = (await $.store.get(KEY(me))) as Row | undefined
        if (!row?.at) return
        const now = await $.clock.now()
        const left = row.at + TTL_MS[row.ttl] - now
        if (row.keepUntil && row.keepUntil <= now) return void (await $.store.set(KEY(me), { ...row, keepUntil: undefined }))
        if (row.warmAsked) await warm($, row, 'manual')
        else if (row.keepUntil && left < KEEP_MARGIN_MS && left > 0) await warm($, row, 'auto')
      })().catch(() => {})
    })
    return next(e)
  })

  // An old chat reopened: the engine says how long ago it last answered and how big it is,
  // so the band can count down at once, without waiting for a new message.
  on('classic.SessionStart', async ($, e, next) => {
    if ((e.source === 'resume' || e.source === 'fork') && e.seconds_since_last_response !== undefined && e.context_tokens)
      void seedFromResume($, e.seconds_since_last_response, e.context_tokens, e.estimated_cache_write_usd).catch(() => {})
    return next(e)
  })

  // The engine's own applied level, when a tool hook carries it (turn.step omits it on some models).
  // Kept in $.store too, so a plugin reload does not fall back to the settings value.
  on('classic.PreToolUse', async ($, e, next) => {
    if (!e.agent_id && e.effort?.level) {
      seenEffort = e.effort.level
      void $.store.set(`e:${await $.session.id()}`, seenEffort).catch(() => {})
    }
    return next(e)
  })
  on('classic.PostToolUse', async ($, e, next) => {
    if (!e.agent_id && e.effort?.level) seenEffort = e.effort.level
    return next(e)
  })
  on('classic.UserPromptSubmit', async ($, e, next) => {
    if (e.effort?.level) seenEffort = e.effort.level
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (handoff && !e.agentId) handoff.isRunning = true
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (handoff?.isRunning && !e.agentId) {
      const { path, since } = handoff
      handoff = undefined
      $.ui.invalidate('ui.render')
      // Not awaited: both queue until the session is idle, which is after this hook returns.
      void (async () => {
        const isWritten = e.reason === 'answer' && (await $.fs.stat(path).then(s => s.mtimeMs >= since, () => false))
        if (!isWritten) return $.ui.toast('Handoff stopped: HANDOFF.md was not written, so this chat was not cleared.')
        await $.command.run({ command: 'clear' })
        await $.prompt.submit({ text: pickup(path), asUser: true })
      })().catch(err => $.ui.toast(`Handoff failed: ${String(err)}`))
    }
    return next(e)
  })

  // Record when the main thread last hit the API: that request's start is when the cache clock restarts.
  on('turn.step', async function* ($, e, next) {
    const started = await $.clock.now()
    const before = e.agentId ? undefined : (await $.session.usage()).cost?.usd
    const r = yield* next(e)
    if (e.agentId || !r.usage) return r
    seenModel = r.usage.model
    if (e.effort !== undefined) seenEffort = String(e.effort)
    void record($, started, r.usage, before).catch(() => {})
    return r
  })

  // Name the row after the session's first typed prompt (not a <task-notification> or similar).
  on('prompt.submit', async ($, e, next) => {
    if (!e.command && !e.text.startsWith('<')) void nameRow($, e.text).catch(() => {}) // never hold up the prompt
    return next(e)
  })

  // The band above the prompt, from the session's start: cache countdown, usage, buttons, and the board when open.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const [me, now, usage] = await Promise.all([$.session.id(), $.clock.now(), $.session.usage()])
    const row = (await $.store.get(KEY(me))) as Row | undefined
    const hasCache = !!row?.at

    const left = hasCache ? row.at + TTL_MS[row.ttl] - now : 0
    const kept = (row?.keepUntil ?? 0) > now
    const color = !hasCache ? 'subtle' : left <= 0 ? 'error' : left < KEEP_MARGIN_MS ? 'warning' : 'success'
    const cache = !hasCache
      ? '● cache starts with your first message'
      : `● cache ${left > 0 ? `warm ${short(left)}` : `cold ${short(-left)} ago`}${kept ? ` [keep ${short(row.keepUntil! - now)}]` : ''}`
    const ctx = usage.context.tokens ?? row?.tokens
    const parts = [
      modelEffort(
        seenModel || (await $.session.model().catch(() => '')),
        seenEffort || ((await $.store.get(`e:${me}`)) as string | undefined) || ((await $.settings.read({ key: 'effortLevel' }).catch(() => undefined)) as string | undefined),
      ),
      ctx ? `ctx ${Math.round(ctx / 1000)}k` : '',
      row && rewriteUsd(row) ? `rewrite ≈ $${rewriteUsd(row)!.toFixed(2)}` : '',
      usage.rateLimits.map(l => {
        const resetIn = l.resetsAt ? Date.parse(l.resetsAt) - now : NaN
        return `${LIMIT_NAMES[l.kind] ?? l.kind} ${Math.round(l.percentUsed)}%${resetIn > 0 ? ` (resets ${short(resetIn)})` : ''}`
      }).join(' · '),
      usage.cost ? `session ≈ $${usage.cost.usd.toFixed(2)}` : '',
    ].filter(Boolean)

    const onHandoff = async () => {
      if (handoff) return
      const path = `${await $.session.root()}/HANDOFF.md`
      handoff = { path, since: await $.clock.now(), isRunning: false }
      $.ui.invalidate('ui.render')
      try {
        const hasMem = (await $.command.list()).some(c => c.name === MEM_HANDOFF)
        if (hasMem) await $.command.run({ command: MEM_HANDOFF, args: memArgs(path) })
        else {
          const { drop } = await $.prompt.submit({ text: filePrompt(path), asUser: true })
          if (drop) throw new Error(drop)
        }
      } catch (err) {
        handoff = undefined
        $.ui.invalidate('ui.render')
        $.ui.toast(`Handoff failed: ${String(err)}`)
      }
    }

    // h() is the JSX factory, called directly so the module stays a .ts file.
    const main = h(Box, null,
      h(Text, { color }, cache),
      h(Text, { dimColor: true }, parts.map(p => ` | ${p}`).join('') + '  '),
      ...(hasCache
        ? [
            h(Button, { key: 'refresh', label: 'refresh', hotkey: 'r', onPress: () => act($, me, 'refresh') }),
            h(Button, { key: 'keep', label: kept ? 'stop keep' : 'keep 3h', hotkey: 'k', onPress: () => act($, me, 'keep') }),
          ]
        : []),
      h(Button, { key: 'handoff', label: handoff ? 'handing off…' : 'handoff', hotkey: 'h', onPress: onHandoff }),
    )
    if (!boardOpen) return main as RenderElement

    // The board: every other session, each with its own refresh / keep buttons.
    const others = (await listRows($, now)).filter(r => r.id !== me).slice(0, BOARD_MAX_ROWS)
    return h(Box, { flexDirection: 'column' },
      main,
      ...(others.length === 0 ? [h(Text, { dimColor: true }, '  No other sessions yet. A session appears after it loads this mod and sends a message.')] : []),
      ...others.map(r => {
        const l = r.at + TTL_MS[r.ttl] - now
        const k = (r.keepUntil ?? 0) > now
        return h(Box, null,
          h(Text, { color: l > 0 ? 'success' : 'error' }, `  ${l > 0 ? `warm ${short(l)}` : `cold ${short(-l)} ago`} `),
          h(Text, { dimColor: true }, `${Math.round(r.tokens / 1000)}k${rewriteUsd(r) ? ` · ≈ $${rewriteUsd(r)!.toFixed(2)}` : ''}${k ? ` · keep ${short(r.keepUntil! - now)}` : ''} · `),
          h(Text, null, `${r.label}  `),
          h(Button, { key: `w:${r.id}`, label: r.warmAsked ? 'asked…' : 'refresh', onPress: () => act($, r.id, 'refresh') }),
          h(Button, { key: `k:${r.id}`, label: k ? 'stop keep' : 'keep 3h', onPress: () => act($, r.id, 'keep') }),
        )
      }),
      h(Button, { key: 'close-board', label: 'close board', onPress: () => { boardOpen = false; $.ui.invalidate('ui.render') } }),
    ) as RenderElement
  })

  on('command.run', { command: 'board' }, async ($, e) => {
    const now = await $.clock.now()
    const [verb, arg] = e.args.trim().split(/\s+/)
    if (verb === 'warm' || verb === 'refresh' || verb === 'keep') {
      const row = (await listRows($, now))[Number(arg) - 1]
      if (!row) return { text: `No session #${arg ?? ''}.` }
      return { text: await act($, row.id, verb === 'keep' ? 'keep' : 'refresh') }
    }
    boardOpen = !boardOpen
    $.ui.invalidate('ui.render')
    return { text: boardOpen ? 'Board shown above the prompt.' : 'Board hidden.' }
  })
}

// One button press: refresh a cache now (this session forks, another is asked to), or toggle keep-warm.
async function act($: EngineInterface, id: string, what: 'refresh' | 'keep'): Promise<string> {
  const row = (await $.store.get(KEY(id))) as Row | undefined
  if (!row) return 'That session has no row any more.'
  const now = await $.clock.now()
  let text: string
  if (what === 'keep') {
    const on = (row.keepUntil ?? 0) <= now
    await $.store.set(KEY(id), { ...row, keepUntil: on ? now + KEEP_FOR_MS : undefined })
    text = on ? `Keep-warm on for 3h: ${row.label}. Works while that session is open.` : `Keep-warm off: ${row.label}.`
  } else if (id === (await $.session.id())) {
    text = await warm($, row, 'manual')
  } else {
    await $.store.set(KEY(id), { ...row, warmAsked: true })
    text = `Asked "${row.label}" to refresh itself (within 15 s, if it's open).`
  }
  $.ui.toast(text)
  $.ui.invalidate('ui.render')
  return text
}

function rewriteUsd(r: Row): number | undefined {
  return r.rate ? r.tokens * WRITE_X[r.ttl] * r.rate : undefined
}

// ponytail: assumes Claude's standard price ratios (read 0.1x, write 1.25x/2x, output 5x input).
function priceUnits(u: TurnUsage | { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }): number {
  const w1h = ('ephemeral_1h_input_tokens' in u ? u.ephemeral_1h_input_tokens : 0) ?? 0
  const w5m = ('ephemeral_5m_input_tokens' in u ? u.ephemeral_5m_input_tokens : undefined) ?? u.cache_creation_input_tokens - w1h
  return u.input_tokens + 0.1 * u.cache_read_input_tokens + 1.25 * w5m + 2 * w1h + 5 * u.output_tokens
}

async function record($: EngineInterface, started: number, u: TurnUsage, before?: number) {
  const id = await $.session.id()
  const old = (await $.store.get(KEY(id))) as Row | undefined
  const after = before === undefined ? undefined : (await $.session.usage()).cost?.usd
  // A mod model call landing mid-step skews one sample; the next step corrects it.
  const units = priceUnits(u)
  const delta = before !== undefined && after !== undefined ? after - before : 0
  await $.store.set(KEY(id), {
    ...old,
    ...(delta > 0 && units > 0 ? { rate: delta / units } : {}),
    id,
    label: old?.label ?? 'session',
    at: started,
    ttl: (u.ephemeral_1h_input_tokens ?? 0) > 0 ? '1h' : '5m',
    tokens: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens,
    breakUsd: 0, // a real turn ends the idle break
  } satisfies Row)
  $.ui.invalidate('ui.render')
}

// A reopened chat: its last answer was `secs` ago. The lifetime is what this mod saw before, else 1h
// (the subscription default); the engine's own rewrite estimate gives the rate.
async function seedFromResume($: EngineInterface, secs: number, tokens: number, writeUsd?: number) {
  const id = await $.session.id()
  const old = (await $.store.get(KEY(id))) as Row | undefined
  const ttl = old?.ttl ?? '1h'
  await $.store.set(KEY(id), {
    label: 'session',
    ...old,
    id,
    at: (await $.clock.now()) - secs * 1000,
    ttl,
    tokens,
    ...(writeUsd ? { rate: writeUsd / (tokens * WRITE_X[ttl]) } : {}),
  } satisfies Row)
  $.ui.invalidate('ui.render')
}

async function nameRow($: EngineInterface, text: string) {
  const id = await $.session.id()
  const old = (await $.store.get(KEY(id))) as Row | undefined
  if (!old || old.label === 'session')
    await $.store.set(KEY(id), { id, at: 0, ttl: '5m', tokens: 0, ...old, label: text.replace(/\s+/g, ' ').slice(0, 40) })
}

async function listRows($: EngineInterface, now: number): Promise<Row[]> {
  const rows: Row[] = []
  for (const k of await $.store.keys()) {
    if (!k.startsWith('s:')) continue
    const r = (await $.store.get(k)) as Row
    if (!r.at || now - r.at > DROP_AFTER_MS) { if (r.at) await $.store.delete(k); continue }
    rows.push(r)
  }
  return rows.sort((a, b) => b.at - a.at)
}

// A tool-less fork over this session's transcript reads (and so renews) its prompt cache.
// No effort named, so the fork reuses the main thread's cache instead of writing a new entry.
async function warm($: EngineInterface, row: Row, why: 'manual' | 'auto'): Promise<string> {
  // Idle budget (auto only): stop before this break's pings pass rewrite / PING_FLOOR.
  const rewrite = rewriteUsd(row)
  if (why === 'auto' && rewrite && (row.breakUsd ?? 0) + (row.lastPingUsd ?? 0) >= rewrite / PING_FLOOR) {
    await $.store.set(KEY(row.id), { ...row, keepUntil: undefined })
    const text = `Keep-warm stopped: pings this break would pass half the $${rewrite.toFixed(2)} rewrite.`
    $.ui.toast(text)
    return text
  }
  const started = await $.clock.now()
  const r = await $.model.fork({ prompt: HASTE })
  if (!r.isAnswered) {
    await $.store.set(KEY(row.id), { ...row, warmAsked: false })
    return r.reason === 'nothing-to-fork'
      ? 'Nothing to refresh yet: this reopened chat needs one message first.'
      : `Couldn't refresh: ${r.reason}.`
  }
  const read = r.usage.cache_read_input_tokens
  const wrote = r.usage.cache_creation_input_tokens
  const cost = row.rate ? priceUnits(r.usage) * row.rate : 0
  const broke = read === 0 || wrote >= BROKEN_WRITE_SHARE * read
  await $.store.set(KEY(row.id), {
    ...row,
    warmAsked: false,
    breakUsd: (row.breakUsd ?? 0) + cost,
    lastPingUsd: cost,
    ...(read > 0 ? { at: started } : {}),
    ...(broke ? { keepUntil: undefined } : {}), // a ping that rewrote is a cold cache: stop paying for pings
  })
  const price = cost ? ` (≈ $${cost.toFixed(2)})` : ''
  if (broke) return `The cache was already cold: that ping rewrote ${Math.round(wrote / 1000)}k tokens${price}. Keep-warm is off.`
  return `Refreshed: ${Math.round(read / 1000)}k tokens read from cache${price}, clock reset.`
}

function short(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s >= 86_400) return `${Math.floor(s / 86_400)}d${Math.floor((s % 86_400) / 3600)}h`
  return s >= 3600 ? `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m` : s >= 60 ? `${Math.ceil(s / 60)}m` : `${s}s`
}

// claude-sonnet-5-5 + high -> "sonnet-5-5-h"; anything unrecognised just loses the "claude-" prefix.
const EFFORT_LETTER: Record<string, string> = { low: 'l', medium: 'm', high: 'h', xhigh: 'xh', max: 'mx' }
function niceModel(id: string): string {
  const m = id.match(/(opus|sonnet|haiku|fable)-(\d+)(?:-(\d))?/)
  return m ? `${m[1]}-${m[2]}${m[3] ? `-${m[3]}` : ''}` : id.replace(/^claude-/, '')
}
function modelEffort(id: unknown, effort?: unknown): string {
  // Only a level name or a number counts; anything else (a stray stored object) is no effort.
  const e = typeof effort === 'string' || typeof effort === 'number' ? (EFFORT_LETTER[String(effort)] ?? String(effort)) : ''
  return [typeof id === 'string' ? niceModel(id) : '', e].filter(Boolean).join('-')
}
