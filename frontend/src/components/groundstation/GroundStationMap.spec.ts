import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import GroundStationMap from './GroundStationMap.vue'
import {
  fitMapBounds,
  isMapCoordinate,
  maxMercatorLatitude,
  projectMapCoordinate,
  unprojectMapCoordinate,
} from './mapProjection'
import { offlineMapCoversTile, parseOfflineMap } from './offlineMap'

const localManifest = {
  version: 1,
  name: '测试离线瓦片',
  kind: 'hybrid',
  attribution: '© 测试影像',
  tileExtension: 'jpg',
  minZoom: 14,
  maxZoom: 17,
  center: [121.4737, 31.2304],
  bounds: [121.32, 31.12, 121.62, 31.35],
} as const

function useManifest(value: unknown) {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(value)))
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ground-station map', () => {
  it('keeps coordinates finite at Mercator limits and fits across the date line', () => {
    expect(isMapCoordinate({ lat: 91, lon: 0 })).toBe(false)
    expect(isMapCoordinate({ lat: 0, lon: Number.NaN })).toBe(false)
    const pole = projectMapCoordinate({ lat: 90, lon: 20 })
    expect(pole.y).toBeCloseTo(0)
    expect(unprojectMapCoordinate(pole).lat).toBeCloseTo(maxMercatorLatitude)

    const oppositeSides = [{ lat: 3, lon: 179.5 }, { lat: 3, lon: -179.4 }]
    const fit = fitMapBounds(oppositeSides.map(projectMapCoordinate))
    expect(fit.width * 360).toBeCloseTo(1.1)
    expect(Math.abs(unprojectMapCoordinate(fit).lon)).toBeCloseTo(179.95)
  })

  it('emits a valid location from the placement cursor and ignores pointer dragging', async () => {
    const center = { lat: 27.3, lon: 116.7 }
    const wrapper = mount(GroundStationMap, { props: { features: [], tool: 'waypoint', center } })
    const surface = wrapper.get('.ground-map')
    await surface.trigger('keydown', { key: 'Enter' })
    const placed = wrapper.emitted('place')?.[0]?.[0] as typeof center
    expect(placed.lat).toBeCloseTo(center.lat)
    expect(placed.lon).toBeCloseTo(center.lon)

    for (const event of ['pointerdown', 'pointerup']) {
      surface.element.dispatchEvent(new PointerEvent(event, {
        pointerId: 1, isPrimary: true, button: 0, clientX: 400, clientY: 300,
      }))
    }
    const clicked = wrapper.emitted('place')?.[1]?.[0] as typeof center
    expect(clicked.lat).toBeCloseTo(center.lat)
    expect(clicked.lon).toBeCloseTo(center.lon)

    for (const [event, clientX] of [['pointerdown', 300], ['pointermove', 390], ['pointerup', 390]] as const) {
      surface.element.dispatchEvent(new PointerEvent(event, {
        pointerId: 1, isPrimary: true, button: 0, clientX, clientY: 300,
      }))
    }
    expect(wrapper.emitted('place')).toHaveLength(2)
    wrapper.unmount()
  })

  it('exposes the selected feature and keeps marker selection separate from placement', async () => {
    const point = { lat: 20, lon: 30 }
    const wrapper = mount(GroundStationMap, {
      props: {
        center: point,
        tool: 'rally',
        selectedId: 'rally-1',
        features: [{ id: 'rally-1', kind: 'rally', coordinates: [point], label: '集结点一' }],
      },
    })
    await nextTick()
    const marker = wrapper.get('button[aria-label="集结点一"]')
    expect(marker.attributes('aria-pressed')).toBe('true')
    await marker.trigger('click')
    expect(wrapper.emitted('select')).toEqual([['rally-1']])
    expect(wrapper.emitted('place')).toBeUndefined()
    wrapper.unmount()
  })

  it('keeps satellite tiles and editable coordinates together even when an offline package is installed', async () => {
    useManifest(localManifest)
    const wrapper = mount(GroundStationMap, {
      props: {
        defaultSatellite: true,
        tool: 'pan',
        features: [{ id: 'draft-point', kind: 'route', label: '现有航点', coordinates: [{ lat: 29.5346, lon: 106.6065 }] }],
      },
    })
    await flushPromises()
    const picker = wrapper.get<HTMLSelectElement>('select[aria-label="地图底图"]')
    expect(picker.element.value).toBe('satellite')
    expect(wrapper.get('.map-tile').attributes('src')).toContain('services.arcgisonline.com/')
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.find('iframe').exists()).toBe(false)
    expect(wrapper.find('.map-coordinates').exists()).toBe(true)
    expect(wrapper.find('.map-marker').exists()).toBe(true)

    await wrapper.setProps({ tool: 'waypoint' })
    expect(wrapper.find('iframe').exists()).toBe(false)
    expect(picker.element.value).toBe('satellite')
    expect(wrapper.get('.map-tile').attributes('src')).toContain('services.arcgisonline.com/')
    expect(wrapper.find('button[aria-label="现有航点"]').exists()).toBe(true)
    expect(wrapper.emitted('place')).toBeUndefined()
    await wrapper.get('.ground-map').trigger('keydown', { key: 'Enter' })
    const placed = wrapper.emitted('place')?.[0]?.[0] as { lat: number; lon: number }
    expect(placed.lat).toBeCloseTo(29.5346)
    expect(placed.lon).toBeCloseTo(106.6065)

    await wrapper.setProps({ tool: 'pan' })
    expect(picker.element.value).toBe('satellite')
    await picker.setValue('offline')
    expect(picker.element.value).toBe('offline')
    expect(wrapper.find('.ground-map > iframe').exists()).toBe(false)
    wrapper.unmount()
  })

  it('uses local imagery while offline and makes satellite imagery available again after reconnecting', async () => {
    const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    useManifest(localManifest)
    const wrapper = mount(GroundStationMap, { props: { defaultSatellite: true, features: [], tool: 'pan' } })
    await flushPromises()
    const picker = wrapper.get<HTMLSelectElement>('select[aria-label="地图底图"]')
    expect(picker.element.value).toBe('satellite')
    expect(wrapper.get('.map-tile').attributes('src')).toContain('services.arcgisonline.com/')

    connection.mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
    await nextTick()
    expect(picker.element.value).toBe('offline')
    expect(wrapper.get<HTMLOptionElement>('option[value="satellite"]').element.disabled).toBe(true)
    expect(wrapper.find('iframe').exists()).toBe(false)

    connection.mockReturnValue(true)
    window.dispatchEvent(new Event('online'))
    await nextTick()
    expect(picker.element.value).toBe('offline')
    expect(wrapper.get<HTMLOptionElement>('option[value="satellite"]').element.disabled).toBe(false)
    await picker.setValue('satellite')
    expect(wrapper.get('.map-tile').attributes('src')).toContain('services.arcgisonline.com/')
    wrapper.unmount()
  })

  it('opens the installed detail layer at its coverage and requests only local imagery', async () => {
    useManifest({ ...localManifest, tiles: 'https://not-a-tile-source.invalid/{z}/{x}/{y}.png' })
    const wrapper = mount(GroundStationMap, { props: { features: [], tool: 'waypoint' } })
    await flushPromises()
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/ground-station/offline-map/manifest.json', expect.objectContaining({
      mode: 'same-origin',
    }))
    const picker = wrapper.get<HTMLSelectElement>('select[aria-label="地图底图"]')
    expect(picker.element.value).toBe('offline')
    const tiles = wrapper.findAll('.map-tile')
    expect(tiles.length).toBeGreaterThan(0)
    expect(tiles.every(tile => /^\/ground-station\/offline-map\/tiles\/15\/\d+\/\d+\.jpg$/.test(tile.attributes('src') ?? ''))).toBe(true)
    for (const tile of tiles) await tile.trigger('load')
    expect(wrapper.get('[role="status"]').text()).toBe('离线卫星路网图')
    expect(wrapper.get('.map-attribution').text()).toContain(localManifest.attribution)

    await wrapper.get('.ground-map').trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('place')?.[0]?.[0]).toEqual({
      lat: expect.closeTo(localManifest.center[1]),
      lon: expect.closeTo(localManifest.center[0]),
    })

    const zoom = wrapper.get<HTMLButtonElement>('button[aria-label="放大"]')
    await zoom.trigger('click')
    await zoom.trigger('click')
    expect(zoom.element.disabled).toBe(true)
    expect(wrapper.findAll('.map-tile').every(tile => tile.attributes('src')?.includes('/tiles/17/'))).toBe(true)
    await picker.setValue('street')
    expect(wrapper.get('.map-tile').attributes('src')).toContain('https://tile.openstreetmap.org/')
    await wrapper.get('button[aria-label="定位到离线地图"]').trigger('click')
    expect(picker.element.value).toBe('offline')
    expect(wrapper.get('.map-tile').attributes('src')).toMatch(/^\/ground-station\/offline-map\/tiles\//)
    wrapper.unmount()
  })

  it('keeps the mouse coordinate fixed and scales the native tiles below the package minimum', async () => {
    useManifest({ ...localManifest, minZoom: 16 })
    const wrapper = mount(GroundStationMap, { props: { features: [], tool: 'pan' } })
    await flushPromises()
    const surface = wrapper.get('.ground-map')
    vi.spyOn(surface.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(90, 40, 1000, 750))
    const cursor = { clientX: 830, clientY: 175 }
    surface.element.dispatchEvent(new PointerEvent('pointermove', cursor))
    await nextTick()
    const coordinate = () => wrapper.get('.map-coordinates > span').text()
    const initial = coordinate()
    const zoomOut = wrapper.get<HTMLButtonElement>('button[aria-label="缩小"]')

    for (const [index, size] of [128, 64, 64].entries()) {
      const wheel = new WheelEvent('wheel', { ...cursor, deltaY: 120, bubbles: true })
      Object.defineProperty(wheel, 'timeStamp', { value: (index + 1) * 100 })
      surface.element.dispatchEvent(wheel)
      await nextTick()
      expect(coordinate()).toBe(initial)
      const tiles = wrapper.findAll<HTMLImageElement>('.map-tile')
      expect(tiles.length).toBeGreaterThan(0)
      expect(tiles.every(tile => tile.attributes('src')?.includes('/tiles/16/'))).toBe(true)
      expect(tiles.every(tile => tile.element.style.width === `${size}px`)).toBe(true)
    }
    expect(zoomOut.element.disabled).toBe(true)
    expect(wrapper.find('button.map-offline-return').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([[800, 600], [600, 800]])('fills a %i × %i viewport with proportional global imagery', async (width, height) => {
    vi.mocked(Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')!.get!).mockReturnValue(width)
    vi.mocked(Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')!.get!).mockReturnValue(height)
    useManifest(localManifest)
    const image = new Image()
    Object.defineProperties(image, { naturalWidth: { value: 4096 }, naturalHeight: { value: 4096 } })
    vi.stubGlobal('Image', vi.fn(function () { return image }))
    const drawImage = vi.fn()
    const context = { setTransform: vi.fn(), clearRect: vi.fn(), drawImage }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
    const wrapper = mount(GroundStationMap, { props: { features: [], tool: 'pan' } })
    const picker = wrapper.get<HTMLSelectElement>('select[aria-label="地图底图"]')
    await vi.waitFor(() => expect(picker.element.value).toBe('offline'))
    drawImage.mockClear()
    image.dispatchEvent(new Event('load'))
    expect(drawImage).not.toHaveBeenCalled()

    await picker.setValue('overview')
    expect(picker.element.value).toBe('overview')
    expect(wrapper.get('[role="status"]').text()).toBe('全球卫星概览 · 离线')
    expect(wrapper.get('.map-attribution').text()).toContain('NASA Earth Observatory')
    expect(image.getAttribute('src')).toBe('/ground-station/blue-marble-mercator.jpg')
    expect(drawImage).toHaveBeenCalledOnce()
    const [, sourceX, sourceY, sourceWidth, sourceHeight, destX, destY, destWidth, destHeight] = drawImage.mock.calls[0]!
    const worldSize = Math.max(width, height)
    expect(sourceX).toBeCloseTo(4096 * (worldSize - width) / (2 * worldSize))
    expect(sourceY).toBeCloseTo(4096 * (worldSize - height) / (2 * worldSize))
    expect(sourceWidth).toBeCloseTo(4096 * width / worldSize)
    expect(sourceHeight).toBeCloseTo(4096 * height / worldSize)
    expect(destX).toBeCloseTo(0)
    expect(destY).toBeCloseTo(0)
    expect(destWidth).toBeCloseTo(width)
    expect(destHeight).toBeCloseTo(height)
    expect(wrapper.get<HTMLButtonElement>('button[aria-label="缩小"]').element.disabled).toBe(true)

    const zoomIn = wrapper.get<HTMLButtonElement>('button[aria-label="放大"]')
    for (let step = 0; step < 4; step += 1) await zoomIn.trigger('click')
    expect(zoomIn.element.disabled).toBe(true)
    await picker.setValue('street')
    expect(wrapper.get('.map-tile').attributes('src')).toMatch(/\/4\/\d+\/\d+\.png$/)
    wrapper.unmount()
  })

  it('keeps an explicit center, marks uncovered and missing imagery, and never falls back to the internet', async () => {
    useManifest(localManifest)
    const wrapper = mount(GroundStationMap, { props: { features: [], tool: 'pan' } })
    await flushPromises()
    await wrapper.setProps({ center: { lat: 12, lon: 5 } })
    expect(wrapper.get('[role="status"]').text()).toBe('当前位置超出离线地图覆盖范围')
    expect(wrapper.findAll('.map-tile')).toHaveLength(0)
    expect(wrapper.get('.map-coordinates').text()).toContain('12.00000° N')
    await wrapper.get('button.map-offline-return').trigger('click')
    expect(wrapper.find('button.map-offline-return').exists()).toBe(false)
    const tiles = wrapper.findAll('.map-tile')
    expect(tiles.length).toBeGreaterThan(0)
    for (const tile of tiles) await tile.trigger('error')
    expect(wrapper.get('[role="status"]').text()).toBe('当前视野的离线瓦片不可用')
    expect(tiles.every(tile => tile.attributes('src')?.startsWith('/ground-station/offline-map/'))).toBe(true)
    wrapper.unmount()
  })

  it('opens inside coverage when the restored location is outside the installed map', async () => {
    useManifest(localManifest)
    const wrapper = mount(GroundStationMap, { props: { features: [], tool: 'pan', center: { lat: 12, lon: 5 } } })
    await flushPromises()
    expect(wrapper.get('.map-coordinates').text()).toContain('31.23040° N')
    expect(wrapper.get('.map-tile').attributes('src')).toMatch(/^\/ground-station\/offline-map\/tiles\//)
    expect(wrapper.find('button.map-offline-return').exists()).toBe(false)

    const picker = wrapper.get<HTMLSelectElement>('select[aria-label="地图底图"]')
    await picker.setValue('overview')
    await wrapper.setProps({ center: { lat: 12.5, lon: 5 } })
    await picker.setValue('offline')
    expect(wrapper.get('.map-coordinates').text()).toContain('31.23040° N')
    expect(wrapper.get('.map-tile').attributes('src')).toMatch(/^\/ground-station\/offline-map\/tiles\//)
    wrapper.unmount()
  })

  it('preserves a location requested while the offline manifest is loading', async () => {
    let resolveManifest!: (response: Response) => void
    const response = new Promise<Response>(resolve => { resolveManifest = resolve })
    vi.mocked(fetch).mockReturnValueOnce(response)
    const wrapper = mount(GroundStationMap, { props: { features: [], tool: 'pan' } })
    await wrapper.setProps({ center: { lat: 12, lon: 5 } })
    resolveManifest(new Response(JSON.stringify(localManifest)))
    await flushPromises()
    expect(wrapper.get('.map-coordinates').text()).toContain('12.00000° N')
    expect(wrapper.get('[role="status"]').text()).toBe('当前位置超出离线地图覆盖范围')
    expect(wrapper.get('button.map-offline-return').text()).toBe('返回离线地图')
    wrapper.unmount()
  })

  it('only enables an offline layer for a valid manifest', async () => {
    useManifest({ ...localManifest, tileExtension: 'svg' })
    const wrapper = mount(GroundStationMap, { props: { features: [], tool: 'pan' } })
    await flushPromises()
    expect(wrapper.get<HTMLSelectElement>('select[aria-label="地图底图"]').element.value).toBe('overview')
    expect(wrapper.find('option[value="offline"]').exists()).toBe(false)
    expect(wrapper.find('button[aria-label="定位到离线地图"]').exists()).toBe(false)
    expect(wrapper.find('.map-tile').exists()).toBe(false)
    wrapper.unmount()

    const crossing = parseOfflineMap({ ...localManifest, bounds: [179, -10, -179, 10], center: [179.8, 0] })!
    expect(offlineMapCoversTile(crossing, 0, 128, 256)).toBe(true)
    expect(offlineMapCoversTile(crossing, 255, 128, 256)).toBe(true)
    expect(offlineMapCoversTile(crossing, 128, 128, 256)).toBe(false)
  })

  it('uses native levels for a sparse pack while preserving the supplied location', async () => {
    useManifest({ ...localManifest, minZoom: 2, maxZoom: 19, levels: [2, 17, 19] })
    const center = { lat: 31.24, lon: 121.4 }
    const wrapper = mount(GroundStationMap, { props: { features: [], tool: 'waypoint', center } })
    await flushPromises()
    expect(wrapper.get('.map-tile').attributes('src')).toContain('/tiles/17/')
    await wrapper.get('.ground-map').trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('place')?.[0]?.[0]).toEqual({
      lat: expect.closeTo(center.lat),
      lon: expect.closeTo(center.lon),
    })
    await wrapper.get('button[aria-label="放大"]').trigger('click')
    expect(wrapper.get('.map-tile').attributes('src')).toContain('/tiles/19/')
    await wrapper.get('button[aria-label="缩小"]').trigger('click')
    expect(wrapper.get('.map-tile').attributes('src')).toContain('/tiles/17/')
    await wrapper.get('button[aria-label="缩小"]').trigger('click')
    expect(wrapper.get('.map-tile').attributes('src')).toContain('/tiles/2/')
    wrapper.unmount()
  })
})
