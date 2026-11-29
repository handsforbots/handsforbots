export type DeviceTier = 'low' | 'medium' | 'high'

export type DeviceCapabilities = {
  memoryGb?: number
  cores?: number
  mobile: boolean
  platform?: string
  webGpu: boolean
  wasm: boolean
  sharedArrayBuffer: boolean
  audioWorklet: boolean
  saveData?: boolean
  effectiveType?: string
  tier: DeviceTier
}

export type DeviceRequirement = {
  minMemoryGb?: number
  minCores?: number
  minTier?: DeviceTier
  maxSizeBytes?: number
  allowMobile?: boolean
  requireWebGpu?: boolean
  allowSaveData?: boolean
  when?: (device: DeviceCapabilities) => boolean
}

export type CapabilityChoice<T> = {
  provider: T
  require?: DeviceRequirement
  /** Always include this provider regardless of device capabilities. */
  required?: boolean
  /** Explicit size in bytes used for `maxSizeBytes` checks (falls back to `provider.size`). */
  sizeBytes?: number
}

const TIER_RANK: Record<DeviceTier, number> = {
  low: 0,
  medium: 1,
  high: 2,
}

type NavigatorLike = {
  deviceMemory?: unknown
  hardwareConcurrency?: unknown
  userAgent?: unknown
  platform?: unknown
  maxTouchPoints?: unknown
  gpu?: unknown
  userAgentData?: { mobile?: unknown; platform?: unknown }
  connection?: { saveData?: unknown; effectiveType?: unknown }
}

const MOBILE_UA = /Android|iPhone|iPad|iPod|Mobile|webOS|BlackBerry|IEMobile|Opera Mini/i

/**
 * Classifies a device into a conservative capability tier. Mobile devices
 * (especially iOS Safari, where `deviceMemory` is hidden) are treated
 * conservatively to avoid out-of-memory tab crashes.
 */
export function classifyDeviceTier(info: Omit<DeviceCapabilities, 'tier'>): DeviceTier {
  const { memoryGb, cores, mobile, webGpu, saveData } = info
  if (
    saveData === true ||
    (mobile && (memoryGb === undefined || memoryGb <= 4 || (cores !== undefined && cores <= 4))) ||
    (!mobile && memoryGb !== undefined && memoryGb <= 2)
  ) {
    return 'low'
  }
  if (
    !mobile &&
    ((memoryGb !== undefined && memoryGb >= 8) ||
      (memoryGb === undefined && (cores === undefined || cores >= 8)) ||
      webGpu)
  ) {
    return 'high'
  }
  return 'medium'
}

/**
 * Reads runtime device capabilities safely across browser, SSR, Node, React
 * Native, and Electron environments. Pass `overrides` to supply exact hardware
 * facts from a native bridge or test.
 */
