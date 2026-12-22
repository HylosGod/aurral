package org.aurral.app.web

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.speech.RecognizerIntent
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import org.aurral.app.cache.MediaCache
import org.aurral.app.cache.OfflineBridge
import org.aurral.app.cache.OfflineSettings
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import org.aurral.app.playback.PlaybackController
import org.aurral.app.playback.PlaybackService
import org.aurral.app.update.UpdateBridge
import org.json.JSONObject
import java.util.Locale
import kotlin.coroutines.resume

/**
 * This WebView reports the right window size but can keep a 0-height layout
 * root (observed after rotation on Android 17), which renders as a black
 * screen. Pinning html/body/app-shell to the real innerHeight fixes it, and
 * the resize handler keeps it correct in both orientations.
 */
private const val PIN_VIEWPORT_HEIGHT_SCRIPT = """
(() => {
  const pin = () => {
    const h = window.innerHeight;
    if (!h) return;
    document.documentElement.style.height = h + 'px';
    document.documentElement.style.overflow = 'auto';
    document.body.style.height = h + 'px';
    const shell = document.querySelector('.app-shell');
    if (shell) { shell.style.height = h + 'px'; shell.style.minHeight = h + 'px'; }
  };
  pin();
  setTimeout(pin, 500);
  setTimeout(pin, 2000);
  if (!window.__aurralViewportPinned) {
    window.__aurralViewportPinned = true;
    window.addEventListener('resize', pin);
  }
})();
"""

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
    onChangeServer: () -> Unit,
    onNetworkChanged: () -> Unit = {},
    reloadSignal: Int = 0,
    openPath: String? = null,
    /** Token from a biometric unlock, put into the page storage once. */
    injectToken: String? = null,
    onInjected: () -> Unit = {},
    /** Reports the signed-in token so the shell can save it for biometric unlock. */
    onTokenSeen: (String) -> Unit = {},
    /** The page lost its session (server said it is invalid). */
    onTokenLost: () -> Unit = {},
    /** A saved session exists and the phone can check a fingerprint. */
    canUnlock: Boolean = false,
    biometricsAvailable: Boolean = true,
    biometricAllowed: Boolean = true,
    onBiometricChanged: (Boolean) -> Unit = {},
    /** Asks for the fingerprint so the saved session can be applied. */
    onUnlockRequested: () -> Unit = {},
    /** After a successful sign-in: the login that produced the token. */
    onLoginSeen: (String, String) -> Unit = { _, _ -> },
    /** A saved login to fill into the sign-in form (JSON username/password). */
    injectLogin: String? = null,
    onLoginInjected: () -> Unit = {},
    /** After a forced password change (temporary -> own password) succeeded. */
    onPasswordChanged: (String) -> Unit = {},
) {
    val context = LocalContext.current
    var webView by remember { mutableStateOf<WebView?>(null) }
    var loading by remember { mutableStateOf(true) }
    // The last token handed to the page: a new unlock injects again.
    var lastInjectedToken by remember { mutableStateOf<String?>(null) }
    // The server's sign-in form is showing: offer the fingerprint shortcut.
    var onSignInPage by remember { mutableStateOf(false) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var retries by remember { mutableIntStateOf(0) }
    val failures = remember { mutableListOf<Long>() }
    // During a deliberate tailnet restart the proxy is down on purpose; a
    // burst of failed requests must not raise the fatal error screen.
    var suppressFailuresUntil by remember { mutableStateOf(0L) }
    val serverOrigin = remember(serverUrl) { Uri.parse(serverUrl) }
    // Tell the web player when the phone moves between Wi-Fi and cellular.
    // tsnet rebinds its sockets on its own, but the page otherwise only finds
    // out when a request or the WebSocket times out.
    DisposableEffect(context, webView) {
        val view = webView
        val manager = context.getSystemService(ConnectivityManager::class.java)
        val callback = object : ConnectivityManager.NetworkCallback() {
            private fun notifyChanged() {
                view?.post {
                    // A healthy page does not need the tailnet torn down; only
                    // restart when something has already failed.
                    if (loadError != null || failures.isNotEmpty()) {
                        suppressFailuresUntil = System.currentTimeMillis() + 20_000
                        onNetworkChanged()
                    }
                    view.evaluateJavascript(
                        "window.dispatchEvent(new Event('aurral:networkchange'))",
                        null,
                    )
                }
            }
            override fun onAvailable(network: Network) = notifyChanged()
            override fun onLost(network: Network) = notifyChanged()
        }
        manager?.registerDefaultNetworkCallback(callback)
        onDispose { manager?.unregisterNetworkCallback(callback) }
    }
    // Played audio is kept on disk and served locally afterwards.
    val mediaCache = remember(context) { MediaCache(context) }
    val offlineSettings = remember(context) { OfflineSettings(context) }
    // Repeated network failures (the server is gone) end the retry loop with
    // a native screen instead of an endless spinner.
    fun noteFailure(message: String) {
        val now = System.currentTimeMillis()
        if (now < suppressFailuresUntil) return
        failures.add(now)
        failures.removeAll { now - it > 30_000 }
        if (failures.size >= 8) loadError = message
    }
    // The fingerprint unlock fills the sign-in form and submits it.
    LaunchedEffect(injectLogin, webView) {
        val view = webView ?: return@LaunchedEffect
        val login = injectLogin ?: return@LaunchedEffect
        val parsed = runCatching { JSONObject(login) }.getOrNull() ?: return@LaunchedEffect
        val quotedUser = JSONObject.quote(parsed.optString("username"))
        val quotedPass = JSONObject.quote(parsed.optString("password"))
        view.evaluateJavascript(
            """(function(){
  var forms = [].slice.call(document.querySelectorAll('form'));
  var form = forms.filter(function(f){ return f.querySelector('input[type=password]') && !/Request account/i.test(f.textContent || ''); })[0];
  if (!form) return false;
  var inputs = [].slice.call(form.querySelectorAll('input'));
  var user = inputs.filter(function(i){ return /user|email/i.test(i.name + i.placeholder + i.autocomplete); })[0] || inputs[0];
  var pass = form.querySelector('input[type=password]');
  var set = function(el, v) { var s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; s.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  if (user) set(user, $quotedUser);
  if (pass) set(pass, $quotedPass);
  var submit = form.querySelector('button[type=submit]');
  if (submit) submit.click();
  return true;
})()""".trimIndent(),
            { result -> Log.i("AurralUnlock", "login form filled: " + result) },
        )
        onLoginInjected()
    }

    // The parent asks for this after it has restarted the tailnet proxy.
    LaunchedEffect(reloadSignal, webView) {
        if (reloadSignal <= 0) return@LaunchedEffect
        val view = webView ?: return@LaunchedEffect
        failures.clear()
        retries = 0
        loadError = null
        loading = true
        view.loadUrl(serverUrl)
    }

    // While the banner is up, keep trying quietly with backoff. A successful
    // page load clears loadError and cancels this effect.
    LaunchedEffect(loadError, webView) {
        if (loadError == null || webView == null) return@LaunchedEffect
        var waitMs = 5000L
        while (true) {
            delay(waitMs)
            val view = webView ?: break
            if (view.url?.startsWith(serverUrl) == true) view.reload()
            else view.loadUrl(serverUrl)
            waitMs = (waitMs * 2).coerceAtMost(30_000L)
        }
    }

    // A tapped notification opens the page it points at (e.g. approvals).
    LaunchedEffect(openPath, webView) {
        if (!openPath.isNullOrBlank() && webView != null) {
            webView?.loadUrl(serverUrl.trimEnd('/') + openPath)
        }
    }
    val voiceSearch = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val heard = if (result.resultCode == Activity.RESULT_OK) {
            result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()
        } else {
            null
        }
        webView?.evaluateJavascript(
            "window.__aurralVoiceResult && window.__aurralVoiceResult(${JSONObject.quote(heard.orEmpty())})",
            null,
        )
    }
    val microphonePermission = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            // The original getUserMedia call was denied while the runtime
            // permission was missing. Retry it instead of reloading the page
            // and losing the Identify dialog.
            webView?.postDelayed(
                {
                    webView?.evaluateJavascript(
                        "document.querySelector('.app-header-identify')?.click()",
                        null,
                    )
                },
                400,
            )
        }
    }
    // A biometric unlock hands its token over exactly once - on the next page
    // load or immediately when the page is already showing the sign-in form.
    LaunchedEffect(injectToken, webView) {
        val view = webView ?: return@LaunchedEffect
        val token = injectToken ?: return@LaunchedEffect
        if (token == lastInjectedToken) return@LaunchedEffect
        lastInjectedToken = token
        val quoted = JSONObject.quote(token)
        view.evaluateJavascript(
            "localStorage.setItem('auth_token', $quoted);" +
                "sessionStorage.setItem('auth_token', $quoted);" +
                "location.reload();",
            null,
        )
        onInjected()
    }
    // Back at the app's root: offer settings instead of just leaving.
    var showRootMenu by remember { mutableStateOf(false) }
    var showOfflineSettings by remember { mutableStateOf(false) }
    var savedMusicBytes by remember { mutableStateOf(mediaCache.cachedBytes()) }
    // Removing the offline copy means unregistering the service worker and
    // dropping its caches from the page's own storage.
    val dropUiCache = {
        webView?.evaluateJavascript(
            "navigator.serviceWorker.getRegistrations().then(rs => rs.forEach(r => r.unregister()));" +
                "caches.keys().then(ks => ks.forEach(k => caches.delete(k)));",
            null,
        )
    }
    if (showRootMenu) {
        AlertDialog(
            onDismissRequest = { showRootMenu = false },
            title = { Text("Aurral") },
            text = {
                Column {
                    Text("Change the server address, what is kept offline, or leave the app.")
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(
                            checked = biometricAllowed,
                            onCheckedChange = onBiometricChanged,
                        )
                        Text(if (biometricsAvailable) "Allow fingerprint sign-in" else "Fingerprint not available on this device")
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    showRootMenu = false
                    onChangeServer()
                }) { Text("Server settings") }
            },
            dismissButton = {
                TextButton(onClick = {
                    showRootMenu = false
                    showOfflineSettings = true
                }) { Text("Offline use") }
            },
        )
    }
    if (showOfflineSettings) {
        OfflineSettingsDialog(
            settings = offlineSettings,
            savedMusicBytes = savedMusicBytes,
            onDismiss = { showOfflineSettings = false },
            onModeChanged = { mode ->
                if (mode == org.aurral.app.cache.OfflineMode.SERVER_ONLY) dropUiCache()
            },
            onClearUiCache = { dropUiCache() },
            onClearMediaCache = {
                mediaCache.clear()
                savedMusicBytes = 0
            },
        )
    }

    // Mirror the web player into the media notification / lock screen and keep
    // the process alive while audio plays in the background.
    LaunchedEffect(webView) {
        val view = webView ?: return@LaunchedEffect
        PlaybackController.attach(view)
        var lastToken = ""
        var lastTypedLogin: Pair<String, String>? = null
        var pendingNewPassword: String? = null
        var onChangePage = false
        try {
            while (true) {
                val raw = suspendCancellableCoroutine<String?> { continuation ->
                    view.evaluateJavascript(
                        "window.__aurralNativePlayer ? window.__aurralNativePlayer.getState() : null",
                    ) { value -> continuation.resume(value) }
                }
                // Keep the signed-in token so a fingerprint can restore it later,
                // and notice when the server's sign-in form is what is showing.
                val pageRaw = suspendCancellableCoroutine<String?> { continuation ->
                    view.evaluateJavascript(
                        "(function(){var t=localStorage.getItem('auth_token')||sessionStorage.getItem('auth_token')||'';" +
                            // The forced-change page: temporary password, new password, confirm.
                            "var tp=document.getElementById('temp-password'),np=document.getElementById('new-password'),cp=document.getElementById('confirm-password');" +
                            "var changing=!!(tp&&np&&cp),next='';" +
                            "if(changing){var nv=np.value||'',cv=cp.value||'';if(nv.length>=8&&nv===cv)next=nv;}" +
                            "var form=[].slice.call(document.querySelectorAll('form')).filter(function(f){return f.querySelector('input[type=password]') && !/Request account/i.test(f.textContent||'');})[0];" +
                            "var u='',p='';" +
                            "if(form&&!changing){var inputs=[].slice.call(form.querySelectorAll('input'));" +
                            "var user=inputs.filter(function(i){return /user|email/i.test(i.name+i.placeholder+i.autocomplete);})[0]||inputs[0];" +
                            "var pass=form.querySelector('input[type=password]');u=user?user.value:'';p=pass?pass.value:'';}" +
                            "return {token:t,title:document.title,username:u,password:p,changing:changing,newPassword:next};})()",
                    ) { value -> continuation.resume(value) }
                }
                val page = runCatching { JSONObject(pageRaw ?: "{}") }.getOrNull()
                val token = page?.optString("token").orEmpty()
                val title = page?.optString("title").orEmpty()
                onSignInPage = token.isBlank() && title.contains("Sign in", ignoreCase = true)
                val typedUser = page?.optString("username").orEmpty()
                val typedPass = page?.optString("password").orEmpty()
                if (typedUser.isNotBlank() && typedPass.isNotBlank()) {
                    lastTypedLogin = typedUser to typedPass
                }
                // A forced password change (admin reset): remember the new
                // password in memory, and only once the page has moved on
                // while still signed in (the server accepted it) swap it in
                // for the saved login - so a fingerprint never replays the
                // temporary password.
                val changing = page?.optBoolean("changing") == true
                onChangePage = changing
                val nextPassword = page?.optString("newPassword").orEmpty()
                if (changing) {
                    if (nextPassword.isNotBlank()) pendingNewPassword = nextPassword
                } else if (token.isNotBlank() && pendingNewPassword != null) {
                    onPasswordChanged(pendingNewPassword!!)
                    pendingNewPassword = null
                }
                if (token.isBlank()) pendingNewPassword = null
                if (token.isNotBlank() && token != lastToken) {
                    lastToken = token
                    onTokenSeen(token)
                    lastTypedLogin?.let { (user, pass) ->
                        onLoginSeen(user, pass)
                        lastTypedLogin = null
                    }
                } else if (token.isBlank() && lastToken.isNotBlank()) {
                    // Signed out by the server: the shell offers the
                    // fingerprint (or password) to get back in.
                    lastToken = ""
                    onTokenLost()
                }
                if (raw != null && raw != "null") {
                    runCatching {
                        val state = JSONObject(raw)
                        PlaybackService.update(
                            context,
                            PlaybackService.State(
                                title = state.optString("title"),
                                artist = state.optString("artist"),
                                album = state.optString("album"),
                                artworkUrl = state.optString("artwork"),
                                playing = state.optBoolean("playing"),
                                liked = state.optBoolean("liked"),
                                positionMs = state.optLong("positionMs"),
                                durationMs = state.optLong("durationMs"),
                            ),
                        )
                    }
                }
                // Read the sign-in form often enough to catch the credentials
                // before they are submitted and the page changes.
                delay(if (onSignInPage) 250 else if (onChangePage) 500 else 2000)
            }
        } finally {
            PlaybackController.detach(view)
        }
    }

    BackHandler {
        val view = webView
        if (view?.canGoBack() == true) view.goBack() else showRootMenu = true
    }

    // When the screen really goes away, release the WebView explicitly (it
    // holds native memory until a GC) - and flush cookies first, or the
    // server session is lost with it.
    DisposableEffect(Unit) {
        onDispose {
            val view = webView ?: return@onDispose
            PlaybackController.detach(view)
            android.webkit.CookieManager.getInstance().flush()
            view.stopLoading()
            view.loadUrl("about:blank")
            view.removeAllViews()
            view.destroy()
            webView = null
        }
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
                    // The server UI reads the offline mode and can save audio
                    // for offline replay as window.AurralOffline.
                    addJavascriptInterface(
                        OfflineBridge(mediaCache, offlineSettings) {
                            CookieManager.getInstance().getCookie(serverUrl)
                        },
                        "AurralOffline",
                    )
                    // The Web Speech API exists in WebView but never returns
                    // results, so voice search uses Android's recognizer.
                    addJavascriptInterface(
                        object {
                            @JavascriptInterface
                            fun start() {
                                Handler(Looper.getMainLooper()).post {
                                    val intent =
                                        Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                                            putExtra(
                                                RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                                                RecognizerIntent.LANGUAGE_MODEL_FREE_FORM,
                                            )
                                            putExtra(
                                                RecognizerIntent.EXTRA_LANGUAGE,
                                                Locale.getDefault().toLanguageTag(),
                                            )
                                            putExtra(
                                                RecognizerIntent.EXTRA_PROMPT,
                                                "Say a song or artist",
                                            )
                                        }
                                    try {
                                        voiceSearch.launch(intent)
                                    } catch (error: Exception) {
                                        Log.w(
                                            "AurralVoice",
                                            "Could not start speech recognition: ${error.message}",
                                        )
                                        webView?.evaluateJavascript(
                                            "window.__aurralVoiceError && window.__aurralVoiceError(${JSONObject.quote("Voice search is not available on this device")})",
                                            null,
                                        )
                                    }
                                }
                            }
                        },
                        "AurralVoice",
                    )
                    // The web UI checks the server for a newer shell APK.
                    addJavascriptInterface(UpdateBridge(context, serverUrl), "AurralUpdate")
                    webChromeClient = object : WebChromeClient() {
                        // Page console errors show up in logcat (and DevTools).
                        override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                            Log.d(
                                "AurralWeb",
                                "${message.message()} @ ${message.sourceId()}:${message.lineNumber()}",
                            )
                            // Warnings and errors also go to the server's debug
                            // telemetry; debug/info lines stay in logcat only.
                            val level = when (message.messageLevel()) {
                                ConsoleMessage.MessageLevel.ERROR -> "error"
                                ConsoleMessage.MessageLevel.WARNING -> "warning"
                                else -> null
                            }
                            if (level != null) {
                                val payload =
                                    "window.__aurralNativeLog && window.__aurralNativeLog({level:" +
                                        JSONObject.quote(level) +
                                        ",message:" + JSONObject.quote(message.message()) +
                                        ",source:" + JSONObject.quote(message.sourceId()) +
                                        ",line:" + message.lineNumber() + "})"
                                webView?.post { webView?.evaluateJavascript(payload, null) }
                            }
                            return true
                        }

                        // Only the connected server may use the microphone (the
                        // "Identify music" feature); everything else is denied.
                        override fun onPermissionRequest(request: PermissionRequest) {
                            val fromServer =
                                request.origin.toString().trimEnd('/') ==
                                    serverOrigin.toString().trimEnd('/')
                            val wantsAudio =
                                request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                            val audioGranted =
                                ContextCompat.checkSelfPermission(
                                    context,
                                    Manifest.permission.RECORD_AUDIO,
                                ) == PackageManager.PERMISSION_GRANTED
                            Log.i(
                                "AurralWeb",
                                "permission request origin=${request.origin} resources=${request.resources.joinToString()} serverOrigin=$serverOrigin fromServer=$fromServer wantsAudio=$wantsAudio audioGranted=$audioGranted",
                            )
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
                        override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                            loadError = null
                        }

                        override fun onPageFinished(view: WebView?, url: String?) {
                            loading = false
                            if (url?.startsWith(serverUrl) == true) {
                                retries = 0
                                failures.clear()
                                suppressFailuresUntil = 0
                                loadError = null
                            }
                            view?.evaluateJavascript(PIN_VIEWPORT_HEIGHT_SCRIPT, null)
                            // A crash from the previous launch is waiting on disk.
                            val prefs = context.getSharedPreferences("aurral-diagnostics", Context.MODE_PRIVATE)
                            val crash = prefs.getString("last-crash", null)
                            if (crash != null) {
                                view?.evaluateJavascript(
                                    "window.__aurralNativeCrash && window.__aurralNativeCrash(" +
                                        JSONObject.quote(crash) + ")",
                                    null,
                                )
                                prefs.edit().remove("last-crash").apply()
                            }
                        }

                        override fun onReceivedError(
                            view: WebView?,
                            request: WebResourceRequest?,
                            error: WebResourceError?,
                        ) {
                            val message =
                                error?.description?.toString()?.takeIf { it.isNotBlank() }
                                    ?: "The server could not be reached"
                            noteFailure(message)
                            if (request?.isForMainFrame != true) return
                            loading = false
                            // The tailnet proxy can refuse the very first dial
                            // while the tunnel settles: retry before giving up.
                            retries += 1
                            // While a tailnet restart is settling, keep
                            // retrying quietly for longer instead of giving up.
                            val retryLimit =
                                if (System.currentTimeMillis() < suppressFailuresUntil) 15 else 5
                            if (retries <= retryLimit && failures.size < 8) {
                                view?.postDelayed({ view.reload() }, 3000)
                            }
                        }

                        override fun shouldInterceptRequest(
                            view: WebView?,
                            request: WebResourceRequest?,
                        ): WebResourceResponse? {
                            val target = request ?: return null
                            mediaCache.intercept(target)?.let { return it }
                            // First play: stream normally and keep a copy for next time.
                            mediaCache.prefetch(
                                target.url.toString(),
                                CookieManager.getInstance().getCookie(serverUrl),
                            )
                            return null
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
        // A tiny, non-blocking banner instead of taking over the whole page.
        loadError?.let { errorText ->
            Row(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .background(MaterialTheme.colorScheme.surface)
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "Offline",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurface,
                )
                Text(
                    errorText,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = {
                    failures.clear()
                    loadError = null
                    loading = true
                    suppressFailuresUntil = 0
                    onNetworkChanged()
                    webView?.loadUrl(serverUrl)
                }) { Text("Reconnect") }
                TextButton(onClick = onChangeServer) { Text("Server") }
            }
        }
        // On the server's sign-in form: one fingerprint instead of typing the
        // username and password.
        if (onSignInPage && canUnlock && loadError == null) {
            Button(
                onClick = onUnlockRequested,
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(bottom = 88.dp)
                    .fillMaxWidth(0.8f),
            ) { Text("Unlock with fingerprint") }
        }
    }
    // onDisconnect is wired from the app-level overflow menu in a later pass.
    @Suppress("UNUSED_EXPRESSION")
    onDisconnect
}
