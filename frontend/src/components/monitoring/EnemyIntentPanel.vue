<script setup lang="ts">
import { computed } from 'vue'

export interface EnemyIntentConfig {
  enabled: boolean
  mode: 'manual' | 'automatic'
  scenario: string
}
const props = defineProps<{
  modelValue: EnemyIntentConfig
  metrics?: Record<string, unknown>
  locked?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [value: EnemyIntentConfig] }>()
function update(patch: Partial<EnemyIntentConfig>) {
  emit('update:modelValue', { ...props.modelValue, ...patch })
}
const result = computed(() => props.metrics?.enemyIntent as Record<string, unknown> | undefined)
const statusLabel = computed(() => ({
  WAITING: '等待编队护航后观测', OBSERVING: '正在观测双敌艇轨迹',
  RECOGNIZED: '编队意图已识别', ERROR: '识别未完成', CANCELLED: '观测已取消',
})[String(result.value?.status)] ?? '生成场景后生效')
const actionLabel = computed(() => ({
  escort: '护航监视', guard: '守卫拦阻', capture: '协同围捕', manual: '手动处置',
})[String(result.value?.responseAction)] ?? '')
const probabilities = computed(() => Object.entries(
  (result.value?.probabilities ?? {}) as Record<string, number>,
))
const names: Record<string, string> = {
  assembly: '集结', evasion: '规避', strike: '打击', surveillance: '监视', tracking: '跟踪',
}
</script>

<template>
  <details class="enemy-intent-panel task-console-section" open>
    <summary>敌艇意图识别 <small>双艇轨迹回放</small></summary>
    <div class="enemy-intent-body">
      <label class="enemy-intent-enable">
        <input type="checkbox" :checked="modelValue.enabled" :disabled="locked"
          @change="update({ enabled: ($event.target as HTMLInputElement).checked })">
        启用 GBCSSFLA + 意图识别
      </label>
      <template v-if="modelValue.enabled">
        <p>两艘敌艇共享编队意图，观测 32 帧后识别。修改配置后生成场景，再点击“编队护航”。</p>
        <label>处置方式
          <select :value="modelValue.mode" :disabled="locked" aria-label="意图识别处置方式"
            @change="update({ mode: ($event.target as HTMLSelectElement).value as EnemyIntentConfig['mode'] })">
            <option value="manual">识别后手动处置</option>
            <option value="automatic">识别后自动处置</option>
          </select>
        </label>
        <label>演示轨迹
          <select :value="modelValue.scenario" :disabled="locked" aria-label="意图识别演示轨迹"
            @change="update({ scenario: ($event.target as HTMLSelectElement).value })">
            <option value="random">随机测试轨迹</option>
            <option v-for="(name, code) in names" :key="code" :value="code">{{ name }}样本</option>
          </select>
        </label>
        <p class="enemy-intent-note">样本类别仅用于选择演示数据，识别结果由模型给出。自动处置：打击→围捕，跟踪/规避→守卫，其余→护航监视。</p>
      </template>
      <div v-if="result?.enabled" class="enemy-intent-result" role="status" aria-live="polite">
        <strong>{{ statusLabel }}</strong>
        <template v-if="result.status === 'OBSERVING' || result.status === 'WAITING'">
          <progress :value="Number(result.progress ?? 0)" max="100" aria-label="敌艇意图观测进度" />
          <span>{{ result.observedFrames ?? 0 }}/{{ result.windowLength ?? 32 }} 帧</span>
        </template>
        <template v-if="result.status === 'RECOGNIZED'">
          <div class="enemy-intent-recognized">{{ result.intentName }} <span>{{ (Number(result.confidence) * 100).toFixed(1) }}%</span></div>
          <span>{{ result.operatorOverride ? '人工接管' : result.mode === 'automatic' ? '自动处置' : '手动处置' }} · {{ actionLabel }}</span>
          <small v-if="result.pendingAction">等待进入感知范围后执行</small>
          <div class="enemy-intent-probabilities">
            <span v-for="[code, value] in probabilities" :key="code">{{ names[code] ?? code }} {{ (value * 100).toFixed(1) }}%</span>
          </div>
          <small v-if="result.replayEnded">原轨迹已结束，处置继续</small>
        </template>
        <span v-if="result.status === 'ERROR'" class="enemy-intent-error">{{ result.error }}</span>
        <small>数据来源：原包测试集回放 · 非实机在线识别</small>
      </div>
    </div>
  </details>
</template>

<style scoped>
.enemy-intent-panel { margin: 10px 0; border: 1px solid #315254; border-radius: 8px; background: #11282cd9; color: #d7eeed; }
summary { padding: 11px 12px; cursor: pointer; font-size: 13px; font-weight: 600; }
summary small { color: #9ebdbd; font-size: 10px; font-weight: 400; margin-left: 8px; }
.enemy-intent-body { padding: 0 12px 12px; display: grid; gap: 9px; }
label { display: grid; gap: 6px; font-size: 12px; }
.enemy-intent-enable { display: flex; align-items: center; gap: 8px; }
select { width: 100%; padding: 8px; border-radius: 5px; border: 1px solid #38575b; background: #173237; color: #e6f6f4; }
input { accent-color: #6cddc2; }
p, small { margin: 0; color: #a6c1c1; font-size: 11px; line-height: 1.6; }
.enemy-intent-note { color: #8faeb0; }
.enemy-intent-result { display: grid; gap: 7px; padding-top: 9px; border-top: 1px solid #315254; font-size: 12px; }
progress { width: 100%; accent-color: #6cddc2; }
.enemy-intent-recognized { color: #83e3ce; font-size: 18px; }
.enemy-intent-recognized span { font-size: 13px; margin-left: 8px; }
.enemy-intent-probabilities { display: flex; flex-wrap: wrap; gap: 6px 12px; color: #a6c1c1; font-size: 10px; }
.enemy-intent-error { color: #ffb9a8; }
</style>
