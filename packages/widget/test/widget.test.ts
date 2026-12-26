// @vitest-environment jsdom
import { createH4B, textOf, type Transport, type TurnRequest } from '@handsforbots/core'
import { cues } from '@handsforbots/cues'
import { menu } from '@handsforbots/menu'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pickGreeting, renderMarkdown, widget, type H4BChatElement } from '../src/index.js'

const tick = (ms = 0) =>
  new Promise<void>((resolve) => {
    const afterFrame = () => (ms ? setTimeout(resolve, ms) : resolve())
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(afterFrame))
    else queueMicrotask(afterFrame)
  })

function scripted(reply: (request: TurnRequest) => any[]): Transport & { requests: TurnRequest[] } {
  const requests: TurnRequest[] = []
  return {
    name: 's',
    requests,
    async *run(request) {
      requests.push(request)
      yield* reply(request)
    },
  }
}

const live: { stop: () => Promise<void> }[] = []

async function mount(options = {}, transport = scripted(() => [])) {
  const h4b = createH4B({ plugins: [widget({ pace: 0, ...options })] })
  h4b.provide('transport', transport)
  await h4b.start()
  live.push(h4b)
  const element = document.querySelector('h4b-chat') as H4BChatElement
  const $ = (selector: string) => element.shadowRoot!.querySelector(selector) as HTMLElement
  const $$ = (selector: string) => [...element.shadowRoot!.querySelectorAll(selector)] as HTMLElement[]
  return { h4b, element, $, $$, transport }
}

function type(input: HTMLElement, text: string) {
  ;(input as HTMLInputElement).value = text
  input.dispatchEvent(new Event('input'))
  input.closest('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
}

function click(target: EventTarget) {
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }))
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(live.splice(0).map((h4b) => h4b.stop()))
  document.body.innerHTML = ''
  sessionStorage.clear()
  localStorage.clear()
})

describe('pickGreeting', () => {
  it('keeps a string as one message and an array as messages in order', () => {
    expect(pickGreeting('Oi')).toEqual({ lines: ['Oi'] })
    expect(pickGreeting(['Oi', 'Tudo bem?'])).toEqual({ lines: ['Oi', 'Tudo bem?'] })
  })

  it('draws among all options, skipping the previous one', () => {
    const options = { random: ['a', 'b', 'c'] }
    expect(pickGreeting(options, undefined, () => 0.99)).toEqual({ lines: ['c'], index: 2 })
    expect(pickGreeting(options, 0, () => 0)).toEqual({ lines: ['b'], index: 1 })
    expect(pickGreeting(options, 1, () => 0.6)).toEqual({ lines: ['c'], index: 2 })
    expect(pickGreeting(options, 2, () => 0.99)).toEqual({ lines: ['b'], index: 1 })
    expect(pickGreeting(options, 7, () => 0.99)).toEqual({ lines: ['c'], index: 2 })
  })

  it('repeats the only option and shows nothing for an empty list', () => {
    expect(pickGreeting({ random: ['a'] }, 0, () => 0.5)).toEqual({ lines: ['a'], index: 0 })
    expect(pickGreeting({ random: [] })).toEqual({ lines: [] })
  })

  it('returns the attributes of an option with text and attributes', () => {
    const greeting = {
      random: [
        { text: 'Pergunte o que quiser.', attributes: { 'greeting.kind': 'open', 'greeting.index': 0 } },
        { text: ['Oi!', 'Quer ver os projetos?'], attributes: { 'greeting.kind': 'directed', 'greeting.index': 1 } },
        { text: 'Sem atributos' },
      ],
    }
    expect(pickGreeting(greeting, undefined, () => 0.5)).toEqual({
      lines: ['Oi!', 'Quer ver os projetos?'],
      index: 1,
      attributes: { 'greeting.kind': 'directed', 'greeting.index': 1 },
    })
    expect(pickGreeting(greeting, undefined, () => 0.99)).toEqual({ lines: ['Sem atributos'], index: 2 })
  })
})

describe('markdown', () => {
  it('renders a safe subset and escapes everything else', () => {
    expect(renderMarkdown('**oi** *você* `x`')).toBe('<p><strong>oi</strong> <em>você</em> <code>x</code></p>')
    expect(renderMarkdown('- a\n- b')).toBe('<ul><li>a</li><li>b</li></ul>')
    expect(renderMarkdown('<img src=x onerror=alert(1)>')).toBe('<p>&lt;img src=x onerror=alert(1)&gt;</p>')
    expect(renderMarkdown('[ok](https://a.com?a=1&b=2)')).toContain('href="https://a.com?a=1&amp;b=2"')
    expect(renderMarkdown('[x](javascript:alert(1))')).not.toContain('<a')
  })
})

