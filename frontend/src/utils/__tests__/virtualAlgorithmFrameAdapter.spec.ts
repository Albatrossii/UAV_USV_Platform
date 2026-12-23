import { describe, expect, it } from 'vitest'
import { adaptVirtualAlgorithmFrame } from '../virtualAlgorithmFrameAdapter'
import type { AlgorithmRuntimeFrame } from '@/types/mission'
import { buildReturnInfrastructure, toGlobalReturnInfrastructure } from '../virtualReturnInfrastructure'
const frame = (coordinateFrame: 'FLEET_LOCAL_ENU' | 'GLOBAL_ENU') => ({
  runId: 991001, sequence: 12, timestamp: 1000, coordinateFrame,
  agents: [{ code: 'UAV-001', type: 'UAV', x: 10, y: 20, z: 25, heading: 90, status: 'ACTIVE' },
    { code: 'USV-001', type: 'USV', x: -2, y: 3, z: 0, heading: 180, status: 'ACTIVE' }],
  targets: [{ code: 'PROTECTED-001', type: 'ESCORT_TARGET', x: 1, y: 2, z: 0, heading: 0, visible: true },
    { code: 'THREAT-001', type: 'THREAT_TARGET', x: 5, y: 6, z: 0, heading: 270, visible: true }],
} as AlgorithmRuntimeFrame)
describe('original algorithm pose compatibility', () => {
  it.each([
    ['MODE_CRUISE', 0], ['MODE_CONTINUOUS_OBS', 0], ['MODE_ARC_FORMATION', 1],
    ['MODE_PERIMETER_OBS', 1], ['MODE_COOP_CONVERGE', 2], ['MODE_SHOW_RESULT', 2],
  ])('selects the ring from the neutral stage %s', (stage, highlight) => {
    const input = frame('GLOBAL_ENU')
    input.metrics = { enemyIntent: { enabled: true, model: 'double_99', status: 'RECOGNIZED',
      stageIndex: 2, stage, stageName: 'custom' } }
    expect(adaptVirtualAlgorithmFrame(input).payload.trajectoryHud?.highlight).toBe(highlight)
  })
  it.each(['DATASET_REPLAY', 'SIMULATED_SENSOR', 'IMPORTED_REPLAY'])(
    'frames both observed targets and labels the same WebGL pose for %s', source => {
      const input = frame('GLOBAL_ENU')
      input.targets.push({ ...input.targets[1]!, code: 'THREAT-002', x: 105, y: 106 })
      const intent = { enabled: true, model: 'double_99', source, status: 'OBSERVING',
        statusName: 'Observing', observedFrames: 12, windowLength: 32 }
      input.metrics = { enemyIntent: intent }
      const observation = adaptVirtualAlgorithmFrame(input).payload
      expect(observation.responseOverview).toBe(true)
      expect(observation.targets.map(t => t.deviceCode)).toEqual(['PROTECTED-001', 'THREAT-001', 'THREAT-002'])
      expect(observation.targets[2]).toMatchObject({ eastM: 105, northM: 106, state: 'THREAT_TARGET' })
      expect(observation.trajectoryHud).toMatchObject({ progress: '12 / 32', title: 'Observing', detail: '' })
      const recognized = { ...intent, status: 'RECOGNIZED', observedFrames: 32, stageIndex: 0,
        class_id: 'CLASS_09', intentName: 'Class IX', responseName: 'Group', responseActive: false,
        statusName: 'Awaiting input', confidence: .875 }
      input.metrics = { enemyIntent: recognized }
      expect(adaptVirtualAlgorithmFrame(input).payload.trajectoryHud).toMatchObject({
        stageIndex: 0, title: 'Awaiting input', detail: 'Class IX · 87.50%',
      })
      for (const stageIndex of [1, 2, 3]) {
        input.sequence += 18
        input.metrics = { enemyIntent: {
          ...recognized, responseActive: true, stageIndex, stageName: 'Phase ' + stageIndex,
        } }
        const active = adaptVirtualAlgorithmFrame(input).payload
        expect(active.trajectoryHud).toEqual({
          status: 'RECOGNIZED', stageIndex, highlight: 0, progress: stageIndex + ' / 3',
          title: 'Phase ' + stageIndex, detail: 'Class IX · 87.50% · Group',
        })
        expect(active.targets).toEqual(observation.targets)
      }
      input.metrics = { enemyIntent: { ...intent, status: 'CANCELLED' } }
      expect(adaptVirtualAlgorithmFrame(input).payload.trajectoryHud).toBeUndefined()
    },
  )

  it('carries the response camera cue through skipped frames without changing replay poses', () => {
    const input = frame('GLOBAL_ENU')
    const original = adaptVirtualAlgorithmFrame(input)
    const recognized = { enabled: true, source: 'DATASET_REPLAY', status: 'RECOGNIZED' }
    for (const enemyIntent of [
      { ...recognized, status: 'OBSERVING', observedFrames: 32 },
      { ...recognized, status: 'CANCELLED' },
      { ...recognized, enabled: false },
      { ...recognized, source: 'SENSOR' },
    ]) {
      input.metrics = { enemyIntent }
      expect(adaptVirtualAlgorithmFrame(input)).toEqual(original)
    }
    input.metrics = { enemyIntent: recognized }
    const response = adaptVirtualAlgorithmFrame(input)
    expect(response).toEqual({ ...original, payload: { ...original.payload, responseOverview: true } })
    input.sequence += 14
    expect(adaptVirtualAlgorithmFrame(input, response.nextState).payload.responseOverview).toBe(true)
    expect(adaptVirtualAlgorithmFrame(frame('GLOBAL_ENU')).payload.responseOverview).toBeUndefined()
  })

  it('preserves preset replay poses without requesting the low-angle response overview', () => {
    const input = frame('GLOBAL_ENU')
    const original = adaptVirtualAlgorithmFrame(input).payload
    input.metrics = { enemyIntent: { enabled: true, model: 'double_99', rangeReplay: true,
      source: 'DATASET_REPLAY', status: 'RECOGNIZED', stageIndex: 2 } }
    const response = adaptVirtualAlgorithmFrame(input).payload
    expect(response.responseOverview).toBeUndefined()
    expect(response.vehicles).toEqual(original.vehicles)
    expect(response.targets).toEqual(original.targets)
  })

  it('converts local ENU once and preserves run, frame and all target identities', () => {
    const input=frame('FLEET_LOCAL_ENU')
    const origin={ eastM: -360, northM: -285, upM: 0 }
    const first=adaptVirtualAlgorithmFrame(input,new Map(),{fleetOrigin:origin})
    expect(first.payload).toMatchObject({runId:991001,sequence:12,sampleTime:1000,coordinateFrame:'GLOBAL_ENU'})
    expect(first.payload.vehicles[0]).toMatchObject({deviceCode:'UAV-001',eastM:-350,northM:-265,upM:25,headingDeg:90})
    expect(first.payload.targets.map(x=>x.deviceCode)).toEqual(['PROTECTED-001','THREAT-001'])
    const replay=adaptVirtualAlgorithmFrame(input,first.nextState,{fleetOrigin:origin})
    expect(replay.payload).toEqual(first.payload)
    expect(input.agents[0]?.x).toBe(10)
  })
  it('does not add fleet origin to already global coordinates', () => {
    const result=adaptVirtualAlgorithmFrame(frame('GLOBAL_ENU'),new Map(),{fleetOrigin:{eastM:-360,northM:-285,upM:2}})
    expect(result.payload.vehicles[0]).toMatchObject({eastM:10,northM:20,upM:25,headingDeg:90})
    expect(result.payload.vehicles[1]).toMatchObject({eastM:-2,northM:3,upM:0,headingDeg:180})
  })
  it('binds a delayed forward-scout threat to an existing Unity target only with an explicit scene alias', () => {
    const input = frame('FLEET_LOCAL_ENU')
    input.metrics = { forwardScout: { enabled: true, targetCode: 'THREAT-001' } }
    const before = structuredClone(input)
    const origin = { eastM: -360, northM: -285, upM: 0 }
    const native = adaptVirtualAlgorithmFrame(input, new Map(), { fleetOrigin: origin })
    expect(native.payload.targets.map(target => target.deviceCode)).toEqual(['PROTECTED-001', 'THREAT-001'])
    const mapped = adaptVirtualAlgorithmFrame(input, new Map(), {
      fleetOrigin: origin, targetCodeAliases: { 'THREAT-001': 'TARGET-002' },
    })
    expect(mapped.payload.targets.map(target => target.deviceCode)).toEqual(['PROTECTED-001', 'TARGET-002'])
    expect(mapped.payload.targets[1]).toMatchObject({ eastM: -355, northM: -279, targetType: 'THREAT_TARGET' })
    expect(input).toEqual(before)
  })
})

