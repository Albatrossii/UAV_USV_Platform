// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, withDirectives } from 'vue'
import { mount } from '@vue/test-utils'

const gaode = 'https://webst01.is.autonavi.com/appmaptile?style=6&x=103&y=54&z=7'
const alternate = gaode.replace('webst01', 'webst04')
const street = 'https://tile.openstreetmap.org/7/103/54.png'
const sentinel = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/7/54/103.jpg'
const request = vi.fn<typeof fetch>()
const createUrl = vi.fn<(data: Blob) => string>()
const revokeUrl = vi.fn()
const decode = vi.fn()
let cache: typeof import('../mapTileCache')
let online: boolean
let now: number
let unmount: (() => void) | undefined

// The simulated decoder controls tile dimensions. Distinct payloads identify which
// data was rendered, including after the Blob has been cloned by IndexedDB.
function tile(data = 'first', control = 'public, max-age=60') {
  return new Response(data, { headers: { 'content-type': 'image/jpeg', 'cache-control': control } })
}

function renderTile(url = gaode) {
  unmount?.()
  const wrapper = mount(defineComponent({
    props: { url: { type: String, required: true } },
    setup(props) { return () => withDirectives(h('img'), [[cache.vMapTile, props.url]]) },
  }), { props: { url } })
  unmount = () => wrapper.unmount()
  return wrapper
}

// Discard module state but keep the same in-memory database, like reopening a tab.
async function reload() {
  unmount?.()
  unmount = undefined
  vi.resetModules()
  cache = await import('../mapTileCache')
  await cache.loadTileIndex()
}

beforeEach(async () => {
  online = true
  now = Date.UTC(2026, 0, 1)
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  // fake-indexeddb uses Node's structuredClone, which cannot clone jsdom Blobs.
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('fetch', request.mockReset().mockImplementation(async () => tile()))
  vi.stubGlobal('createImageBitmap', decode.mockReset().mockImplementation(async () => ({
    width: 256, height: 256, close: vi.fn(),
  })))
  createUrl.mockReset().mockImplementation(() => 'blob:tile-' + createUrl.mock.calls.length)
  revokeUrl.mockReset()
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = createUrl
    static revokeObjectURL = revokeUrl
  })
  vi.resetModules()
  cache = await import('../mapTileCache')
})