describe('<h4b-chat>', () => {
  it('shows where the conversation is kept and lets users pick a retention or delete it', async () => {
    const { h4b, $, $$ } = await mount({ startOpen: true, language: 'en' })
    expect($('.privacy-toggle').hidden).toBe(true) // no storage, nothing to show
    let current: any = 'key'
    const listeners = new Set<() => void>()
    const set = vi.fn(async (r: any) => {
      current = r
      listeners.forEach((l) => l())
    })
    h4b.provide('retention', {
      get current() {
        return current
      },
      choices: ['key', 'tab', { ttlMinutes: 5 }],
      location: 'browser',
      encrypted: true,
      keyTtlMinutes: 30,
      set,
      subscribe: (l) => (listeners.add(l), () => void listeners.delete(l)),
    })
    expect($('.privacy-toggle').hidden).toBe(false)
    $('.privacy-toggle').click()
    expect($('.privacy').hidden).toBe(false)
    expect($('.privacy').textContent).toContain('kept in this browser, encrypted')
    const options = $$('.privacy label')
    expect(options.map((o) => o.textContent!.trim())).toEqual([
      'Until 30 min without use',
      'Delete when this tab closes',
      'Delete after 5 min without use',
    ])
    expect(($$('.privacy input')[0] as HTMLInputElement).checked).toBe(true)
    const tab = $$('.privacy input')[1] as HTMLInputElement
    tab.checked = true
    tab.dispatchEvent(new Event('change'))
    expect(set).toHaveBeenCalledWith('tab')
    expect(($$('.privacy input')[1] as HTMLInputElement).checked).toBe(true)
    const reset = vi.spyOn(h4b, 'reset')
    ;($('.privacy .delete') as HTMLButtonElement).click()
    expect(reset).toHaveBeenCalled()
  })

  it('shows consent per purpose: toggles, or the state and a button to the consent tool', async () => {
    const rules = {
      id: 'r',
      purposes: {
        persistence: { default: 'pending' as const, label: { en: 'Keep this conversation', 'pt-BR': 'Guardar' } },
        review: { default: 'pending' as const, label: 'Human review' },
      },
    }
    const open = async (manage?: () => void) => {
      document.body.innerHTML = ''
      const h4b = createH4B({
        consent: { rules, channel: false, ...(manage ? { manage } : {}) },
        plugins: [widget({ pace: 0, startOpen: true, language: 'en' })],
      })
      await h4b.start()
      const root = (document.querySelector('h4b-chat') as H4BChatElement).shadowRoot!
      return { h4b, root }
    }
    const { h4b, root } = await open()
    const toggle = root.querySelector('.privacy-toggle') as HTMLButtonElement
    expect(toggle.hidden).toBe(false) // consent on, even without a storage
    toggle.click()
    expect(root.querySelector('.privacy')!.textContent).toContain('kept only on this page')
    const boxes = [...root.querySelectorAll('.consent input')] as HTMLInputElement[]
    expect([...root.querySelectorAll('.consent label')].map((l) => l.textContent!.trim())).toEqual([
      'Keep this conversation',
      'Human review',
    ])
    boxes[0]!.checked = true
    boxes[0]!.dispatchEvent(new Event('change'))
    await h4b.consent.ready()
    expect(h4b.consent.state('persistence')).toBe('granted')
    expect((root.querySelector('.consent input') as HTMLInputElement).checked).toBe(true)

    const manage = vi.fn()
    const managed = await open(manage)
    await managed.h4b.consent.set({ review: 'denied' })
    expect([...managed.root.querySelectorAll('.consent p')].map((p) => p.textContent)).toEqual([
      'Keep this conversation: not answered',
      'Human review: not allowed',
    ])
    ;(managed.root.querySelector('.manage-consent') as HTMLButtonElement).click()
    expect(manage).toHaveBeenCalled()
  })

  it('renders the conversation with markdown for the bot and plain text for the user', async () => {
    const { h4b, $, $$ } = await mount(
      { startOpen: true, botName: 'Hex' },
      scripted(() => [{ type: 'message.delta', messageId: 'a', delta: '**Olá** <b>x</b>' }]),
    )
    expect($('header').textContent).toContain('Hex')
    type($('#chat_input'), '<i>oi</i>')
    await h4b.when('turn.status', (s) => s.phase === 'done')
    await tick()
    const bubbles = $$('.msg')
    expect(bubbles[0]!.textContent).toBe('<i>oi</i>')
    expect(bubbles[1]!.querySelector('.text')!.innerHTML).toBe('<p><strong>Olá</strong> &lt;b&gt;x&lt;/b&gt;</p>')
  })

  it('opens and closes from the launcher, remembering the choice', async () => {
    const { element, $ } = await mount()
    expect($('.window').hidden).toBe(true)
    $('.launcher').click()
    expect(element.isOpen).toBe(true)
    expect(sessionStorage.getItem('h4b-widget-open')).toBe('1')
    $('.close').click()
    expect(element.isOpen).toBe(false)
  })

  it('stays open in inline layout', async () => {
    const host = document.createElement('div')
    host.id = 'chatbot'
    document.body.append(host)
    const { element, $ } = await mount({ container: '#chatbot', layout: 'inline' })
    expect(host.contains(element)).toBe(true)
    expect(element.isOpen).toBe(true)
    expect($('.close').hidden).toBe(true)
  })

  it('greets once when the conversation is empty (recorded in history)', async () => {
    const { h4b, $$ } = await mount({ greeting: ['Olá!', 'Como posso ajudar?'] })
    await tick(5)
    expect(h4b.messages.map((m) => m.role)).toEqual(['assistant', 'assistant'])
    expect($$('.msg').map((m) => m.textContent)).toEqual(['Olá!', 'Como posso ajudar?'])
  })

  it('draws one random greeting and does not repeat the last one in this browser', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const greeting = { random: ['Oi!', ['Bom te ver.', 'Em que posso ajudar?'], 'Olá de novo!'] }
      const first = await mount({ greeting })
      await tick(5)
      expect(first.$$('.msg').map((m) => m.textContent)).toEqual(['Oi!'])
      expect(localStorage.getItem('h4b-widget-greeting')).toBe('0')
      await first.h4b.stop()
      document.body.innerHTML = ''

      const second = await mount({ greeting })
      await tick(5)
      expect(second.$$('.msg').map((m) => m.textContent)).toEqual(['Bom te ver.', 'Em que posso ajudar?'])
      expect(localStorage.getItem('h4b-widget-greeting')).toBe('1')
    } finally {
      random.mockRestore()
    }
  })

  it('sets the drawn option\'s attributes on the conversation and records the exposure', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.99)
    localStorage.setItem('h4b-widget-greeting', '0') // shown last: draws the other one
    try {
      const greeting = {
        experiment: 'welcome',
        random: [
          { text: 'A', attributes: { 'greeting.kind': 'open' } },
          { text: 'B', attributes: { 'greeting.kind': 'directed' } },
        ],
      }
      const h4b = createH4B({ plugins: [widget({ pace: 0, greeting })] })
      const exposures: unknown[] = []
      h4b.on('experiment.exposed', (e) => exposures.push(e.experiment))
      h4b.provide('transport', scripted(() => []))
      await h4b.start()
      live.push(h4b)
      await tick(5)
      expect(h4b.conversation.attributes).toEqual({ 'greeting.kind': 'directed' })
      expect(exposures).toEqual(['welcome'])
      expect(h4b.exposures.map((e) => e.attributes)).toEqual([{ 'greeting.kind': 'directed' }])
    } finally {
      random.mockRestore()
    }
  })

  it('with consent, keeps the last greeting in memory until persistence is granted', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    const rules = [{ id: 't', regions: ['*'], purposes: { persistence: { default: 'pending' as const } } }]
    try {
      const greeting = { random: ['Oi!', 'Olá!', 'E aí!'] }
      const first = createH4B({ consent: { rules, channel: false }, plugins: [widget({ pace: 0, greeting })] })
      first.provide('transport', scripted(() => []))
      await first.start()
      live.push(first)
      await tick(5)
      const shown = textOf(first.messages[0]!)
      expect(localStorage.getItem('h4b-widget-greeting')).toBeNull()

      // A new conversation in the same page does not repeat it.
      await first.reset()
      await first.stop()
      document.body.innerHTML = ''
      const second = createH4B({ consent: { rules, channel: false }, plugins: [widget({ pace: 0, greeting })] })
      second.provide('transport', scripted(() => []))
      await second.start()
      live.push(second)
      await tick(5)
      expect(textOf(second.messages[0]!)).not.toBe(shown)
      expect(localStorage.getItem('h4b-widget-greeting')).toBeNull()
    } finally {
      random.mockRestore()
    }
  })

  it('shows quick replies of the last bot message and sends their payload', async () => {
    const transport = scripted((request) =>
      request.messages.length === 1
        ? [
            { type: 'message.delta', messageId: 'a', delta: 'Escolha:' },
            { type: 'message.part', messageId: 'a', part: { type: 'data', name: 'quick_replies', value: [{ label: 'Saldo', payload: '/saldo' }] } },
          ]
        : [{ type: 'message.delta', messageId: 'b', delta: 'R$ 10' }],
    )
    const { h4b, $, $$ } = await mount({ startOpen: true }, transport)
    type($('#chat_input'), 'menu')
    await h4b.when('turn.status', (s) => s.phase === 'done')
    await tick()
    const chip = $$('.chips button')[0]!
    expect(chip.textContent).toBe('Saldo')
    chip.click()
    await h4b.when('turn.status', (s) => s.phase === 'done')
    expect((transport.requests[1]!.messages.at(-1) as any).parts).toEqual([
      { type: 'text', text: 'Saldo' },
      { type: 'data', name: 'reply_payload', value: '/saldo' },
    ])
    await tick()
    expect($$('.chips button')).toHaveLength(0)
  })

  it('suggests menu commands while typing', async () => {
    const h4b = createH4B({
      plugins: [widget({ startOpen: true }), menu({ commands: [{ action: 'late', label: 'Pedidos atrasados', slash: 'atrasados' }] })],
      actions: [{ name: 'late', description: 'Late', handler: () => 3, describeResult: (n) => `${n} atrasados` }],
    })
    await h4b.start()
    const root = document.querySelector('h4b-chat')!.shadowRoot!
    const input = root.querySelector('#chat_input') as HTMLInputElement
    input.value = '/atr'
    input.dispatchEvent(new Event('input'))
    const chip = root.querySelector('.chips button') as HTMLButtonElement
    expect(chip.textContent).toBe('Pedidos atrasados')
    chip.click()
    const status = await h4b.when('turn.status', (s) => s.phase === 'done')
    expect(status.route).toBe('direct')
  })

  it("shows 'No matching command' when the kernel drops unmatched input", async () => {
    const h4b = createH4B({ unmatched: 'drop', plugins: [widget({ startOpen: true, language: 'en' })] })
    await h4b.start()
    live.push(h4b)
    const root = document.querySelector('h4b-chat')!.shadowRoot!
    const ended = h4b.when('turn.status', (s) => s.phase === 'unmatched')
    type(root.querySelector('#chat_input') as HTMLElement, 'nothing matches')
    await ended
    const status = root.querySelector('.status') as HTMLElement
    const deadline = Date.now() + 2000
    while (status.dataset.phase !== 'unmatched' && Date.now() < deadline) await tick(10)
    expect(status.textContent).toBe('No matching command')
    expect(h4b.messages).toEqual([])
  })

  it('labels actions by who ran them and paces bot messages that arrive together', async () => {
    vi.useFakeTimers()
    const transport = scripted(() => [
      { type: 'message.delta', messageId: 'a', delta: 'um' },
      { type: 'message.end', messageId: 'a' },
      { type: 'message.delta', messageId: 'b', delta: 'dois' },
      { type: 'message.end', messageId: 'b' },
    ])
    const h4b = createH4B({
      plugins: [widget({ startOpen: true, pace: 500 })],
      actions: [{ name: 'ping', description: 'Ping', handler: () => 'pong' }],
    })
    h4b.provide('transport', transport)
    await h4b.start()
    const root = document.querySelector('h4b-chat')!.shadowRoot!
    await h4b.runAction('ping', {}, { origin: 'agent' })
    await vi.advanceTimersByTimeAsync(20)
    expect(root.querySelector('.action')!.textContent).toContain('ping')
    expect(root.querySelector('.action')!.textContent).toContain('external agent')

    void h4b.ask('oi')
    await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(20)
    const visible = () => [...root.querySelectorAll('.msg.assistant:not(.pending):not([hidden])')].map((e) => e.textContent)
    expect(visible()).toEqual(['um'])
    await vi.advanceTimersByTimeAsync(600)
    expect(visible()).toEqual(['um', 'dois'])
    vi.useRealTimers()
  })

  it('shows voice controls only when a voice service exists', async () => {
    const { $ } = await mount()
    expect($('#speech_button').hidden).toBe(true)

    document.body.innerHTML = ''
    const listeners = new Set<() => void>()
    let state = { supported: { stt: true, tts: true }, mode: 'push-to-talk', listening: false, speaking: false, partial: '', output: 'auto' }
    const voice = {
      getState: () => state,
      subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
      listen: vi.fn(async () => {
        state = { ...state, listening: true, partial: 'mostra' }
        listeners.forEach((l) => l())
      }),
      stop: vi.fn(),
      toggle: vi.fn(),
      setOutput: vi.fn(),
      cancelSpeech: vi.fn(),
    }
    const h4b = createH4B({ plugins: [widget({ startOpen: true })] })
    await h4b.start()
    // Provided after the widget mounted (e.g. plugin order): controls still appear.
    h4b.provide('voice' as never, voice as never)
    const root = document.querySelector('h4b-chat')!.shadowRoot!
    const mic = root.querySelector('#speech_button') as HTMLButtonElement
    expect(mic.hidden).toBe(false)
    mic.setPointerCapture = vi.fn(() => {
      throw new DOMException('No active pointer', 'NotFoundError')
    })
    mic.dispatchEvent(new Event('pointerdown'))
    await tick()
    expect(voice.listen).toHaveBeenCalledWith({ until: 'stop' })
    expect(root.querySelector('.partial')!.textContent).toBe('“mostra”')
    mic.dispatchEvent(new Event('pointerup'))
    expect(voice.stop).toHaveBeenCalled()
    ;(root.querySelector('.speaker') as HTMLButtonElement).click()
    expect(voice.setOutput).toHaveBeenCalledWith('text')
  })

  it('tells the user why listening failed, by error code', async () => {
    document.body.innerHTML = ''
    const listeners = new Set<() => void>()
    let state: Record<string, unknown> = { supported: { stt: true, tts: false }, mode: 'push-to-talk', listening: false, speaking: false, partial: '', output: 'auto' }
    const update = (patch: Record<string, unknown>) => {
      state = { ...state, ...patch }
      listeners.forEach((l) => l())
    }
    const voice = {
      getState: () => state,
      subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
      listen: vi.fn(),
      stop: vi.fn(),
      toggle: vi.fn(),
      setOutput: vi.fn(),
      cancelSpeech: vi.fn(),
    }
    const h4b = createH4B({ plugins: [widget({ startOpen: true, language: 'en', strings: { micDenied: 'Unblock the mic' } })] })
    await h4b.start()
    h4b.provide('voice' as never, voice as never)
    const partial = document.querySelector('h4b-chat')!.shadowRoot!.querySelector('.partial')!

    update({ error: { code: 'not-allowed' } })
    expect(partial.textContent).toBe('Unblock the mic')
    update({ error: { code: 'service-not-allowed' } })
    expect(partial.textContent).toContain('dictation')
    update({ error: { code: 'unknown' } })
    expect(partial.textContent).toBe('Voice is not available right now.')
    // Speaking failed: the microphone is not blamed.
    update({ error: { code: 'not-allowed', stage: 'listen' } })
    expect(partial.textContent).toBe('Unblock the mic')
    update({ error: { code: 'output-blocked', stage: 'speak' } })
    expect(partial.textContent).toContain('Tap the page')
    update({ error: { code: 'synthesis-failed', stage: 'speak' } })
    expect(partial.textContent).toContain('as text')
    update({ listening: true, error: undefined })
    expect(partial.textContent).toBe('Listening…')
    update({ listening: false })
    expect(partial.textContent).toBe('')
  })

  it('tells the user about the noise check, a noisy room and the fallback to push-to-talk', async () => {
    document.body.innerHTML = ''
    const listeners = new Set<() => void>()
    let state: Record<string, unknown> = { supported: { stt: true, tts: false }, mode: 'hands-free', listening: false, speaking: false, partial: '', output: 'auto' }
    const update = (patch: Record<string, unknown>) => {
      state = { ...state, ...patch }
      listeners.forEach((l) => l())
    }
    const voice = {
      getState: () => state,
      subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
      listen: vi.fn(),
      stop: vi.fn(),
      toggle: vi.fn(),
      setOutput: vi.fn(),
      cancelSpeech: vi.fn(),
    }
    const h4b = createH4B({ plugins: [widget({ startOpen: true, language: 'en' })] })
    await h4b.start()
    h4b.provide('voice' as never, voice as never)
    const root = document.querySelector('h4b-chat')!.shadowRoot!
    const partial = root.querySelector('.partial')!
    const mic = root.querySelector('#speech_button')!

    update({ checkingNoise: true })
    expect(partial.textContent).toBe('Checking the background noise…')
    expect(mic.getAttribute('aria-busy')).toBe('true')
    update({ checkingNoise: false, listening: true, noise: { verdict: 'quiet' } })
    expect(partial.textContent).toBe('Listening…')
    expect(partial.classList.contains('noisy')).toBe(false)
    update({ noise: { verdict: 'noisy' } })
    expect(partial.textContent).toContain('noisy around you')
    expect(partial.classList.contains('noisy')).toBe(true)
    // What the user says still wins.
    update({ partial: 'oi' })
    expect(partial.textContent).toBe('“oi”')
    update({ listening: false, partial: '', mode: 'push-to-talk', noise: { verdict: 'too-noisy' }, noiseFallback: true })
    expect(partial.textContent).toBe('Too noisy for hands-free. Hold the mic to talk.')
    expect(mic.getAttribute('aria-busy')).toBe('false')
    // A listening error is more urgent than the noise.
    update({ error: { code: 'not-allowed' } })
    expect(partial.classList.contains('failed')).toBe(true)
    expect(partial.textContent).not.toContain('noisy')
    update({ error: undefined, noiseFallback: false })
    expect(partial.textContent).toBe('')
  })
})

