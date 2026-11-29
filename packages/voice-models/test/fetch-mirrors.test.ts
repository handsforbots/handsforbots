import { describe, expect, it, vi } from 'vitest'
import {
  fetchModel,
  huggingFace,
  orderModelSources,
  sourceUrls,
  type ModelCache,
} from '../src/index.js'

const encode = (text: string) => new TextEncoder().encode(text)

function memoryCache(): ModelCache & { store: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>()
  return {
    store,
    match: async (url) => {
      const body = store.get(url)
      return body ? new Response(body as BodyInit) : undefined
    },
    put: async (url, response) => void store.set(url, new Uint8Array(await response.arrayBuffer())),
    delete: async (url) => void store.delete(url),
  }
}

describe('mirror probing and exact byte verification', () => {
  it('lists all deduplicated candidate URLs for Hugging Face and ModelUrl sources', () => {
    const hf = huggingFace('org/repo', 'model.onnx', {
      revision: 'rev1',
      endpoint: 'https://primary.example',
      endpoints: ['https://mirror1.example/', 'https://primary.example'],
      bytes: 123,
    })
    expect(sourceUrls(hf)).toEqual([
      'https://primary.example/org/repo/resolve/rev1/model.onnx',
      'https://mirror1.example/org/repo/resolve/rev1/model.onnx',
    ])
    expect(hf.bytes).toBe(123)

    expect(
      sourceUrls({
        url: 'https://a.example/m.onnx',
        mirrors: ['https://b.example/m.onnx', 'https://a.example/m.onnx'],
      }),
    ).toEqual(['https://a.example/m.onnx', 'https://b.example/m.onnx'])
  })

  it('skips HEAD probing when given a single URL or duplicates of one URL', async () => {
    const fetchMock = vi.fn()
    expect(await orderModelSources(['https://only.example/m.onnx', 'https://only.example/m.onnx'], { fetch: fetchMock })).toEqual([
      'https://only.example/m.onnx',
    ])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('orders the fastest OK mirror first and aborts slower probes', async () => {
    let slowAborted = false
    const fetchMock = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe('HEAD')
      if (String(url).includes('slow')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            slowAborted = true
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      }
      return Promise.resolve(new Response(null, { status: 200 }))
    })

    const ordered = await orderModelSources(
      ['https://slow.example/m.onnx', 'https://fast.example/m.onnx', 'https://third.example/m.onnx'],
      { fetch: fetchMock },
    )
    expect(ordered).toEqual([
      'https://fast.example/m.onnx',
      'https://slow.example/m.onnx',
      'https://third.example/m.onnx',
    ])
    expect(slowAborted).toBe(true)
  })

  it('falls back to original order when all probes fail or return non-OK', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('a.example')) throw new TypeError('network down')
      return new Response(null, { status: 503 })
    })
    const ordered = await orderModelSources(['https://a.example/m.onnx', 'https://b.example/m.onnx'], { fetch: fetchMock })
    expect(ordered).toEqual(['https://a.example/m.onnx', 'https://b.example/m.onnx'])
  })

  it('rejects with AbortError when external signal aborts during probing', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }),
    )
    const promise = orderModelSources(['https://a.example/m.onnx', 'https://b.example/m.onnx'], {
      fetch: fetchMock,
      signal: controller.signal,
    })
    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('verifies exact byte length on downloaded and cached bytes and evicts poisoned cache', async () => {
    const valid = encode('valid-model-bytes')
    const poisoned = encode('short')
    const cache = memoryCache()
    cache.store.set('https://cdn.example/m.onnx', poisoned)

    const digestSpy = vi.spyOn(crypto.subtle, 'digest')
    const fetchMock = vi.fn(async () => new Response(valid as BodyInit))

    const result = await fetchModel(
      { url: 'https://cdn.example/m.onnx', bytes: valid.length },
      { fetch: fetchMock, cache },
    )
    expect(result).toEqual(valid)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(cache.store.get('https://cdn.example/m.onnx')).toEqual(valid)
    expect(digestSpy).not.toHaveBeenCalled()
    digestSpy.mockRestore()

    // Download size mismatch fails fast before running SHA-256
    const badFetch = vi.fn(async () => new Response(encode('wrong') as BodyInit))
    const shaSpy = vi.spyOn(crypto.subtle, 'digest')
    await expect(
      fetchModel(
        { url: 'https://cdn.example/bad.onnx', bytes: 999, sha256: '0'.repeat(64) },
        { fetch: badFetch, cache: false },
      ),
    ).rejects.toThrow(/size mismatch/)
    expect(shaSpy).not.toHaveBeenCalled()
    shaSpy.mockRestore()
  })

  it('falls back to the next mirror on failure and caches under the primary URL', async () => {
    const body = encode('mirror-payload')
    const cache = memoryCache()
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 200 })
      if (String(url).includes('primary.example')) return new Response(null, { status: 502 })
      return new Response(body as BodyInit)
    })

    const source = {
      url: 'https://primary.example/m.onnx',
      mirrors: ['https://backup.example/m.onnx'],
      bytes: body.length,
    }
    const first = await fetchModel(source, { fetch: fetchMock, cache })
    expect(first).toEqual(body)
    expect(cache.store.get('https://primary.example/m.onnx')).toEqual(body)

    // Subsequent fetch hits cache without probing or fetching
    fetchMock.mockClear()
    const second = await fetchModel(source, { fetch: fetchMock, cache })
    expect(second).toEqual(body)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
