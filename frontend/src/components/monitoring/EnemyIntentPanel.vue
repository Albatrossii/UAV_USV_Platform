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
  ERROR: '识别未完成', CANCELLED: '观测已取消',
})[String(result.value?.status)] ?? '生成场景后生效')
const responseComplete = computed(() => result.value?.responseComplete === true && !result.value.operatorOverride)
const awaitingOperator = computed(() => result.value?.status === 'RECOGNIZED'
  && result.value.mode === 'manual' && !result.value.operatorOverride && !result.value.responseActive && !responseComplete.value)
const probabilities = computed(() => intentProbabilities(result.value?.probabilities, props.labels))
const stageStateLabel = { completed: '已完成', current: '进行中', pending: '待开始' }
const responseStages = computed(() => {
  const sequence = result.value?.stages
  if (!Array.isArray(sequence) || sequence.length !== 3) return []
  const step = Number(result.value?.stageIndex) || 0
  const active = result.value?.responseActive && !result.value.operatorOverride
  return sequence.map((code, index) => {
    const state: keyof typeof stageStateLabel = responseComplete.value || index + 1 < step ? 'completed'
      : active && index + 1 === step ? 'current' : 'pending'
    return { name: intentDisplay(props.labels, 'stage_display_zh', code), state }
  })
})
const responseFormation = computed(() => {
  const action = result.value?.responseAction
  const name = result.value?.responseName
  return props.labels?.ui_zh?.['formation_' + action]?.trim()
    || (typeof name === 'string' ? name.trim() : '') || '队形演示'
})
const responseProgress = computed(() => {
  const steps = responseStages.value
  const progress = `${steps.filter(step => step.state !== 'pending').length}/${steps.length}`
  if (responseComplete.value) return `已完成 · ${progress}`
  if (result.value?.operatorOverride) return `演示已取消 · ${progress}`
  if (awaitingOperator.value) return `${props.labels?.ui_zh?.waiting_response || '等待确认'} · ${progress}`
  if (result.value?.continuousDisplay === true) return `持续演示 · ${progress}`
  return progress
})
const stages = ['编队准备', '轨迹观测', '模型判别', '策略响应']
const pipelineStage = computed(() => {
  if (result.value?.status === 'RECOGNIZED') return responseComplete.value ? stages.length : 3
  if (result.value?.status === 'CLASSIFYING' || result.value?.status === 'ERROR') return 2
  return result.value?.status === 'OBSERVING' ? 1 : 0
})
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
      <div class="enemy-intent-result" :role="result?.enabled ? 'status' : undefined" aria-live="polite">
        <div class="enemy-intent-result-header">
          <strong>意图识别结果</strong>
          <span v-if="result?.status === 'RECOGNIZED'" class="enemy-intent-result-badge">已识别</span>
        </div>
        <div v-if="result?.status === 'RECOGNIZED'" class="enemy-intent-recognized">
          <strong class="enemy-intent-class">{{ intentClassName(result, labels) }}</strong>
          <div class="enemy-intent-confidence">
            <small>置信度</small>
            <span>{{ (Number(result.confidence) * 100).toFixed(2) }}%</span>
          </div>
        </div>
        <ol class="enemy-intent-pipeline" aria-label="意图识别阶段">
          <li v-for="(stage, index) in stages" :key="stage" :aria-current="index === pipelineStage ? 'step' : undefined"
            :data-state="index < pipelineStage ? 'completed' : index === pipelineStage ? 'current' : 'pending'"
            :class="{ completed: index < pipelineStage, current: index === pipelineStage }">
            <i aria-hidden="true">{{ index < pipelineStage ? '✓' : index + 1 }}</i><span>{{ stage }}</span>
          </li>
        </ol>
        <strong v-if="result?.status !== 'RECOGNIZED'">{{ needsReload ? ui('trajectory_mismatch') : statusLabel }}</strong>
        <template v-if="!result || ['OBSERVING', 'WAITING', 'CLASSIFYING'].includes(String(result.status))">
          <div class="enemy-intent-observation">
            <progress :value="Number(result?.progress ?? 0)" max="100" aria-label="敌艇意图观测进度" />
            <span>{{ result?.observedFrames ?? 0 }}/{{ result?.windowLength ?? 32 }} 帧</span>
          </div>
        </template>
        <template v-if="result?.status === 'RECOGNIZED'">
          <template v-if="responseStages.length">
            <div class="response-stages-heading">
              <strong>{{ responseFormation }}</strong>
              <span>{{ responseProgress }}</span>
            </div>
            <ol class="response-stages" aria-label="队形演示步骤">
              <li v-for="(stage, index) in responseStages" :key="index" :data-state="stage.state"
                :aria-current="stage.state === 'current' ? 'step' : undefined"
                :aria-label="stage.name + '，' + stageStateLabel[stage.state]">
                <i aria-hidden="true">{{ stage.state === 'completed' ? '✓' : stage.state === 'current' ? '●' : '' }}</i>
                <span class="response-stage-name">{{ stage.name }}</span>
                <small v-if="stage.state === 'current'">进行中</small>
              </li>
            </ol>
            <small v-if="result?.finalFormationReady === false" class="enemy-intent-observation">
              {{ responseComplete ? '演示已结束，部分队形位置受到仿真安全间距限制。'
                : result.continuousDisplay === true ? '持续演示，部分队形位置受到仿真安全间距限制。'
                  : '等待设备就位，部分队形位置受到仿真安全间距限制。' }}
            </small>
          </template>
          <span v-else>{{ intentResponseLabel(result, labels) }}</span>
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
        <div v-if="result?.source || (result?.status === 'RECOGNIZED' && result.class_id)" class="enemy-intent-metadata">
          <small v-if="result?.status === 'RECOGNIZED' && result.class_id">
            {{ result.class_id }} · {{ result.observedFrames }}/{{ result.windowLength ?? 32 }} {{ ui('frames') }}
          </small>
          <small v-if="result?.source" class="trajectory-filename">
            {{ intentSourceLabel(result, labels) }}<template v-if="importedResult"> · {{ result.fileName }}</template>
          </small>
        </div>
      </div>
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
    </div>
  </section>
