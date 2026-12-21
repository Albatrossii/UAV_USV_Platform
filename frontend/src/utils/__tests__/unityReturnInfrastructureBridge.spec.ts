import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { buildReturnInfrastructure, toGlobalReturnInfrastructure } from '../virtualReturnInfrastructure'

function hostBridge() {
  const html = readFileSync(resolve(process.cwd(), 'public/unity-virtual-fleet/index.html'), 'utf8')
  const names = ['sendPlatformBridge', 'finiteNumber', 'normalizePose', 'normalizePoseBatch', 'normalizeMissionState', 'normalizeCommand', 'dispatchToUnity', 'createTrajectoryHud', 'eventPayload', 'postUnityMessage']
  const source = names.map(name => {
    const match = html.match(new RegExp(`function ${name}\\([^]*?\\n      \\}`))?.[0]
    expect(match, `deployed WebGL bridge function ${name}`).toBeTruthy()
    return match
  }).join('\n')
  const SendMessage = vi.fn()
  const window = { uavUsvUnityInstance: { SendMessage }, parent: { postMessage: vi.fn() }, location }
  const hud = new DOMParser().parseFromString(html, 'text/html').getElementById('trajectory-hud')!
  const receive = html.match(/window\.receiveUnityMessage = function[^]*?\n      \};/)?.[0]
  const bridge = new Function('window', 'hud', `
    var runId = '', activeScenarioReadyRunId = '', latestAppliedPoseSequence = 0;
    var runtimeScope = 'VIRTUAL_FLEET', runtimeInstanceId = 'test', missionId = '';
    ${source}
    var trajectoryHud = createTrajectoryHud(hud);
    ${receive}
    return { normalizePoseBatch, dispatchToUnity, receive: window.receiveUnityMessage };
  `)(window, hud) as {
    receive: (message: { type: string; payload: Record<string, unknown> }) => void
    normalizePoseBatch: (payload: Record<string, unknown>) => Record<string, unknown>
    dispatchToUnity: (message: { type: string; requestId?: string; payload: Record<string, unknown> }) => boolean
  }
  return { ...bridge, SendMessage, hud }
}

const infrastructure = () => toGlobalReturnInfrastructure(
  buildReturnInfrastructure({ uavCount: 9, usvCount: 17, worldHeight: 400 }),
  { eastM: -360, northM: -285, upM: 6 },
)

describe('deployed Unity return infrastructure bridge', () => {
  it('preserves complete return metadata when normalizing a pose batch', () => {
    const bridge = hostBridge()
    const returnInfrastructure = infrastructure()
    const payload = { runId: 7001, sequence: 12, vehicles: [{ deviceCode: 'UAV-001', eastM: -360, northM: -285, upM: 30 }], returnInfrastructure }
    const original = structuredClone(payload)
    const normalized = bridge.normalizePoseBatch(payload)
    expect(normalized.returnInfrastructure).toEqual(returnInfrastructure)
    expect(normalized.poses).toHaveLength(1)
    expect(payload).toEqual(original)
  })

  it.each([true, false, undefined, 'true'])('passes only a boolean camera cue with the rendered frame (%s)', value => {
    const bridge = hostBridge()
    const payload = { runId: 7001, sequence: 32, responseOverview: value }
    expect(bridge.dispatchToUnity({ type: 'applyPoseBatch', payload })).toBe(true)
    const [, method, serialized] = bridge.SendMessage.mock.calls[0]!
    expect(method).toBe('ApplyPoseBatch')
    expect(JSON.parse(serialized)).toMatchObject({ runId: 7001, sequence: 32, responseOverview: value === true })
  })

  it.each(['loadScenario', 'regenerateScenario', 'applyPoseBatch'])('sends %s infrastructure unchanged through the actual serialized PlatformBridge payload', type => {
    const bridge = hostBridge()
    const returnInfrastructure = infrastructure()
    const payload = { runId: 7001, sequence: 12, uavCount: 9, usvCount: 17, returnInfrastructure }
    const original = structuredClone(payload)
    expect(bridge.dispatchToUnity({ type, requestId: 'port-metadata-test', payload })).toBe(true)
    expect(bridge.SendMessage).toHaveBeenCalledOnce()
    const [objectName, method, serialized] = bridge.SendMessage.mock.calls[0]!
    expect(objectName).toBe('PlatformBridge')
    expect(method).toBe(type === 'loadScenario' ? 'LoadScenario' : type === 'regenerateScenario' ? 'RegenerateScenario' : 'ApplyPoseBatch')
    expect(JSON.parse(serialized)).toMatchObject({ requestId: 'port-metadata-test', returnInfrastructure })
    expect(payload).toEqual(original)
  })

  it.each(['loadScenario', 'regenerateScenario', 'applyPoseBatch'])('retains legacy %s compatibility without fabricating an infrastructure layout', type => {
    const bridge = hostBridge()
    expect(bridge.dispatchToUnity({ type, payload: { runId: 7001, sequence: 12 } })).toBe(true)
    const serialized = bridge.SendMessage.mock.calls[0]![2]
    const payload = JSON.parse(serialized)
    expect(payload.returnInfrastructure == null).toBe(true)
  })
})

