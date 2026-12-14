import { expect, test } from 'claude-code/testing'

const NOW = 1_000_000_000
type R = { keepUntil?: number; warmAsked?: boolean; at: number; tokens: number; rate?: number }
const BAND = { plugin: 'cache-keeper', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, rows: 20 } } as const

function fake(on: any) {
  const store = new Map<string, unknown>([
    ['s:me', { id: 'me', label: 'this one', at: NOW - 60_000, ttl: '5m', tokens: 154_000, rate: 4e-6 }],
    ['s:old', { id: 'old', label: 'Open up my desk pet', at: NOW - 400_000, ttl: '5m', tokens: 20_000 }],
  ])
  on('session.id', () => ({ value: 'me' }))
  on('clock.now', () => ({ value: NOW }))
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('store.get', (_: unknown, e: { key: string }) => ({ value: store.get(e.key) }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => { store.set(e.key, e.value); return { value: undefined } })
  on('ui.toast', () => ({ value: undefined }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 154_000, window: 200_000 }, rateLimits: [] } }))
  return store
}

test('/board shows the other sessions inside the band, each with refresh and keep', async ($, on) => {
  const store = fake(on)
  expect((await $.command.run({ command: 'board', args: '' } as never)).text).toBe('Board shown above the prompt.')

  const ui = await $.ui.mount(BAND as never)
  expect((await ui.find({ type: 'Text', text: /cold 2m ago/ }))?.text).toBe('  cold 2m ago ')
  await ui.press({ key: 'w:old' }) // another session: asked to refresh itself
  expect((store.get('s:old') as R).warmAsked).toBe(true)
  await ui.press({ key: 'k:old' })
  expect((store.get('s:old') as R).keepUntil).toBe(NOW + 3 * 3_600_000)
  await ui.press({ key: 'close-board' })
  expect(await ui.find({ type: 'Text', text: /cold 2m ago/ })).toBeFalsy()
  await ui.unmount()
})

test('refreshing this session forks; a ping that rewrites turns keep-warm off', async ($, on) => {
  const store = fake(on)
  store.set('s:me', { ...(store.get('s:me') as object), keepUntil: NOW + 1000 })
  on('model.fork', () => ({ value: { isAnswered: true, text: 'ok', usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 154_000 } } }))
  const out = await $.command.run({ command: 'board', args: 'refresh 1' } as never)
  expect(out.text).toContain('already cold')
  expect((store.get('s:me') as R).keepUntil).toBeUndefined()
})

test('a warm ping resets the clock', async ($, on) => {
  const store = fake(on)
  on('model.fork', () => ({ value: { isAnswered: true, text: 'ok', usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 154_000, cache_creation_input_tokens: 20 } } }))
  const out = await $.command.run({ command: 'board', args: 'refresh 1' } as never)
  expect(out.text).toContain('Refreshed: 154k')
  expect((store.get('s:me') as R).at).toBe(NOW)
})

test('a reopened old chat counts down at once, from the engine\'s resume figures', async ($, on) => {
  const store = fake(on)
  store.delete('s:me')
  on('classic.SessionStart', () => ({}))
  await $.classic.SessionStart({ source: 'resume', seconds_since_last_response: 600, context_tokens: 100_000, estimated_cache_write_usd: 2 } as never)
  await new Promise(r => setTimeout(r, 50))
  const row = store.get('s:me') as R
  expect(row.at).toBe(NOW - 600_000)
  expect(row.tokens).toBe(100_000)
  expect(row.rate).toBe(2 / (100_000 * 2)) // 1h write = 2x input
})
