/**
 * The container tokens the package provides. Kept apart from the provider so app code can import
 * them from the package root without loading the provider.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { SettingsGroup } from './define.ts'
import type { SettingsManager } from './manager.ts'

/**
 * The settings service.
 *
 * @example
 * const { currency } = await app.make(SettingsToken).get(billing, { tenant })
 */
export const SettingsToken: Token<SettingsManager> = token<SettingsManager>(
  'strutvane.settings.manager',
)

/**
 * The app's settings groups: bind them in a service provider when not passing them to the
 * provider factory.
 *
 * @example
 * app.container.value(SettingsGroupsToken, [general, billing, preferences])
 */
export const SettingsGroupsToken: Token<readonly SettingsGroup[]> = token<readonly SettingsGroup[]>(
  'strutvane.settings.groups',
)