</template>

<style scoped>
.enemy-intent-panel { min-width: 0; color: #d7eeed; }
.response-stages-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
.response-stages-heading strong { min-width: 0; color: #f0fffc; font-size: 14px; overflow-wrap: anywhere; }
.response-stages-heading span { color: #83f5e2; font-weight: 700; font-variant-numeric: tabular-nums; text-align: end; }
.response-stages { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
.response-stages li {
  box-sizing: border-box;
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) auto;
  min-height: 30px;
  align-items: center;
  gap: 7px;
  padding: 4px 7px;
  color: #f0fffc;
  background: #12343b;
  border: 1px solid transparent;
  border-radius: 5px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
}
.response-stages i {
  display: grid; place-items: center; box-sizing: border-box; width: 17px; height: 17px;
  border: 1px solid #638687; border-radius: 50%; font: 700 11px/1 system-ui, sans-serif;
}
.response-stages li[data-state="completed"] { background: #102d34; }
.response-stages li[data-state="completed"] i { border-color: #70e7d0; background: #70e7d0; color: #07302d; }
.response-stages li[data-state="current"] { border-color: #4cbaaa; background: #17524d; }
.response-stages li[data-state="current"] i { border-color: #83f5e2; color: #83f5e2; font-size: 8px; }
.response-stages li[data-state="pending"] { color: #c0d9da; background: #112d34; }
.response-stage-name { overflow-wrap: anywhere; }
.response-stages small { color: #a3fff0; font-weight: 700; white-space: nowrap; }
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
.enemy-intent-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; margin: 7px 0 0 4px; padding: 1px 0 2px 9px; border-inline-start: 2px solid #2dd4bf; }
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
.enemy-intent-result {
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 9px; padding: 9px;
  border: 1px solid #1e444d; border-radius: 7px; background: #0b242b; font-size: 11px;
}
.enemy-intent-result-header { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.enemy-intent-result-header strong { color: #f0fffc; font-size: 14px; }
.enemy-intent-result-badge {
  padding: 2px 6px; border-radius: 4px; background: #174d48; color: #95ffe7; font-weight: 700; white-space: nowrap;
}
.enemy-intent-metadata { display: grid; gap: 2px; padding-top: 6px; border-top: 1px solid #30535a; }
.enemy-intent-observation { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; }
progress { width: 100%; height: 8px; accent-color: #2dd4bf; }
.enemy-intent-recognized {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid #2c5759;
  border-radius: 5px;
  background: #113b3c;
}
.enemy-intent-class { color: #f0fffc; font-size: 21px; font-weight: 800; line-height: 1.15; overflow-wrap: anywhere; }
.enemy-intent-confidence {
  display: grid; justify-items: end; color: #83f5e2; font-size: 13px; font-weight: 700;
  line-height: 1.15; font-variant-numeric: tabular-nums; white-space: nowrap;
}
.enemy-intent-confidence small { color: #b9d4d5; font-size: 10px; }
.enemy-intent-probabilities { display: grid; gap: 7px; color: #a6c1c1; font-size: 10px; }
.enemy-intent-probabilities>div { display: grid; grid-template-columns: 5.8em minmax(0, 1fr); align-items: center; gap: 5px; font-variant-numeric: tabular-nums; }
.enemy-intent-probabilities .winner { color: #8bf2d7; }
.probability-track { height: 4px; overflow: hidden; background: #23434b; border-radius: 4px; }
.probability-track i { display: block; height: 100%; background: #5e8a9c; transition: width .6s ease; }
.winner .probability-track i { background: #78e9ca; }
.enemy-intent-pipeline { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin: 0 0 2px; padding: 0; list-style: none; gap: 3px; }
.enemy-intent-pipeline li { position: relative; display: grid; gap: 4px; justify-items: center; text-align: center; color: #a3c1c5; font-size: 11px; }
.enemy-intent-pipeline i { display: grid; place-items: center; width: 21px; height: 21px; border: 1px solid #31525e; border-radius: 50%; font-style: normal; }
.enemy-intent-pipeline li:not(:last-child)::after { content: ''; position: absolute; inset: 11px -50% auto 50%; margin-inline: 13px 10px; border-top: 1px solid #31525e; }
.enemy-intent-pipeline .completed::after { border-color: #2dd4bf; }
.enemy-intent-pipeline .completed { color: #e0f3f3; }
.enemy-intent-pipeline .completed i { border-color: #70e7d0; background: #70e7d0; color: #07302d; font-weight: 700; }
.enemy-intent-pipeline .current { color: #a7ffe4; }
.enemy-intent-pipeline .current i { border-color: #76e3c8; background: #1a4f48; box-shadow: 0 0 10px #72dfc525; }
@media(prefers-reduced-motion:reduce) { .probability-track i { transition: none; } }
.enemy-intent-error { color: #ffb9a8; }
</style>
