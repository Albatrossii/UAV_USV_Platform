<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import ConsoleLayout from '@/components/layout/ConsoleLayout.vue'
const route = useRoute(), router = useRouter()
const SpatialView = defineAsyncComponent(() => import('./SituationalAwarenessView.vue'))
const HeatmapView = defineAsyncComponent(() => import('./SignalHeatmapView.vue'))
const selected = computed(() => route.query.view === 'heatmap' ? 'heatmap' : route.query.view === 'engine' ? 'engine' : '3d')
function select(view: string) { void router.replace({ query: { ...route.query, view } }) }
</script>
<template>
  <ConsoleLayout class="situation-layout" title="态势感知" eyebrow="ELECTROMAGNETIC SITUATIONAL AWARENESS" :show-refresh="false">
    <template #actions>
      <nav class="situation-tabs" aria-label="态势感知视图">
        <button :class="{ selected: selected === '3d' }" :aria-pressed="selected === '3d'" @click="select('3d')">实时三维</button>
        <button :class="{ selected: selected === 'heatmap' }" :aria-pressed="selected === 'heatmap'" @click="select('heatmap')">卫星信号热力图</button>
        <button :class="{ selected: selected === 'engine' }" :aria-pressed="selected === 'engine'" @click="select('engine')">回放与外部输入</button>
      </nav>
    </template>
    <KeepAlive><component :is="selected === 'heatmap' ? HeatmapView : SpatialView" :key="selected" :live-source="selected !== 'engine'" embedded /></KeepAlive>
  </ConsoleLayout>
</template>
<style scoped>
.situation-layout :deep(.console-topbar-actions) { flex: 1; }
.situation-layout :deep(.console-topbar) { align-items: center; }
.situation-tabs {
  display: flex;
  flex-wrap: wrap;
  width: fit-content;
  max-width: 100%;
  gap: 3px;
  padding: 3px;
  background: #0e2a31;
  border-radius: 9px;
  border: 1px solid #294953;
  margin-right: auto;
}
.situation-tabs button {
  cursor: pointer;
  padding: 6px 12px;
  min-height: 30px;
  color: #90b2b8;
  background: transparent;
  border: 0;
  border-radius: 6px;
  font: 500 13px 'Microsoft YaHei', sans-serif;
}
.situation-tabs button:hover { color: #61dfd1; }
.situation-tabs button.selected { color: #61dfd1; background: #183e46; font-weight: 600; }
.situation-tabs button:focus-visible { outline: 2px solid #61dfd1; outline-offset: 2px; }
@media (max-width: 760px) {
  .situation-layout :deep(.console-topbar) { gap: 8px; padding: 7px 10px; }
  .situation-tabs button { padding-inline: 8px; font-size: 12px; }
}
@media (max-width: 621px) {
  .situation-layout :deep(.console-topbar) { flex-flow: row wrap; justify-content: flex-start; }
  .situation-layout :deep(.console-topbar-actions) { display: contents; }
  .situation-layout :deep(.console-current-user) { margin-left: auto; }
  .situation-tabs { order: 1; flex-basis: 100%; }
  .situation-tabs button { flex: 1; padding-inline: 2px; }
}
</style>
