import { effectScope } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { San60Status } from '@/types/san60'
import { useSan60Status } from '../san60Status'

function state(mode = 'live', age: number | null = 0, source = 'local-usb-live') {
  return { connected: true, serviceAvailable: true,
    state: { mode, arrival_age_s: age, latest: { source } } } as San60Status
}

describe('SAN60 数据来源和有效期', () => {
  let scope: ReturnType<typeof effectScope>
  let view: ReturnType<typeof useSan60Status>
  beforeEach(() => {
    vi.useFakeTimers()
    scope = effectScope()
    view = scope.run(() => useSan60Status())!
  })
  afterEach(() => { scope.stop(); vi.useRealTimers() })

  it('仅新鲜实测显示实时，响应停滞时扣除请求耗时自动标记历史', () => {
    view.update(state('live', 1), 500)
    expect(view.label.value).toBe('实时')
    vi.advanceTimersByTime(1501)
    expect(view.label.value).toBe('历史')
    expect(view.stale.value).toBe(true)
    view.update(state())
    expect(view.live.value).toBe(true)
    view.update(null)
    expect(view.live.value).toBe(false)
    expect(view.label.value).toBe('历史')
    expect(view.serviceAvailable.value).toBe(false)
    expect(view.snapshot.value?.latest).toBeTruthy()
  })
  it.each([null, NaN, -1, 3.1])('拒绝无效或陈旧年龄 %s', age => {
    view.update(state('live', age))
    expect(view.live.value).toBe(false)
  })
  it.each([
    ['bag', 'BAG 回放'], ['demo', '模拟演示'], ['external', '外部输入'], ['idle', '历史'], ['error', '历史'],
  ])('%s 模式不会被连接状态误标为实测', (mode, label) => {
    view.update(state(mode))
    expect(view.label.value).toBe(label)
    expect(view.live.value).toBe(false)
  })
  it('合成来源、断流和未收到首帧分别表示', () => {
    view.update(state('live', 0, 'simulation'))
    expect(view.kind.value).toBe('demo')
    const result = state()
    view.update({ ...result, connected: false })
    expect(view.kind.value).toBe('history')
    expect(view.serviceAvailable.value).toBe(true)
    view.update({ ...result, state: { ...result.state!, latest: null } })
    expect(view.kind.value).toBe('empty')
    view.update({ ...state(), serviceAvailable: false })
    expect(view.live.value).toBe(false)
  })
})
