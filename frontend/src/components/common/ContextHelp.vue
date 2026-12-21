<script setup lang="ts">
import { onDeactivated, ref, useId } from 'vue'
import { BookOpen, CircleAlert, X } from '@lucide/vue'

defineOptions({ inheritAttrs: false })
defineProps<{ title: string; label?: string }>()
const id = useId()
const sheet = ref<HTMLDialogElement>()

function close() {
  if (sheet.value?.open) sheet.value.close()
}
onDeactivated(close)
</script>

<template>
  <button
    v-bind="$attrs"
    type="button"
    class="ui-help-trigger"
    :class="{ 'has-label': label }"
    :title="'查看' + title"
    :aria-label="'查看' + title"
    aria-haspopup="dialog"
    :aria-controls="id"
    @click.stop="sheet?.showModal()"
  >
    <CircleAlert :size="17" aria-hidden="true" />
    <span v-if="label">{{ label }}</span>
  </button>
  <Teleport to="body">
    <dialog ref="sheet" :id="id" class="help-sheet" :aria-labelledby="id + '-title'" @click.self="close">
      <div class="help-panel">
        <header>
          <BookOpen :size="19" aria-hidden="true" />
          <h2 :id="id + '-title'">{{ title }}</h2>
          <button type="button" aria-label="关闭说明" title="关闭说明" autofocus @click="close"><X :size="18" aria-hidden="true" /></button>
        </header>
        <div class="help-copy"><slot /></div>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
#app button.ui-help-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  vertical-align: middle;
  width: 26px;
  min-width: 26px;
  height: 26px;
  min-height: 26px;
  padding: 0;
  margin: 0;
  border: 1px solid transparent;
  border-radius: 50%;
  background: #0e2a31;
  color: #61dfd1;
  box-shadow: none;
  cursor: pointer;
  line-height: 1;
}
#app button.ui-help-trigger.has-label { width: auto; border-radius: 6px; padding: 0 8px; gap: 5px; font-size: 12px; white-space: nowrap; }
#app button.ui-help-trigger:hover { background: #183e46; border-color: #294953; }
#app button.ui-help-trigger svg { display: block; width: 17px; height: 17px; color: inherit; flex: none; }
.help-sheet {
  width: min(432px, calc(100vw - 28px));
  max-width: none;
  max-height: none;
  padding: 0;
  margin: auto;
  border: 0;
  border-radius: 14px;
  background: #0e2a31;
  box-shadow: 0 18px 64px #12264a38;
  color: #c8e0e2;
  text-align: left;
}
.help-sheet::backdrop { background: #1025464d; }
.help-panel { max-height: calc(100dvh - 32px); display: flex; flex-direction: column; }
.help-sheet header {
  display: flex;
  flex: none;
  align-items: center;
  gap: 9px;
  padding: 12px 12px 12px 20px;
  color: #61dfd1;
  border-bottom: 1px solid #294953;
  background: #0e2a31;
}
.help-sheet h2 { margin: 0; color: #e8f7f6; font-size: 16px; line-height: 1.45; font-weight: 650; }
.help-sheet button {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  margin-left: auto;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: #90b2b8;
  cursor: pointer;
}
.help-sheet button:hover { background: #183e46; color: #61dfd1; }
#app button.ui-help-trigger:focus-visible, .help-sheet button:focus-visible { outline: 2px solid #61dfd1; outline-offset: 2px; }
.help-copy { padding: 16px 20px 20px; overflow: auto; overscroll-behavior: contain; overflow-wrap: anywhere; font-size: 14px; line-height: 1.75; }
.help-copy :slotted(p) { color: inherit; font: inherit; text-align: left; margin: 0; padding: 0; }
.help-copy :slotted(p + p) { margin-top: 12px; }
.help-copy :deep(strong) { color: #e8f7f6; font-weight: 650; margin-right: .5em; }
</style>