describe('<h4b-chat> media', () => {
  it('attaches pasted files with the typed text as the question', async () => {
    const attach = vi.fn()
    const h4b = createH4B({ plugins: [widget({ startOpen: true })] })
    await h4b.start()
    const root = document.querySelector('h4b-chat')!.shadowRoot!
    expect((root.querySelector('.attach') as HTMLElement).hidden).toBe(true)
    h4b.provide('files' as never, { attach, pick: vi.fn() } as never)
    expect((root.querySelector('.attach') as HTMLElement).hidden).toBe(false)
    const input = root.querySelector('#chat_input') as HTMLInputElement
    input.value = 'o que é isto?'
    const file = new File(['x'], 'a.png', { type: 'image/png' })
    const paste = new Event('paste', { cancelable: true }) as any
    paste.clipboardData = { files: [file] }
    input.dispatchEvent(paste)
    expect(attach).toHaveBeenCalledWith([file], 'o que é isto?')
    expect(input.value).toBe('')
  })

  it('opens a camera preview and captures', async () => {
    const camera = { getState: () => ({ supported: true }), open: vi.fn(async () => {}), close: vi.fn(), capture: vi.fn(async () => {}) }
    const h4b = createH4B({ plugins: [widget({ startOpen: true })] })
    h4b.provide('camera' as never, camera as never)
    await h4b.start()
    const root = document.querySelector('h4b-chat')!.shadowRoot!
    ;(root.querySelector('.cam') as HTMLButtonElement).click()
    await tick()
    expect((root.querySelector('.camera') as HTMLElement).hidden).toBe(false)
    expect(camera.open).toHaveBeenCalledWith(root.querySelector('.camera video'))
    ;(root.querySelector('.snap') as HTMLButtonElement).click()
    await tick()
    expect(camera.capture).toHaveBeenCalled()
    expect(camera.close).toHaveBeenCalled()
    expect((root.querySelector('.camera') as HTMLElement).hidden).toBe(true)
  })
})

