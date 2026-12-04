import { describe, expect, it } from 'vitest'
import { createH4B, definePlugin, textOf, type Stimulus, type Transport } from '../src/index.js'

/** Lets queued work run (the kernel drains on microtasks and timers of 0 ms). */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
}

const greeting = (text: string, messageId = 'greeting'): Stimulus[] => [
  { type: 'message.start', messageId },
  { type: 'message.delta', messageId, delta: text },
  { type: 'message.end', messageId },
]

/** Transport whose first reply waits for `release`; later replies answer at once. */
function gated() {
  let open!: () => void
  const gate = new Promise<void>((r) => (open = r))
  let calls = 0
  const transport: Transport = {
    name: 'gated',
    async *run() {
      const call = ++calls
      if (call === 1) await gate
      yield* greeting(`reply ${call}`, `m${call}`)
    },
  }
  return { transport, open }
}

const transportPlugin = (transport: Transport) =>
  definePlugin({
    name: 'test-transport',
    provides: ['transport'],
    apply(ctx) {
      ctx.provide('transport', transport)
    },
  })()

const texts = (h4b: ReturnType<typeof createH4B>) => h4b.messages.filter((m) => m.role === 'assistant').map(textOf)

describe('pause()', () => {
  it('holds pushed text until the pause is released', async () => {
    const h4b = await createH4B({ memory: false }).start()
    const events: { paused: boolean; reasons: string[] }[] = []
    h4b.on('queue.paused', (e) => events.push(e))

    const resume = h4b.pause('dialog')
    expect(h4b.paused).toBe(true)
    expect(h4b.getSnapshot().paused).toEqual(['dialog'])

    const pushed = h4b.push(greeting('Hi!'))
    await settle()
    expect(h4b.messages).toHaveLength(0)

    resume()
    await pushed
    expect(texts(h4b)).toEqual(['Hi!'])
    expect(h4b.paused).toBe(false)
    expect(h4b.getSnapshot().paused).toEqual([])
    expect(events).toEqual([
      { paused: true, reasons: ['dialog'] },
      { paused: false, reasons: [] },
    ])
  })

  it('lets the running job finish and holds the next ones in order', async () => {
    const { transport, open } = gated()
    const h4b = await createH4B({ memory: false, plugins: [transportPlugin(transport)] }).start()

    h4b.send('one')
    await settle()
    expect(h4b.busy).toBe(true)
    const resume = h4b.pause()
    h4b.signal({ modality: 'text', parts: [{ type: 'text', text: 'two' }], source: 'test', whileBusy: 'queue' })
    const pushed = h4b.push(greeting('pushed', 'p'))

    open()
    await settle()
    expect(texts(h4b)).toEqual(['reply 1'])
    expect(h4b.busy).toBe(false)
    expect(h4b.getSnapshot().queued).toHaveLength(1)

    resume()
    await pushed
    expect(texts(h4b)).toEqual(['reply 1', 'reply 2', 'pushed'])
  })

  it('runs only after every pause is released; a release runs once', async () => {
    const h4b = await createH4B({ memory: false }).start()
    const first = h4b.pause('dialog')
    const second = h4b.pause('voice')
    expect(h4b.getSnapshot().paused).toEqual(['dialog', 'voice'])
    const pushed = h4b.push(greeting('Hi!'))

    first()
    first()
    await settle()
    expect(h4b.paused).toBe(true)
    expect(h4b.messages).toHaveLength(0)

    second()
    await pushed
    expect(texts(h4b)).toEqual(['Hi!'])
  })

  it('releases a plugin pause (ctx.pause) when the plugin is disposed', async () => {
    const h4b = await createH4B({ memory: false }).start()
    const holder = definePlugin({
      name: 'holder',
      apply(ctx) {
        ctx.pause()
      },
    })
    const dispose = await h4b.use(holder())
    expect(h4b.getSnapshot().paused).toEqual(['holder'])
    const pushed = h4b.push(greeting('Hi!'))
    await settle()
    expect(h4b.messages).toHaveLength(0)

    await dispose()
    await pushed
    expect(texts(h4b)).toEqual(['Hi!'])
  })
})
