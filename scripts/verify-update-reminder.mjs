#!/usr/bin/env node
/**
 * Permanent guard for the hard requirement in docs/requirements.md.
 *
 * The first "去品牌" pass removed the update checker along with branding. The
 * result was silent: users could no longer find out that a newer assistant
 * bundled a newer creation plugin. This guard makes deleting the reminder
 * fail in `pnpm test` from now on.
 */
import { readFileSync } from 'node:fs'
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

requireText('docs/requirements.md', '必须保留升级提醒', '产品硬性要求必须写明升级提醒不可删除')
requireText('src/update-check.ts', 'RELEASES.txt', '更新检查必须读取当前 fork 的 dist 发布清单')
requireText('src/update-check.ts', 'UPDATE_LEDGER_URLS', '检查来源必须有多条可回退 URL')
requireText('src/protocol.ts', 'export const UPDATE_API', '必须保留更新检查的接口契约')
requireText('src/protocol.ts', 'updateAvailable', '必须保留“有可用更新”的判断结果')
requireText('src/routes.ts', 'path: UPDATE_API.check', '必须保留更新检查的宿主路由')
requireText('src/client/api.ts', 'async updateCheck()', '浏览器 API 必须能请求更新检查')
requireText('src/client/ImageGenPanel.tsx', 'data-update-available', '工作台头部必须保留可见的升级提醒')
requireText('src/client/ImageGenPanel.tsx', 'UPDATE_CHECK_INTERVAL_MS', '必须保留定时自动检查，不能只靠偶然打开设置')
requireText('src/client/ImageGenPanel.tsx', 'api.updateCheck?.bind(api)', '打开工作台必须触发升级检查')
requireText('src/client/locales.ts', "'update.available'", '升级提醒必须有用户可读的文案')
requireText('package.json', 'node scripts/verify-update-reminder.mjs', '本守卫必须留在全量测试链路中')

if (failures.length > 0) {
  console.error('verify-update-reminder: FAILED')
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

console.log('verify-update-reminder: present (requirements + check route + header reminder + auto polling)')