describe('<h4b-chat> rich content', () => {
  it('renders the built-in gallery and custom renderers, skipping unsafe URLs', async () => {
    const transport = scripted(() => [
      { type: 'message.delta', messageId: 'a', delta: 'Veja:' },
      { type: 'ui.surface', messageId: 'a', component: 'gallery', payload: { title: 'Fotos', images: ['https://x.test/1.jpg', 'javascript:alert(1)'] } },
      { type: 'ui.surface', messageId: 'a', component: 'price', payload: { value: 10 } },
    ])
    const h4b = createH4B({
      plugins: [widget({ startOpen: true, renderers: { price: ({ value }) => Object.assign(document.createElement('strong'), { textContent: `R$ ${value}` }) } })],
    })
    h4b.provide('transport', transport)
    await h4b.start()
    await h4b.ask('fotos')
    await tick()
    const bubble = document.querySelector('h4b-chat')!.shadowRoot!.querySelector('.msg.assistant')!
    expect(bubble.querySelector('figcaption')!.textContent).toBe('Fotos')
    expect([...bubble.querySelectorAll('.gallery img')].map((i) => i.getAttribute('src'))).toEqual(['https://x.test/1.jpg'])
    expect(bubble.querySelector('strong')!.textContent).toBe('R$ 10')
  })
})


