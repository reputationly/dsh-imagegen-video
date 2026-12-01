/**
 * Real-Chromium layout verification of the music workbench result view.
 *
 * Why this cannot be a jsdom suite: the reported bugs (audio player shrinking
 * out of the hero card, action buttons overlapping, the workspace clipped at
 * the window edge) are all geometry, and jsdom has no layout. This script
 * renders the real `MusicPanel` in headless Chromium at the plugin widths the
 * desktop shell gives it and measures the DOM.
 *
 * Assertions per viewport (860x450 = the user's window, 1280x800, 420x800):
 *  - the document and the workspace have no horizontal overflow
 *  - the hero card contains the whole <audio> player (height > 0, fully inside)
 *  - no two hero action buttons overlap
 *  - no direct child of `.nowPlaying` is shrunk below its content
 *    (scrollHeight <= clientHeight): the column scrolls instead
 *  - button text never overflows its button
 *  - every element stays inside the viewport horizontally
 *
 * Run: node scripts/verify-music-layout.mjs [--out DIR] [--keep]
 * Exit 0 = every assertion passes in every case/viewport.
 * Skips loudly when no headless Chromium exists. Needs an installed DSH for
 * the real theme tokens (same source as studio-preview-shot.mjs).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findChrome, launchChrome, skipWithoutChrome, openPage } from './lib/headless-chrome.mjs'
import { dshNodeModules, themeCss } from './lib/dsh-theme.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const OUT_INDEX = process.argv.indexOf('--out')
const OUT_DIR = OUT_INDEX > 0 ? process.argv[OUT_INDEX + 1] : join(ROOT, '.music-layout-preview', 'shots')

const CHROME = findChrome()
if (CHROME === null) {
  skipWithoutChrome('the music workbench layout was NOT verified.')
}
const NODE_MODULES = dshNodeModules()
if (NODE_MODULES === null) {
  // Not fatal: every assertion here is geometric, and none of the layout-
  // bearing properties (flex/grid sizing, padding, overflow) come from the
  // theme tokens -- colours, radii and fonts do. CI has no installed DSH, and
  // a hard failure there would keep this guard out of the gated chain; what
  // would be lost is only how faithful the screenshots look.
  console.error('WARN: no installed DSH found -- shooting without the real theme tokens (geometry is unaffected)')
}

/* ------------------------------------------------------------ build */

const build = spawnSync(join(ROOT, 'node_modules', '.bin', 'tsdown'), [
  '--config', 'scripts/music-layout-preview.config.ts',
], { cwd: ROOT, encoding: 'utf8' })
if (build.status !== 0) {
  console.error('FAIL: preview build did not complete\n' + build.stderr + build.stdout)
  process.exit(1)
}
// The build cleans its output directory, which holds the default shots dir.
mkdirSync(OUT_DIR, { recursive: true })
const BUNDLE = join(ROOT, '.music-layout-preview', 'preview.js')
if (!existsSync(BUNDLE)) {
  console.error('FAIL: preview build produced no preview.js')
  process.exit(1)
}

/* ------------------------------------------------------------- page */

const FALLBACK_THEME = `:root {
  --dsw-alias-background-primary: #ffffff;
  --dsw-alias-bg-layer-1: #ffffff;
  --dsw-alias-bg-layer-2: #f3f3f6;
  --dsw-alias-label-primary: #17181d;
  --dsw-alias-label-primary-inverted: #ffffff;
  --dsw-alias-label-secondary: #4f535e;
  --dsw-alias-label-tertiary: #777c89;
  --dsw-alias-border-l2: #e5e6eb;
  --dsw-alias-brand-primary: #6557e8;
  --dsw-alias-button-primary-fill: #6557e8;
  --dsw-shadow-lv1: 0 10px 28px rgba(18, 20, 38, 0.1);
}`
const THEME = NODE_MODULES === null ? FALLBACK_THEME : themeCss(NODE_MODULES)

const PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
${THEME}
html, body { margin: 0; padding: 0; height: 100%; font-family: system-ui, -apple-system, sans-serif;
  background: var(--dsw-alias-background-primary, #fff); color: var(--dsw-alias-label-primary, #111); }
/* The shell hands the plugin the centre column; this is that column. */
[data-music-shell] { height: 100vh; width: 100vw; display: flex; overflow: hidden; }
/* The container IS the workspace parent: music-panel.module.css evicts direct
   children of [data-workspace='music'] that are not the workspace itself, so a
   wrapper div here would hide the whole panel (measured: blank page). */
[data-music-layout-host] { flex: 1; min-width: 0; min-height: 0; display: flex; height: 100%; }
</style>
</head>
<body>
<div data-music-shell>
  <div data-music-layout-host data-workspace="music"></div>
</div>
<script src="/preview.js"></script>
</body>
</html>`

const server = createServer((request, response) => {
  const url = (request.url ?? '/').split('?')[0]
  if (url === '/') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(PAGE)
    return
  }
  if (url === '/preview.js') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
    response.end(readFileSync(BUNDLE))
    return
  }
  response.writeHead(404, { 'content-type': 'text/plain' })
  response.end('not found')
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const serverPort = server.address().port

/* ------------------------------------------------------------ measure */

/** Measurement + assertion logic, executed IN the page. */
const MEASURE = `(() => {
  const failures = []
  const notes = []
  const rect = element => {
    const box = element.getBoundingClientRect()
    return { x: box.x, y: box.y, right: box.right, bottom: box.bottom, width: box.width, height: box.height }
  }
  const inside = (inner, outer, slack = 1) =>
    inner.x >= outer.x - slack && inner.y >= outer.y - slack
    && inner.right <= outer.right + slack && inner.bottom <= outer.bottom + slack
  const byClass = fragment => document.querySelector('[class*="_' + fragment + '"]')
  const describe = element => element.tagName + '.' + String(element.className).slice(0, 60)
    + ' "' + (element.textContent ?? '').trim().slice(0, 30) + '"'

  const clientWidth = document.documentElement.clientWidth
  if (document.documentElement.scrollWidth > clientWidth + 1) {
    failures.push('document horizontal overflow: scrollWidth ' + document.documentElement.scrollWidth
      + ' > clientWidth ' + clientWidth)
  }
  if (document.body.scrollWidth > clientWidth + 1) {
    failures.push('body horizontal overflow: scrollWidth ' + document.body.scrollWidth + ' > clientWidth ' + clientWidth)
  }

  const workspace = document.querySelector('[data-music-workspace]')
  if (workspace === null) return { failures: ['the music workspace never rendered'], notes }
  if (workspace.scrollWidth > workspace.clientWidth + 1) {
    failures.push('workspace horizontal overflow: scrollWidth ' + workspace.scrollWidth
      + ' > clientWidth ' + workspace.clientWidth)
  }
  // Any element whose rect escapes the viewport on the right is the user's
  // clipped edge — unless a scrollable/clipping ancestor contains it, because
  // then the user reaches it by scrolling that ancestor (the mode rail is
  // allowed to scroll inside itself). A clipping ancestor that ITSELF reaches
  // the viewport edge or beyond clips nothing useful, so the escape still
  // counts.
  for (const element of workspace.querySelectorAll('*')) {
    const box = element.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) continue
    if (box.right <= clientWidth + 1) continue
    let clipped = false
    for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
      const overflowX = getComputedStyle(parent).overflowX
      if (overflowX === 'visible') continue
      const parentRight = parent.getBoundingClientRect().right
      if (parentRight <= clientWidth + 1) { clipped = true }
      break
    }
    if (!clipped) {
      failures.push('element escapes viewport right edge by ' + Math.round(box.right - clientWidth) + 'px: ' + describe(element))
    }
  }

  // The player must be fully inside the hero card. The <audio> element itself
  // is hidden by design (the workbench draws its own controls); what must be
  // visible is the player bar: round play button, slider, time.
  const audio = workspace.querySelector('audio')
  const hero = byClass('hero')
  const playerBar = workspace.querySelector('[data-music-player]')
  const expectAudio = typeof EXPECT_AUDIO === 'undefined' || EXPECT_AUDIO
  if (hero === null) {
    failures.push('no hero card found')
  } else if (expectAudio && playerBar === null) {
    failures.push('no player bar rendered for a selected entry that has audio')
  } else if (playerBar !== null) {
    const heroBox = rect(hero)
    const barBox = rect(playerBar)
    if (barBox.height === 0) failures.push('player bar has zero height')
    if (!inside(barBox, heroBox)) {
      failures.push('player bar escapes the hero card: player '
        + JSON.stringify(barBox) + ' hero ' + JSON.stringify(heroBox))
    }
    const slider = playerBar.querySelector('[role="slider"]')
    if (slider === null) {
      failures.push('player bar has no seek slider')
    } else {
      const sliderBox = rect(slider)
      if (sliderBox.width < 60) failures.push('seek slider is only ' + Math.round(sliderBox.width) + 'px wide')
      if (!inside(sliderBox, heroBox)) failures.push('seek slider escapes the hero card')
    }
    const playButton = playerBar.querySelector('button')
    if (playButton === null) failures.push('player bar has no play button')
    else if (!inside(rect(playButton), heroBox)) failures.push('play button escapes the hero card')
    void audio
  }
  if (hero !== null) {
    // Everything the hero contains must be inside it: shrunk-below-content
    // children painting over the next row is exactly the reported overlap.
    for (const child of hero.querySelectorAll('*')) {
      const box = rect(child)
      if (box.width === 0 && box.height === 0) continue
      if (!inside(box, rect(hero))) {
        failures.push('hero child escapes the hero card: ' + describe(child))
      }
    }
    if (typeof EXPECT_EMPTY !== 'undefined' && EXPECT_EMPTY) {
      const title = byClass('heroTitle')
      if (title === null) {
        failures.push('empty hero has no title')
      } else {
        const titleBox = rect(title)
        if (titleBox.width < 96) failures.push('empty hero title is squeezed to ' + Math.round(titleBox.width) + 'px wide')
      }
    }
  }

  // The stage uses real tabs: a tablist with tabs controlling panels.
  if (typeof EXPECT_RICH !== 'undefined' && EXPECT_RICH) {
    const tablist = workspace.querySelector('[role="tablist"]')
    if (tablist === null) {
      failures.push('no tablist rendered for a rich entry')
    } else {
      const tabs = tablist.querySelectorAll('[role="tab"]')
      if (tabs.length < 3) failures.push('expected at least 3 tabs (lyrics/score/details), got ' + tabs.length)
      const selected = tablist.querySelector('[role="tab"][aria-selected="true"]')
      if (selected === null) failures.push('no tab is selected')
    }
    if (workspace.querySelector('[data-music-tabpanel]') === null) failures.push('no tabpanel rendered')
  }

  // The lyrics panel scrolls inside its own container.
  const lyricsScroll = workspace.querySelector('[data-music-lyrics-scroll]')
  if (typeof EXPECT_RICH !== 'undefined' && EXPECT_RICH && lyricsScroll === null) {
    failures.push('no lyrics panel rendered for an entry that has lyrics')
  } else if (lyricsScroll !== null && !/auto|scroll/.test(getComputedStyle(lyricsScroll).overflowY)) {
    failures.push('lyrics panel is not its own scroll container')
  }

  // No two hero action buttons may overlap.
  const actions = byClass('heroActions')
  if (actions !== null) {
    const buttons = [...actions.querySelectorAll('button')].map(rect)
    for (let a = 0; a < buttons.length; a++) {
      for (let b = a + 1; b < buttons.length; b++) {
        const one = buttons[a], two = buttons[b]
        const overlap = one.x < two.right - 1 && two.x < one.right - 1
          && one.y < two.bottom - 1 && two.y < one.bottom - 1
        if (overlap) failures.push('hero action buttons overlap: ' + JSON.stringify(one) + ' vs ' + JSON.stringify(two))
      }
    }
  }

  // The scrolling regions must never be compressed below their content. When
  // one of them overflows visibly (the narrow single-column layout, where the
  // workspace itself is the scroller) a compressed region spills its content
  // over whatever follows — the overlap this harness exists to catch.
  for (const fragment of ['stageColumn', 'composerScroll', 'historyList']) {
    const region = byClass(fragment)
    if (region === null) continue
    if (getComputedStyle(region).overflowY === 'visible' && region.scrollHeight > region.clientHeight + 1) {
      failures.push(fragment + ' is ' + (region.scrollHeight - region.clientHeight)
        + 'px shorter than its content while overflowing visibly')
    }
  }

  // Nothing in the stage column may be shrunk below its content;
  // the column itself is what scrolls.
  const stageColumn = byClass('stageColumn')
  if (stageColumn !== null) {
    for (const child of stageColumn.children) {
      const style = getComputedStyle(child)
      if (style.position === 'absolute' || style.position === 'fixed') continue
      if (child.scrollHeight > child.clientHeight + 1 && style.overflowY === 'visible') {
        failures.push('stage child is ' + (child.scrollHeight - child.clientHeight)
          + 'px shorter than its content: ' + describe(child))
      }
    }
  }

  // Text stays inside buttons.
  for (const button of workspace.querySelectorAll('button')) {
    if (button.clientWidth === 0) continue
    if (button.scrollWidth > button.clientWidth + 1) {
      failures.push('button text overflows: "' + (button.textContent ?? '').trim().slice(0, 20)
        + '" scrollWidth ' + button.scrollWidth + ' > clientWidth ' + button.clientWidth)
    }
  }
  return { failures, notes }
})()`

const CASES = [
  { name: 'selected', query: 'case=selected', expectAudio: true },
  { name: 'bgm', query: 'case=bgm', expectAudio: true },
  { name: 'empty', query: 'case=empty', expectAudio: false },
]
const VIEWPORTS = [
  { name: '860x450', width: 860, height: 450 },
  { name: '1024x640', width: 1024, height: 640 },
  { name: '1280x800', width: 1280, height: 800 },
  { name: '420x800', width: 420, height: 800 },
]

const launched = await launchChrome({
  chrome: CHROME,
  name: 'dsh-music-layout',
  args: ['--window-size=1400,900', '--hide-scrollbars', '--autoplay-policy=no-user-gesture-required'],
})

let failed = 0
let checked = 0
const report = []
try {
  for (const fixture of CASES) {
    for (const viewport of VIEWPORTS) {
      const page = await openPage(launched.port, `http://127.0.0.1:${serverPort}/?${fixture.query}`)
      try {
        await page.send('Page.enable', {})
        await page.send('Emulation.setDeviceMetricsOverride', {
          width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false,
        })
        await page.send('Page.navigate', { url: `http://127.0.0.1:${serverPort}/?${fixture.query}` })
        const waitFor = async (expression, label) => {
          for (let i = 0; i < 100; i++) {
            if ((await page.evaluate(expression)) === true) return
            await new Promise(resolve => setTimeout(resolve, 100))
          }
          throw new Error(`timed out waiting for ${label}`)
        }
        await waitFor('document.readyState === "complete"', 'the page to load')
        await waitFor('document.querySelector("[data-music-workspace]") !== null', 'the music workspace')
        if (fixture.expectAudio) await waitFor('document.querySelector("[data-music-workspace] audio") !== null', 'the audio player')
        // Fonts and the audio element's own layout need a beat after mount.
        await waitFor('document.fonts.status === "loaded"', 'fonts')
        await new Promise(resolve => setTimeout(resolve, 300))

        const result = await page.evaluate(`var EXPECT_RICH = ${fixture.name === 'selected'}; var EXPECT_AUDIO = ${fixture.expectAudio}; var EXPECT_EMPTY = ${fixture.name === 'empty'};\n` + MEASURE)
        const shot = await page.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
        const file = join(OUT_DIR, `${fixture.name}-${viewport.name}.png`)
        if (typeof shot.result?.data === 'string') writeFileSync(file, Buffer.from(shot.result.data, 'base64'))

        checked += 1
        const label = `${fixture.name} @ ${viewport.name}`
        if (result.failures.length > 0) {
          failed += 1
          report.push(`FAIL ${label}`)
          for (const failure of result.failures.slice(0, 14)) report.push(`  - ${failure}`)
          if (result.failures.length > 14) report.push(`  - …and ${result.failures.length - 14} more`)
        } else {
          report.push(`PASS ${label}`)
        }
        report.push(`  shot: ${file}`)

        // The interaction battery, once, at the user's own viewport: drawer,
        // menu, tabs, song/score mutual exclusion, and the negative control
        // that proves the removed karaoke sync is really gone.
        if (fixture.name === 'selected' && viewport.name === '860x450') {
          const interaction = { failures: [] }
          const snap = async expression => page.evaluate(expression)
          try {
            // --- seek bar click still seeks the song.
            await snap(`(() => {
              const slider = document.querySelector('[data-music-player] [role="slider"]')
              const box = slider.getBoundingClientRect()
              slider.dispatchEvent(new PointerEvent('pointerdown', { clientX: box.left + box.width * 0.6, clientY: box.top + box.height / 2, bubbles: true, button: 0, buttons: 1, pointerId: 7 }))
              return true
            })()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            const jumped = await snap(`(document.querySelector('[data-music-workspace] audio') ?? { currentTime: -1 }).currentTime`)
            if (jumped < 4) interaction.failures.push('clicking the progress bar at 60% did not seek (currentTime ' + jumped + ')')

            // --- song playback advances the clock.
            await snap(`document.querySelector('[data-music-player] button').click()`)
            await new Promise(resolve => setTimeout(resolve, 1500))
            const t0 = await snap(`document.querySelector('[data-music-workspace] audio').currentTime`)
            await new Promise(resolve => setTimeout(resolve, 1200))
            const t1 = await snap(`document.querySelector('[data-music-workspace] audio').currentTime`)
            if (t1 - t0 < 0.6) interaction.failures.push('play clicked but the clock barely moved: ' + t0 + ' -> ' + t1)

            // --- drawer: opens from the header button, closes on item select.
            await snap(`document.querySelector('[data-history-open]').click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            if ((await snap(`document.querySelector('[data-history-drawer]') !== null`)) !== true) {
              interaction.failures.push('the history drawer did not open from the header button')
            }
            const drawerFocused = await snap(`document.activeElement !== null && document.querySelector('[data-history-drawer]').contains(document.activeElement)`)
            if (!drawerFocused) interaction.failures.push('focus did not move into the drawer when it opened')
            // select the second entry: the stage title switches and the drawer closes
            await snap(`document.querySelectorAll('[data-history-item]')[1].click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            if ((await snap(`document.querySelector('[data-history-drawer]')`)) !== null) {
              interaction.failures.push('the drawer stayed open after selecting an entry')
            }
            const heading = await snap(`document.querySelector('[class*="_stageTitle"]')?.textContent ?? ''`)
            if (!heading.includes('半夜便利店')) interaction.failures.push('selecting the second history entry did not switch the stage title (got "' + heading + '")')
            const focusBack = await snap(`document.activeElement === document.querySelector('[data-history-open]')`)
            if (!focusBack) interaction.failures.push('focus did not return to the history button after the drawer closed')
            // --- negative control: an entry without lyricTiming renders static
            // lyrics — no seek buttons, no active highlight.
            const staticKaraoke = await snap(`document.querySelectorAll('[data-music-lyrics-scroll] button[class*="lyricLine"], [data-music-lyrics-scroll] [data-active]').length`)
            if (staticKaraoke !== 0) {
              interaction.failures.push('NEGATIVE CONTROL: entry without lyricTiming renders ' + staticKaraoke + ' karaoke elements')
            }
            // switch back to the rich entry via the drawer, then test Esc close
            await snap(`document.querySelector('[data-history-open]').click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            await snap(`document.querySelectorAll('[data-history-item]')[0].click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            // --- karaoke: the timed entry renders clickable lines, the active
            // line follows the song clock, clicking a line seeks, and the
            // highlight scrolls inside the lyrics panel only.
            const karaokeButtons = await snap(`document.querySelectorAll('[data-music-lyrics-scroll] button[class*="lyricLine"]').length`)
            if (karaokeButtons !== 10) interaction.failures.push('timed entry renders ' + karaokeButtons + ' karaoke line buttons, expected 10')
            // click line 5 (start 6.5s): the song seeks there and the active line follows
            await snap(`document.querySelector('[data-music-lyrics-scroll] [data-line-index="5"]').click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            const seeked5 = await snap(`document.querySelector('[data-music-workspace] audio').currentTime`)
            if (Math.abs(seeked5 - 6.5) > 0.4) interaction.failures.push('clicking line 5 seeked to ' + seeked5 + ', expected ~6.5')
            const activeAfterSeek = await snap(`document.querySelector('[data-music-lyrics-scroll] [data-active="true"]')?.dataset.lineIndex ?? 'none'`)
            if (!['5', '6'].includes(activeAfterSeek)) interaction.failures.push('active line after seeking to 6.5s is ' + activeAfterSeek + ', expected 5 or 6')
            await new Promise(resolve => setTimeout(resolve, 900))
            const lyricCenter = await snap(`(() => {
              const box = document.querySelector('[data-music-lyrics-scroll]')
              const row = box?.querySelector('[data-active="true"]')
              if (box == null || row == null) return { error: 'missing active karaoke row or scroll box' }
              const inactive = box.querySelector('[data-line-index="1"]')
              const outer = box.getBoundingClientRect()
              const inner = row.getBoundingClientRect()
              return {
                delta: Math.abs((inner.top + inner.height / 2) - (outer.top + outer.height / 2)),
                rowHeight: inner.height,
                activeFont: parseFloat(getComputedStyle(row).fontSize),
                inactiveFont: inactive == null ? 0 : parseFloat(getComputedStyle(inactive).fontSize),
              }
            })()`)
            if (lyricCenter.error !== undefined) interaction.failures.push(lyricCenter.error)
            else {
              if (lyricCenter.delta > Math.max(24, lyricCenter.rowHeight)) interaction.failures.push('active karaoke line is ' + Math.round(lyricCenter.delta) + 'px away from the lyrics panel centre')
              if (!(lyricCenter.activeFont >= lyricCenter.inactiveFont + 1.5)) interaction.failures.push(`active karaoke font is not visibly larger (${lyricCenter.activeFont} vs ${lyricCenter.inactiveFont})`)
            }
            const lyricShot = await page.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
            if (typeof lyricShot.result?.data === 'string') {
              writeFileSync(join(OUT_DIR, 'selected-860x450-lyrics-centered.png'), Buffer.from(lyricShot.result.data, 'base64'))
            }
            const pageScrolled = await snap(`window.scrollY`)
            if (pageScrolled !== 0) interaction.failures.push('karaoke auto-scroll moved the page (scrollY ' + pageScrolled + ')')
            // click line 2 (start 2.9s) seeks the song there
            await snap(`document.querySelector('[data-music-lyrics-scroll] [data-line-index="2"]').click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            const seeked = await snap(`document.querySelector('[data-music-workspace] audio').currentTime`)
            if (Math.abs(seeked - 2.9) > 0.4) interaction.failures.push('clicking line 2 seeked to ' + seeked + ', expected ~2.9')

            await snap(`document.querySelector('[data-history-open]').click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
            await new Promise(resolve => setTimeout(resolve, 300))
            if ((await snap(`document.querySelector('[data-history-drawer]')`)) !== null) {
              interaction.failures.push('Escape did not close the drawer')
            }
            // scrim click closes
            await snap(`document.querySelector('[data-history-open]').click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            await snap(`document.querySelector('[data-drawer-scrim]').click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            if ((await snap(`document.querySelector('[data-history-drawer]')`)) !== null) {
              interaction.failures.push('clicking the scrim did not close the drawer')
            }

            // --- the 「…」 menu opens and its items are reachable.
            await snap(`document.querySelector('[data-music-more]').click()`)
            await new Promise(resolve => setTimeout(resolve, 200))
            const menuClip = await snap(`(() => {
              const hero = document.querySelector('[class*="_hero"]')
              const menu = document.querySelector('[role="menu"]')
              if (hero == null || menu == null) return 'missing hero or menu'
              return getComputedStyle(hero).overflow
            })()`)
            if (menuClip === 'hidden') interaction.failures.push('the song actions menu is clipped by the hero card')
            const menuItems = await snap(`[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map(item => item.textContent)`)
            for (const expected of ['改编它', '改谱', '下载乐谱', '删除']) {
              if (!menuItems.some(text => text.includes(expected.replace('乐谱', '')) || text.includes(expected))) {
                interaction.failures.push('menu item not reachable: ' + expected + ' (menu has: ' + menuItems.join('/') + ')')
              }
            }
            await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
            await new Promise(resolve => setTimeout(resolve, 200))
            if ((await snap(`document.querySelector('[role="menu"]')`)) !== null) {
              interaction.failures.push('Escape did not close the more-menu')
            }

            // --- tabs: the score tab engraves and its panel fills + scrolls inside itself.
            await snap(`document.querySelector('[data-music-tab="score"]').click()`)
            await new Promise(resolve => setTimeout(resolve, 600))
            const scoreSvg = await snap(`document.querySelectorAll('[data-music-score] svg [class*="abcjs-note"], [data-music-score] svg [class*="note"]').length`)
            if (scoreSvg === 0) interaction.failures.push('switching to the score tab engraved no notes')

            // --- ABC/notation toggle: text replaces the engraving AND the
            // round trip re-engraves after the host is remounted.
            await snap(`document.querySelector('[data-music-tabpanel] button[aria-pressed]').click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            const abcTextVisible = await snap(`document.querySelector('[data-music-tabpanel] pre')?.textContent.includes('X:1')`)
            if (abcTextVisible !== true) interaction.failures.push('clicking ABC text did not show the ABC source')
            await snap(`document.querySelector('[data-music-tabpanel] button[aria-pressed]').click()`)
            await new Promise(resolve => setTimeout(resolve, 500))
            const scoreSvgRoundTrip = await snap(`document.querySelectorAll('[data-music-score] svg [class*="abcjs-note"], [data-music-score] svg [class*="note"]').length`)
            if (scoreSvgRoundTrip === 0) interaction.failures.push('returning to notation left an empty engraving host')

            // --- vocal language is a real choice and is passed to the lyric assistant.
            await snap(`document.querySelector('details summary').click()`)
            await new Promise(resolve => setTimeout(resolve, 200))
            const languageOptionCount = await snap(`document.querySelectorAll('select')[0]?.querySelectorAll('option').length ?? 0`)
            if (languageOptionCount !== 6) interaction.failures.push('vocal language select has ' + languageOptionCount + ' options, expected automatic + 5 languages')
            await snap(`(() => {
              const select = document.querySelector('select')
              select.value = 'ja'
              select.dispatchEvent(new Event('change', { bubbles: true }))
              const promptBox = document.querySelector('#music-prompt')
              const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
              setter.call(promptBox, '演唱一首日文歌曲')
              promptBox.dispatchEvent(new Event('input', { bubbles: true }))
            })()`)
            await new Promise(resolve => setTimeout(resolve, 200))
            await snap(`[...document.querySelectorAll('button')].find(button => button.textContent.includes('帮我写词')).click()`)
            await new Promise(resolve => setTimeout(resolve, 500))
            const lyricRequestLanguage = await snap(`window.__lastLyricRequest?.language`)
            if (lyricRequestLanguage !== 'Japanese') interaction.failures.push('Japanese vocal language sent ' + String(lyricRequestLanguage) + ' to lyric assistant, expected Japanese')
            const panelGeom = await snap(`(() => {
              const panel = document.querySelector('[data-music-tabpanel]')
              const scroll = document.querySelector('[data-music-score]')
              const column = document.querySelector('[class*="_stageColumn"]')
              if (panel === null || scroll === null || column === null) return { error: 'missing panel, score scroll or stage column' }
              return {
                panelHeight: panel.getBoundingClientRect().height,
                scrollOverflow: getComputedStyle(scroll).overflowY,
                panelBottom: panel.getBoundingClientRect().bottom,
                columnBottom: column.getBoundingClientRect().bottom,
                viewportH: window.innerHeight,
              }
            })()`)
            if (panelGeom.error !== undefined) interaction.failures.push(panelGeom.error)
            else {
              // Fill is measured against the column, not an absolute height: the
              // panel must reach the column's bottom padding whatever space is left.
              const slack = panelGeom.columnBottom - panelGeom.panelBottom
              if (slack > 32) interaction.failures.push('the active tabpanel leaves ' + Math.round(slack) + 'px of the stage unfilled below it')
              if (!/auto|scroll/.test(panelGeom.scrollOverflow)) interaction.failures.push('the score panel is not its own scroll container')
              if (panelGeom.panelBottom > panelGeom.viewportH + 1) interaction.failures.push('the tabpanel escapes the viewport bottom')
            }

            // --- score playback: the synth clock drives the cursor, and the song pauses.
            await snap(`(() => {
              const audio = document.querySelector('[data-music-workspace] audio')
              audio.currentTime = 0
              if (audio.paused) document.querySelector('[data-music-player] button').click()
            })()`)
            await new Promise(resolve => setTimeout(resolve, 500))
            const spectrumBars = await snap(`document.querySelectorAll('[data-music-player] [class*="playerSpectrum"] span').length`)
            if (spectrumBars !== 24) interaction.failures.push('player spectrum renders ' + spectrumBars + ' bars, expected 24')
            const spectrumHeights1 = await snap(`[...document.querySelectorAll('[data-music-player] [class*="playerSpectrum"] span')].map(bar => bar.style.height).join('|')`)
            await new Promise(resolve => setTimeout(resolve, 700))
            const spectrumHeights2 = await snap(`[...document.querySelectorAll('[data-music-player] [class*="playerSpectrum"] span')].map(bar => bar.style.height).join('|')`)
            if (spectrumHeights1 === spectrumHeights2) interaction.failures.push('player spectrum did not move while the song played')
            const songPlayingBefore = await snap(`!document.querySelector('[data-music-workspace] audio').paused`)
            if (!songPlayingBefore) interaction.failures.push('setup: the song was not playing before score playback')
            await snap(`document.querySelector('[data-score-play]').click()`)
            await new Promise(resolve => setTimeout(resolve, 1200))
            const songPausedByScore = await snap(`document.querySelector('[data-music-workspace] audio').paused`)
            if (!songPausedByScore) interaction.failures.push('the song kept playing while the score played (mutual exclusion broken)')
            const sounding1 = await snap(`document.querySelectorAll('[data-music-score] .score-sounding').length`)
            const cursorVisible1 = await snap(`(document.querySelector('[data-music-score] .score-cursor') ?? { getAttribute: () => 'hidden' }).getAttribute('visibility')`)
            if (sounding1 === 0) interaction.failures.push('score playback marks no sounding notes on the synth clock')
            if (cursorVisible1 !== 'visible') interaction.failures.push('the score cursor is not visible during score playback')
            const cursorX1 = await snap(`Number((document.querySelector('[data-music-score] .score-cursor') ?? { getAttribute: () => '0' }).getAttribute('x1'))`)
            await new Promise(resolve => setTimeout(resolve, 1500))
            const cursorX2 = await snap(`Number((document.querySelector('[data-music-score] .score-cursor') ?? { getAttribute: () => '0' }).getAttribute('x1'))`)
            if (!(cursorX2 > cursorX1)) interaction.failures.push('the score cursor did not advance on the synth clock (' + cursorX1 + ' -> ' + cursorX2 + ')')

            const midShot = await page.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
            if (typeof midShot.result?.data === 'string') {
              writeFileSync(join(OUT_DIR, 'selected-860x450-score-playing.png'), Buffer.from(midShot.result.data, 'base64'))
            }

            // --- starting the song stops the score.
            await snap(`document.querySelector('[data-music-player] button').click()`)
            await new Promise(resolve => setTimeout(resolve, 500))
            const soundingAfter = await snap(`document.querySelectorAll('[data-music-score] .score-sounding').length`)
            if (soundingAfter !== 0) interaction.failures.push('starting the song did not stop the score playback (still ' + soundingAfter + ' sounding notes)')

            // --- lyrics/details tabs switch.
            await snap(`document.querySelector('[data-music-tab="lyrics"]').click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            const lyricsVisible = await snap(`document.querySelector('[data-music-lyrics-scroll]') !== null`)
            if (!lyricsVisible) interaction.failures.push('switching back to the lyrics tab rendered no lyrics')
            await snap(`document.querySelector('[data-music-tab="details"]').click()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            const detailsVisible = await snap(`(() => { const pre = document.querySelector('[data-music-tabpanel] pre'); return pre !== null && pre.textContent.includes('upstreamTaskId') })()`)
            if (!detailsVisible) interaction.failures.push('the details tab does not show the params JSON')

            const finalShot = await page.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
            if (typeof finalShot.result?.data === 'string') {
              writeFileSync(join(OUT_DIR, 'selected-860x450-playing.png'), Buffer.from(finalShot.result.data, 'base64'))
            }
          } catch (cause) {
            interaction.failures.push('interaction case threw: ' + String(cause?.message ?? cause))
          }
          checked += 1
          if (interaction.failures.length > 0) {
            failed += 1
            report.push('FAIL interaction @ 860x450')
            for (const failure of interaction.failures) report.push(`  - ${failure}`)
          } else {
            report.push('PASS interaction @ 860x450')
          }
        }
      } finally {
        try { page.close() } catch {}
      }
    }
  }
} finally {
  launched.close()
  server.close()
}

for (const line of report) console.log(line)
if (failed > 0) {
  console.error(`\nFAIL: music layout broken in ${failed} of ${checked} case/viewport combinations`)
  process.exit(1)
}
console.log(`\nMUSIC LAYOUT VERIFIED (${checked} case/viewport combinations)`)
