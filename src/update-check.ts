/**
 * 升级提醒的数据来源。
 *
 * 这个 fork 不用 npm，也不发 GitHub Release：Suanli release 每次把一个 tgz
 * 追加到 dist 分支的 RELEASES.txt，由宿主的小助手升级 PR 固定到那个提交。
 * 插件里的提醒必须读这份真实清单，不能恢复旧版指向 q253595422 的 GitHub
 * Release API——那是另一个仓库，而且本 fork 的 .suanli.N 构建号也不属于它。
 */

import { PLUGIN_VERSION, type UpdateInfo } from './protocol.ts'

export const UPDATE_PACKAGE_NAME = '@q253595422/dsh-imagegen-video'

/** Ordered fallbacks: raw GitHub first, then the jsDelivr mirrors used in CN. */
export const UPDATE_LEDGER_URLS = [
  'https://raw.githubusercontent.com/reputationly/dsh-imagegen-video/dist/RELEASES.txt',
  'https://cdn.jsdelivr.net/gh/reputationly/dsh-imagegen-video@dist/RELEASES.txt',
  'https://fastly.jsdelivr.net/gh/reputationly/dsh-imagegen-video@dist/RELEASES.txt',
] as const

export const UPDATE_RELEASES_URL = 'https://github.com/reputationly/dsh-imagegen-video/commits/dist'

const PER_SOURCE_TIMEOUT_MS = 8_000

interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: readonly string[]
}

export interface ReleaseLedgerEntry {
  version: string
  archive: string
  sourceCommit?: string
}

function parseVersion(value: string): ParsedVersion | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value.trim())
  if (match === null) return undefined
  const prerelease = match[4] === undefined ? [] : match[4].split('.').filter(part => part !== '')
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease }
}

/**
 * Compare version strings with semver dominance rules (including the fork's
 * numeric `.suanli.N` build suffix). Returns a positive number when `left` is
 * newer. Throws on malformed versions: silently treating a bad tag as 0 would
 * either hide real upgrades or offer downgrades.
 */
export function comparePluginVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === undefined || b === undefined) throw new Error(`无法比较版本号：${left} / ${right}`)
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const length = Math.min(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.prerelease[index]!
    const rightPart = b.prerelease[index]!
    if (leftPart === rightPart) continue
    const leftNumber = /^\d+$/u.test(leftPart) ? Number(leftPart) : undefined
    const rightNumber = /^\d+$/u.test(rightPart) ? Number(rightPart) : undefined
    if (leftNumber !== undefined && rightNumber !== undefined) return leftNumber - rightNumber
    if (leftNumber !== undefined) return -1
    if (rightNumber !== undefined) return 1
    return leftPart < rightPart ? -1 : 1
  }
  return a.prerelease.length - b.prerelease.length
}

/**
 * Parse the append-only dist ledger:
 * `<package> <version> <archive> <source-commit>`.
 * Other packages and malformed lines are ignored; a missing package entry is
 * reported as no answer rather than as "already up to date".
 */
export function parseReleaseLedger(text: string): ReleaseLedgerEntry[] {
  const entries: ReleaseLedgerEntry[] = []
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    const [name, version, archive, sourceCommit] = line.split(/\s+/u)
    if (name !== UPDATE_PACKAGE_NAME || version === undefined || archive === undefined) continue
    if (parseVersion(version) === undefined) continue
    entries.push({
      version: version.replace(/^v/u, ''),
      archive,
      ...sourceCommit === undefined ? {} : { sourceCommit },
    })
  }
  return entries
}

function latestRelease(text: string): ReleaseLedgerEntry | undefined {
  let best: ReleaseLedgerEntry | undefined
  for (const entry of parseReleaseLedger(text)) {
    if (best === undefined || comparePluginVersions(entry.version, best.version) > 0) best = entry
  }
  return best
}

export interface UpdateCheckOptions {
  /** Tests and a future host scheduler can inject their own network/clock. */
  fetch?: typeof fetch
  currentVersion?: string
  now?: number
  timeoutMs?: number
}

/**
 * Ask the dist ledger for the newest build of this package.
 *
 * This is intentionally a reminder, not a self-updater: the creation plugin is
 * shipped inside the assistant, so replacing its package from within would
 * fight the host's dependency graph. A network or ledger error is surfaced to
 * the caller so the manual check can say "暂时查不到"; the panel's background
 * check catches it and leaves the workspace alone.
 */
export async function checkForUpdate(options: UpdateCheckOptions = {}): Promise<UpdateInfo> {
  const currentVersion = options.currentVersion ?? PLUGIN_VERSION
  if (parseVersion(currentVersion) === undefined) throw new Error(`当前版本号无法识别：${currentVersion}`)
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境没有可用的网络请求')
  const timeoutMs = options.timeoutMs ?? PER_SOURCE_TIMEOUT_MS
  const failures: string[] = []
  for (const url of UPDATE_LEDGER_URLS) {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'text/plain' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const text = await response.text()
      const latest = latestRelease(text)
      if (latest === undefined) throw new Error('发布清单里没有当前插件的版本记录')
      const releaseUrl = latest.sourceCommit !== undefined && /^[0-9a-f]{7,40}$/iu.test(latest.sourceCommit)
        ? `https://github.com/reputationly/dsh-imagegen-video/commit/${latest.sourceCommit}`
        : UPDATE_RELEASES_URL
      return {
        currentVersion,
        latestVersion: latest.version,
        updateAvailable: comparePluginVersions(latest.version, currentVersion) > 0,
        releaseUrl,
        ...latest.sourceCommit === undefined ? {} : { sourceCommit: latest.sourceCommit },
        checkedAt: options.now ?? Date.now(),
      }
    } catch (error) {
      failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`升级检查暂时不可用：${failures.join('；')}`)
}
