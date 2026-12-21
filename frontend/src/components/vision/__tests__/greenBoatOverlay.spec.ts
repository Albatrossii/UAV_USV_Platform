import { describe, expect, it } from 'vitest'
import { visibleBoatOverlay } from '../greenBoatOverlay'

describe('绿船识别框', () => {
  const hit = { bbox: [12, 10, 90, 60], confidence: .88 }
  const frame = { frameTimestamp: 5000, imageWidth: 320, imageHeight: 180, detections: [hit] }

  it('忽略过期、来自未来和非法大小的画面', () => {
    expect(visibleBoatOverlay(frame, 6001)).toBeNull()
    expect(visibleBoatOverlay(frame, 4999)).toBeNull()
    expect(visibleBoatOverlay({ ...frame, imageWidth: 0 }, 5100)).toBeNull()
  })

  it('保留置信度，过滤越界、反向和低置信度的框', () => {
    const overlay = visibleBoatOverlay({ ...frame, detections: [
      hit, { ...hit, confidence: .64 }, { ...hit, bbox: [30, 10, 9, 50] },
      { ...hit, bbox: [12, 10, 340, 60] }, { ...hit, confidence: Number.NaN },
    ] }, 5500)
    expect(overlay?.detections).toEqual([hit])
  })
})
