package org.aurral.app.cache

import android.webkit.JavascriptInterface

/**
 * What the server UI can call as `window.AurralOffline` in the native shell:
 * save a stream for offline replay, ask whether it is saved, and read how much
 * space the saved audio uses.
 *
 * Only primitives cross the bridge - never objects or files - so nothing here
 * can reach the device's filesystem from JavaScript.
 */
class OfflineBridge(
    private val cache: MediaCache,
    private val cookie: () -> String?,
) {
    @JavascriptInterface
    fun save(url: String) {
        cache.prefetch(url, cookie())
    }

    @JavascriptInterface
    fun saved(url: String): Boolean = cache.isCached(url)

    @JavascriptInterface
    fun bytes(): Long = cache.cachedBytes()

    /** Local files are played on the phone and never sent to the server. */
    @JavascriptInterface
    fun notice(): String = "Saved audio stays on this phone; nothing is uploaded."
}
