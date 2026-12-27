import { warn } from './print.js'

/**
 * Register the agent platforms this host can run, in the order `tapflow start` and
 * `tapflow agent start` connect them.
 *
 * iOS comes first on a Mac, as it always has: the platforms are connected in registration order, and
 * a Mac without Xcode used to end the command before Android was tried. Android is unconditional.
 * iOS is not — `@tapflowio/ios-agent` is `os: ["darwin"]` and an optional dependency, so on Linux and
 * Windows it is not installed at all, and a static import of it would throw `ERR_MODULE_NOT_FOUND`
 * there and take the whole command down before it ran. Importing it here is also what registers the
 * platform with `AgentRegistry`.
 */
export async function registerAgentPlatforms(): Promise<void> {
  if (process.platform === 'darwin') {
    try {
      await import('@tapflowio/ios-agent')
    } catch (err) {
      warn(`iOS is unavailable: ${err instanceof Error ? err.message : String(err)}. Reinstall tapflow with optional dependencies to set up iOS.`)
    }
  }
  await import('@tapflowio/android-agent')
}
