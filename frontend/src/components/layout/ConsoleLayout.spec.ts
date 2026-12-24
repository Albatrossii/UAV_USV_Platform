import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'

import ConsoleLayout from '@/components/layout/ConsoleLayout.vue'

async function mountLayout(props: Partial<InstanceType<typeof ConsoleLayout>['$props']> = {}, pinia = createPinia()) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['/', '/situation', '/vision', '/situational-awareness', '/radar', '/devices', '/ground-station'].map((path) => ({
      path,
      component: { template: '<div />' },
    })),
  })
  await router.push('/')
  await router.isReady()
  return mount(ConsoleLayout, {
    props: { title: '系统总览', eyebrow: '平台监控', ...props },
    slots: { default: '<section data-test="content">页面内容</section>', actions: '<span>页面操作</span>' },
    global: { plugins: [pinia, router] },
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ConsoleLayout sidebar visibility', () => {
  it('starts with collapsed navigation and keeps the header, actions and page content', async () => {
    const wrapper = await mountLayout()
    expect(wrapper.find('.console-sidebar').exists()).toBe(true)
    expect(wrapper.findAll('.console-navigation a')).toHaveLength(7)
    expect(wrapper.classes()).not.toContain('sidebar-hidden')
    expect(wrapper.classes()).toContain('sidebar-collapsed')
    expect(wrapper.get('.console-sidebar-toggle').attributes('aria-expanded')).toBe('false')
    expect(wrapper.classes()).not.toContain('workspace-navigation')
    expect(wrapper.get('.console-title h1').text()).toBe('系统总览')
    expect(wrapper.get('.console-topbar-actions').text()).toContain('页面操作')
    expect(wrapper.get('.console-workspace [data-test="content"]').text()).toBe('页面内容')
  })

  it('hides only the sidebar and enables the single-column workspace when requested', async () => {
    const wrapper = await mountLayout({ hideSidebar: true })
    expect(wrapper.find('.console-sidebar').exists()).toBe(false)
    expect(wrapper.classes()).toContain('sidebar-hidden')
    expect(wrapper.get('.console-title h1').text()).toBe('系统总览')
    expect(wrapper.get('.console-workspace [data-test="content"]').text()).toBe('页面内容')

    await wrapper.setProps({ immersive: true })
    expect(wrapper.find('.console-topbar').exists()).toBe(false)
    expect(wrapper.get('.console-workspace [data-test="content"]').text()).toBe('页面内容')
  })

  it('keeps the chosen state while hiding and restoring the sidebar', async () => {
    const wrapper = await mountLayout({ hideSidebar: true })

    await wrapper.setProps({ hideSidebar: false })
    expect(wrapper.classes()).not.toContain('sidebar-hidden')
    expect(wrapper.classes()).toContain('sidebar-collapsed')
    expect(wrapper.get('.console-sidebar').attributes('aria-label')).toBe('折叠导航')

    vi.useFakeTimers()
    await wrapper.get('.console-sidebar-toggle').trigger('click')
    expect(wrapper.classes()).not.toContain('sidebar-collapsed')
    await vi.runAllTimersAsync()

    await wrapper.setProps({ hideSidebar: true })
    await wrapper.setProps({ hideSidebar: false })
    expect(wrapper.classes()).not.toContain('sidebar-collapsed')
  })

  it('keeps a fixed sidebar expanded even with the collapsed default', async () => {
    const wrapper = await mountLayout({ collapsibleSidebar: false })
    expect(wrapper.find('.console-sidebar-toggle').exists()).toBe(false)
    expect(wrapper.classes()).not.toContain('sidebar-collapsed')
    expect(wrapper.find('.console-sidebar').exists()).toBe(true)
  })

  it('opts the shared workspaces into expandable navigation without changing their content', async () => {
    const wrapper = await mountLayout({
      workspaceNavigation: true,
      immersive: true,
      defaultSidebarCollapsed: true,
    })
    expect(wrapper.classes()).toContain('workspace-navigation')
    expect(wrapper.classes()).toContain('sidebar-collapsed')
    expect(wrapper.find('.console-topbar').exists()).toBe(false)
    expect(wrapper.findAll('.console-nav-label').map((item) => item.text())).toEqual([
      '系统总览', '协同态势', '地面站', '光电视觉', '态势感知', '雷达态势', '设备管理',
    ])
    expect(wrapper.get('.console-sidebar-user').text()).toContain('admin')
    expect(wrapper.get('.console-sidebar-footer button').attributes('aria-label')).toBe('退出登录')

    const toggle = wrapper.get('.console-sidebar-toggle')
    expect(toggle.attributes('aria-label')).toBe('展开菜单')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(toggle.attributes('aria-controls')).toBe(wrapper.get('.console-navigation').attributes('id'))

    await toggle.trigger('click')
    expect(wrapper.classes()).not.toContain('sidebar-collapsed')
    expect(toggle.attributes('aria-label')).toBe('折叠菜单')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('[data-test="content"]').text()).toBe('页面内容')
  })

  it('shares manual expansion across routes and resets it on a fresh app load', async () => {
    const pinia = createPinia()
    const wrapper = await mountLayout({ workspaceNavigation: true }, pinia)
    await wrapper.get('.console-sidebar-toggle').trigger('click')
    expect(wrapper.classes()).not.toContain('sidebar-collapsed')
    wrapper.unmount()

    const nextPage = await mountLayout({}, pinia)
    expect(nextPage.classes()).not.toContain('sidebar-collapsed')
    nextPage.unmount()

    const reloaded = await mountLayout()
    expect(reloaded.classes()).toContain('sidebar-collapsed')
    expect(reloaded.get('.console-sidebar-toggle').attributes('aria-expanded')).toBe('false')
  })

  it('continues to expand navigation when browser storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage unavailable') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage unavailable') })
    const wrapper = await mountLayout({ workspaceNavigation: true, defaultSidebarCollapsed: true })
    expect(wrapper.classes()).toContain('sidebar-collapsed')
    await wrapper.get('.console-sidebar-toggle').trigger('click')
    expect(wrapper.classes()).not.toContain('sidebar-collapsed')
  })

  it('pairs a burst of navigation changes with a single viewport transition', async () => {
    vi.useFakeTimers()
    const dispatch = vi.spyOn(window, 'dispatchEvent')
    const wrapper = await mountLayout({ workspaceNavigation: true })
    await wrapper.get('.console-sidebar-toggle').trigger('click')
    await wrapper.get('.console-sidebar-toggle').trigger('click')

    const events = () => dispatch.mock.calls.map(([event]) => event.type)
      .filter((type) => type.startsWith('uav-usv:viewport-transition-'))
    expect(events()).toEqual(['uav-usv:viewport-transition-start'])
    await vi.advanceTimersByTimeAsync(220)
    expect(events()).toEqual(['uav-usv:viewport-transition-start', 'uav-usv:viewport-transition-end'])
    wrapper.unmount()
    expect(events()).toHaveLength(2)
  })

  it('ends an active viewport transition and cancels its timer when unmounted', async () => {
    vi.useFakeTimers()
    const dispatch = vi.spyOn(window, 'dispatchEvent')
    const wrapper = await mountLayout({ workspaceNavigation: true })
    await wrapper.get('.console-sidebar-toggle').trigger('click')
    wrapper.unmount()
    await vi.runAllTimersAsync()

    expect(dispatch.mock.calls.map(([event]) => event.type)
      .filter((type) => type.startsWith('uav-usv:viewport-transition-'))).toEqual([
      'uav-usv:viewport-transition-start', 'uav-usv:viewport-transition-end',
    ])
  })

  it('does not schedule a transition timer if unmounted before the next render', async () => {
    vi.useFakeTimers()
    const dispatch = vi.spyOn(window, 'dispatchEvent')
    const wrapper = await mountLayout({ workspaceNavigation: true })
    const toggling = wrapper.get('.console-sidebar-toggle').trigger('click')
    wrapper.unmount()
    await toggling
    await vi.runAllTimersAsync()

    expect(dispatch.mock.calls.map(([event]) => event.type)
      .filter((type) => type.startsWith('uav-usv:viewport-transition-'))).toEqual([
      'uav-usv:viewport-transition-start', 'uav-usv:viewport-transition-end',
    ])
  })
})
