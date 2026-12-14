/** Publication eligibility for the build-selected Desktop product. */

/**
 * Resolve the requested or embedded product before using publication configuration.
 * @param environment - Build or publication environment.
 * @returns Selected profile, if supplied.
 */
export function desktopReleaseProfile(environment: NodeJS.ProcessEnv): 'official' | 'local' | 'indus-orbit' | undefined

/**
 * Reject publication for a product without an approved update destination.
 * @param environment - Build or publication environment.
 */
export function assertDesktopProfileUpdates(environment: NodeJS.ProcessEnv): void
