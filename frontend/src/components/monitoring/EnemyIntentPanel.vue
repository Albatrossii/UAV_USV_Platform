<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Labels } from '@/api/trajectory'
import {
  intentClassName, intentDisplay, intentProbabilities, intentResponseLabel, intentSourceLabel, presetIds,
} from '@/utils/enemyIntentPresentation'
import { readImportedEnemyTrajectory, type ImportedEnemyTrajectory } from '@/utils/importedEnemyTrajectory'

export interface EnemyIntentConfig {
  enabled: boolean
  mode: 'manual' | 'automatic'
  scenario: string
  trajectorySource?: 'preset' | 'sensor'
  importedTrajectory?: ImportedEnemyTrajectory
}
const props = defineProps<{
  modelValue: EnemyIntentConfig
  metrics?: Record<string, unknown>
  locked?: boolean
  trajectoryApplied?: boolean
  labels?: Labels
  labelsFailed?: boolean
  needsReload?: boolean
  canRespond?: boolean
  responding?: boolean
  responseError?: string
}>()
const emit = defineEmits<{
  'update:modelValue': [value: EnemyIntentConfig]
  importing: [value: boolean]
  respond: []
}>()
function update(patch: Partial<EnemyIntentConfig>) {
  emit('update:modelValue', { ...props.modelValue, ...patch })
}
const result = computed(() => props.needsReload ? undefined
  : props.metrics?.enemyIntent as Record<string, unknown> | undefined)
const importedResult = computed(() => result.value?.source === 'IMPORTED_REPLAY')
const ui = (key: string) => intentDisplay(props.labels, 'ui_zh', key)
const trajectorySource = computed({
  get: () => props.modelValue.trajectorySource ?? 'preset',
  set: (value: 'preset' | 'sensor') => {
    if (!props.locked && !importing.value) update({ trajectorySource: value })
  },
})
const importError = ref('')
const importing = ref(false)

async function importTrajectory(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || props.locked || importing.value) return
  importError.value = ''
  importing.value = true
  emit('importing', true)
  try {
    const importedTrajectory = await readImportedEnemyTrajectory(file)
    if (!props.locked && props.modelValue.enabled) update({ importedTrajectory })
  } catch (error) {
    importError.value = error instanceof Error ? error.message : '无法读取轨迹文件'
  } finally {
    importing.value = false
    emit('importing', false)
  }
}

function usePresetTrajectory() {
  importError.value = ''
  update({ importedTrajectory: undefined })
}
const statusLabel = computed(() => ({
  WAITING: props.metrics?.startupState === 'forming' ? '正在编队，完成后开始观测' : '等待编队护航后观测',
  OBSERVING: '正在观测双敌艇轨迹',
  CLASSIFYING: ui('classifying'),
  RECOGNIZED: '编队意图已识别', ERROR: '识别未完成', CANCELLED: '观测已取消',
})[String(result.value?.status)] ?? '生成场景后生效')
const awaitingOperator = computed(() => result.value?.status === 'RECOGNIZED'
  && result.value.mode === 'manual' && !result.value.operatorOverride && !result.value.responseActive)
const probabilities = computed(() => intentProbabilities(result.value?.probabilities, props.labels))
const responseStages = computed(() => {
  const sequence = result.value?.stages
  return Array.isArray(sequence) && sequence.length === 3
    ? sequence.map(code => intentDisplay(props.labels, 'stage_display_zh', code)) : []
})
const pipelineStage = computed(() => {
  if (result.value?.status === 'RECOGNIZED') return 3
  if (result.value?.status === 'CLASSIFYING' || result.value?.status === 'ERROR') return 2
  return result.value?.status === 'OBSERVING' ? 1 : 0
})
const stages = ['编队准备', '轨迹观测', '模型判别', '策略响应']
</script>