describe('<h4b-chat> sources', () => {
  const sourcesReply = () => [
    { type: 'message.part', messageId: 'a', part: { type: 'source', id: 'c1', title: 'Autotrac <b>', url: 'https://example.com/autotrac#cap-1', trail: ['Autotrac', 'Cap. 1'], excerpt: 'Trecho <i>' } },
    { type: 'message.part', messageId: 'a', part: { type: 'source', id: 'c2', title: 'Relativa', url: '/cases/x' } },
    { type: 'message.part', messageId: 'a', part: { type: 'source', id: 'c3', title: 'Só consultada' } },
    { type: 'message.delta', messageId: 'a', delta: '**Autotrac** rastreia. Usa [docs](https://example.com).' },
    {
      type: 'message.citations',
      messageId: 'a',
      citations: [
        { start: 0, end: 22, sourceIds: ['c2'] },
        { start: 0, end: 22, sourceIds: ['c1', 'ghost'] },
      ],
    },
  ]

  it('numbers references in the text and lists cited, then consulted, sources as plain text', async () => {
    const { h4b, $ } = await mount({ startOpen: true }, scripted(sourcesReply))
    await h4b.ask('o que é a Autotrac?')
    await tick()
    const bubble = $('.msg.assistant')
    const text = bubble.querySelector('.text')!
    expect(text.innerHTML).toContain('<strong>Autotrac</strong> rastreia.<sup class="cite"')
    expect([...text.querySelectorAll('.cite [data-source]')].map((r) => [r.getAttribute('data-source'), r.textContent])).toEqual([
      ['c2', '1'],
      ['c1', '2'],
    ])
    // A relative URL is never a link; an absolute one opens in a new tab.
    expect(text.querySelector('[data-source="c2"]')!.tagName).toBe('BUTTON')
    const link = text.querySelector('a[data-source="c1"]')!
    expect(link.getAttribute('href')).toBe('https://example.com/autotrac#cap-1')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(text.querySelector('a[href="https://example.com"]')!.textContent).toBe('docs')
    const sources = bubble.querySelector('.sources')!
    expect([...sources.querySelectorAll('ol li > :first-child')].map((e) => e.textContent)).toEqual(['Relativa', 'Autotrac <b>'])
    expect(sources.querySelector('ol li:nth-child(2) .trail')!.textContent).toBe('Autotrac › Cap. 1')
    expect(sources.querySelector('ol li:nth-child(2)')!.getAttribute('title')).toBe('Trecho <i>')
    expect(sources.querySelector('b, i')).toBeNull()
    expect([...sources.querySelectorAll('ul.consulted li')].map((e) => e.textContent)).toEqual(['Só consultada'])
  })

  it('shows consulted sources before the text arrives', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const transport: Transport = {
      name: 'slow',
      async *run() {
        yield { type: 'message.part', messageId: 'a', part: { type: 'source', id: 'c1', title: 'Autotrac' } }
        await gate
        yield { type: 'message.delta', messageId: 'a', delta: 'Pronto.' }
      },
    }
    const { h4b, $ } = await mount({ startOpen: true }, transport as never)
    const pending = h4b.ask('oi')
    await vi.waitFor(() => expect($('.msg.assistant .sources')?.textContent).toContain('Autotrac'))
    expect(($('.msg.assistant .text') as HTMLElement).hidden).toBe(true)
    release()
    await pending
  })

  it('runs the configured action instead of following the link', async () => {
    const open = vi.fn((_args: unknown) => ({ ok: true }))
    const { h4b, $ } = await mount({ startOpen: true, sources: { action: 'open_source' } }, scripted(sourcesReply))
    h4b.actions.register({ name: 'open_source', description: 'Opens a source', handler: open })
    await h4b.ask('o que é a Autotrac?')
    await tick()
    const reference = $('.msg.assistant .text [data-source="c1"]')
    expect(reference.tagName).toBe('BUTTON')
    reference.click()
    await vi.waitFor(() => expect(open).toHaveBeenCalled())
    expect(open.mock.calls[0]![0]).toEqual({ id: 'c1', title: 'Autotrac <b>', url: 'https://example.com/autotrac#cap-1', trail: ['Autotrac', 'Cap. 1'], messageId: 'a' })
  })

  it('hides sources with sources: false', async () => {
    const { h4b, $ } = await mount({ startOpen: true, sources: false }, scripted(sourcesReply))
    await h4b.ask('o que é a Autotrac?')
    expect($('.msg.assistant .cite')).toBeNull()
    expect($('.msg.assistant .source-list')).toBeNull()
  })
})

