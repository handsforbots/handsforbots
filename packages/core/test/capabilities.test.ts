import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyDeviceTier,
  matchesDevice,
  readDeviceCapabilities,
  selectByDevice,
  type CapabilityChoice,
  type DeviceCapabilities,
} from '../src/index.js'

const baseInfo = (overrides: Partial<Omit<DeviceCapabilities, 'tier'>> = {}): Omit<DeviceCapabilities, 'tier'> => ({
  mobile: false,
  webGpu: false,
  wasm: true,
  sharedArrayBuffer: true,
  audioWorklet: true,
  ...overrides,
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('classifyDeviceTier', () => {
  it('returns low when saveData is true, even on high-spec desktop', () => {
    expect(classifyDeviceTier(baseInfo({ memoryGb: 16, cores: 12, webGpu: true, saveData: true }))).toBe('low')
  })

  it('classifies mobile devices conservatively', () => {
    // iOS Safari: memoryGb is undefined
    expect(classifyDeviceTier(baseInfo({ mobile: true, memoryGb: undefined, cores: 6 }))).toBe('low')
    // Low-RAM Android
    expect(classifyDeviceTier(baseInfo({ mobile: true, memoryGb: 4, cores: 8 }))).toBe('low')
    // High-RAM but low-core mobile
    expect(classifyDeviceTier(baseInfo({ mobile: true, memoryGb: 8, cores: 4 }))).toBe('low')
    // Flagship mobile reaches medium, never high
    expect(classifyDeviceTier(baseInfo({ mobile: true, memoryGb: 8, cores: 8, webGpu: true }))).toBe('medium')
  })

  it('classifies desktop devices into low, medium, and high', () => {
    expect(classifyDeviceTier(baseInfo({ memoryGb: 2, cores: 8, webGpu: true }))).toBe('low')
    expect(classifyDeviceTier(baseInfo({ memoryGb: 4, cores: 4, webGpu: false }))).toBe('medium')
    expect(classifyDeviceTier(baseInfo({ memoryGb: 8, cores: 4, webGpu: false }))).toBe('high')
    expect(classifyDeviceTier(baseInfo({ memoryGb: undefined, cores: 8 }))).toBe('high')
    expect(classifyDeviceTier(baseInfo({ memoryGb: undefined, cores: undefined }))).toBe('high')
    expect(classifyDeviceTier(baseInfo({ memoryGb: undefined, cores: 4, webGpu: false }))).toBe('medium')
    expect(classifyDeviceTier(baseInfo({ memoryGb: 4, cores: 4, webGpu: true }))).toBe('high')
  })
})

describe('readDeviceCapabilities', () => {
  it('works safely when browser globals are absent (SSR / Node)', () => {
    vi.stubGlobal('navigator', undefined)
    vi.stubGlobal('WebAssembly', undefined)
    vi.stubGlobal('SharedArrayBuffer', undefined)
    vi.stubGlobal('AudioWorkletNode', undefined)

    const caps = readDeviceCapabilities()
    expect(caps).toEqual({
      memoryGb: undefined,
      cores: undefined,
      mobile: false,
      platform: undefined,
      webGpu: false,
      wasm: false,
      sharedArrayBuffer: false,
      audioWorklet: false,
      saveData: undefined,
      effectiveType: undefined,
      tier: 'high',
    })
  })

  it('reads browser navigator and feature globals', () => {
    vi.stubGlobal('navigator', {
      deviceMemory: 4,
      hardwareConcurrency: 6,
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile',
      platform: 'Linux armv8l',
      gpu: {},
      connection: { saveData: false, effectiveType: '4g' },
    })
    vi.stubGlobal('AudioWorkletNode', class {})

    const caps = readDeviceCapabilities()
    expect(caps.memoryGb).toBe(4)
    expect(caps.cores).toBe(6)
    expect(caps.mobile).toBe(true)
    expect(caps.platform).toBe('Linux armv8l')
    expect(caps.webGpu).toBe(true)
    expect(caps.audioWorklet).toBe(true)
    expect(caps.saveData).toBe(false)
    expect(caps.effectiveType).toBe('4g')
    expect(caps.tier).toBe('low')
  })

  it('detects iPadOS (MacIntel with touch points) as mobile', () => {
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    })
    const caps = readDeviceCapabilities()
    expect(caps.mobile).toBe(true)
    expect(caps.tier).toBe('low')
  })

  it('applies overrides and recomputes tier unless tier is explicitly overridden', () => {
    vi.stubGlobal('navigator', { deviceMemory: 16, hardwareConcurrency: 12, userAgent: 'Desktop' })
    const downgraded = readDeviceCapabilities({ mobile: true, memoryGb: 4 })
    expect(downgraded.tier).toBe('low')

    const forced = readDeviceCapabilities({ mobile: true, memoryGb: 4, tier: 'high' })
    expect(forced.tier).toBe('high')
  })
})

