import { shallowReactive, type ObjectDirective } from 'vue'

// Only public raster sources used by the map. Never store authenticated requests,
// user-supplied URL templates, video, or telemetry in the tile database.
export function tileCacheKey(url: string): string | null {
  const match = /^https:\/\/webst0[1-4]\.is\.autonavi\.com\/appmaptile\?style=6&x=(\d+)&y=(\d+)&z=(\d+)$/.exec(url)
  if (match) return `gaode/6/${match[3]}/${match[1]}/${match[2]}`
  if (/^https:\/\/tiles\.maps\.eox\.at\/wmts\/1\.0\.0\/s2cloudless-2024_3857\/default\/g\/\d+\/\d+\/\d+\.jpg$/.test(url)
    || /^https:\/\/tile\.openstreetmap\.org\/\d+\/\d+\/\d+\.png$/.test(url)) return url
  return null
}

type Entry = { key: string; data: Blob; stored: number; expires: number }
export const tileCapacity = 4096
const keys = shallowReactive(new Set<string>())
let connection: Promise<IDBDatabase> | undefined
function openDatabase() {
  if (!connection) connection = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('ground-station-map-tiles', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('tiles', { keyPath: 'key' }).createIndex('stored', 'stored')
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => { db.close(); connection = undefined }
      db.onclose = () => { connection = undefined }
      resolve(db)
    }
    req.onerror = () => reject(req.error)
  }).catch((error: unknown) => {
    connection = undefined
    throw error
  })
  return connection
}

async function read<T>(operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const request = operation(db.transaction('tiles').objectStore('tiles'))
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function syncKeys(current: Set<string>) {
  for (const key of keys) if (!current.has(key)) keys.delete(key)
  for (const key of current) keys.add(key)
}

export async function loadTileIndex() {
  try {
    const list = await read(store => store.getAllKeys())
    syncKeys(new Set(list.filter((key): key is string => typeof key === 'string')))
  } catch { /* Private browsing may block local storage. Online maps still work. */ }
}

// Only scan on demand. An IndexedDB cursor exposes blob sizes without decoding
// thousands of images or loading the entire store into memory at once.
export async function inspectTileCache() {
  const db = await openDatabase()
  const entries = new Set<string>()
  let bytes = 0
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('tiles', 'readonly')
    const request = tx.objectStore('tiles').openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return
      const entry: Entry = cursor.value
      if (typeof entry?.key === 'string' && entry.data?.size > 0) {
        entries.add(entry.key)
        bytes += entry.data.size
      }
      cursor.continue()
    }
    tx.onabort = () => reject(tx.error)
    tx.oncomplete = () => resolve()
  })
  syncKeys(entries)
  return { entries, bytes }
}

export function hasTile(url: string) {
  const key = tileCacheKey(url)
  return !!key && keys.has(key)
}

async function save(entry: Entry) {
  const db = await openDatabase()
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('tiles', 'readwrite')
    const store = tx.objectStore('tiles')
    const removed: string[] = []
    store.put(entry)
    const count = store.count()
    count.onsuccess = () => {
      if (count.result <= tileCapacity) return
      // Trim a batch of the oldest map images only, never application data.
      const oldest = store.index('stored').getAllKeys(undefined, count.result - tileCapacity + 128)
      oldest.onsuccess = () => {
        for (const key of oldest.result) {
          store.delete(key)
          removed.push(String(key))
        }
      }
    }
    tx.oncomplete = () => {
      for (const key of removed) keys.delete(key)
      keys.add(entry.key)
      resolve()
    }
    tx.onabort = () => reject(tx.error)
  })
}

async function download(url: string, key: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, credentials: 'omit' })
  if (!response.ok || !/^image\/(png|jpeg|webp)\b/i.test(response.headers.get('content-type') ?? '')) return
  const data = await response.blob()
  if (!data.size || data.size > 512 * 1024) return
  const control = response.headers.get('cache-control') ?? ''
  const seconds = Number(/\bmax-age=(\d+)/i.exec(control)?.[1] ?? 3600)
  const stored = Date.now()
  return { key, data, stored, expires: stored + seconds * 1000, cacheable: !/no-store|private|no-cache/i.test(control) }
}

async function retireTile(key: string) {
  const db = await openDatabase()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('tiles', 'readwrite')
    tx.objectStore('tiles').delete(key)
    tx.oncomplete = () => { keys.delete(key); resolve() }
    tx.onabort = () => reject(tx.error)
  })
}

type Binding = { controller: AbortController; objectUrl?: string }
const requests = new WeakMap<HTMLImageElement, Binding>()
function release(image: HTMLImageElement) {
  const binding = requests.get(image)
  if (!binding) return
  binding.controller.abort()
  if (binding.objectUrl) URL.revokeObjectURL(binding.objectUrl)
  requests.delete(image)
}

async function show(image: HTMLImageElement, url: string) {
  const key = tileCacheKey(url)
  if (!key || typeof indexedDB === 'undefined') { image.src = url; return }
  const binding: Binding = { controller: new AbortController() }
  const { signal } = binding.controller
  requests.set(image, binding)
  const cached: Entry | undefined = await read(store => store.get(key)).catch(() => undefined)
  if (signal.aborted) return
  const display = (blob: Blob) => {
    if (binding.objectUrl) URL.revokeObjectURL(binding.objectUrl)
    binding.objectUrl = URL.createObjectURL(blob)
    image.src = binding.objectUrl
  }
  if (cached) {
    keys.add(key)
    display(cached.data)
    if (!navigator.onLine || cached.expires > Date.now()) return
  } else if (!navigator.onLine) {
    image.dispatchEvent(new Event('error'))
    return
  }
  try {
    const result = await download(url, key, signal)
    if (signal.aborted) return
    if (!result) {
      if (!cached) image.dispatchEvent(new Event('error'))
      return
    }
    if (!cached) display(result.data)
    if (!result.cacheable && cached) await retireTile(key).catch(() => {})
    if (!result.cacheable && !cached) return
    // A 200 response can still be a broken tile. Validate before committing it.
    const bitmap = await createImageBitmap(result.data)
    const valid = bitmap.width === 256 && bitmap.height === 256
    bitmap.close()
    if (!valid) return
    if (cached && !signal.aborted) display(result.data)
    if (result.cacheable) await save(result).catch(() => { /* A full disk must not interrupt the map. */ })
  } catch {
    // Keep the normal <img> path available where a provider disallows CORS.
    if (!signal.aborted && !cached && !binding.objectUrl && navigator.onLine) image.src = url
  }
}

export const vMapTile: ObjectDirective<HTMLImageElement, string> = {
  mounted(image, { value }) { void show(image, value) },
  updated(image, { value, oldValue }) {
    if (value === oldValue) return
    release(image)
    void show(image, value)
  },
  beforeUnmount: release,
}
