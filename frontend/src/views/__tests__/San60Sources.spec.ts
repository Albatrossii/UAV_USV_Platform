import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '@/api/san60'
import Spatial from '../SituationalAwarenessView.vue'
import Heatmap from '../SignalHeatmapView.vue'

vi.mock('@/api/san60', () => ({
  fetchSan60State: vi.fn(), fetchLiveSan60State: vi.fn(), controlLiveSan60: vi.fn(),
  controlSan60: vi.fn(), ingestSan60: vi.fn(), interpolateSan60: vi.fn(),
}))
const stubs = { ContextHelp: true, San60Plots: true, RouterLink: true }
const offline = { connected: false, state: null, serviceUrl: '', message: '等待采集' }

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.mocked(api.fetchLiveSan60State).mockResolvedValue(offline)
  vi.mocked(api.fetchSan60State).mockResolvedValue(offline)
  vi.mocked(api.interpolateSan60).mockImplementation(async grid => ({ engine: 'IDW', values: grid.values }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks() })

describe('SAN60 数据源隔离', () => {
  it('实时三维只读取本机流，回放保留原有外部引擎', async () => {
    for (const liveSource of [true, false]) {
      const view = mount(Spatial, { props: { embedded: true, liveSource }, global: { stubs } })
      try {
        await flushPromises()
        expect(liveSource ? api.fetchLiveSan60State : api.fetchSan60State).toHaveBeenCalledTimes(1)
        expect(liveSource ? api.fetchSan60State : api.fetchLiveSan60State).not.toHaveBeenCalled()
      } finally { view.unmount(); vi.clearAllMocks() }
    }
  })

  it('选择热力图示例不会重启或清空在线采集', async () => {
    const view = mount(Heatmap, { props: { embedded: true }, global: { stubs } })
    try {
      await flushPromises()
      const source = view.get('option[value="demo"]').element.parentElement as HTMLSelectElement
      source.value = 'demo'
      source.dispatchEvent(new Event('change'))
      await flushPromises()
      expect(view.text()).toContain('示例数据')
      expect(api.fetchLiveSan60State).toHaveBeenCalled()
      expect(api.fetchSan60State).not.toHaveBeenCalled()
      expect(api.controlLiveSan60).not.toHaveBeenCalled()
      expect(api.ingestSan60).not.toHaveBeenCalled()
    } finally { view.unmount() }
  })

  it('热力图示例导出后可重新导入，保留示例标记和采样点', async () => {
    let file: Blob | undefined
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL(blob: Blob) { file = blob; return 'blob:local-test' }
      static override revokeObjectURL() {}
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const view = mount(Heatmap, { props: { embedded: true }, global: { stubs } })
    try {
      await flushPromises()
      const source = view.get('option[value="demo"]').element.parentElement as HTMLSelectElement
      source.value = 'demo'
      source.dispatchEvent(new Event('change'))
      await flushPromises()
      await view.get('[aria-label="导出测量数据"]').trigger('click')
      expect(file).toBeDefined()
      const json = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(file!)
      })
      const record = JSON.parse(json)
      expect(record.format).toBe('san60-rtk-heatmap-v1')
      expect(record.demo).toBe(true)
      expect(record.bands[0].points.length).toBeGreaterThan(3)
      const input = view.get('input[type="file"]')
      Object.defineProperty(input.element, 'files', { value: [{ size: file!.size, text: async () => json }] })
      await input.trigger('change')
      await flushPromises()
      expect(view.text()).toContain('导入示例 · 非实测')
      expect(api.controlLiveSan60).not.toHaveBeenCalled()
    } finally { view.unmount() }
  })
})
