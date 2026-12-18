package org.aurral.app.web

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView

/**
 * The app surface: the server's own UI with no browser chrome. Links to other
 * sites leave for the system browser; the hardware back button walks the
 * in-app history and only then leaves the app.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun AurralWebScreen(serverUrl: String, onDisconnect: () -> Unit) {
    val context = LocalContext.current
    var webView by remember { mutableStateOf<WebView?>(null) }
    var loading by remember { mutableStateOf(true) }
    val serverOrigin = remember(serverUrl) { Uri.parse(serverUrl) }

    BackHandler(enabled = webView?.canGoBack() == true) {
        webView?.goBack()
    }

    Box(modifier = Modifier.fillMaxSize().background(Color(0xFF0A0A0A))) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                WebView(ctx).apply {
                    settings.apply {
                        javaScriptEnabled = true
                        domStorageEnabled = true
                        databaseEnabled = true
                        mediaPlaybackRequiresUserGesture = false
                        allowFileAccess = false
                        allowContentAccess = false
                        userAgentString = "$userAgentString AurralAndroid/0.1"
                    }
                    setBackgroundColor(android.graphics.Color.BLACK)
                    webChromeClient = WebChromeClient()
                    webViewClient = object : WebViewClient() {
                        override fun onPageFinished(view: WebView?, url: String?) {
                            loading = false
                        }

                        override fun shouldOverrideUrlLoading(
                            view: WebView?,
                            request: WebResourceRequest?,
                        ): Boolean {
                            val target = request?.url ?: return false
                            val sameServer =
                                target.host == serverOrigin.host &&
                                    (target.port == serverOrigin.port || target.port <= 0)
                            if (sameServer) return false
                            context.startActivity(
                                Intent(Intent.ACTION_VIEW, target).addFlags(
                                    Intent.FLAG_ACTIVITY_NEW_TASK,
                                ),
                            )
                            return true
                        }
                    }
                    loadUrl(serverUrl)
                    webView = this
                }
            },
            update = { view ->
                if (view.url == null) view.loadUrl(serverUrl)
            },
        )
        if (loading) {
            LinearProgressIndicator(
                modifier = Modifier.align(Alignment.TopCenter).fillMaxWidth(),
                color = MaterialTheme.colorScheme.primary,
            )
        }
    }
    // onDisconnect is wired from the app-level overflow menu in a later pass.
    @Suppress("UNUSED_EXPRESSION")
    onDisconnect
}