describe('matchesDevice', () => {
  const highDesktop = readDeviceCapabilities({
    memoryGb: 16,
    cores: 8,
    mobile: false,
    webGpu: true,
    saveData: false,
  })
  const iosSafari = readDeviceCapabilities({
    memoryGb: undefined,
    cores: 6,
    mobile: true,
    webGpu: false,
    saveData: false,
  })
  const saveDataDesktop = readDeviceCapabilities({
    memoryGb: 16,
    cores: 8,
    mobile: false,
    webGpu: true,
    saveData: true,
  })

  it('returns true when no requirement is provided', () => {
    expect(matchesDevice(iosSafari)).toBe(true)
  })

  it('checks minTier, minMemoryGb, minCores, allowMobile, requireWebGpu, allowSaveData, maxSizeBytes, and when', () => {
    expect(matchesDevice(highDesktop, { minTier: 'high', minMemoryGb: 8, minCores: 8, requireWebGpu: true })).toBe(true)
    expect(matchesDevice(iosSafari, { minTier: 'medium' })).toBe(false)
    // iOS Safari has undefined memoryGb: rejected for minMemoryGb > 2, allowed for <= 2
    expect(matchesDevice(iosSafari, { minMemoryGb: 4 })).toBe(false)
    expect(matchesDevice(iosSafari, { minMemoryGb: 2 })).toBe(true)
    expect(matchesDevice(iosSafari, { allowMobile: false })).toBe(false)
    expect(matchesDevice(highDesktop, { allowMobile: false })).toBe(true)
    expect(matchesDevice(iosSafari, { requireWebGpu: true })).toBe(false)
    expect(matchesDevice(saveDataDesktop, { allowSaveData: false })).toBe(false)
    expect(matchesDevice(saveDataDesktop, { allowSaveData: true })).toBe(true)
    expect(matchesDevice(highDesktop, { maxSizeBytes: 50_000_000 }, 80_000_000)).toBe(false)
    expect(matchesDevice(highDesktop, { maxSizeBytes: 50_000_000 }, 30_000_000)).toBe(true)
    expect(matchesDevice(highDesktop, { when: (d) => d.wasm && !d.mobile })).toBe(true)
    expect(matchesDevice(iosSafari, { when: (d) => !d.mobile })).toBe(false)
  })
})

describe('selectByDevice', () => {
  type FakeProvider = { name: string; size?: number }

  it('filters choices by device capabilities, keeps plain and required items, and preserves order', () => {
    const heavyLocal: FakeProvider = { name: 'heavy-local', size: 120_000_000 }
    const lightLocal: FakeProvider = { name: 'light-local', size: 15_000_000 }
    const cloud: FakeProvider = { name: 'cloud' }
    const browser: FakeProvider = { name: 'browser' }

    const choices: (FakeProvider | CapabilityChoice<FakeProvider>)[] = [
      { provider: heavyLocal, require: { minTier: 'high', allowMobile: false, maxSizeBytes: 150_000_000 } },
      { provider: lightLocal, require: { minTier: 'medium', maxSizeBytes: 20_000_000 } },
      { provider: cloud, required: true, require: { minTier: 'high' } },
      browser,
    ]

    const desktop = readDeviceCapabilities({ memoryGb: 16, cores: 8, mobile: false, webGpu: true, saveData: false })
    expect(selectByDevice(choices, desktop).map((p) => p.name)).toEqual([
      'heavy-local',
      'light-local',
      'cloud',
      'browser',
    ])

    const mobileLow = readDeviceCapabilities({ memoryGb: undefined, cores: 4, mobile: true, webGpu: false })
    expect(selectByDevice(choices, mobileLow).map((p) => p.name)).toEqual(['cloud', 'browser'])

    // Explicit sizeBytes on choice overrides provider.size
    const capped = selectByDevice(
      [{ provider: lightLocal, sizeBytes: 50_000_000, require: { maxSizeBytes: 20_000_000 } }],
      desktop,
    )
    expect(capped).toEqual([])
  })
})
