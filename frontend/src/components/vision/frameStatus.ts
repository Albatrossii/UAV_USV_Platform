import type { UnityVisualSensorMeta, VisualSensor } from '@/types/visualSensor'

// Information attached to the very image in the viewer, not a renderer heartbeat.
export interface DisplayFrame extends UnityVisualSensorMeta {
  origin: 'unity' | 'stream' | 'snapshot'
}

export interface CameraDisplay extends VisualSensor {
  stateLabel: string
  simulated: boolean
}

export function freshFrame(frame: DisplayFrame, now: number) {
  const lifetime = frame.origin === 'unity' ? 15_000 : 4_000
  const elapsed = now - frame.receivedAtMs
  if (elapsed < 0 || elapsed > lifetime) return false
  // Unity may report simulation time instead of UTC. Use its local arrival time.
  if (frame.origin === 'unity') return true
  return frame.timestampMs > 0 && Math.abs(now - frame.timestampMs) <= lifetime
}

export function cameraDisplay(
  sensor: VisualSensor, frame: DisplayFrame | undefined, now: number, local: boolean,
): CameraDisplay {
  const simulated = !!frame && (frame.origin === 'unity' ||
    /\b(unity|gazebo|sim|simulation|simulated|simulator|sitl|mock|demo)\b|仿真/i.test(frame.source.replace(/_/g, ' ')))
  const fresh = !!frame && freshFrame(frame, now) && (frame.origin === 'unity' || (!local &&
    !(sensor.status === 'STALE' && sensor.timestampMs >= frame.timestampMs)))
  const age = frame ? now - frame.timestampMs : -1
  const stateLabel = !frame ? (local ? '未连接平台' : '暂无画面')
    : !fresh ? (simulated ? '仿真已过期' : '画面已过期')
    : simulated ? '仿真画面' : frame.origin === 'snapshot' ? '平台快照' : '平台回传'
  return {
    ...sensor,
    simulated,
    stateLabel,
    status: fresh ? 'ONLINE' : frame ? 'STALE' : 'WAITING',
    source: frame?.source || '',
    width: frame?.width || 0,
    height: frame?.height || 0,
    fps: fresh && frame && Number.isFinite(frame.fps) && frame.fps > 0 ? frame.fps : 0,
    latencyMs: fresh && age >= 0 && age <= 15_000 ? Math.round(age) : -1,
    timestampMs: frame?.timestampMs || 0,
  }
}
