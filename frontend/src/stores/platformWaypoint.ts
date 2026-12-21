import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'

import { useAuthStore } from '@/stores/auth'
import { createGroundPlan, parseGroundPlan, serializeGroundPlan } from '@/utils/groundStationPlan'

export function normalizePlatformDeviceCode(code: string) {
  return code.trim().toLowerCase()
}

// An unreadable record may contain the user's only copy. Never overwrite it on
// the next edit or when automatic device selection creates an empty draft.
export function readDraftRecord<T>(
  key: string,
  parse: (source: string) => { value: T; partial?: boolean },
): { value?: T; writeKey: string | null; savedSource: string | null; recovering: boolean } {
  const source = localStorage.getItem(key)
  if (source === null) return { writeKey: key, savedSource: null, recovering: false }
  let original: ReturnType<typeof parse> | undefined
  try {
    original = parse(source)
    if (!original.partial) return { value: original.value, writeKey: key, savedSource: source, recovering: false }
  } catch { /* Keep the original bytes, including malformed JSON. */ }

  const recoveryKey = 'recovery:' + key
  try {
    const saved = localStorage.getItem(recoveryKey)
    if (saved === null) return { value: original?.value, writeKey: recoveryKey, savedSource: null, recovering: true }
    const recovery = parse(saved)
    if (!recovery.partial) return { value: recovery.value, writeKey: recoveryKey, savedSource: saved, recovering: true }
  } catch { /* If both records are damaged, keep any valid entries read above. */ }
  return { value: original?.value, writeKey: null, savedSource: null, recovering: true }
}

export const usePlatformWaypointStore = defineStore('platform-waypoint', () => {
  const auth = useAuthStore()
  const accountName = computed(() => auth.user?.username ?? null)
  const draftKey = computed(() => accountName.value === null ? null : `ground-station.plan.v1:${accountName.value}`)
  const selectedDeviceCode = ref('')
  const draft = ref(createGroundPlan())
  const waypoints = computed(() => draft.value.items.filter(item => item.kind === 'waypoint'))
  const draftReadFailed = ref(false)
  const draftSaveFailed = ref(false)
  const draftConflict = ref(false)
  let savedSource: string | null = null
  let loadingDraft = false
  let writeKey: string | null = null

  function setSelectedDeviceCode(code: string) {
    selectedDeviceCode.value = normalizePlatformDeviceCode(code)
  }

  watch(draftKey, (key) => {
    loadingDraft = true
    writeKey = null
    selectedDeviceCode.value = ''
    draft.value = createGroundPlan()
    draftReadFailed.value = false
    draftSaveFailed.value = false
    draftConflict.value = false
    savedSource = null

    try {
      if (!key) return
      const record = readDraftRecord(key, source => ({ value: parseGroundPlan(source) }))
      writeKey = record.writeKey
      if (record.value) draft.value = record.value
      savedSource = record.savedSource
      draftReadFailed.value = record.recovering && !record.value
    } catch {
      draftReadFailed.value = true
    } finally {
      loadingDraft = false
    }
  }, { immediate: true, flush: 'sync' })

  watch(draft, (plan) => {
    if (loadingDraft || !draftKey.value) return
    if (!writeKey) {
      draftSaveFailed.value = true
      return
    }
    try {
      // Compare with the exact record read at load or last committed by this tab.
      const serialized = serializeGroundPlan(plan)
      const current = localStorage.getItem(writeKey)
      if (current !== savedSource && current !== serialized) {
        draftConflict.value = true
        draftSaveFailed.value = true
        return
      }
      if (current !== serialized) localStorage.setItem(writeKey, serialized)
      savedSource = serialized
      draftConflict.value = false
      draftReadFailed.value = false
      draftSaveFailed.value = false
    } catch {
      draftSaveFailed.value = true
    }
  }, { deep: true, flush: 'sync' })

  return { accountName, selectedDeviceCode, draft, waypoints, draftReadFailed, draftSaveFailed, draftConflict, setSelectedDeviceCode }
})
