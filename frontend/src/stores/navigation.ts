import { defineStore } from 'pinia'

// Share the toggle across routes, but start fresh on every page load.
export const useNavigationStore = defineStore('navigation', {
  state: () => ({ sidebarCollapsed: null as boolean | null }),
})