describe('<h4b-chat> rich parts are stable', () => {
  it('keeps rendered components while the text of the same message keeps changing', async () => {
    const created = vi.fn(() => document.createElement('section'))
    const transport = scripted(() => [
      { type: 'message.start', messageId: 'a' },
      { type: 'ui.surface', messageId: 'a', component: 'app', payload: {} },
      { type: 'message.delta', messageId: 'a', delta: 'um ' },
      { type: 'message.delta', messageId: 'a', delta: 'dois' },
      { type: 'message.end', messageId: 'a' },
    ])
    const h4b = createH4B({ plugins: [widget({ startOpen: true, renderers: { app: created } })] })
    h4b.provide('transport', transport)
    await h4b.start()
    await h4b.ask('x')
    await tick()
    const bubble = document.querySelector('h4b-chat')!.shadowRoot!.querySelector('.msg.assistant')!
    expect(created).toHaveBeenCalledOnce()
    expect(bubble.querySelectorAll('section')).toHaveLength(1)
    expect(bubble.querySelector('.text')!.textContent).toBe('um dois')
  })
})


describe('<h4b-chat> queued messages', () => {
  it('shows messages sent during a running turn right away, dimmed', async () => {
    let release!: () => void
    const transport: any = {
      name: 'slow',
      async *run() {
        await new Promise<void>((r) => (release = r))
        yield { type: 'message.delta', messageId: `m${Math.random()}`, delta: 'ok' }
      },
    }
    const { h4b, $, $$ } = await mount({ startOpen: true }, transport)
    h4b.setInput({ whileBusy: 'queue' })
    type($('#chat_input'), 'primeira')
    await tick(5)
    type($('#chat_input'), 'segunda')
    await tick(5)
    expect($$('.msg.queued').map((e) => e.textContent)).toEqual(['segunda'])
    release()
    await tick(10)
    release()
    await h4b.when('turn.status', (s) => s.phase === 'done' && textOf(s.signal!.parts) === 'segunda')
    await tick()
    expect($$('.msg.queued')).toHaveLength(0)
    expect($$('.msg.user').map((e) => e.textContent)).toEqual(['primeira', 'segunda'])
  })

  it('marks a reply cut short by an interruption', async () => {
    const transport: any = {
      name: 'hanging',
      async *run(_request: TurnRequest, signal: AbortSignal) {
        yield { type: 'message.delta', messageId: 'a1', delta: 'começando' }
        await new Promise((r) => signal.addEventListener('abort', r))
      },
    }
    const { h4b, $ } = await mount({ startOpen: true }, transport)
    h4b.send('oi')
    await h4b.when('stimulus', ({ stimulus }) => stimulus.type === 'message.delta')
    await h4b.interrupt()
    await tick()
    const reply = $('.msg.assistant')
    expect(reply.classList.contains('interrupted')).toBe(true)
    expect(reply.title).toBe('Interrupted')
  })
})

