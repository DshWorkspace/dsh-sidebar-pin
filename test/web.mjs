import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { chromium, firefox } from 'playwright-core'
import pkg from '../package.json' with { type: 'json' }

const root = dirname(import.meta.dirname)
const runtime = join(root, '.runtime')
const dsh = process.env.DSH_BIN || 'dsh'
const engine = process.env.BROWSER === 'firefox' ? firefox : chromium
const desktop = { width: 1400, height: 900 }
const archive = join(root, 'artifacts', `${pkg.name}-${pkg.version}.tgz`)
const extras = [process.env.DSH_TAB_PACK, process.env.CODEX_PACK].filter(Boolean).map(path => resolve(path))

/** 在独立的 DSH Web profile 中使用真实工作区树，避免读写日常会话和插件配置。 */
async function seed(home) {
  const workspaces = {}
  const now = new Date().toISOString()
  for (let index = 1; index <= 60; index++) {
    const title = 'Folder ' + index
    const path = join(home, title)
    await mkdir(path)
    workspaces[crypto.randomUUID()] = { title, path, sessionIds: [], createdAt: now, updatedAt: now }
  }
  const workspaceIds = Object.keys(workspaces)
  await mkdir(join(home, 'storages'))
  await writeFile(join(home, 'storages/workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds, defaultWorkspaceId: workspaceIds[0], pinnedSessionIds: [], archivedSessionIds: [] },
    tables: { workspaces },
  }))
}

/** 用未发送的草稿撑满真实的「已打开」列表，验证它与工作区互不抢滚动。 */
async function checkTabs(page, list, nav) {
  const tabs = page.locator('[data-dsh-tab-sidebar-mount] [role=tablist]')
  const session = page.locator('[data-conversation-session]:visible')
  const before = await nav.boundingBox()
  for (let i = 2; i <= 12; i++) {
    const previous = await session.getAttribute('data-conversation-session')
    const count = await tabs.getByRole('tab').count()
    await list.locator(`button[aria-label="New session in Folder ${i}"]`).evaluate(button => button.click())
    const next = page.locator(`[data-conversation-session]:not([data-conversation-session="${previous}"]):visible`)
    await next.locator('[data-composer-input][contenteditable=true]').pressSequentially('Draft ' + i)
    await tabs.getByRole('tab').nth(count).waitFor()
  }
  await page.waitForFunction(() => {
    const strip = document.querySelector('[data-dsh-tab-sidebar-mount] [role=tablist]')
    return strip.scrollTop > 0 && strip.scrollTop + strip.clientHeight >= strip.scrollHeight - 1
  })
  const end = await tabs.evaluate(node => node.scrollTop)
  const offset = await list.evaluate(node => node.scrollTop)
  await tabs.hover()
  await page.mouse.wheel(0, -60)
  await page.waitForFunction(end => document.querySelector('[data-dsh-tab-sidebar-mount] [role=tablist]').scrollTop < end, end)
  assert.equal(await list.evaluate(node => node.scrollTop), offset)
  assert.equal((await nav.boundingBox()).y, before.y)
}