afterEach(() => {
  unmount?.()
  unmount = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('tile cache scope', () => {
  it('shares Gaode retry hosts while separating coordinates, zoom and providers', () => {
    const key = cache.tileCacheKey(gaode)
    expect(key).toBeTruthy()
    expect(cache.tileCacheKey(alternate)).toBe(key)
    const urls = [gaode, gaode.replace('x=103', 'x=102'), gaode.replace('y=54', 'y=53'),
      gaode.replace('z=7', 'z=8'), street, sentinel]
    const keys = urls.map(cache.tileCacheKey)
    expect(keys.every(Boolean)).toBe(true)
    expect(new Set(keys).size).toBe(urls.length)
  })

  it('excludes local assets, other hosts, insecure URLs, credentials and non-tile paths', () => {
    for (const url of [
      '/maps/7/103/54.jpg', '/api/telemetry', 'blob:some-image', gaode + '&token=test',
      gaode.replace('https:', 'http:'), gaode.replace('style=6', 'style=8'),
      gaode.replace('webst01', 'webst05'), gaode.replace('x=103', 'x=-1'),
      street.replace('.org/', '.org.example.invalid/'), street + '?key=test', sentinel + '#fragment',
    ]) expect(cache.tileCacheKey(url)).toBeNull()
    expect(renderTile('/maps/7/103/54.jpg').attributes('src')).toBe('/maps/7/103/54.jpg')
    expect(request).not.toHaveBeenCalled()
  })
})

describe('vMapTile', () => {
  it('按实际保存的图块统计字节，不重复计数或发起新请求', async () => {
    renderTile()
    await vi.waitFor(() => expect(cache.hasTile(gaode)).toBe(true))
    renderTile(street)
    await vi.waitFor(() => expect(cache.hasTile(street)).toBe(true))
    request.mockClear()
    const { bytes, entries } = await cache.inspectTileCache()
    expect(bytes).toBe(10)
    expect(entries.size).toBe(2)
    expect(entries.has(cache.tileCacheKey(alternate)!)).toBe(true)
    expect(request).not.toHaveBeenCalled()
  })

  it('reuses a fresh tile after remount and reads the same bytes offline after a reload, even after expiry', async () => {
    const first = renderTile()
    await vi.waitFor(() => expect(cache.hasTile(gaode)).toBe(true))
    expect(first.attributes('src')).toBe('blob:tile-1')
    expect(request).toHaveBeenCalledWith(gaode, expect.objectContaining({ credentials: 'omit' }))
    const second = renderTile(alternate)
    await vi.waitFor(() => expect(second.attributes('src')).toBe('blob:tile-2'))
    expect(revokeUrl).toHaveBeenCalledWith('blob:tile-1')
    expect(request).toHaveBeenCalledTimes(1)

    now += 61_000
    online = false
    request.mockClear()
    await reload()
    expect(cache.hasTile(alternate)).toBe(true)
    expect(cache.hasTile(street)).toBe(false)
    const offline = renderTile(alternate)
    await vi.waitFor(() => expect(offline.attributes('src')).toBe('blob:tile-3'))
    expect(await createUrl.mock.calls.at(-1)![0].text()).toBe('first')
    expect(request).not.toHaveBeenCalled()
  })

  it('emits an error for an offline miss without requesting any tile', async () => {
    online = false
    const image = renderTile(street)
    await vi.waitFor(() => expect(image.emitted('error')).toHaveLength(1))
    expect(image.attributes('src')).toBeUndefined()
    expect(request).not.toHaveBeenCalled()
  })

  it('ignores late responses when dragging reuses an image for another tile', async () => {
    let finish!: (response: Response) => void
    request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
    const image = renderTile()
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    const signal = request.mock.calls[0]![1]?.signal
    await image.setProps({ url: street })
    expect(signal?.aborted).toBe(true)
    finish(tile('late'))
    await vi.waitFor(() => expect(cache.hasTile(street)).toBe(true))
    expect(image.attributes('src')).toBe('blob:tile-1')
    expect(await createUrl.mock.calls.at(-1)![0].text()).toBe('first')
    expect(cache.hasTile(gaode)).toBe(false)
  })

  it('refreshes expired tiles online, retaining the prior image when the provider fails', async () => {
    renderTile()
    await vi.waitFor(() => expect(cache.hasTile(gaode)).toBe(true))
    now += 61_000
    request.mockRejectedValueOnce(new TypeError('offline'))
    const fallback = renderTile()
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(fallback.attributes('src')).toBe('blob:tile-2')
    expect(await createUrl.mock.calls.at(-1)![0].text()).toBe('first')
    request.mockResolvedValueOnce(tile('second'))
    const refreshed = renderTile()
    await vi.waitFor(() => expect(refreshed.attributes('src')).toBe('blob:tile-4'))
    expect(revokeUrl).toHaveBeenCalledWith('blob:tile-3')
    expect(await createUrl.mock.calls.at(-1)![0].text()).toBe('second')
    // A read-only transaction waits for the preceding cache write to commit.
    await cache.loadTileIndex()
    online = false
    await reload()
    const offline = renderTile()
    await vi.waitFor(() => expect(offline.attributes('src')).toMatch(/^blob:/))
    expect(await createUrl.mock.calls.at(-1)![0].text()).toBe('second')
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('retires an expired copy if the provider changes its response to no-store', async () => {
    renderTile()
    await vi.waitFor(() => expect(cache.hasTile(gaode)).toBe(true))
    now += 61_000
    request.mockResolvedValueOnce(tile('temporary', 'no-store'))
    const refreshed = renderTile()
    await vi.waitFor(() => expect(refreshed.attributes('src')).toBe('blob:tile-3'))
    expect(await createUrl.mock.calls.at(-1)![0].text()).toBe('temporary')
    expect(cache.hasTile(gaode)).toBe(false)
    await reload()
    expect(cache.hasTile(gaode)).toBe(false)
  })

  it.each(['no-store', 'PRIVATE, max-age=3600', 'no-cache'])('displays but never persists %s responses', async control => {
    request.mockResolvedValueOnce(tile('temporary', control))
    const image = renderTile()
    await vi.waitFor(() => expect(image.attributes('src')).toMatch(/^blob:/))
    await reload()
    expect(cache.hasTile(gaode)).toBe(false)
    online = false
    const miss = renderTile()
    await vi.waitFor(() => expect(miss.emitted('error')).toHaveLength(1))
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not persist invalid tile dimensions or non-image responses', async () => {
    decode.mockResolvedValueOnce({ width: 256, height: 1, close: vi.fn() })
    renderTile()
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce())
    request.mockResolvedValueOnce(new Response('<html>Error</html>', { headers: { 'content-type': 'text/html' } }))
    const invalid = renderTile(street)
    await vi.waitFor(() => expect(invalid.emitted('error')).toHaveLength(1))
    await reload()
    expect(cache.hasTile(gaode)).toBe(false)
    expect(cache.hasTile(street)).toBe(false)
  })

  it('displays tiles when IndexedDB is blocked and retries after storage recovers', async () => {
    const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError') })
    await cache.loadTileIndex()
    const image = renderTile()
    await vi.waitFor(() => expect(image.attributes('src')).toMatch(/^blob:/))
    expect(cache.hasTile(gaode)).toBe(false)
    expect(request).toHaveBeenCalledOnce()
    open.mockRestore()
    renderTile()
    await vi.waitFor(() => expect(cache.hasTile(gaode)).toBe(true))
  })

  it('falls back to a plain image URL when fetch is blocked by CORS', async () => {
    request.mockRejectedValueOnce(new TypeError('CORS blocked'))
    const image = renderTile()
    await vi.waitFor(() => expect(image.attributes('src')).toBe(gaode))
    expect(cache.hasTile(gaode)).toBe(false)
  })

  it('keeps the downloaded image visible without claiming a cache hit if writing fails', async () => {
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new DOMException('No space', 'QuotaExceededError')
    })
    const image = renderTile()
    await vi.waitFor(() => expect(put).toHaveBeenCalledOnce())
    await cache.loadTileIndex()
    expect(image.attributes('src')).toMatch(/^blob:/)
    expect(cache.hasTile(gaode)).toBe(false)
    expect(image.emitted('error')).toBeUndefined()
  })
})
