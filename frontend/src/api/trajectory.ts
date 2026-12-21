import type { ApiResponse } from '@/types/api'
import { fetchCsrfToken } from './auth'
import { http } from './http'

export interface Observation {
  frame_index: number
  timestamp: number
  agent_id: string | number
  pos_x: number
  pos_y: number
  ref_pos_x: number
  ref_pos_y: number
  has_ref_node: number | boolean
}

export interface Preset {
  preset_id: string
  rows: Observation[]
}

export interface Prediction {
  class_id: string
  confidence: number
  stages: [string, string, string]
}

export interface Labels {
  class_display_zh: Record<string, string>
  stage_display_zh: Record<string, string>
  preset_display_zh: Record<string, string>
  ui_zh: Record<string, string>
}

export async function getLabels(signal: AbortSignal) {
  const response = await http.get<ApiResponse<Labels>>('/trajectory/labels', { signal })
  return response.data.data
}

export async function getPresets(signal: AbortSignal) {
  const response = await http.get<ApiResponse<{ presets: Preset[], data_source: 'synthetic' | 'csv' }>>(
    '/trajectory/presets', { signal },
  )
  const data = response.data.data
  if (data.presets.length !== 11 || data.presets.some(p => p.rows.length !== 64)) {
    throw new Error('INVALID_PRESETS')
  }
  return data
}

export async function classifyTrajectory(input: { preset_id: string } | { rows: Observation[] }, signal: AbortSignal) {
  const csrf = await fetchCsrfToken()
  const response = await http.post<ApiResponse<Prediction>>('/trajectory/classify', input, {
    signal, headers: { [csrf.headerName]: csrf.token },
  })
  return response.data.data
}