describe('return infrastructure frame compatibility', () => {
  const origin = { eastM: -360, northM: -285, upM: 11 }
  const localLayout = () => buildReturnInfrastructure({ uavCount: 3, usvCount: 3, worldHeight: 280 })

  it.each(['FLEET_LOCAL_ENU', 'GLOBAL_ENU'] as const)('converts local metadata using its own frame even when vehicle coordinates use %s', coordinateFrame => {
    const input = frame(coordinateFrame)
    const infrastructure = localLayout()
    input.metrics = { returnInfrastructure: infrastructure }
    const original = structuredClone(input)
    const result = adaptVirtualAlgorithmFrame(input, new Map(), { fleetOrigin: origin })
    expect(result.payload.returnInfrastructure).toEqual(toGlobalReturnInfrastructure(infrastructure, origin))
    expect(input).toEqual(original)
    expect(adaptVirtualAlgorithmFrame(input, result.nextState, { fleetOrigin: origin }).payload.returnInfrastructure)
      .toEqual(result.payload.returnInfrastructure)
  })

  it.each(['FLEET_LOCAL_ENU', 'GLOBAL_ENU'] as const)('does not double-shift global metadata in a %s frame', coordinateFrame => {
    const input = frame(coordinateFrame)
    const global = toGlobalReturnInfrastructure(localLayout(), origin)
    input.metrics = { returnInfrastructure: global }
    expect(adaptVirtualAlgorithmFrame(input, new Map(), { fleetOrigin: origin }).payload.returnInfrastructure).toEqual(global)
  })

  it('accepts a fully global frame and global metadata without a fleet origin', () => {
    const input = frame('GLOBAL_ENU')
    const global = toGlobalReturnInfrastructure(localLayout(), origin)
    input.metrics = { returnInfrastructure: global }
    expect(adaptVirtualAlgorithmFrame(input).payload.returnInfrastructure).toEqual(global)
  })

  it('requires an explicit origin for local metadata even when the poses are already global', () => {
    const input = frame('GLOBAL_ENU')
    input.metrics = { returnInfrastructure: localLayout() }
    expect(() => adaptVirtualAlgorithmFrame(input)).toThrow(/origin/i)
  })

  it.each([undefined, {}, { returnInfrastructure: null }])('leaves legacy frames unchanged when return metadata is absent: %o', metrics => {
    const input = frame('FLEET_LOCAL_ENU')
    const expected = adaptVirtualAlgorithmFrame(input, new Map(), { fleetOrigin: origin })
    if (metrics !== undefined) input.metrics = metrics
    const adapted = adaptVirtualAlgorithmFrame(input, new Map(), { fleetOrigin: origin })
    expect(adapted.payload).toEqual(expected.payload)
    expect(adapted.nextState).toEqual(expected.nextState)
    expect(adapted.payload).not.toHaveProperty('returnInfrastructure')
  })

  it('rejects malformed return metadata without mutating the previous pose state', () => {
    const input = frame('GLOBAL_ENU')
    input.metrics = { returnInfrastructure: { version: 'bad' } }
    const previous = new Map([['UAV-001', { eastM: 5, northM: 6, upM: 7, timestamp: 900, headingDeg: 90 }]])
    const original = new Map(previous)
    expect(() => adaptVirtualAlgorithmFrame(input, previous)).toThrow()
    expect(previous).toEqual(original)
  })
})
