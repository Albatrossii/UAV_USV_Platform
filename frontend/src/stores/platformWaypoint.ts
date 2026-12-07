import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'

import { useAuthStore } from '@/stores/auth'
import { createGroundPlan, parseGroundPlan, serializeGroundPlan } from '@/utils/groundStationPlan'

export function normalizePlatformDeviceCode(code: string) {
  return code.trim().toLowerCase()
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
  let loadingDraft = false

  function setSelectedDeviceCode(code: string) {
    selectedDeviceCode.value = normalizePlatformDeviceCode(code)
  }

  watch(draftKey, (key) => {
    loadingDraft = true
    selectedDeviceCode.value = ''
    draft.value = createGroundPlan()
    draftReadFailed.value = false
    draftSaveFailed.value = false

    try {
      const contents = key ? localStorage.getItem(key) : null
      if (contents) draft.value = parseGroundPlan(contents)
    } catch {
      draftReadFailed.value = true
    } finally {
      loadingDraft = false
    }
  }, { immediate: true, flush: 'sync' })

  watch(draft, (plan) => {
    const key = draftKey.value
    if (!key || loadingDraft) return
    try {
      localStorage.setItem(key, serializeGroundPlan(plan))
      draftReadFailed.value = false
      draftSaveFailed.value = false
    } catch {
      draftSaveFailed.value = true
    }
  }, { deep: true, flush: 'sync' })

  return { accountName, selectedDeviceCode, draft, waypoints, draftReadFailed, draftSaveFailed, setSelectedDeviceCode }
})
