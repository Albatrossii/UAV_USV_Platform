// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ContextHelp from '../ContextHelp.vue'

function showModal(this: HTMLDialogElement) { this.open = true }
function close(this: HTMLDialogElement) { this.open = false }

// jsdom doesn't implement modal dialogs. Keep this stub local to the mounted instance.
function mockNativeDialog(id: string) {
  const sheet = document.getElementById(id) as HTMLDialogElement
  sheet.showModal = showModal
  sheet.close = close
}
let cleanup: () => void
afterEach(() => cleanup?.())

describe('页面内操作说明', () => {
  it('同页入口关联各自的说明，点击不提交表单或冒泡到父级操作', async () => {
    const action = vi.fn()
    const view = mount(defineComponent({
      setup: () => () => h('form', { onClick: action, onSubmit: action }, [
        h(ContextHelp, { title: '航点说明' }, () => h('p', '坐标用度')),
        h(ContextHelp, { title: '地图说明' }, () => h('p', '浏览时缓存')),
      ]),
    }), { attachTo: document.body })
    cleanup = () => view.unmount()
    const [first, second] = view.findAll('button')
    expect(first!.attributes('type')).toBe('button')
    expect(first!.attributes('aria-label')).toBe('查看航点说明')
    expect(first!.attributes('aria-haspopup')).toBe('dialog')
    expect(first!.attributes('aria-controls')).not.toBe(second!.attributes('aria-controls'))
    expect(view.text()).not.toContain('坐标用度')
    mockNativeDialog(second!.attributes('aria-controls')!)
    await second!.trigger('click')
    expect(action).not.toHaveBeenCalled()
    const sheet = document.querySelector<HTMLDialogElement>('dialog[open]')!
    expect(sheet.id).toBe(second!.attributes('aria-controls'))
    expect(sheet.textContent).toContain('浏览时缓存')
    expect(document.getElementById(sheet.getAttribute('aria-labelledby')!)?.textContent).toBe('地图说明')
    sheet.querySelector('p')!.click()
    expect(sheet.open).toBe(true)
    sheet.querySelector('button')!.click()
    expect(sheet.open).toBe(false)
    expect(action).not.toHaveBeenCalled()
  })

  it('支持短标签，动态内容更新及点击空白处关闭', async () => {
    const message = ref('服务未连接')
    const view = mount(ContextHelp, {
      props: { title: '连接说明', label: '连接' }, slots: { default: () => h('p', message.value) },
    })
    cleanup = () => view.unmount()
    expect(view.text()).toBe('连接')
    mockNativeDialog(view.get('button').attributes('aria-controls')!)
    await view.get('button').trigger('click')
    const sheet = document.querySelector<HTMLDialogElement>('dialog[open]')!
    message.value = '等待数据'
    await view.vm.$nextTick()
    expect(sheet.textContent).toContain('等待数据')
    sheet.click()
    expect(sheet.open).toBe(false)
  })
})