<template>
  <section class="enemy-intent-panel">
    <label class="enemy-intent-enable">
      <span>敌艇意图识别 <small class="intent-badge">{{ labels?.ui_zh?.simulation_11 || 'DOUBLE_99' }}</small></span>
      <input type="checkbox" role="switch" aria-label="敌艇意图识别"
        :checked="modelValue.enabled" :disabled="locked || importing"
        @change="update({ enabled: ($event.target as HTMLInputElement).checked })">
    </label>
    <div v-if="modelValue.enabled || result?.enabled" class="enemy-intent-body">
      <template v-if="modelValue.enabled">
        <small v-if="labelsFailed" class="enemy-intent-error">{{ ui('label_failure') }}</small>
        <label>处置策略
          <select :value="modelValue.mode" :disabled="locked" aria-label="意图识别处置方式"
            @change="update({ mode: ($event.target as HTMLSelectElement).value as EnemyIntentConfig['mode'] })">
            <option value="manual">识别后手动处置</option>
            <option value="automatic">识别后自动处置</option>
          </select>
        </label>
        <fieldset class="trajectory-source" :disabled="locked || importing">
          <legend>轨迹来源模式</legend>
          <div class="trajectory-options">
            <label><input v-model="trajectorySource" type="radio" value="preset"><span>预设轨迹<small>固定 / 载入</small></span></label>
            <label><input v-model="trajectorySource" type="radio" value="sensor"><span>感知轨迹<small>{{ ui('sensor_live') }}</small></span></label>
          </div>
        </fieldset>
        <template v-if="trajectorySource === 'preset'">
          <label>预设轨迹选择
            <select :value="modelValue.scenario" :disabled="locked || importing || !!modelValue.importedTrajectory" aria-label="预设轨迹选择"
              @change="update({ scenario: ($event.target as HTMLSelectElement).value })">
              <option value="random">随机轮换</option>
              <option v-for="code in presetIds" :key="code" :value="code">{{ intentDisplay(labels, 'preset_display_zh', code) }}</option>
            </select>
          </label>
          <div class="trajectory-placeholder">
            <label>
              <strong>外部轨迹导入（CSV / JSON）</strong>
              <span class="trajectory-picker" :class="{ disabled: locked || importing }">
                选择文件
                <input type="file" accept=".csv,.json" aria-label="选择外部轨迹文件" :disabled="locked || importing"
                  @change="importTrajectory">
              </span>
            </label>
            <small v-if="importing" role="status">正在读取轨迹…</small>
            <small v-if="importError" class="enemy-intent-error" role="alert">{{ importError }}</small>
            <template v-if="modelValue.importedTrajectory">
              <small class="trajectory-filename">{{ modelValue.importedTrajectory.fileName }} · {{ modelValue.importedTrajectory.frames.length }} 帧</small>
              <small class="trajectory-application" aria-live="polite">{{ trajectoryApplied
                ? '当前场景已应用此轨迹。' : '文件已读取，生成场景后生效。' }}</small>
              <button type="button" class="trajectory-reset" :disabled="locked || importing" @click="usePresetTrajectory">恢复预设轨迹</button>
            </template>
            <small v-else>使用同一平面坐标系，坐标单位为米，时间单位为秒。</small>
          </div>
          <p v-if="!modelValue.importedTrajectory && modelValue.scenario === 'random'">每次生成场景从本轮尚未使用的预设轨迹中随机选取一条。</p>
        </template>
        <p v-else class="trajectory-placeholder">
          <strong>{{ ui('sensor_title') }}</strong>
          <span>{{ ui('sensor_hint') }}</span>
        </p>
        <p>{{ ui('simulation_commands') }}</p>
      </template>
      <div class="enemy-intent-result" :role="result?.enabled ? 'status' : undefined" aria-live="polite">
        <ol class="enemy-intent-pipeline" aria-label="意图识别阶段">
          <li v-for="(stage, index) in stages" :key="stage" :aria-current="index === pipelineStage ? 'step' : undefined"
            :class="{ completed: index < pipelineStage, current: index === pipelineStage }">
            <i>{{ index < pipelineStage ? '✓' : index + 1 }}</i><span>{{ stage }}</span>
          </li>
        </ol>
        <strong>{{ needsReload ? ui('trajectory_mismatch') : statusLabel }}</strong>
        <template v-if="!result || ['OBSERVING', 'WAITING', 'CLASSIFYING'].includes(String(result.status))">
          <div class="enemy-intent-observation">
            <progress :value="Number(result?.progress ?? 0)" max="100" aria-label="敌艇意图观测进度" />
            <span>{{ result?.observedFrames ?? 0 }}/{{ result?.windowLength ?? 32 }} 帧</span>
          </div>
        </template>
        <template v-if="result?.status === 'RECOGNIZED'">
          <div class="enemy-intent-recognized">
            {{ intentClassName(result, labels) }}
            <span>{{ (Number(result.confidence) * 100).toFixed(2) }}%</span>
          </div>
          <small v-if="result.class_id">{{ result.class_id }} · {{ result.observedFrames }}/32 {{ ui('frames') }}</small>
          <span>{{ intentResponseLabel(result, labels) }}</span>
          <ol v-if="responseStages.length" class="response-stages" :aria-label="ui('stages')">
            <li v-for="(name, i) in responseStages" :key="i"
              :class="{ passed: i + 1 < Number(result.stageIndex) }"
              :aria-current="i + 1 === result.stageIndex ? 'step' : undefined">
              <i>{{ i + 1 }}</i>{{ name }}
            </li>
          </ol>
          <button v-if="awaitingOperator && result.class_id" type="button" class="confirm-response"
            :disabled="!canRespond || responding" @click="$emit('respond')">
            {{ ui(responding ? 'response_confirming' : 'confirm_response') }}
            {{ intentDisplay(labels, 'ui_zh', 'formation_' + result.responseAction) }}
          </button>
          <small v-if="awaitingOperator && responseError" class="enemy-intent-error" role="alert">{{ responseError }}</small>
          <div v-if="probabilities.length" class="enemy-intent-probabilities">
            <div v-for="item in probabilities" :key="item.code" :class="{ winner: item.code === result.intent }">
              <span>{{ item.name }} {{ (item.value * 100).toFixed(1) }}%</span>
              <div class="probability-track"><i :style="{ width: `${item.value * 100}%` }" /></div>
            </div>
          </div>
          <small v-if="probabilities[0] && probabilities[1] && probabilities[0].value - probabilities[1].value < .1">前两类概率接近，请结合轨迹观察。</small>
          <small v-if="importedResult && !result.class_id && result.replayEnded">原轨迹已结束，处置继续</small>
        </template>
        <span v-if="result?.status === 'ERROR'" class="enemy-intent-error">{{ ui(String(result.error || 'failure')) }}</span>
        <small v-if="result?.source" class="trajectory-filename">
          {{ intentSourceLabel(result, labels) }}<template v-if="importedResult"> · {{ result.fileName }}</template>
        </small>
      </div>
    </div>
  </section>
