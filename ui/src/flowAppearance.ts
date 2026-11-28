import { applyAppearance } from './applyAppearance.js'
import { APPEARANCE_KEY, readAppearance } from './model/appearance.js'

const system = window.matchMedia('(prefers-color-scheme: dark)')
function sync(): void {
  let raw = null
  try { raw = localStorage.getItem(APPEARANCE_KEY) } catch { /* use defaults */ }
  applyAppearance(readAppearance(raw), system.matches)
}
sync()
system.addEventListener('change', sync)
window.addEventListener('storage', event => {
  if (event.key === APPEARANCE_KEY || event.key === null) sync()
})
