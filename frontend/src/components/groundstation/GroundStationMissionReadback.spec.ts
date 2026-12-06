import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { readGroundMission, type GroundMissionItem, type GroundMissionReadback } from '@/api/groundStation'
import GroundStationMissionReadback from './GroundStationMissionReadback.vue'

vi.mock('@/api/groundStation', () => ({ readGroundMission: vi.fn() }))

const readMission = vi.mocked(readGroundMission)
const readButton = '.readback-actions button'
const firstDevice = 'fixture-uav-01'
const secondDevice = 'fixture-uav-02'
const point = { lat: 12.25, lon: 34.5 }
const waypoint: GroundMissionItem = {
  seq: 0, frame: 6, command: 16, current: true, autocontinue: true,
  x: 122_500_000, y: 345_000_000, z: 20,
  param1: 0, param2: 0, param3: 0, param4: null,
}

function mountReadback(overrides: { deviceCode?: string; enabled?: boolean } = {}) {
  return mount(GroundStationMissionReadback, {
    props: { enabled: true, deviceCode: firstDevice, unavailable: '等待设备上线', ...overrides },
  })
}

beforeEach(() => readMission.mockReset())

describe('flight controller mission readback', () => {
  it('keeps the request disabled while the adapter or selected device is unavailable', async () => {
    const wrapper = mountReadback({ enabled: false })
    expect(wrapper.get(readButton).attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('等待设备上线')
    await wrapper.get(readButton).trigger('click')
    expect(readMission).not.toHaveBeenCalled()
  })

  it('lists raw items and renders only supported geographic points on the map', async () => {
    const wrapper = mountReadback()
    readMission.mockResolvedValueOnce({
      deviceCode: firstDevice,
      type: 'MISSION',
      items: [
        waypoint,
        { ...waypoint, seq: 1, frame: 2 },
        { ...waypoint, seq: 2, command: 178 },
      ],
    })

    await wrapper.get(readButton).trigger('click')
    await flushPromises()

    expect(readMission).toHaveBeenCalledWith(firstDevice, 'MISSION', expect.any(AbortSignal))
    expect(wrapper.get('[role="status"]').text()).toContain('已读取 3 项航线')
    expect(wrapper.findAll('.readback-list li')).toHaveLength(3)
    expect(wrapper.findAll('.readback-list button')).toHaveLength(1)
    expect(wrapper.emitted('preview')).toEqual([
      [[]],
      [[{ id: 'readback-MISSION-0', kind: 'route', coordinates: [point], label: '#1' }]],
    ])
    await wrapper.get('.readback-list button').trigger('click')
    expect(wrapper.emitted('center')).toEqual([[point]])
  })

  it.each([
    { event: 'disconnect', change: { enabled: false }, nextDevice: firstDevice },
    { event: 'device switch', change: { deviceCode: secondDevice }, nextDevice: secondDevice },
  ])('clears an in-flight preview after $event and permits recovery', async ({ change, nextDevice }) => {
    const wrapper = mountReadback()
    let finishOldRequest!: (readback: GroundMissionReadback) => void
    readMission.mockReturnValueOnce(new Promise(resolve => { finishOldRequest = resolve }))

    await wrapper.get(readButton).trigger('click')
    const signal = readMission.mock.calls[0]![2]
    expect(wrapper.get(readButton).attributes('disabled')).toBeDefined()
    await wrapper.setProps(change)
    expect(signal.aborted).toBe(true)
    finishOldRequest({ deviceCode: firstDevice, type: 'MISSION', items: [waypoint] })
    await flushPromises()

    expect(wrapper.emitted('preview')).toEqual([[[]], [[]]])
    expect(wrapper.find('[role="status"]').exists()).toBe(false)

    await wrapper.setProps({ deviceCode: nextDevice, enabled: true })
    await wrapper.get('[aria-label="回读类型"]').setValue('RALLY')
    readMission.mockResolvedValueOnce({ deviceCode: nextDevice, type: 'RALLY', items: [] })
    await wrapper.get(readButton).trigger('click')
    await flushPromises()

    expect(readMission).toHaveBeenCalledTimes(2)
    expect(readMission).toHaveBeenLastCalledWith(nextDevice, 'RALLY', expect.any(AbortSignal))
    expect(wrapper.get('[role="status"]').text()).toContain('已读取 0 项集结点')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('rejects a response for another device without painting any of its waypoints', async () => {
    const wrapper = mountReadback()
    readMission.mockResolvedValueOnce({ deviceCode: secondDevice, type: 'MISSION', items: [waypoint] })

    await wrapper.get(readButton).trigger('click')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toContain('设备回读结果与所选设备或类型不符')
    expect(wrapper.emitted('preview')).toEqual([[[]]])
  })
})
