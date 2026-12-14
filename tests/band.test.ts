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

test('handoff button runs the handoff, then /clear and the pickup prompt once that turn ends', async ($, on) => {
  seed(on, { id: 'me', label: 'x', at: NOW - 60_000, ttl: '1h', tokens: 130_000 })
  const ran: string[] = []
  const sent: string[] = []
  on('ui.toast', () => ({ value: undefined }) as never)
  on('command.list', () => ({ value: [{ name: 'handoff:handoff' }, { name: 'claude-mem:handoff' }] as never }))
  on('command.run', (_, e) => { ran.push(e.command); return {} })
  on('prompt.submit', (_, e) => { sent.push(e.text); return { text: e.text } as never })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  const ui = await $.ui.mount({ plugin: 'cache-keeper', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, rows: 10 } as never })
  await ui.press({ key: 'handoff' })
  expect(ran).toEqual(['claude-mem:handoff'])
  await ui.unmount()

  await $.turn.start({ text: '/claude-mem:handoff', turnId: 't1' } as never)
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as never)
  await new Promise(r => setTimeout(r, 50))
  expect(ran).toEqual(['claude-mem:handoff', 'clear'])
  expect(sent[0]).toContain('HANDOFF.md')
})

test('a new chat shows the band before its first message', async ($, on) => {
  seed(on, undefined)
  const ui = await $.ui.mount({ plugin: 'cache-keeper', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, rows: 10 } as never })
  expect((await ui.find({ type: 'Text', text: /cache/ }))?.text).toBe('● cache starts with your first message')
  expect(await ui.find({ type: 'Text', text: /5h 10%/ })).toBeTruthy()
  await ui.unmount()
})
