import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AlgorithmRuntimeFrame } from '@/types/mission'
import EnemyIntentTelemetry from './EnemyIntentTelemetry.vue'
import { appendEnemyTracks, emptyEnemyTracks, intentProbabilities, readUnityTargetView } from '@/utils/enemyIntentPresentation'

function frame(sequence = 1, runId = 1): AlgorithmRuntimeFrame {
  return { runId, sequence, timestamp: 1000 + sequence * 100, algorithmCode: 'ESCORT_GUARD', phase: 'OBSERVING',
    coordinateFrame: 'FLEET_LOCAL_ENU', agents: [], targets: [
      { code: 'THREAT-001', type: 'THREAT_TARGET', x: sequence, y: 10, z: 0, heading: 20, visible: true },
      { code: 'THREAT-002', type: 'THREAT_TARGET', x: -sequence, y: 20, z: 0, heading: 30, visible: true },
    ], metrics: { simulationPlaybackRate: 2, enemyIntent: { enabled: true, status: 'OBSERVING', progress: 50, observedFrames: 16, windowLength: 32 } },
    route: [], obstacles: [], terminalStatus: null }
}
afterEach(() => vi.useRealTimers())
describe('enemy intent presentation', () => {
  it('records actual enemy positions once per sequence and resets between runs', () => {
    const first = appendEnemyTracks(emptyEnemyTracks(), frame())
    const second = appendEnemyTracks(first, frame(2))
    expect(second.tracks[0]?.points).toEqual([{ x: 1, y: 10 }, { x: 2, y: 10 }])
    expect(appendEnemyTracks(second, frame(1))).toBe(second)
    expect(appendEnemyTracks(second, frame(1, 2)).tracks[0]?.points).toEqual([{ x: 1, y: 10 }])
    const hidden = frame(3); hidden.targets[0]!.visible = false; hidden.targets[1]!.x = NaN
    expect(appendEnemyTracks(second, hidden).tracks).toEqual([])
  })
  it('bounds history during long demos and preserves measured probabilities', () => {
    let history = emptyEnemyTracks()
    for (let i = 0; i < 1250; i++) history = appendEnemyTracks(history, frame(i))
    expect(history.tracks[0]?.points).toHaveLength(1200)
    expect(intentProbabilities({ strike: .49, surveillance: .47, tracking: NaN })[0]).toEqual({ code: 'strike', name: '打击', value: .49 })
  })
  it('grows the visible path, supports hiding it, and exposes no early prediction', async () => {
    const wrapper = mount(EnemyIntentTelemetry, { props: { frame: frame(), missionState: 'RUNNING' } })
    const first = wrapper.get('[data-track="THREAT-001"]').attributes('points')
    await wrapper.setProps({ frame: frame(2) })
    expect(wrapper.get('[data-track="THREAT-001"]').attributes('points')).not.toBe(first)
    expect(wrapper.text()).toContain('观测 16/32 帧')
    expect(wrapper.find('.intent-verdict').exists()).toBe(false)
    await wrapper.get('button[aria-pressed]').trigger('click')
    expect(wrapper.find('[data-track]').exists()).toBe(false)
    expect(wrapper.text()).toContain('THREAT-001')
    await wrapper.setProps({ frame: null })
    expect(wrapper.find('section').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps ordinary escort tracks visible when intention recognition is disabled', async () => {
    const plain = frame()
    delete plain.metrics.enemyIntent
    const wrapper = mount(EnemyIntentTelemetry, { props: { frame: plain, missionState: 'RUNNING' } })
    expect(wrapper.get('.intent-status').text()).toContain('意图识别未启用')
    expect(wrapper.find('[data-target-code="THREAT-001"]').exists()).toBe(true)
    expect(wrapper.find('.intent-observation').exists()).toBe(false)
    expect(wrapper.find('.intent-verdict').exists()).toBe(false)
    await wrapper.setProps({ frame: { ...plain, algorithmCode: 'GB_SFLA_CS' } })
    expect(wrapper.find('.intent-telemetry').exists()).toBe(false)
    wrapper.unmount()
  })

  it('plots equal east and north distances at the same scale and labels boats by Unity code', () => {
    const sample = frame()
    Object.assign(sample.targets[0]!, { x: 50, y: 50 })
    Object.assign(sample.targets[1]!, { x: 0, y: 0 })
    sample.targets.reverse()
    const wrapper = mount(EnemyIntentTelemetry, { props: { frame: sample, missionState: 'RUNNING' } })
    const marker = (code: string) => wrapper.get(`[data-target-code="${code}"]`)
    const xy = (code: string) => marker(code).attributes('transform')!.slice(10, -1).split(',').map(Number)
    const [x1, y1] = xy('THREAT-001') as [number, number]
    const [x2, y2] = xy('THREAT-002') as [number, number]
    expect(x1).toBeGreaterThan(x2)
    expect(y1).toBeLessThan(y2)
    expect(x1 - x2).toBeCloseTo(y2 - y1)
    expect(marker('THREAT-001').text()).toBe('THREAT-001')
    expect(marker('THREAT-002').text()).toBe('THREAT-002')
    wrapper.unmount()
  })

  it('uses the rendered boat positions and camera axes for the active scene only', async () => {
    const payload = {
      runId: 1, sequence: 3, sample: 18, aspect: 2,
      projection: [0, 0, .01, 0, -.01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      targets: [
        { code: 'THREAT-001', x: -20, y: -50, z: 0, heading: 0 },
        { code: 'THREAT-002', x: 20, y: 50, z: 0, heading: 0 },
        { code: 'PROTECTED-001', x: 0, y: 0, z: 0, heading: 0 },
      ],
    }
    const targetView = readUnityTargetView(payload)
    const wrapper = mount(EnemyIntentTelemetry, {
      props: { frame: frame(4), missionState: 'RUNNING', targetView },
    })
    expect(wrapper.text()).toContain('Unity 已接收 · #3')
    expect(wrapper.get('[data-target-code="THREAT-001"]').attributes('transform')).toBe('translate(80,99)')
    expect(wrapper.get('[data-target-code="THREAT-002"]').attributes('transform')).toBe('translate(240,131)')
    const turnedProjection = [...payload.projection]
    turnedProjection[2] = -.01
    await wrapper.setProps({
      targetView: readUnityTargetView({ ...payload, sample: 19, projection: turnedProjection }),
    })
    expect(wrapper.get('[data-target-code="THREAT-001"]').attributes('transform')).toBe('translate(240,99)')
    expect(wrapper.get('[data-target-code="THREAT-002"]').attributes('transform')).toBe('translate(80,131)')
    await wrapper.setProps({ frame: frame(1, 2) })
    expect(wrapper.text()).toContain('北 ↑ · 俯视')
    expect(wrapper.text()).not.toContain('Unity 已接收')
    wrapper.unmount()
  })
  it('freezes motion styling on pause or stale data, then resumes on a new frame', async () => {
    vi.useFakeTimers()
    const wrapper = mount(EnemyIntentTelemetry, { props: { frame: frame(), missionState: 'RUNNING' } })
    expect(wrapper.classes()).toContain('live')
    await vi.advanceTimersByTimeAsync(3000)
    expect(wrapper.classes()).not.toContain('live')
    expect(wrapper.text()).toContain('等待新轨迹数据')
    await wrapper.setProps({ frame: frame(2) })
    expect(wrapper.classes()).toContain('live')
    await wrapper.setProps({ missionState: 'PAUSED' })
    expect(wrapper.classes()).not.toContain('live')
    expect(wrapper.text()).toContain('演示已暂停')
    wrapper.unmount()
  })
  it('keeps owner history after remounting and stops animation when both targets are captured', () => {
    const first = appendEnemyTracks(emptyEnemyTracks(), frame())
    const trackHistory = appendEnemyTracks(first, frame(2))
    const completed = frame(3)
    completed.metrics.threatCount = 2
    completed.metrics.capturedThreatCount = 2
    const wrapper = mount(EnemyIntentTelemetry, { props: { frame: completed, missionState: 'RUNNING', trackHistory } })
    expect(wrapper.get('[data-track="THREAT-001"]').attributes('points')?.split(' ')).toHaveLength(2)
    expect(wrapper.classes()).not.toContain('live')
    expect(wrapper.text()).toContain('演示完成')
    wrapper.unmount()
  })
})
