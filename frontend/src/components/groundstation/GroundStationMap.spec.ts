import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import GroundStationMap from './GroundStationMap.vue'
import {
  fitMapBounds,
  isMapCoordinate,
  maxMercatorLatitude,
  projectMapCoordinate,
  unprojectMapCoordinate,
} from './mapProjection'

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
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
  })
})
