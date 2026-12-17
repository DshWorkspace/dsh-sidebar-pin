import { useLayoutEffect } from 'react'

export const inject = ['slots']

/** 只收紧原生工作区的 100cqh 高度上限。外层没有溢出时，DSH 会直接把滚动交给列表。 */
function fitWorkspace(port, header, changes) {
  const workspace = header.parentElement
  const originalMaxHeight = workspace.style.maxHeight

  function fit() {
    // 以未滚动时的位置为准，兼容中途启用插件以及从矮窗口恢复。
    const remaining = port.getBoundingClientRect().bottom - workspace.getBoundingClientRect().top
    const available = Math.floor(remaining / (port.currentCSSZoom ?? 1) - port.scrollTop)
    // 工具栏之外留两行，避免唯一可操作的行落在底部渐隐区。
    workspace.style.maxHeight = available >= 3 * header.offsetHeight ? available + 'px' : originalMaxHeight
  }

  const sizes = new ResizeObserver(fit)
  sizes.observe(port)
  sizes.observe(header)
  // 面板、工作区槽前的标签栏和槽内的模式入口都可能改变工作区起点。
  // 只跟踪这些前置元素，避开会话树更新，也不观察自己写入的高度。
  for (let node = workspace; node !== port; node = node.parentElement) {
    changes.observe(node.parentElement, { childList: true })
    for (let item = node.previousElementSibling; item; item = item.previousElementSibling) {
      sizes.observe(item)
    }
  }
  fit()
  return () => {
    sizes.disconnect()
    workspace.style.maxHeight = originalMaxHeight
  }
}

/** 工作区插槽可能晚于侧栏挂载，也可能因其他插件启停而更换组件。 */
function pinNavigation(port) {
  const changes = new MutationObserver(bind)
  let restore

  function release() {
    changes.disconnect()
    restore?.()
    restore = undefined
  }

  function bind() {
    release()
    const header = port.querySelector('[data-sidebar-workspace-header]')
    if (header) restore = fitWorkspace(port, header, changes)
    else changes.observe(port, { childList: true, subtree: true })
  }

  bind()
  return release
}

/** 跟随侧栏的挂载和宽窄切换，不占用按钮或替换工作区组件。 */
function SidebarPin({ wide }) {
  useLayoutEffect(() => {
    if (!wide) return
    const port = document.querySelector('[data-sidebar-scrollport]')
    if (port) return pinNavigation(port)
  }, [wide])
  return null
}

/** 复用侧栏底部的增量插槽，由 DSH 在停用时卸载。 */
export function apply(ctx) {
  const name = 'sidebar.footer.action'
  ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'dsh-sidebar-pin' }, SidebarPin))
}