describe('composer focus', () => {
  function inputOf(element: H4BChatElement) {
    return element.shadowRoot!.querySelector('#chat_input') as HTMLInputElement
  }

  it('focuses the composer when the window opens', async () => {
    const closed = await mount({ autofocus: true })
    expect(closed.element.isOpen).toBe(false)
    expect(closed.element.shadowRoot!.activeElement).toBeNull()
    closed.element.setOpen(true)
    expect(closed.element.shadowRoot!.activeElement).toBe(inputOf(closed.element))

    document.body.innerHTML = ''
    const open = await mount({ startOpen: true, autofocus: { onLoad: true } })
    expect(open.element.shadowRoot!.activeElement).toBe(inputOf(open.element))
  })

  it('leaves the composer alone when the switches are off', async () => {
    const { element } = await mount({ startOpen: true })
    expect(element.shadowRoot!.activeElement).toBeNull()
    element.setOpen(false)
    element.setOpen(true)
    expect(element.shadowRoot!.activeElement).toBeNull()
  })

  it('focuses the composer on a click anywhere, and keeps controls and selections', async () => {
    const { element, $ } = await mount({ startOpen: true, autofocus: { onClick: true } })
    const input = inputOf(element)
    const focus = vi.spyOn(input, 'focus')
    const note = document.createElement('p')
    note.textContent = 'nota'
    document.body.append(note)
    click(note)
    expect(focus).toHaveBeenCalled()

    input.blur()
    focus.mockClear()
    click($('form button[type="submit"]'))
    expect(focus).not.toHaveBeenCalled()

    click($('.log'))
    expect(focus).toHaveBeenCalled()
  })

  it('does not open or focus a closed window when the page is clicked', async () => {
    const { element } = await mount({ autofocus: { onLoad: true, onClick: true } })
    const note = document.createElement('p')
    note.textContent = 'nota'
    document.body.append(note)
    click(note)
    expect(element.isOpen).toBe(false)
    expect(element.shadowRoot!.activeElement).toBeNull()
  })
})

