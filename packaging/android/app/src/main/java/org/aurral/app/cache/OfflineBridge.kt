package org.aurral.app.cache

import android.webkit.JavascriptInterface

/**
 * What the server UI can call as `window.AurralOffline` in the native shell:
 * the chosen offline mode, the limits, saving audio for offline replay and how
 * much space the saved audio uses.
 *
 * Only primitives cross the bridge - never objects or files - so nothing here
 * can reach the device's filesystem from JavaScript.
 */
class OfflineBridge(
    private val cache: MediaCache,
    private val settings: OfflineSettings,
    private val cookie: () -> String?,
) {
    /** "server" = nothing kept, "ui" = screens only, "full" = screens + music. */
    @JavascriptInterface
    fun mode(): String = settings.mode.id

    @JavascriptInterface
    fun uiCacheLimitBytes(): Long = settings.uiCacheLimitBytes()

    @JavascriptInterface
    fun musicCacheLimitBytes(): Long = settings.musicCacheLimitBytes()

    @JavascriptInterface
    fun save(url: String) {
        cache.prefetch(url, cookie())
    }

    @JavascriptInterface
    fun saved(url: String): Boolean = cache.isCached(url)

    @JavascriptInterface
    fun bytes(): Long = cache.cachedBytes()

    @JavascriptInterface
    fun clearMediaCache() {
        cache.clear()
    }

    /** Local files are played on the phone and never sent to the server. */
    @JavascriptInterface
    fun notice(): String = "Saved audio stays on this phone; nothing is uploaded."
}
