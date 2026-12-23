import { expect, test } from 'claude-code/testing'

const NOW = 1_000_000_000

function seed(on: Parameters<Parameters<typeof test>[1]>[1], row: unknown) {
  on('session.id', () => ({ value: 'me' }))
  on('clock.now', () => ({ value: NOW }))
  on('store.get', () => ({ value: row }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: 131_000, window: 200_000 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: 10, resetsAt: new Date(NOW + 2 * 3_600_000 + 14 * 60_000).toISOString() },
        { kind: 'seven_day', percentUsed: 59, resetsAt: new Date(NOW + 3 * 86_400_000 + 4 * 3_600_000).toISOString() },
      ],
      cost: { usd: 0.2 },
    },
  }))
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`band shows cache, ctx, rewrite, limits and cost on ${surface}`, async ($, on) => {
    // rate 4e-6 $/token: 130k tokens x 2 (1h write) x 4e-6 = $1.04
    seed(on, { id: 'me', label: 'x', at: NOW - 60_000, ttl: '1h', tokens: 130_000, rate: 4e-6 })
    const ui = await $.ui.mount({ plugin: 'cache-keeper', surface, component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, rows: 10 } as never })
    expect((await ui.find({ type: 'Text', text: /cache/ }))?.text).toBe('● cache warm 59m')
    expect((await ui.find({ type: 'Text', text: /ctx/ }))?.text).toBe(' | ctx 131k | rewrite ≈ $1.04 | 5h 10% (resets 2h14m) · week 59% (resets 3d4h) | session ≈ $0.20  ')
    await ui.unmount()
  })
}

// Presses handoff, plays the turn it starts, and returns what the mod ran, sent and said.
async function handOff($: any, on: any, o: { commands: string[]; mtimeMs?: number; reason?: string; agentId?: string }) {
  seed(on, { id: 'me', label: 'x', at: NOW - 60_000, ttl: '1h', tokens: 130_000 })
  const ran: { command: string; args?: string }[] = []
  const sent: string[] = []
  const toasts: string[] = []
  on('session.root', () => ({ value: '/proj' }))
  on('fs.stat', () => {
    if (o.mtimeMs === undefined) throw new Error('ENOENT')
    return { value: { kind: 'file', size: 1, mtimeMs: o.mtimeMs, isLink: false } }
  })
  on('ui.toast', (_: unknown, e: any) => { toasts.push(JSON.stringify(e)); return { value: undefined } })
  on('command.list', () => ({ value: o.commands.map(name => ({ name })) }))
  on('command.run', (_: unknown, e: any) => { ran.push({ command: e.command, args: e.args }); return {} })
  on('prompt.submit', (_: unknown, e: any) => { sent.push(e.text); return { text: e.text } })
  on('turn.start', (_: unknown, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: unknown, e: any) => ({ text: e.answer }))

  const ui = await $.ui.mount({ plugin: 'cache-keeper', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, rows: 10 } })
  await ui.press({ key: 'handoff' })
  await ui.unmount()
  const agent = o.agentId ? { agentId: o.agentId } : {}
  await $.turn.start({ text: 'x', turnId: 't1', ...agent })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: o.reason === 'aborted', turnId: 't1', reason: o.reason ?? 'answer', ...agent })
  await new Promise(r => setTimeout(r, 50))
  return { ran, sent, toasts, commands: ran.map(r => r.command) }
}

test('handoff with claude-mem: its handoff runs, then /clear and the pickup prompt', async ($, on) => {
  const r = await handOff($, on, { commands: ['handoff:handoff', 'claude-mem:handoff'], mtimeMs: NOW + 1 })
  expect(r.commands).toEqual(['claude-mem:handoff', 'clear'])
  expect(r.ran[0]!.args).toContain('/proj/HANDOFF.md')
  expect(r.sent.length).toBe(1)
  expect(r.sent[0]).toContain('Read /proj/HANDOFF.md')
})

test('handoff without claude-mem: Claude is asked to write the file, then /clear and the pickup prompt', async ($, on) => {
  const r = await handOff($, on, { commands: ['other:handoff'], mtimeMs: NOW + 1 })
  expect(r.commands).toEqual(['clear'])
  expect(r.sent.length).toBe(2)
  expect(r.sent[0]).toContain('Write a handoff to /proj/HANDOFF.md')
  expect(r.sent[1]).toContain('Read /proj/HANDOFF.md')
})

for (const [why, o] of [
  ['the file is missing', {}],
  ['the file is an old one', { mtimeMs: NOW - 1 }],
  ['the turn was interrupted', { mtimeMs: NOW + 1, reason: 'aborted' }],
] as const) {
  test(`the chat is not cleared when ${why}`, async ($, on) => {
    const r = await handOff($, on, { commands: ['claude-mem:handoff'], ...o })
    expect(r.commands).toEqual(['claude-mem:handoff'])
    expect(r.sent).toEqual([])
    expect(r.toasts.join()).toContain('not cleared')
  })
}

test('a subagent finishing does not clear the chat', async ($, on) => {
  const r = await handOff($, on, { commands: ['claude-mem:handoff'], mtimeMs: NOW + 1, agentId: 'a1' })
  expect(r.commands).toEqual(['claude-mem:handoff'])
})

test('a new chat shows the band before its first message', async ($, on) => {
  seed(on, undefined)
  const ui = await $.ui.mount({ plugin: 'cache-keeper', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, rows: 10 } as never })
  expect((await ui.find({ type: 'Text', text: /cache/ }))?.text).toBe('● cache starts with your first message')
  expect(await ui.find({ type: 'Text', text: /5h 10%/ })).toBeTruthy()
  await ui.unmount()
})