async function checkSidebar(page) {
  const port = page.locator('[data-sidebar-scrollport]')
  const nav = port.locator(':scope > nav')
  const list = port.locator('[data-sidebar-list-area]')
  const more = nav.getByRole('button', { name: 'More', exact: true })
  const toggle = page.locator('[data-sidebar-toggle]')
  await list.locator('[data-row-key^="workspace:"]').first().waitFor()
  if (process.env.DSH_TAB_PACK) await checkTabs(page, list, nav)
  if (process.env.CODEX_PACK) await port.locator('[data-codex-mode-trigger]').waitFor()

  function waitForOverflow(expected) {
    return page.waitForFunction(value => {
      const port = document.querySelector('[data-sidebar-scrollport]')
      return (port.scrollHeight > port.clientHeight) === value
    }, expected)
  }

  async function wheel(delta) {
    // 在可见列表里发真实滚轮事件，避免 locator.hover 自动把导航滚出视口。
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-sidebar-list-area]')
      const { x, y } = node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(x + 50, y + 20))
    })
    const rect = await list.boundingBox()
    await page.mouse.move(rect.x + 50, rect.y + 20)
    await page.mouse.wheel(0, delta)
  }
  async function resetList() {
    await list.evaluate(node => { node.scrollTop = 0 })
  }

  async function checkPinned() {
    const before = await nav.boundingBox()
    await wheel(600)
    await page.waitForFunction(() => document.querySelector('[data-sidebar-list-area]').scrollTop > 0)
    assert.equal((await nav.boundingBox()).y, before.y, '工作区滚动时，面板导航应保持原位')
    assert.equal(await port.evaluate(node => node.scrollTop), 0)
    // Firefox 将一次原生滚轮限制在一页内。直接定位到列表底部，单独检查末项。
    await list.evaluate(node => { node.scrollTop = node.scrollHeight })
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-sidebar-list-area]')
      return Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop) < 1
    })
    const bottom = await list.evaluate(node => node.getBoundingClientRect().bottom)
    const rect = await port.boundingBox()
    assert.ok(Math.abs(bottom - rect.y - rect.height) < 1, '末项应完整滚入视口')
    const last = list.locator('[data-row-key^="workspace:"]').last()
    const row = await last.boundingBox()
    assert.ok(row.y >= rect.y && row.y + row.height <= bottom + 1, '最后一个工作区应完整可见')
    assert.equal((await nav.boundingBox()).y, before.y)
    // 用屏幕位置点击，避免 Playwright 自动滚动后误判遮挡的按钮可用。
    const button = await more.boundingBox()
    await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2)
    await page.waitForFunction(() => document.querySelector('[data-sidebar-scrollport] nav [aria-expanded=true]'))
    await page.keyboard.press('Escape')
    const end = await list.evaluate(node => node.scrollTop)
    await wheel(-320)
    await page.waitForFunction(end => document.querySelector('[data-sidebar-list-area]').scrollTop < end, end)
    assert.equal((await nav.boundingBox()).y, before.y)
    await resetList()
  }

  await resetList()
  await checkPinned()

  const header = port.locator('[data-sidebar-workspace-header]')
  await header.getByRole('button', { name: 'Search sessions' }).click()
  const input = header.locator('input')
  await input.fill('no-results')
  assert.equal(await port.evaluate(node => node.scrollHeight - node.clientHeight), 0, '搜索模式不应撑开外层')
  await input.press('Escape')
  await list.locator('[data-row-key^="workspace:"]').first().waitFor()

  const height = await list.evaluate(node => node.clientHeight)
  await nav.getByRole('button', { name: 'Unpin Automation tasks from sidebar' }).click()
  await page.waitForFunction(height => document.querySelector('[data-sidebar-list-area]').clientHeight > height, height)

  await toggle.click()
  await port.waitFor({ state: 'detached' })
  await toggle.click()
  await list.waitFor()
  await checkPinned()

  // 缩放会让标签栏和工作区起点落在小数像素上。
  await page.evaluate(() => { document.body.style.zoom = '1.25' })
  await waitForOverflow(false)
  const gap = await list.evaluate(node => node.closest('[data-sidebar-scrollport]').getBoundingClientRect().bottom - node.getBoundingClientRect().bottom)
  assert.ok(gap >= 0 && gap < 1.25, '缩放后工作区仍应铺满剩余高度')
  await page.evaluate(() => { document.body.style.removeProperty('zoom') })

  await page.setViewportSize({ width: desktop.width, height: 320 })
  await waitForOverflow(true)
  const top = (await nav.boundingBox()).y
  await nav.hover()
  await page.mouse.wheel(0, 5000)
  await page.waitForFunction(() => document.querySelector('[data-sidebar-list-area]').scrollTop > 0)
  assert.ok((await nav.boundingBox()).y < top, '矮窗口应恢复原生滚动')
  await page.setViewportSize(desktop)
  await page.waitForFunction(() => document.querySelector('[data-sidebar-scrollport]').scrollTop === 0)
  await resetList()

  await nav.getByRole('button', { name: 'Plugins', exact: true }).click()
  const enabled = page.locator(`[data-plugin-package="${pkg.name}"]`).getByRole('switch')
  await enabled.click()
  await waitForOverflow(true)
  await wheel(600)
  await page.waitForFunction(() => document.querySelector('[data-sidebar-scrollport]').scrollTop > 0)
  await enabled.click()
  await waitForOverflow(false)
  await resetList()

  await page.setViewportSize({ width: 412, height: 844 })
  await page.locator('[data-sidebar-opener]').click()
  await page.locator('[data-sidebar-drawer] [aria-modal=true]').waitFor()
  await checkPinned()
  if (engine === chromium) {
    const cdp = await page.context().newCDPSession(page)
    const { x, y, height } = await list.boundingBox()
    const before = await nav.boundingBox()
    for (const [type, factor] of [['touchStart', .8], ['touchMove', .6], ['touchMove', .4], ['touchMove', .2], ['touchEnd']]) {
      const touchPoints = factor ? [{ x: x + 50, y: y + height * factor }] : []
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
    }
    await page.waitForFunction(() => document.querySelector('[data-sidebar-list-area]').scrollTop > 0)
    assert.equal((await nav.boundingBox()).y, before.y, '抽屉内触摸滚动应保持导航原位')
  }
}

