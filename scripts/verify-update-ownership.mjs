#!/usr/bin/env node
/**
 * Permanent guard for the update-reminder ownership rule in docs/requirements.md.
 *
 * DeepSeek Harness owns the application update reminder and its native update
 * dialog (DesktopUpdateIndicator / DesktopUpdateBadge). The creation plugin is
 * bundled with the host and must not grow a second, plugin-version-specific
 * updater or badge: that is both confusing and impossible to apply from inside
 * the host dependency graph.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const failures = []

function read(file) {
  return readFileSync(join(ROOT, file), 'utf8')
}

function requireText(file, needle, why) {
  if (!read(file).includes(needle)) failures.push(`${file} 缺少 ${JSON.stringify(needle)}：${why}`)
}

function forbid(file, needle, why) {
  if (existsSync(join(ROOT, file)) && read(file).includes(needle)) failures.push(`${file} 仍包含 ${JSON.stringify(needle)}：${why}`)
}

requireText('docs/requirements.md', '升级提醒归主体程序统一提供，必须保留', '要求文档必须明确升级提醒归主体程序且不可删除')
requireText('docs/requirements.md', 'DesktopUpdateIndicator.tsx', '要求文档必须指到宿主已经实现的更新提醒位置')
requireText('docs/requirements.md', '不得在插件面板 / 设置里再做一个独立的', '要求文档必须禁止插件自建升级提醒')
requireText('README.md', '升级提醒由 DeepSeek Harness 主体程序统一负责', 'README 首屏必须保留这条硬性提示')
requireText('package.json', 'node scripts/verify-update-ownership.mjs', '本守卫必须留在 pnpm test 链路中')

// Regression from 1.35.0-suanli.4.3: a plugin-level version badge, a private
// RELEASES.txt update check, its client method and protocol route. They must
// not come back without deleting this guard explicitly.
forbid('src/client/ImageGenPanel.tsx', 'data-update-available', '不要在插件面板另做升级提醒；宿主 DesktopUpdateIndicator 已负责')
forbid('src/client/ImageGenPanel.tsx', 'api.updateCheck', '不要在插件面板轮询独立的版本更新')
forbid('src/client/api.ts', 'async updateCheck', '不要保留插件私有的更新检查 API')
forbid('src/protocol.ts', 'export const UPDATE_API', '不要保留插件私有的 update/check 路由')
forbid('src/routes.ts', 'UPDATE_API.check', '不要保留插件私有的 update/check 路由')
if (existsSync(join(ROOT, 'src/update-check.ts'))) failures.push('src/update-check.ts 又出现了：版本检查应归主体程序')

if (failures.length > 0) {
  console.error('verify-update-ownership: FAILED')
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

console.log('verify-update-ownership: host owns the reminder; no private plugin update check or badge')
