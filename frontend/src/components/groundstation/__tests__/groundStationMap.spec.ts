// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createGroundPlan, createPlanPoint } from '@/utils/groundStationPlan'
import GroundStationMap from '../GroundStationMap.vue'
import { labelPlanItems } from '../planLabels'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('planning focus', () => {
  it('keeps the 50 m scale when selecting a point, including a second locate of the same point', async () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(700)
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400)
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: url.includes('gaode-local/manifest.json'),
      json: async () => ({ version: 1, center: { lat: 32.08, lon: 118.91 }, tiles: ['16/54414/26596'] }),
    })))
    const view = mount(GroundStationMap, { props: { features: [], tool: 'pan', liveSatellite: true } })
    try {
      await flushPromises()
      const zoomIn = view.get('[aria-label="放大"]')
      await zoomIn.trigger('click')
      await zoomIn.trigger('click')
      const scale = () => view.get('.map-scale').text()
      expect(scale()).toBe('50 m')
      const point = { lat: 32.08176, lon: 118.90536 }
      await view.setProps({
        center: point, selectedId: 'p2',
        features: [{ id: 'p2', kind: 'route', coordinates: [point], label: '2' }],
      })
      const selected = () => view.get<HTMLButtonElement>('.map-marker.is-selected')
      expect(scale()).toBe('50 m')
      expect(selected().attributes('aria-pressed')).toBe('true')
      expect(selected().text()).toBe('2')
      expect(parseFloat(selected().element.style.left)).toBeCloseTo(350)
      expect(parseFloat(selected().element.style.top)).toBeCloseTo(200)
      await view.setProps({ center: { ...point } })
      expect(scale()).toBe('50 m')
      await selected().trigger('click')
      expect(view.emitted('select')).toEqual([['p2']])
      await view.get('[aria-label="复位地图"]').trigger('click')
      expect(scale()).toBe('500 m')
    } finally { view.unmount() }
  })

  it('counts only route waypoints without changing the plan sequence', () => {
    const plan = createGroundPlan()
    const kinds = ['takeoff', 'waypoint', 'roi', 'waypoint'] as const
    plan.items = kinds.map((kind, index) => ({
      ...createPlanPoint({ lat: 32, lon: 118 + index / 1000 }, 50), kind, id: 'p' + index,
    }))
    const labels = labelPlanItems(plan.items)
    expect([...labels.values()].map(label => label.name)).toEqual(['起飞点', '航点 1', '兴趣点 1', '航点 2'])
    expect(labels.get('p3')?.marker).toBe('2')
    expect(plan.items.map(item => item.kind)).toEqual(kinds)
  })
})
