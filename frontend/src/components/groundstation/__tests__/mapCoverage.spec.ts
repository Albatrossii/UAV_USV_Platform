import { describe, expect, it } from 'vitest'
import { coverageAt, mapScale, rasterUrl } from '../mapCoverage'
import { tileCacheKey } from '@/services/mapTileCache'

describe('当前地图的离线覆盖', () => {
  const view = { x: .5, y: .5, width: 512, height: 512, zoom: 2 }
  it('不把低清父图、失败图块或重复记录当成完整覆盖', () => {
    const entries = new Set(['gaode/6/2/1/1','gaode/6/2/1/2','gaode/6/1/1/1'])
    const bundled = new Set(['2/1/1','2/2/1','2/2/2'])
    const coverage = coverageAt('gaode', view, entries, bundled, new Set(['2/2/2']))
    expect(coverage.cells).toEqual(['package','package','browser','missing'])
    expect(coverage.available).toBe(3)
    expect(coverage.total).toBe(4)
    expect(coverageAt('street', view, entries, bundled).available).toBe(0)
  })
  it('处理跨日期变更线和地图上下边界', () => {
    const entries = new Set(['gaode/6/2/3/0', 'gaode/6/2/0/0'])
    expect(coverageAt('gaode',{...view, x: 0, y: 0},entries)).toMatchObject({available:2,total:2,columns:2})
  })
  it('Sentinel 影像按原始层级与行列顺序识别，比例尺跟随地图', () => {
    const entry = tileCacheKey(rasterUrl('sentinel',14,2000,3000))
    expect(entry).toContain('/14/3000/2000.jpg')
    const viewport = { ...view, x: 2000.5/16384, y: 3000.5/16384, zoom:18 }
    expect(coverageAt('sentinel', viewport, new Set([entry!]))).toMatchObject({nativeZoom:14,total:1,available:1})
    expect(mapScale(32.08, 18).label).toBe('50 m')
  })
})
