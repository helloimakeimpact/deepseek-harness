/** Prevent the Indus Orbit preview from inheriting upstream release credentials or update services. */
import { desktopReleaseProfile } from '@deepseek-ai/dsh-desktop-publisher/desktop-product-profile.mjs'
import { desktopProduct } from '../src/product.ts'

/**
 * Resolve the packaging identity and reject conflicting build selectors.
 * @param {NodeJS.ProcessEnv} environment - Build or packaging environment.
 * @returns {ReturnType<typeof desktopProduct>} Selected native identity.
 */
export function desktopPackagingProduct(environment) {
  return desktopProduct(desktopReleaseProfile(environment) ?? 'official')
}

/**
 * Reject signed fork packaging until a fork-owned release configuration is reviewed.
 * @param {NodeJS.ProcessEnv} environment - Packaging environment.
 * @param {boolean} unsigned - Whether the invocation is an unsigned local preview.
 * @returns {void}
 */
export function assertDesktopProfilePackaging(environment, unsigned) {
  if (desktopPackagingProduct(environment).profile === 'indus-orbit' && !unsigned) {
    throw new Error('desktop profile: I/O Harness supports unsigned local previews only; fork signing, accounts and update publication require review')
  }
}
