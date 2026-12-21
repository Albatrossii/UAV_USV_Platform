import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import type { San60State, San60Status } from '@/types/san60'

// San60LiveService accepts spectra for three seconds after their arrival.
// Locally expire the indication even if the next HTTP response stalls.
const MAX_AGE_MS = 3000

export function useSan60Status() {
  const snapshot = shallowRef<San60State | null>(null)
  const serviceAvailable = ref(false)
  const recent = ref(false)
  let timer: ReturnType<typeof setTimeout> | undefined

  function update(result: San60Status | null, requestMs = 0) {
    clearTimeout(timer)
    recent.value = false
    serviceAvailable.value = !!result?.state && result.serviceAvailable !== false
    const state = result?.state
    if (!serviceAvailable.value || !state) return
    snapshot.value = state
    const age = state.arrival_age_s
    if (!result?.connected || !state.latest || !['live', 'external'].includes(state.mode)
      || typeof age !== 'number' || !Number.isFinite(age) || age < 0) return
    const remaining = MAX_AGE_MS - age * 1000 - requestMs
    if (!Number.isFinite(remaining) || remaining < 0) return
    recent.value = true
    timer = setTimeout(() => { recent.value = false }, remaining)
  }

  const kind = computed(() => {
    const state = snapshot.value
    if (state?.mode === 'demo' || state?.latest?.source === 'simulation') return 'demo'
    if (state?.mode === 'bag') return 'bag'
    if (state?.mode === 'external') return 'external'
    if (state?.mode === 'live' && recent.value) return 'live'
    return state?.latest || state?.spatial?.track?.length ? 'history' : 'empty'
  })
  const label = computed(() => ({
    demo: '模拟演示', bag: 'BAG 回放', external: '外部输入', live: '实时', history: '历史', empty: '',
  })[kind.value])
  const stale = computed(() => !serviceAvailable.value || kind.value === 'history'
    || (kind.value === 'external' && !recent.value) || ['idle', 'error'].includes(snapshot.value?.mode ?? ''))
  const live = computed(() => kind.value === 'live')
  onScopeDispose(() => clearTimeout(timer))
  return { snapshot, serviceAvailable, live, stale, kind, label, update }
}