</template>

<style scoped>
.enemy-intent-panel { min-width: 0; color: #d7eeed; }
.response-stages { display: grid; gap: 3px; margin: 0; padding: 0; list-style: none; }
.response-stages li { display: flex; align-items: center; gap: 6px; padding: 4px 6px; color: #95b8b7; border-radius: 4px; }
.response-stages i { font: 11px monospace; }
.response-stages li.passed { color: #82cabf; }
.response-stages li[aria-current] { background: #13423f; color: #a4fff0; font-weight: 700; }
.confirm-response { padding: 7px; border: 1px solid #5fcdbb; border-radius: 4px; background: #136658; color: white; font: inherit; cursor: pointer; }
.confirm-response:disabled { opacity: .6; cursor: not-allowed; }
.enemy-intent-enable {
  display: flex;
  min-height: 34px;
  padding: 5px 8px;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
  border: 1px solid #1e444d;
  border-radius: 6px;
  background: #102930;
  cursor: pointer;
  font-weight: 600;
}
.intent-badge { display: inline-block; margin-left: 3px; padding: 0 5px; border-radius: 8px; background: #153d41; color: #7be1d1; font: 9px/1.6 Consolas, monospace; }
.enemy-intent-enable input {
  appearance: none;
  position: relative;
  flex: 0 0 28px;
  width: 28px;
  height: 16px;
  margin: 0;
  border: 1px solid #42616a;
  border-radius: 999px;
  background: #081c22;
  cursor: inherit;
}
.enemy-intent-enable input::before {
  content: '';
  position: absolute;
  inset: 2px auto 2px 2px;
  aspect-ratio: 1;
  border-radius: 50%;
  background: #a4bdc2;
}
.enemy-intent-enable input:checked { border-color: #2dd4bf; background: #15635d; }
.enemy-intent-enable input:checked::before { inset-inline: auto 2px; background: #a3fff0; }
.enemy-intent-enable input:disabled { opacity: .55; cursor: not-allowed; }
.enemy-intent-body { display: grid; gap: 8px; margin: 7px 0 0 4px; padding: 1px 0 2px 9px; border-inline-start: 2px solid #2dd4bf; }
label { display: grid; gap: 4px; font-size: 11px; }
select { box-sizing: border-box; width: 100%; min-width: 0; min-height: 30px; padding: 0 6px; border: 1px solid #1e444d; border-radius: 5px; background: #081c22; color: #e6f6f4; }
.trajectory-source { min-width: 0; margin: 0; padding: 0; border: 0; }
.trajectory-source legend { padding: 0 0 4px; font-size: 11px; }
.trajectory-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; padding: 3px; border: 1px solid #1e444d; border-radius: 7px; background: #081c22; }
.trajectory-options label { position: relative; cursor: pointer; }
.trajectory-options input { position: absolute; opacity: 0; }
.trajectory-options label > span { display: grid; padding: 4px 2px; text-align: center; border: 1px solid transparent; border-radius: 4px; }
.trajectory-options input:checked + span { border-color: #286b66; color: #a3fff0; background: #143b3e; }
.trajectory-options input:focus-visible + span, .enemy-intent-enable input:focus-visible, select:focus-visible { outline: 2px solid #2dd4bf; outline-offset: 2px; }
.trajectory-placeholder { display: grid; gap: 3px; padding: 7px; border: 1px dashed #37616b; border-radius: 5px; background: #0d2830; }
.trajectory-placeholder strong { color: #b8e2de; font-size: 10px; }
.trajectory-picker, .trajectory-reset { justify-self: start; padding: 4px 8px; border: 1px solid #286b66; border-radius: 4px; background: #143b3e; color: #d7eeed; font: inherit; cursor: pointer; }
.trajectory-picker { position: relative; overflow: hidden; }
.trajectory-picker input { position: absolute; inset: 0; width: 100%; opacity: 0; cursor: inherit; }
.trajectory-picker:focus-within { outline: 2px solid #2dd4bf; outline-offset: 2px; }
.trajectory-picker.disabled, .trajectory-reset:disabled { cursor: not-allowed; opacity: .55; }
.trajectory-filename { overflow-wrap: anywhere; }
p, small { margin: 0; color: #a6c1c1; font-size: 11px; line-height: 1.6; }
.enemy-intent-result { display: grid; gap: 7px; padding: 8px; border: 1px solid #1e444d; border-radius: 6px; background: #081c22; font-size: 11px; }
.enemy-intent-observation { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; }
progress { width: 100%; height: 8px; accent-color: #2dd4bf; }
.enemy-intent-recognized { display: flex; justify-content: space-between; align-items: center; gap: 5px; padding: 6px 8px; border: 1px solid #256c63; border-radius: 5px; background: #113b3c; color: #a3fff0; font-size: 15px; }
.enemy-intent-recognized span { font-size: 12px; font-variant-numeric: tabular-nums; }
.enemy-intent-probabilities { display: grid; gap: 7px; color: #a6c1c1; font-size: 10px; }
.enemy-intent-probabilities>div { display: grid; grid-template-columns: 5.8em minmax(0, 1fr); align-items: center; gap: 5px; font-variant-numeric: tabular-nums; }
.enemy-intent-probabilities .winner { color: #8bf2d7; }
.probability-track { height: 4px; overflow: hidden; background: #23434b; border-radius: 4px; }
.probability-track i { display: block; height: 100%; background: #5e8a9c; transition: width .6s ease; }
.winner .probability-track i { background: #78e9ca; }
.enemy-intent-pipeline { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin: 0 0 2px; padding: 0; list-style: none; gap: 3px; }
.enemy-intent-pipeline li { position: relative; display: grid; gap: 4px; justify-items: center; text-align: center; color: #97b9bf; font-size: 9px; }
.enemy-intent-pipeline i { display: grid; place-items: center; width: 21px; height: 21px; border: 1px solid #31525e; border-radius: 50%; font-style: normal; }
.enemy-intent-pipeline li:not(:last-child)::after { content: ''; position: absolute; inset: 11px -50% auto 50%; margin-inline: 13px 10px; border-top: 1px solid #31525e; }
.enemy-intent-pipeline .completed::after { border-color: #2dd4bf; }
.enemy-intent-pipeline .completed { color: #91c6be; }
.enemy-intent-pipeline .current { color: #a7ffe4; }
.enemy-intent-pipeline .current i { border-color: #76e3c8; background: #1a4f48; box-shadow: 0 0 10px #72dfc525; }
@media(prefers-reduced-motion:reduce) { .probability-track i { transition: none; } }
.enemy-intent-error { color: #ffb9a8; }
</style>
