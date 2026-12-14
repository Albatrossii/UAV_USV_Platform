const columns = [
  'timestamp', 'boat_1_x', 'boat_1_y', 'boat_2_x', 'boat_2_y', 'reference_x', 'reference_y',
] as const

type TrajectoryFrame = Record<typeof columns[number], number>

export interface ImportedEnemyTrajectory {
  fileName: string
  frames: TrajectoryFrame[]
}

function readCsv(text: string): unknown[] {
  const lines = text.split(/\r\n|\n|\r/).filter(line => line.trim())
  const cells = (line: string) => line.split(',').map(cell => cell.trim().replace(/^"([^"]*)"$/, '$1').trim())
  const headers = cells(lines.shift() ?? '')
  if (headers.length !== columns.length || !columns.every(column => headers.includes(column))) {
    throw new Error(`CSV 表头应包含 ${columns.join('、')}`)
  }
  return lines.map((line, index) => {
    const values = cells(line)
    if (values.length !== headers.length) throw new Error(`第 ${index + 1} 帧的字段数量不正确`)
    return Object.fromEntries(headers.map((header, i) => {
      const value = values[i]!
      return [header, /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : NaN]
    }))
  })
}

export async function readImportedEnemyTrajectory(file: File): Promise<ImportedEnemyTrajectory> {
  if (file.size > 1024 * 1024) throw new Error('轨迹文件不能超过 1 MB')
  const format = file.name.split('.').pop()?.toLowerCase()
  if (format !== 'csv' && format !== 'json') throw new Error('请选择 CSV 或 JSON 轨迹文件')
  const text = (await file.text()).replace(/^\uFEFF/, '')
  let data: unknown
  try {
    data = format === 'csv' ? readCsv(text) : JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('JSON 格式无效，请使用轨迹帧对象数组')
    throw error
  }
  if (!Array.isArray(data)) throw new Error('JSON 轨迹应为帧对象数组')
  if (data.length < 32 || data.length > 4096) throw new Error('轨迹需要 32 至 4096 个同步帧')
  const frames = data.map((row: unknown, index): TrajectoryFrame => {
    const fields = row as Record<string, unknown> | null
    return Object.fromEntries(columns.map(column => {
      const value = fields?.[column]
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`第 ${index + 1} 帧的 ${column} 必须是有限数值`)
      }
      return [column, value]
    })) as TrajectoryFrame
  })
  for (let index = 1; index < frames.length; index++) {
    const interval = frames[index]!.timestamp - frames[index - 1]!.timestamp
    if (interval <= 0 || !Number.isFinite(interval)) {
      throw new Error(`第 ${index + 1} 帧的 timestamp 必须大于上一帧，且时间间隔有限`)
    }
  }
  return { fileName: file.name, frames }
}
