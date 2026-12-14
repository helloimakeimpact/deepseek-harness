/** Publication eligibility for the build-selected Desktop product. */

/**
 * Resolve the requested or embedded product before using publication configuration.
 * @param {NodeJS.ProcessEnv} environment - Build or publication environment.
 * @returns {'official' | 'local' | 'indus-orbit' | undefined} Selected profile, if supplied.
 */
export function desktopReleaseProfile(environment) {
  const selected = environment.DSH_BUILD_CLIENT_PROFILE
  const embedded = environment.DSH_CLIENT_BUILD_PROFILE
  if (selected !== undefined && embedded !== undefined && selected !== embedded) {
    throw new Error('desktop profile: selected profile differs from the built client profile. Rebuild with the selected profile')
  }
  const profile = selected ?? embedded
  if (profile !== undefined && profile !== 'official' && profile !== 'local' && profile !== 'indus-orbit') {
    throw new Error('desktop profile: expected official, local or indus-orbit')
  }
  return profile
}

/**
 * Reject publication for a product without an approved update destination.
 * @param {NodeJS.ProcessEnv} environment - Build or publication environment.
 * @returns {void}
 */
export function assertDesktopProfileUpdates(environment) {
  if (desktopReleaseProfile(environment) === 'indus-orbit') {
    throw new Error('desktop profile: I/O Harness has no approved update or upload destination')
  }
}
