import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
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
function replayFrame(sequence: number, runId = 1, scenario = 'strike') {
  const sample = frame(sequence, runId)
  const x = sequence * 3, y = -sequence * 2
  sample.targets.push({ code: 'PROTECTED-001', type: 'ESCORT_TARGET', x, y, z: 0, heading: 0, visible: true })
  Object.assign(sample.targets[0]!, { x: x + 100 - sequence, y })
  Object.assign(sample.targets[1]!, { x, y: y - 200 + sequence })
  sample.metrics.enemyIntent = {
    enabled: true, source: 'DATASET_REPLAY', scenario, observedFrames: Math.min(sequence, 32), windowLength: 32,
    ...(!sequence ? { status: 'WAITING' } : sequence < 32 ? { status: 'OBSERVING' }
      : { status: 'RECOGNIZED', intent: 'strike', intentName: '打击', confidence: .9 }),
  }
  return sample
}
afterEach(() => vi.useRealTimers())
describe('enemy intent presentation', () => {
  it('reports incomplete preset formation readiness in the existing trajectory panel', () => {
    const sample = replayFrame(32, 1, 'PRESET_09')
    Object.assign(sample.metrics.enemyIntent as object, {
      model: 'double_99', rangeReplay: true, stageIndex: 2, class_id: 'CLASS_09',
      responseActive: true, guardFormationReady: false,
    })
    const wrapper = mount(EnemyIntentTelemetry, { props: {
      frame: sample, missionState: 'RUNNING', docked: true,
    } })
    expect(wrapper.findAll('[data-target-code]')).toHaveLength(2)
    expect(wrapper.get('.formation-review-note').text()).toContain('尚未全部就位')
    wrapper.unmount()
  })
  it('shows the actual final formation positions without hiding safety limits', async () => {
    const sample = replayFrame(32, 1, 'PRESET_09')
    sample.agents = [
      { code: 'UAV-001', type: 'UAV', x: 85, y: -55, z: 18, heading: 0, role: 'HOLD', status: 'ACTIVE' },
      { code: 'USV-001', type: 'USV', x: 120, y: -40, z: 0, heading: 0, role: 'HOLD', status: 'ACTIVE' },
    ]
    Object.assign(sample.metrics.enemyIntent as object, {
      model: 'double_99', rangeReplay: true, class_id: 'CLASS_09', stageIndex: 3,
      responseActive: true, responseComplete: false, finalFormationReady: false, continuousDisplay: true,
    })
    const wrapper = mount(EnemyIntentTelemetry, { props: { frame: sample, missionState: 'RUNNING', docked: true } })
    expect(wrapper.get('svg').attributes('aria-label')).toBe('当前队形实际位置俯视图')
    expect(wrapper.findAll('[data-formation-agent]')).toHaveLength(2)
    expect(wrapper.findAll('[data-target-code]')).toHaveLength(2)
    expect(wrapper.find('[data-track]').exists()).toBe(false)
    expect(wrapper.get('.formation-review-note').text()).toContain('安全间距限制')
    expect(wrapper.get('.intent-status').text()).toContain('持续队形演示')
    expect(wrapper.get('.formation-review-note').text()).toContain('持续演示')
    await wrapper.get('button[aria-pressed="true"]').trigger('click')
    expect(wrapper.find('[data-formation-agent]').exists()).toBe(false)
    expect(wrapper.find('[data-track]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('keeps showing the simulation response after an imported track ends', () => {
    const sample = replayFrame(32)
    Object.assign(sample.metrics.enemyIntent as object, {
      source: 'IMPORTED_REPLAY', replayEnded: true, responseStage: 'GUARDING', readyGuardCount: 1,
    })
    const wrapper = mount(EnemyIntentTelemetry, { props: { frame: sample, missionState: 'RUNNING' } })
    expect(wrapper.get('.intent-status').text()).toContain('意图已识别')
    expect(wrapper.get('.intent-verdict').text()).toContain('守卫就位 1/2')
    wrapper.unmount()
  })

  it('moves the window inside its parent and supports resetting its position', async () => {
    const wrapper = mount(EnemyIntentTelemetry, { props: { frame: frame(), missionState: 'RUNNING' } })
    expect(wrapper.get('footer').text()).toContain('数据集回放')
    const panel = wrapper.get('section').element as HTMLElement
    const parent = document.createElement('div')
    Object.defineProperties(parent, { clientWidth: { value: 800 }, clientHeight: { value: 600 } })
    Object.defineProperties(panel, {
      offsetParent: { value: parent }, offsetWidth: { value: 320 }, offsetHeight: { value: 400 },
      offsetLeft: { get: () => parseFloat(panel.style.left || '14') },
      offsetTop: { get: () => parseFloat(panel.style.top || '14') },
    })
    const header = wrapper.get('header')
    const element = header.element as HTMLElement
    element.setPointerCapture = vi.fn()
    element.hasPointerCapture = vi.fn().mockReturnValue(true)
    element.releasePointerCapture = vi.fn()
    async function pointer(type: string, clientX = 0, clientY = 0) {
      const event = new MouseEvent(type, { button: 0, clientX, clientY, bubbles: true })
      Object.defineProperty(event, 'pointerId', { value: 1 })
      element.dispatchEvent(event)
      await nextTick()
    }
    await pointer('pointerdown', 60, 50)
    await pointer('pointermove', 260, 80)
    expect(panel.style.left).toBe('214px')
    expect(panel.style.top).toBe('44px')
    await pointer('pointermove', 9999, 9999)
    expect(panel.style.left).toBe('480px')
    expect(panel.style.top).toBe('200px')
    await pointer('pointerup')
    expect(element.releasePointerCapture).toHaveBeenCalledWith(1)
    await header.trigger('keydown', { key: 'ArrowLeft' })
    expect(panel.style.left).toBe('470px')
    await wrapper.get('[aria-label="复位轨迹窗口"]').trigger('click')
    expect(panel.style.left).toBe('')
    wrapper.unmount()
  })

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
    for (let i = 0; i < 1250; i++) history = appendEnemyTracks(history, replayFrame(i))
    expect(history.tracks[0]?.points).toHaveLength(1200)
    expect(intentProbabilities({ CLASS_09: .49, CLASS_10: .47, CLASS_03: NaN })).toEqual([
      { code: 'CLASS_09', name: 'CLASS_09', value: .49 },
      { code: 'CLASS_10', name: 'CLASS_10', value: .47 },
    ])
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

  it.each(['strike', 'random'])('uses north-up replay positions throughout %s without guide lines', async scenario => {
    const wrapper = mount(EnemyIntentTelemetry, {
      props: { frame: replayFrame(0, 1, scenario), missionState: 'RUNNING', topDown: true, docked: true },
    })
    const xy = (selector: string) => wrapper.get(selector).attributes('transform')!
      .slice(10, -1).split(',').map(Number) as [number, number]
    const escort = () => xy('.escort-marker')
    const start = escort()
    for (const step of [0, 12, 31, 32, 33, 50]) {
      const sample = replayFrame(step, 1, scenario)
      if (step % 2) sample.targets.reverse()
      await wrapper.setProps({ frame: sample })
      expect(wrapper.text()).toContain('北 ↑ · 俯视')
      expect(wrapper.text()).not.toContain('虚线')
      expect(wrapper.find('svg line, svg [stroke-dasharray], .track-views').exists()).toBe(false)
      const [cx, cy] = escort()
      const [eastX, eastY] = xy('[data-target-code="THREAT-001"]')
      const [southX, southY] = xy('[data-target-code="THREAT-002"]')
      expect(eastY).toBeCloseTo(cy)
      expect(southX).toBeCloseTo(cx)
      expect(eastX).toBeGreaterThan(cx)
      expect(southY).toBeGreaterThan(cy)
      expect((eastX - cx) / (100 - step)).toBeCloseTo((southY - cy) / (200 - step))
      const points = wrapper.get('polyline[data-track="THREAT-001"]').attributes('points')!
      expect(points.split(' ').pop()).toBe(`${eastX.toFixed(1)},${eastY.toFixed(1)}`)
      expect(wrapper.get('[data-target-code="THREAT-001"] path').attributes('transform')).toBe('rotate(70)')
    }
    expect(escort()).not.toEqual(start)
    await wrapper.get('.track-tools button').trigger('click')
    expect(wrapper.find('[data-track]').exists()).toBe(false)
    expect(wrapper.findAll('[data-target-code]')).toHaveLength(2)
    expect(wrapper.find('.escort-marker').exists()).toBe(true)
    wrapper.unmount()
  })

  it('uses positions from the same replay for all markers and discards old trails on reset', async () => {
    const sample = replayFrame(32)
    const view = readUnityTargetView({
      runId: 1, sequence: 32, sample: 1, aspect: 2,
      projection: [.01, 0, 0, 0, 0, 0, .01, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      targets: sample.targets.map(t => ({ ...t, x: -t.x, y: -t.y })),
    })!
    const wrapper = mount(EnemyIntentTelemetry, {
      props: { frame: sample, missionState: 'RUNNING', topDown: true, targetView: view },
    })
    const east = (selector: string) => Number(wrapper.get(selector).attributes('transform')!.slice(10).split(',')[0])
    expect(east('[data-target-code="THREAT-001"]')).toBeLessThan(east('.escort-marker'))
    await wrapper.setProps({ frame: replayFrame(0, 2) })
    expect(east('[data-target-code="THREAT-001"]')).toBeGreaterThan(east('.escort-marker'))
    expect(wrapper.get('polyline[data-track="THREAT-001"]').attributes('points')!.split(' ')).toHaveLength(1)
    const missing = replayFrame(1, 2)
    missing.targets.pop()
    await wrapper.setProps({ frame: missing })
    expect(wrapper.find('.escort-marker').exists()).toBe(false)
    expect(wrapper.findAll('polyline[data-track]')).toHaveLength(2)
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

  it('keeps a docked chart north-up when the Unity camera changes', async () => {
    const payload = {
      runId: 1, sequence: 3, sample: 18, aspect: 2,
      projection: [0, 0, .01, 0, -.01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      targets: [
        { code: 'THREAT-001', x: -20, y: -30, z: 0, heading: 0 },
        { code: 'THREAT-002', x: 20, y: 30, z: 0, heading: 0 },
        { code: 'PROTECTED-001', x: 0, y: 0, z: 0, heading: 0 },
      ],
    }
    const wrapper = mount(EnemyIntentTelemetry, {
      props: { frame: frame(4), missionState: 'RUNNING', docked: true, targetView: readUnityTargetView(payload) },
    })
    const boat = wrapper.get('[data-target-code="THREAT-001"]')
    const initial = boat.attributes('transform')
    expect(wrapper.get('section').classes()).toContain('docked')
    expect(wrapper.get('svg').attributes('aria-label')).toBe('正北朝上的敌艇轨迹平面图')
    expect(wrapper.get('header').attributes('tabindex')).toBeUndefined()
    expect(wrapper.find('.intent-observation').exists()).toBe(false)
    expect(wrapper.text()).toContain('Unity 已接收 · #3')

    const projection = [...payload.projection]
    projection[2] = -.01
    await wrapper.setProps({ targetView: readUnityTargetView({ ...payload, sample: 19, projection }) })
    expect(boat.attributes('transform')).toBe(initial)
    const targets = [{ ...payload.targets[0]!, x: -30 }, ...payload.targets.slice(1)]
    await wrapper.setProps({ targetView: readUnityTargetView({ ...payload, sequence: 4, sample: 20, projection, targets }) })
    expect(boat.attributes('transform')).not.toBe(initial)
    expect(wrapper.get('[data-track="THREAT-001"]').attributes('points')?.split(' ')).toHaveLength(2)
    wrapper.unmount()
  })
  it('retains rendered trails across camera-report gaps and panel remounts', async () => {
    const view = (sample: number, runId = 1) => readUnityTargetView({
      runId, sequence: 4, sample, aspect: 2,
      projection: [.01, 0, 0, 0, 0, 0, .01, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      targets: [...frame(sample, runId).targets,
        { code: 'PROTECTED-001', x: 0, y: 0, z: 0, heading: 0 }],
    })!
    const first = view(1)
    const second = view(2)
    const wrapper = mount(EnemyIntentTelemetry, {
      props: { frame: frame(4), missionState: 'RUNNING', targetView: first },
    })
    await wrapper.setProps({ targetView: null })
    await wrapper.setProps({ targetView: second })
    expect(wrapper.get('[data-track="THREAT-001"]').attributes('points')?.split(' ')).toHaveLength(2)
    expect(wrapper.text()).toContain('航迹 1 m')
    await wrapper.setProps({ targetView: null })
    await wrapper.setProps({ targetView: { ...view(3), sample: 1, sequence: 5 } })
    expect(wrapper.get('[data-track="THREAT-001"]').attributes('points')?.split(' ')).toHaveLength(3)
    wrapper.unmount()

    let renderedTrackHistory = appendEnemyTracks(emptyEnemyTracks(), { ...first, sequence: first.sample })
    renderedTrackHistory = appendEnemyTracks(renderedTrackHistory, { ...second, sequence: second.sample })
    const restored = mount(EnemyIntentTelemetry, {
      props: { frame: frame(4), missionState: 'RUNNING', targetView: second, renderedTrackHistory },
    })
    expect(restored.get('[data-track="THREAT-001"]').attributes('points')?.split(' ')).toHaveLength(2)
    await restored.setProps({ frame: frame(1, 2), targetView: view(1, 2) })
    expect(restored.get('[data-track="THREAT-001"]').attributes('points')?.split(' ')).toHaveLength(1)
    restored.unmount()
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
