package org.aurral.app.playback

import android.webkit.WebView
import java.lang.ref.WeakReference

/**
 * The one channel between the media session and the web player: the WebView's
 * `window.__aurralNativePlayer` bridge (see useNativePlayerBridge.ts).
 */
object PlaybackController {
    @Volatile
    private var webView: WeakReference<WebView>? = null

    fun attach(view: WebView) {
        webView = WeakReference(view)
    }

    fun detach(view: WebView) {
        if (webView?.get() === view) webView = null
    }

    fun evaluate(script: String): Boolean {
        val view = webView?.get() ?: return false
        view.post { view.evaluateJavascript(script, null) }
        return true
    }

    fun toggle() = evaluate("window.__aurralNativePlayer && window.__aurralNativePlayer.toggle();")

    fun next() = evaluate("window.__aurralNativePlayer && window.__aurralNativePlayer.next();")

    fun previous() =
        evaluate("window.__aurralNativePlayer && window.__aurralNativePlayer.previous();")

    fun seekToMs(positionMs: Long) =
        evaluate(
            "window.__aurralNativePlayer && window.__aurralNativePlayer.seek(${positionMs / 1000.0});",
        )

    fun toggleLike() =
        evaluate("window.__aurralNativePlayer && window.__aurralNativePlayer.toggleLike();")
}
