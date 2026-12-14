import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'

it('applies I/O account and telemetry policy to real bundle rows across upstream updates', () => {
  const layers = [
    '../../../packages/bundle/base/cordis.patch.yml',
    '../../../packages/bundle/web-app/cordis.patch.yml',
    '../cordis.patch.yml',
  ].map(file => loadOverlayPatches('dsh', resolve(import.meta.dirname, file)))
  const overlay = loadOverlayPatches('dsh', resolve(import.meta.dirname, '../indus-orbit.patch.yml'))
  const shipped = composeEntries(layers)
  const entries = composeEntries([...layers, overlay])
  for (const id of ['deepseek-account', 'cli-account', 'deepseek-chat-import', 'llm-deepseek-account',
    'ui-settings-account', 'ui-account-notifications', 'remote-config', 'product-analytics',
    'desktop-product-telemetry', 'session-telemetry-otel']) {
    expect(shipped.some(row => row.id === id), id).toBe(true)
    expect(entries.find(row => row.id === id)?.disabled, id).toBe(true)
  }
  expect(entries.find(row => row.id === 'web-runtime')?.config).toMatchObject({
    printUrl: false, openBrowser: false, surfaceContext: true,
  })
  // The desktop Host installs its private model plugin directly, outside the CLI package graph.
  expect(entries.some(row => row.id === 'desktop-indus-model')).toBe(false)
  expect(entries.find(row => row.id === 'llm-deepseek')?.disabled).toBe(false)
})