describe('main Unity fleet trajectory overlay', () => {
  it('applies ring emphasis with accepted poses only, including live toggles during a pause', async () => {
    const { dispatchToUnity, receive, SendMessage } = hostBridge()
    const runId = 73
    const set = (outer: boolean) => dispatchToUnity({ type: 'referenceRings',
      payload: { runId, enabled: true, outer, inner: true, outerM: 168, innerM: 56 } })
    const last = () => JSON.parse(SendMessage.mock.calls.filter(([, method]) => method === 'SetReferenceRings').at(-1)![2])
    dispatchToUnity({ type: 'loadScenario', payload: { runId } })
    receive({ type: 'scenarioReady', payload: { runId, success: true } })
    set(true)
    await Promise.resolve()
    expect(SendMessage).toHaveBeenCalledWith('PlatformBridge', 'SetEscortRanges', '0')
    expect(last()).toMatchObject({ enabled: true, highlight: 0 })
    dispatchToUnity({ type: 'applyPoseBatch', payload: { runId, sequence: 9,
      trajectoryHud: { status: 'RECOGNIZED', title: 'Step', stageIndex: 2, highlight: 2 } } })
    receive({ type: 'poseFrameApplied', payload: { runId, success: false, sequence: 9 } })
    await Promise.resolve()
    expect(last().highlight).toBe(0)
    receive({ type: 'poseFrameApplied', payload: { runId, success: true, sequence: 9 } })
    await Promise.resolve()
    expect(last().highlight).toBe(2)
    dispatchToUnity({ type: 'missionPause', payload: { runId } })
    set(false)
    await Promise.resolve()
    expect(last()).toMatchObject({ outer: false, inner: true, highlight: 2 })
    dispatchToUnity({ type: 'missionStop', payload: { runId } })
    await Promise.resolve()
    expect(last().enabled).toBe(false)
  })

  it('waits for the matching successful pose, survives a pause and discards old runs', () => {
    const { hud, dispatchToUnity, receive } = hostBridge()
    const load = (runId: number) => {
      dispatchToUnity({ type: 'loadScenario', payload: { runId } })
      receive({ type: 'scenarioReady', payload: { runId, success: true } })
    }
    const send = (sequence: number, stageIndex: number) => dispatchToUnity({
      type: 'applyPoseBatch', payload: { runId: 45, sequence,
        trajectoryHud: { status: 'RECOGNIZED', stageIndex, title: 'Stage ' + stageIndex,
          progress: stageIndex + ' / 3', detail: '<em>untrusted</em>' } },
    })
    const applied = (sequence: number, success = true, runId = 45) => receive({
      type: 'poseFrameApplied', payload: { runId, sequence, success },
    })
    load(45)
    send(32, 1)
    expect(hud.hidden).toBe(true)
    applied(32, true, 44)
    expect(hud.hidden).toBe(true)
    applied(32)
    expect(hud.hidden).toBe(false)
    expect(hud.dataset.stage).toBe('1')
    expect(hud.textContent).toContain('<em>untrusted</em>')
    expect(hud.querySelector('em')).toBeNull()
    dispatchToUnity({ type: 'missionPause', payload: { runId: 45 } })
    expect(hud.querySelector('strong')?.textContent).toBe('Stage 1')
    dispatchToUnity({ type: 'missionResume', payload: { runId: 45 } })
    send(33, 2)
    applied(33, false)
    expect(hud.dataset.stage).toBe('1')
    send(40, 2)
    send(51, 3)
    applied(51)
    applied(40)
    expect(hud.dataset.stage).toBe('3')
    send(52, 3)
    load(46)
    applied(52)
    expect(hud.hidden).toBe(true)
    expect(hud.textContent?.trim()).toBe('')
  })

  it('accepts synchronous WebGL callbacks and clears the strip on stop', () => {
    const { hud, dispatchToUnity, receive, SendMessage } = hostBridge()
    const runId = 91
    dispatchToUnity({ type: 'loadScenario', payload: { runId } })
    receive({ type: 'scenarioReady', payload: { runId, success: true } })
    const frame = (sequence: number) => {
      SendMessage.mockImplementationOnce(() => receive({
        type: 'poseFrameApplied', payload: { runId, sequence, success: true },
      }))
      dispatchToUnity({ type: 'applyPoseBatch', payload: { runId, sequence,
        trajectoryHud: { status: 'OBSERVING', stageIndex: 0, progress: '12 / 32', title: 'Observing', detail: '' },
      } })
    }
    frame(1)
    expect(hud.textContent).toContain('12 / 32')
    dispatchToUnity({ type: 'missionStop', payload: { runId } })
    frame(2)
    expect(hud.hidden).toBe(true)
    expect(hud.textContent?.trim()).toBe('')
    dispatchToUnity({ type: 'missionStart', payload: { runId } })
    frame(3)
    expect(hud.hidden).toBe(false)
    dispatchToUnity({ type: 'missionState', payload: { runId, state: 'RESET' } })
    expect(hud.hidden).toBe(true)
  })
})