describe('<h4b-chat> cues', () => {
  it('mirrors cues as data attributes on the element and removes them with the service', async () => {
    const transport = scripted(() => [
      { type: 'ui.effect', name: 'cues', value: { tone: { value: 'confuso', level: 2 } } },
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'hã?' },
      { type: 'message.end', messageId: 'm1' },
    ])
    const { h4b, element } = await mount({}, transport)
    expect(element.hasAttribute('data-cue-tone')).toBe(false)
    const remove = await h4b.use(cues({ channels: { tone: { values: ['neutro', 'confuso'], default: 'neutro', repeat: { confuso: { levels: [2] } } } } }))
    expect(element.getAttribute('data-cue-tone')).toBe('neutro')
    expect(element.getAttribute('data-cue-tone-level')).toBe('1')
    await h4b.send('oi')
    await vi.waitFor(() => expect(element.getAttribute('data-cue-tone')).toBe('confuso'))
    expect(element.getAttribute('data-cue-tone-level')).toBe('2')
    await remove()
    expect(element.hasAttribute('data-cue-tone')).toBe(false)
    expect(element.hasAttribute('data-cue-tone-level')).toBe(false)
  })
})

describe('<h4b-chat> media parts', () => {
  it('renders alt, width, height, plain-text caption and replaces image parts with the same id', async () => {
    const transport = scripted(() => [
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Aqui está.' },
      {
        type: 'message.part',
        messageId: 'm1',
        part: {
          type: 'image',
          id: 'img-1',
          mimeType: 'image/png',
          source: { kind: 'url', url: 'https://cdn.example.com/old.png' },
          alt: 'Old chart',
          width: 400,
          height: 300,
        },
      },
      {
        type: 'message.part',
        messageId: 'm1',
        part: {
          type: 'image',
          id: 'img-1',
          mimeType: 'image/png',
          source: { kind: 'url', url: 'https://cdn.example.com/new.png' },
          alt: 'Updated chart',
          caption: '<b>Q4</b> summary',
          width: 800,
          height: 600,
        },
      },
      { type: 'message.end', messageId: 'm1' },
    ])
    const { h4b, $$ } = await mount({}, transport)
    await h4b.ask('mostrar')
    await vi.waitFor(() => expect($$('.msg.assistant img').length).toBe(1))
    const img = $$('.msg.assistant img')[0] as HTMLImageElement
    expect(img.src).toBe('https://cdn.example.com/new.png')
    expect(img.alt).toBe('Updated chart')
    expect(img.width).toBe(800)
    expect(img.height).toBe(600)
    const caption = $$('.msg.assistant figcaption')[0]
    expect(caption?.textContent).toBe('<b>Q4</b> summary')
    expect(caption?.querySelector('b')).toBeNull()
  })
})
