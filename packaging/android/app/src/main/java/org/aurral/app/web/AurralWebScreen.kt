package org.aurral.app.web

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
fun AurralWebScreen(
    serverUrl: String,
    onDisconnect: () -> Unit,
    openPath: String? = null,
) {
    val context = LocalContext.current
    var webView by remember { mutableStateOf<WebView?>(null) }
    var loading by remember { mutableStateOf(true) }
    val serverOrigin = remember(serverUrl) { Uri.parse(serverUrl) }
    // A tapped notification opens the page it points at (e.g. approvals).
    LaunchedEffect(openPath, webView) {
        if (!openPath.isNullOrBlank() && webView != null) {
            webView?.loadUrl(serverUrl.trimEnd('/') + openPath)
        }
    }
    val microphonePermission = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) webView?.reload()
    }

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
                    webChromeClient = object : WebChromeClient() {
                        // Only the connected server may use the microphone (the
                        // "Identify music" feature); everything else is denied.
                        override fun onPermissionRequest(request: PermissionRequest) {
                            val fromServer =
                                request.origin.toString().trimEnd('/') ==
                                    serverOrigin.toString().trimEnd('/')
                            val wantsAudio =
                                request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                            if (!fromServer || !wantsAudio) {
                                request.deny()
                                return
                            }
                            val granted = ContextCompat.checkSelfPermission(
                                context,
                                Manifest.permission.RECORD_AUDIO,
                            ) == PackageManager.PERMISSION_GRANTED
                            if (granted) {
                                request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                            } else {
                                microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
                                request.deny()
                            }
                        }
                    }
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