export function readDeviceCapabilities(overrides?: Partial<DeviceCapabilities>): DeviceCapabilities {
  const root = globalThis as {
    navigator?: NavigatorLike
    WebAssembly?: { instantiate?: unknown }
    SharedArrayBuffer?: unknown
    AudioWorkletNode?: unknown
  }
  const nav = root.navigator

  const memoryGb =
    typeof nav?.deviceMemory === 'number' && Number.isFinite(nav.deviceMemory) && nav.deviceMemory > 0
      ? nav.deviceMemory
      : undefined
  const cores =
    typeof nav?.hardwareConcurrency === 'number' &&
    Number.isFinite(nav.hardwareConcurrency) &&
    nav.hardwareConcurrency > 0
      ? nav.hardwareConcurrency
      : undefined
  const ua = typeof nav?.userAgent === 'string' ? nav.userAgent : ''
  const rawPlatform = typeof nav?.platform === 'string' && nav.platform ? nav.platform : undefined
  const uaPlatform =
    typeof nav?.userAgentData?.platform === 'string' && nav.userAgentData.platform
      ? nav.userAgentData.platform
      : undefined
  const touchMac = rawPlatform === 'MacIntel' && typeof nav?.maxTouchPoints === 'number' && nav.maxTouchPoints > 1
  const mobile =
    typeof nav?.userAgentData?.mobile === 'boolean'
      ? nav.userAgentData.mobile
      : MOBILE_UA.test(ua) || touchMac
  const platform = uaPlatform ?? rawPlatform
  const webGpu = !!nav?.gpu
  const wasm =
    typeof root.WebAssembly === 'object' &&
    root.WebAssembly !== null &&
    typeof root.WebAssembly.instantiate === 'function'
  const sharedArrayBuffer = typeof root.SharedArrayBuffer === 'function'
  const audioWorklet = typeof root.AudioWorkletNode === 'function'
  const saveData = typeof nav?.connection?.saveData === 'boolean' ? nav.connection.saveData : undefined
  const effectiveType =
    typeof nav?.connection?.effectiveType === 'string' ? nav.connection.effectiveType : undefined

  const base: Omit<DeviceCapabilities, 'tier'> = {
    memoryGb,
    cores,
    mobile,
    platform,
    webGpu,
    wasm,
    sharedArrayBuffer,
    audioWorklet,
    saveData,
    effectiveType,
  }
  const merged: Omit<DeviceCapabilities, 'tier'> = { ...base, ...overrides }
  const tier = overrides?.tier ?? classifyDeviceTier(merged)
  return { ...merged, tier }
}

/** Returns whether `device` satisfies `requirement` (and `maxSizeBytes` against `sizeBytes`). */
export function matchesDevice(
  device: DeviceCapabilities,
  requirement?: DeviceRequirement,
  sizeBytes?: number,
): boolean {
  if (!requirement) return true
  if (requirement.minTier !== undefined && TIER_RANK[device.tier] < TIER_RANK[requirement.minTier]) return false
  if (requirement.minMemoryGb !== undefined) {
    if (device.memoryGb !== undefined) {
      if (device.memoryGb < requirement.minMemoryGb) return false
    } else if (device.mobile && requirement.minMemoryGb > 2) {
      return false
    }
  }
  if (requirement.minCores !== undefined && device.cores !== undefined && device.cores < requirement.minCores) {
    return false
  }
  if (requirement.allowMobile === false && device.mobile) return false
  if (requirement.requireWebGpu && !device.webGpu) return false
  if (requirement.allowSaveData === false && device.saveData === true) return false
  if (requirement.maxSizeBytes !== undefined && sizeBytes !== undefined && sizeBytes > requirement.maxSizeBytes) {
    return false
  }
  if (requirement.when && !requirement.when(device)) return false
  return true
}

const isCapabilityChoice = <T>(item: T | CapabilityChoice<T>): item is CapabilityChoice<T> =>
  typeof item === 'object' && item !== null && 'provider' in item

/**
 * Filters and unwraps a preference-ordered list of providers or capability
 * choices for `device` (defaults to `readDeviceCapabilities()`). Plain items
 * and choices with `required: true` are always kept.
 */
export function selectByDevice<T>(
  choices: readonly (T | CapabilityChoice<T>)[],
  device?: DeviceCapabilities,
): T[] {
  const resolved = device ?? readDeviceCapabilities()
  const selected: T[] = []
  for (const item of choices) {
    if (!isCapabilityChoice(item)) {
      selected.push(item)
      continue
    }
    if (item.required) {
      selected.push(item.provider)
      continue
    }
    const providerSize =
      typeof item.provider === 'object' &&
      item.provider !== null &&
      'size' in item.provider &&
      typeof (item.provider as { size?: unknown }).size === 'number'
        ? (item.provider as { size: number }).size
        : undefined
    const sizeBytes = item.sizeBytes ?? providerSize
    if (matchesDevice(resolved, item.require, sizeBytes)) {
      selected.push(item.provider)
    }
  }
  return selected
}
