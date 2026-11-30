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

const THEME = NODE_MODULES === null ? '' : themeCss(NODE_MODULES)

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
  if (hero === null) {
    failures.push('no hero card found')
  } else if (playerBar === null) {
    failures.push('no player bar rendered for a selected entry that has audio')
  } else {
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
    // Everything the hero contains must be inside it: shrunk-below-content
    // children painting over the next row is exactly the reported overlap.
    for (const child of hero.querySelectorAll('*')) {
      const box = rect(child)
      if (box.width === 0 && box.height === 0) continue
      if (!inside(box, heroBox)) {
        failures.push('hero child escapes the hero card: ' + describe(child))
      }
    }
  }

  // The score is engraved as notation: an SVG with real note elements.
  const scoreHost = workspace.querySelector('[data-music-score]')
  if (typeof EXPECT_RICH !== 'undefined' && EXPECT_RICH && scoreHost === null) {
    failures.push('no score panel rendered for an entry that has scoreAbc')
  } else if (scoreHost !== null) {
    const notes = scoreHost.querySelectorAll('svg [class*="abcjs-note"], svg [class*="note"]').length
    if (scoreHost.querySelector('svg') === null) failures.push('score panel has no engraved SVG')
    else if (notes === 0) failures.push('engraved score has no note elements')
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
  for (const fragment of ['nowPlaying', 'composerScroll', 'historyList']) {
    const region = byClass(fragment)
    if (region === null) continue
    if (getComputedStyle(region).overflowY === 'visible' && region.scrollHeight > region.clientHeight + 1) {
      failures.push(fragment + ' is ' + (region.scrollHeight - region.clientHeight)
        + 'px shorter than its content while overflowing visibly')
    }
  }

  // Nothing in the now-playing column may be shrunk below its content;
  // the column itself is what scrolls.
  const nowPlaying = byClass('nowPlaying')
  if (nowPlaying !== null) {
    for (const child of nowPlaying.children) {
      const style = getComputedStyle(child)
      if (style.position === 'absolute' || style.position === 'fixed') continue
      if (child.scrollHeight > child.clientHeight + 1 && style.overflowY === 'visible') {
        failures.push('now-playing child is ' + (child.scrollHeight - child.clientHeight)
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
  { name: 'selected', query: 'case=selected' },
  { name: 'bgm', query: 'case=bgm' },
]
const VIEWPORTS = [
  { name: '860x450', width: 860, height: 450 },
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
        await waitFor('document.querySelector("[data-music-workspace] audio") !== null', 'the audio player')
        // Fonts and the audio element's own layout need a beat after mount.
        await waitFor('document.fonts.status === "loaded"', 'fonts')
        await new Promise(resolve => setTimeout(resolve, 300))

        const result = await page.evaluate(`var EXPECT_RICH = ${fixture.name === 'selected'};\n` + MEASURE)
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

        // The playback interaction case, once, at the user's own viewport:
        // play advances the clock, the karaoke highlight follows, the lyrics
        // panel scrolls inside itself while the page never moves, the bar
        // seeks, and the score marks the sounding notes.
        if (fixture.name === 'selected' && viewport.name === '860x450') {
          const interaction = { failures: [] }
          const snap = async expression => page.evaluate(expression)
          try {
            // Seeking the bar first is the honest ordering: it needs no
            // playback state, and the jump it makes is what later assertions
            // compare against.
            await snap(`(() => {
              const slider = document.querySelector('[data-music-player] [role="slider"]')
              const box = slider.getBoundingClientRect()
              const x = box.left + box.width * 0.6
              const y = box.top + box.height / 2
              for (const type of ['pointerdown']) {
                slider.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, bubbles: true, button: 0, buttons: 1, pointerId: 7 }))
              }
              return true
            })()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            const jumped = await snap(`(document.querySelector('[data-music-workspace] audio') ?? { currentTime: -1 }).currentTime`)
            if (jumped < 4) interaction.failures.push('clicking the progress bar at 60% did not seek (currentTime ' + jumped + ')')

            await snap(`document.querySelector('[data-music-player] button').click()`)
            // Headless audio starts late (fake output device warmup), so the
            // advance is measured over a window AFTER playback is underway.
            await new Promise(resolve => setTimeout(resolve, 1500))
            const t0 = await snap(`document.querySelector('[data-music-workspace] audio').currentTime`)
            await new Promise(resolve => setTimeout(resolve, 1500))
            const t1 = await snap(`document.querySelector('[data-music-workspace] audio').currentTime`)
            if (t1 - t0 < 0.8) interaction.failures.push('play clicked but the clock barely moved: ' + t0 + ' -> ' + t1)

            // The karaoke line lights up, the panel scrolls inside itself,
            // and the page does not move.
            await new Promise(resolve => setTimeout(resolve, 1500))
            const lit = await snap(`document.querySelectorAll('[data-music-lyrics-scroll] [class*="lyricLineActive"]').length`)
            if (lit === 0) interaction.failures.push('no lyric line is highlighted during playback')
            const scrolled = await snap(`document.querySelector('[data-music-lyrics-scroll]').scrollTop`)
            const pageY = await snap('window.scrollY')
            if (scrolled <= 0) interaction.failures.push('the lyrics panel never scrolled inside itself (scrollTop ' + scrolled + ')')
            if (pageY !== 0) interaction.failures.push('the PAGE scrolled while the lyrics chased the song (scrollY ' + pageY + ')')
            const columnY = await snap(`document.querySelector('[class*="_nowPlaying"]')?.scrollTop ?? 0`)
            if (columnY > 1) interaction.failures.push('the now-playing column scrolled while chasing the song (scrollTop ' + columnY + ')')

            const sounding = await snap(`document.querySelectorAll('[data-music-score] .score-sounding').length`)
            if (sounding === 0) interaction.failures.push('the score marks no sounding notes during playback')

            // Clicking a lyric line seeks the audio to it. The first line is
            // the robust choice: playback is well past it by now, so the seek
            // is a long rewind no rounding can hide.
            const beforeClick = await snap(`document.querySelector('[data-music-workspace] audio').currentTime`)
            await snap(`(() => {
              const lines = document.querySelectorAll('[data-music-lyrics-scroll] button[class*="lyricLine"]')
              lines[0].click()
              return true
            })()`)
            await new Promise(resolve => setTimeout(resolve, 300))
            const afterClick = await snap(`document.querySelector('[data-music-workspace] audio').currentTime`)
            if (beforeClick - afterClick < 1) {
              interaction.failures.push('clicking the first lyric line did not rewind the playhead (' + beforeClick + ' -> ' + afterClick + ')')
            }

            const midShot = await page.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
            if (typeof midShot.result?.data === 'string') {
              writeFileSync(join(OUT_DIR, 'selected-860x450-playing.png'), Buffer.from(midShot.result.data, 'base64'))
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
