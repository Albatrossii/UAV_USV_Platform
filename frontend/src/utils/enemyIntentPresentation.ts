import type { AlgorithmRuntimeFrame, AlgorithmTargetFrame } from '@/types/mission'

export const intentNames: Record<string, string> = {
  assembly: '集结', evasion: '规避', strike: '打击', surveillance: '监视', tracking: '跟踪',
}
export function stagedIntentResponseLabel(result: Record<string, unknown> | undefined) {
  switch (result?.responseStage) {
    case 'WAITING_FOR_GUARD':
      return '等待感知后开始守卫'
    case 'GUARDING': {
      const ready = `守卫就位 ${result.readyGuardCount ?? 0}/2`
      return typeof result.captureStartError === 'string' && result.captureStartError
        ? `${ready} · 暂未切换围捕 · ${result.captureStartError}` : ready
    }
    case 'CAPTURING':
      return '协同围捕中'
    case 'CAPTURE_COMPLETE':
      return '协同围捕完成'
    default:
      return ''
  }
}

export function intentResponseLabel(result: Record<string, unknown>) {
  if (result.operatorOverride) return '人工接管'
  if (result.mode === 'manual' || result.responseAction === 'manual') return '等待人工指令'
  const stage = stagedIntentResponseLabel(result)
  if (stage) return stage
  const action = ({ escort: '护航监视', guard: '守卫拦阻', capture: '协同围捕' } as Record<string, string>)[String(result.responseAction)]
  if (!action) return '等待处置状态'
  return result.pendingAction ? `${action} · 等待进入感知范围后执行` : `自动处置 · ${action}`
}

export function importedReplayStatus(value: unknown) {
  if (!value || typeof value !== 'object') return null
  const result = value as Record<string, unknown>
  if (result.enabled !== true || result.source !== 'IMPORTED_REPLAY' || result.status !== 'RECOGNIZED'
    || result.observedFrames !== 32 || result.windowLength !== 32 || typeof result.intent !== 'string') return null
  const intent = result.intent
  if (!Object.prototype.hasOwnProperty.call(intentNames, intent)) return null
  const appearance = result.responseAction === 'capture' || result.responseAction === 'guard'
    ? result.responseAction : 'escort'
  const { replayedFrames, totalReplayFrames } = result
  const progress = typeof replayedFrames === 'number' && Number.isSafeInteger(replayedFrames)
    && typeof totalReplayFrames === 'number' && Number.isSafeInteger(totalReplayFrames)
    && totalReplayFrames >= 32 && replayedFrames >= 32 && replayedFrames <= totalReplayFrames
    ? { current: replayedFrames, total: totalReplayFrames } : null
  return { appearance, label: intentResponseLabel(result), intent, intentName: intentNames[intent], ended: result.replayEnded === true, progress }
}

export function intentProbabilities(value: unknown) {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return Object.entries(intentNames).map(([code, name]) => ({
    code, name, value: typeof record[code] === 'number' && Number.isFinite(record[code])
      ? Math.min(1, Math.max(0, Number(record[code]))) : 0,
  })).sort((a, b) => b.value - a.value)
}

export interface EnemyTrack {
  code: string
  points: Array<{ x: number; y: number }>
  target: AlgorithmTargetFrame
}
export interface EnemyTrackHistory { runId: number; sequence: number; tracks: EnemyTrack[] }
export const emptyEnemyTracks = (): EnemyTrackHistory => ({ runId: 0, sequence: -1, tracks: [] })

export function showsEnemyTracks(frame: AlgorithmRuntimeFrame | null) {
  return !!frame && (frame.metrics.enemyIntent != null || (frame.algorithmCode.startsWith('ESCORT_GUARD')
    && frame.targets.some(target => target.type === 'THREAT_TARGET')))
}

export function appendEnemyTracks(
  previous: EnemyTrackHistory, frame: Pick<AlgorithmRuntimeFrame, 'runId' | 'sequence' | 'targets'>,
): EnemyTrackHistory {
  const history = previous.runId === frame.runId ? previous : emptyEnemyTracks()
  if (frame.sequence <= history.sequence) return history
  const targets = frame.targets.filter(t => t.type === 'THREAT_TARGET' && t.visible !== false
    && Number.isFinite(t.x) && Number.isFinite(t.y))
  return {
    runId: frame.runId, sequence: frame.sequence,
    tracks: targets.map(target => {
      const points = [...(history.tracks.find(t => t.code === target.code)?.points ?? [])]
      const last = points[points.length - 1]
      if (!last || Math.hypot(last.x - target.x, last.y - target.y) >= .1) points.push({ x: target.x, y: target.y })
      return { code: target.code, target: { ...target }, points: points.slice(-1200) }
    }),
  }
}

export interface UnityTargetView {
  runId: number
  sequence: number
  sample: number
  aspect: number
  projection: number[]
  targets: AlgorithmTargetFrame[]
}

export function readUnityTargetView(payload?: Record<string, unknown>): UnityTargetView | null {
  if (!payload) return null
  const { runId, sequence, sample, aspect, projection, targets } = payload
  if (typeof runId !== 'number' || !Number.isSafeInteger(runId) || runId <= 0
    || typeof sequence !== 'number' || !Number.isSafeInteger(sequence)
    || typeof sample !== 'number' || !Number.isSafeInteger(sample) || sample <= 0
    || typeof aspect !== 'number' || !Number.isFinite(aspect) || aspect <= 0
    || !Array.isArray(projection) || projection.length !== 16 || !projection.every(Number.isFinite)
    || !Array.isArray(targets) || targets.length !== 3) return null
  const boats: AlgorithmTargetFrame[] = []
  for (const target of targets) {
    if (!target || typeof target.code !== 'string' || !/^(THREAT|PROTECTED)-\d+$/.test(target.code)
      || boats.some(boat => boat.code === target.code)
      || ![target.x, target.y, target.z, target.heading].every(Number.isFinite)) return null
    boats.push({ code: target.code, x: target.x, y: target.y, z: target.z, heading: target.heading, visible: true,
      type: target.code.startsWith('THREAT-') ? 'THREAT_TARGET' : 'ESCORT_TARGET' })
  }
  if (boats.filter(boat => boat.type === 'THREAT_TARGET').length !== 2) return null
  return { runId, sequence, sample, aspect, projection, targets: boats }
}

export function projectUnityTarget(
  projection: number[], point: { x: number; y: number; z?: number },
) {
  const { x, y, z = 0 } = point
  // Matrix inputs follow Unity's east, up, north axis order.
  const row = (i: number) => projection[i]! * x + projection[i + 1]! * z + projection[i + 2]! * y + projection[i + 3]!
  const w = row(12)
  if (w <= 1e-6) return null
  return { x: (1 + row(0) / w) / 2, y: (1 - row(4) / w) / 2 }
}
