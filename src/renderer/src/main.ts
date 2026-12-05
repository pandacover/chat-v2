import { mount } from 'svelte'
import './app.css'
// Applies the theme before first paint.
import { theme } from './lib/theme.svelte'
import { appearance } from './lib/appearance.svelte'
import App from './App.svelte'
import { loadHighlighter } from './lib/highlight.svelte'

export default mount(App, { target: document.getElementById('app')! })

// Tomo changed a setting kept in the window, on the user's OK (main/agent/appSettings.ts).
window.api.chat.onEvent((e) => {
  if (e.type !== 'appearance') return
  if (e.theme) theme.set(e.theme)
  if (e.textSize) appearance.set('size', e.textSize)
})

// Code highlighting loads once the window is idle, so it is usually ready before code shows.
requestIdleCallback(() => void loadHighlighter(), { timeout: 2000 })
