import { appearanceVariables, effectiveTheme } from './model/appearance.js'
import type { AppearancePreferences } from './model/appearance.js'

export function applyAppearance(appearance: AppearancePreferences, systemDark: boolean): void {
  const root = document.documentElement
  root.dataset.theme = effectiveTheme(appearance.theme, systemDark)
  root.dataset.themePreference = appearance.theme
  root.dataset.interfaceMode = appearance.mode
  root.dataset.density = appearance.density
  for (const [key, value] of Object.entries(appearanceVariables(appearance))) root.style.setProperty(key, value)
}