await mkdir(runtime, { recursive: true })
process.env.TMPDIR = runtime
const home = await mkdtemp(join(runtime, 'web-'))
const env = {
  ...process.env, HOME: home, DSH_HOME: home, CODEX_HOME: join(home, 'codex'), XDG_CACHE_HOME: join(home, 'cache'),
  XDG_DATA_HOME: join(home, 'data'), TMPDIR: home, DEEPSEEK_API_KEY: 'fixture', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1',
  CI: '1', npm_config_cache: join(runtime, 'npm-cache'), pnpm_config_store_dir: join(runtime, 'pnpm-store'),
  pnpm_config_package_import_method: 'copy',
}
let host, exited, browser
try {
  await seed(home)
  await promisify(execFile)(dsh, ['plugin', '--profile', 'web', 'add', archive, ...extras], { env, cwd: home, timeout: 120000 })
  host = spawn(dsh, ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'], { env, cwd: home, stdio: ['ignore', 'pipe', 'inherit'] })
  exited = once(host, 'close')
  let url
  for await (const line of createInterface({ input: host.stdout, signal: AbortSignal.timeout(30000) })) {
    if (line.startsWith('dsh web: ')) { url = line.slice('dsh web: '.length); break }
  }
  assert.ok(url, 'DSH 未启动')
  browser = await engine.launch({ executablePath: engine === firefox ? process.env.FIREFOX_BIN : process.env.CHROMIUM_BIN, env })
  const page = await browser.newPage({ viewport: desktop, locale: 'en-US', reducedMotion: 'reduce', hasTouch: true })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort())
  if (process.env.DSH_TAB_PACK) {
    await page.addInitScript(() => localStorage.setItem('dsh.tab.view.v2', JSON.stringify({
      tabs: ['panel:plugins', 'panel:schedules'], settings: { showHorizontal: false, showVertical: true },
    })))
  }
  await page.goto(url)
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await checkSidebar(page)
  assert.deepEqual(errors, [])
  console.log('通过 DSH Web 侧栏滚动验收', engine.name(), browser.version(), extras.map(path => basename(path)))
} finally {
  await browser?.close()
  if (host?.exitCode === null) host.kill()
  await exited
  await rm(home, { recursive: true, force: true })
}
