/** Exercise profile rejection before CI release routing or operations. */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { publishDesktopRolloutCi } from '../src/publish-desktop-rollout-ci.ts'
import { publishWebsiteCi } from '../src/publish-website-ci.ts'
import { resolveRetainedDesktopPublication } from '../src/resolve-retained-desktop-publish-ci.ts'

const preview = { DSH_CLIENT_BUILD_PROFILE: 'indus-orbit' }
const ineligible = /I\/O Harness has no approved update or upload destination/u

it.each([
  ['src/resolve-desktop-publish-ci.ts'],
  ['src/publish-desktop-rollout-ci.ts', 'apply'],
  ['src/publish-website-ci.ts', 'upload'],
])('reports profile refusal from the %s CLI before resolving release inputs', (...args) => {
  const cwd = resolve(import.meta.dirname, '..')
  const env = { ...process.env, ...preview }
  for (const key of ['DSH_BUILD_CLIENT_PROFILE', 'GITHUB_EVENT_PATH', 'GITHUB_REPOSITORY', 'GITHUB_OUTPUT', 'NODE_OPTIONS']) {
    Reflect.deleteProperty(env, key)
  }
  const result = spawnSync(process.execPath, ['--import', 'tsx', ...args],
    { cwd, env, encoding: 'utf8', timeout: 10_000 })
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(1)
  expect(result.stderr).toMatch(ineligible)
})

it('refuses retained routing before reading the manifest or calling GitHub', async () => {
  const api = vi.fn()
  const readManifest = vi.fn()
  await expect(resolveRetainedDesktopPublication(preview, api, readManifest)).rejects.toThrow(ineligible)
  expect(readManifest).not.toHaveBeenCalled()
  expect(api).not.toHaveBeenCalled()
})

it.each(['check', 'apply', 'website-upload', 'website-purge'] as const)('refuses the %s rollout path before resolving any route', async (mode) => {
  await expect(publishDesktopRolloutCi(mode, { ...preview, DESKTOP_UPLOAD_WEBSITE: 'true' })).rejects.toThrow(ineligible)
})

it.each(['upload', 'purge'] as const)('refuses standalone website %s before resolving any route', async (mode) => {
  await expect(publishWebsiteCi(mode, preview)).rejects.toThrow(ineligible)
})
