// Publishes one CSS variable, --app-vh, as 1% of the real viewport height.
//
// Some WebViews (seen on Android 17 / Chromium 159) report innerHeight
// correctly while resolving every vh/dvh unit to 0px, which collapses the
// whole layout. CSS uses `calc(var(--app-vh, 1vh) * N)` so it stays correct
// everywhere and falls back to the normal unit when JS hasn't run yet.

const update = () => {
  const height = window.visualViewport?.height ?? window.innerHeight;
  if (height > 0) {
    document.documentElement.style.setProperty("--app-vh", `${height / 100}px`);
  }
};

export function installViewportHeight() {
  update();
  window.addEventListener("resize", update);
  window.addEventListener("orientationchange", update);
  window.visualViewport?.addEventListener("resize", update);
}
