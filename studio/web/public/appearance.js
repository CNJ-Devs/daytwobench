// This classic head script resolves the first paint before styles and React load.
// Only an explicit user choice is persisted. System changes never replace it.
(() => {
  const key = 'daytwobench-theme'
  const scheme = window.matchMedia('(prefers-color-scheme: dark)')
  const listeners = new Set()
  const root = document.documentElement
  const color = document.querySelector('meta[name="theme-color"]')
  const icon = document.querySelector('link[rel="icon"]')
  let snapshot

  function readMode() {
    try {
      const saved = localStorage.getItem(key)
      if (saved === 'light' || saved === 'dark') return saved
    } catch { /* Private browsing can disable storage. */ }
    return 'system'
  }

  function apply(mode) {
    const effective = mode === 'system' ? (scheme.matches ? 'dark' : 'light') : mode
    if (snapshot?.mode === mode && snapshot.effective === effective) return
    snapshot = Object.freeze({ mode, effective })
    root.dataset.theme = mode
    root.classList.toggle('dark', effective === 'dark')
    root.style.colorScheme = effective
    color?.setAttribute('content', effective === 'dark' ? '#101113' : '#fafafa')
    icon?.setAttribute('href', '/daytwobench-mark-' + effective + '.svg')
    listeners.forEach(notify => notify())
  }

  apply(readMode())
  scheme.addEventListener('change', () => {
    if (snapshot.mode === 'system') apply('system')
  })
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(readMode())
  })

  window.dayTwoBenchTheme = Object.freeze({
    getSnapshot: () => snapshot,
    subscribe(notify) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    choose(mode) {
      if (!['system', 'light', 'dark'].includes(mode)) return
      try { localStorage.setItem(key, mode) } catch { /* Keep the in-memory choice. */ }
      apply(mode)
    },
  })
})()
