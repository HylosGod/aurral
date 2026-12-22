package org.aurral.app.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.Surface
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import android.util.Log
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.aurral.app.connect.ConnectScreen
import org.aurral.app.notify.ApprovalNotifier
import org.aurral.app.security.SecureStore
import org.aurral.app.settings.ServerSettings
import org.aurral.app.tailnet.TsnetTailnetConnector
import org.aurral.app.web.AurralWebScreen

private val AurralColors = darkColorScheme(
    primary = Color(0xFF1ED760),
    onPrimary = Color(0xFF04140A),
    background = Color(0xFF0A0A0A),
    onBackground = Color(0xFFF2F2F2),
    surface = Color(0xFF141414),
    onSurface = Color(0xFFF2F2F2),
    error = Color(0xFFFF6B6B),
)

@Composable
fun AurralTheme(content: @Composable () -> Unit) {
    // The app is always dark: it mirrors the Aurral web UI.
    MaterialTheme(colorScheme = AurralColors, content = content)
}

@Composable
fun AurralApp(requestedPath: String? = null) {
    val context = LocalContext.current
    val settings = remember { ServerSettings(context) }
    val secureStore = remember { SecureStore(context) }
    var savedSessions by remember { mutableStateOf(secureStore.list()) }
    val biometricsAvailable = remember {
        BiometricManager.from(context)
            .canAuthenticate(
                BiometricManager.Authenticators.BIOMETRIC_STRONG or
                    BiometricManager.Authenticators.BIOMETRIC_WEAK,
            ) == BiometricManager.BIOMETRIC_SUCCESS
    }
    val firstSaved = savedSessions.firstOrNull()
    // The fingerprint can only stand in when a session was saved before and
    // the person allows it (some devices or people don't want it).
    var biometricEnabled by remember { mutableStateOf(settings.biometricEnabled) }
    val canUseBiometrics =
        biometricsAvailable && biometricEnabled && savedSessions.isNotEmpty()
    var serverUrl by remember { mutableStateOf(settings.serverUrl ?: firstSaved?.serverUrl) }
    var tailnetKey by remember { mutableStateOf(settings.tailnetAuthKey) }
    var effectiveUrl by remember { mutableStateOf<String?>(null) }
    var joiningTailnet by remember { mutableStateOf(false) }
    var tailnetFailed by remember { mutableStateOf(false) }
    var editingServer by remember { mutableStateOf(false) }
    // Only set after a biometric unlock: normal launches use the WebView's
    // own session, which survives restarts.
    var injectToken by remember { mutableStateOf<String?>(null) }
    // A saved login filled into the sign-in form (after signing out, the
    // session token is revoked, so the login itself is what the fingerprint
    // unlocks).
    var injectLogin by remember { mutableStateOf<String?>(null) }
    val connector = remember(serverUrl, tailnetKey) {
        val target = serverUrl
        val key = tailnetKey
        // A saved node identity is enough after the first join.
        if (target != null && (!key.isNullOrBlank() || settings.tailnetEnabled)) {
            TsnetTailnetConnector(context, key.orEmpty(), target, settings.proxyPort)
        } else {
            null
        }
    }

    LaunchedEffect(serverUrl, tailnetKey, connector) {
        val target = serverUrl
        if (target == null) {
            effectiveUrl = null
            return@LaunchedEffect
        }
        val active = connector
        if (active == null) {
            effectiveUrl = target
            tailnetFailed = false
            return@LaunchedEffect
        }
        joiningTailnet = true
        val started = active.start()
        joiningTailnet = false
        tailnetFailed = !started
        val localUrl = active.localProxyBaseUrl()
        // Remember the port actually in use: it is the WebView origin, and the
        // session must be found there next launch even after a fallback.
        if (started && localUrl != null) {
            runCatching { java.net.URI(localUrl).port }
                .getOrNull()
                ?.takeIf { it > 0 }
                ?.let { settings.proxyPort = it }
        }
        effectiveUrl = localUrl ?: target
        if (started && !tailnetKey.isNullOrBlank()) {
            // The node identity is saved now: drop the key, it is not needed again.
            settings.tailnetAuthKey = null
            settings.tailnetEnabled = true
        }
    }
    DisposableEffect(connector) {
        onDispose { connector?.stop() }
    }

    // A Wi-Fi/cellular switch leaves the userspace netstack unable to carry
    // large streams until the tailnet is recreated. Restart it in place on the
    // same loopback port, after a short debounce, so the WebView origin and
    // session survive.
    val scope = rememberCoroutineScope()
    var tailnetRestart by remember { mutableStateOf<Job?>(null) }
    var lastTailnetRestart by remember { mutableStateOf(0L) }
    var webReloadSignal by remember { mutableStateOf(0) }
    val onNetworkChanged: () -> Unit = {
        // Never cancel a restart mid-flight: it may already have stopped the
        // proxy and be about to start it again. Ignore events while one runs.
        if (tailnetRestart?.isActive != true) {
            tailnetRestart = scope.launch {
                delay(5000)
                val now = System.currentTimeMillis()
                if (now - lastTailnetRestart < 120_000) return@launch
                lastTailnetRestart = now
                val active = connector ?: return@launch
                Log.i("AurralTailnet", "network changed; restarting embedded tailnet")
                active.stop()
                delay(1000)
                val started = active.start()
                Log.i(
                    "AurralTailnet",
                    "tailnet restart started=$started url=${active.localProxyBaseUrl()}",
                )
                // Reload only once the proxy is listening again.
                if (started) webReloadSignal += 1
            }
        }
    }

    /** Fingerprint check before a saved session is used. */
    fun promptUnlock() {
        val activity = context as? FragmentActivity ?: return
        if (!biometricsAvailable) return
        val prompt = BiometricPrompt(
            activity,
            ContextCompat.getMainExecutor(context),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(
                    result: BiometricPrompt.AuthenticationResult,
                ) {
                    // Prefer the session saved for the server currently shown.
                    val session =
                        savedSessions.firstOrNull { it.serverUrl == settings.serverUrl }
                            ?: savedSessions.firstOrNull() ?: return
                    val login = secureStore.readLogin()
                    Log.i("AurralUnlock", "biometric ok; saved login present: " + (login != null))
                    if (login != null) {
                        injectLogin = JSONObject()
                            .put("username", login.username)
                            .put("password", login.password)
                            .toString()
                    } else {
                        serverUrl = serverUrl ?: session.serverUrl
                        injectToken = session.token
                    }
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    // A cancel is not an error worth showing; the form stays.
                }
            },
        )
        prompt.authenticate(
            BiometricPrompt.PromptInfo.Builder()
                .setTitle("Unlock Aurral")
                .setSubtitle(savedSessions.firstOrNull()?.serverUrl.orEmpty())
                .setAllowedAuthenticators(
                    BiometricManager.Authenticators.BIOMETRIC_STRONG or
                        BiometricManager.Authenticators.BIOMETRIC_WEAK,
                )
                .setNegativeButtonText("Use password")
                .build(),
        )
    }

    val notificationPermission = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { }

    // While connected, a background check raises native notifications for
    // account requests; disconnecting stops it.
    LaunchedEffect(serverUrl) {
        if (serverUrl == null) {
            ApprovalNotifier.cancel(context)
            return@LaunchedEffect
        }
        ApprovalNotifier.ensureChannel(context)
        ApprovalNotifier.schedule(context)
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    AurralTheme {
        val current = effectiveUrl
        when {
            serverUrl == null || editingServer -> ConnectScreen(initial = serverUrl) { url, key ->
                settings.serverUrl = url
                settings.tailnetAuthKey = key
                serverUrl = url
                tailnetKey = key
                editingServer = false
            }
            current == null -> Column(
                modifier = Modifier.fillMaxSize().padding(24.dp),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                CircularProgressIndicator()
                Text(
                    if (joiningTailnet) "Joining the tailnet…" else "Connecting…",
                    color = MaterialTheme.colorScheme.onBackground,
                    modifier = Modifier.padding(top = 16.dp),
                )
            }
            else -> AurralWebScreen(
                serverUrl = current,
                onNetworkChanged = onNetworkChanged,
                reloadSignal = webReloadSignal,
                openPath = requestedPath,
                injectToken = injectToken,
                onInjected = { injectToken = null },
                // Save under the real server address, never the loopback proxy.
                onTokenSeen = { token ->
                    secureStore.remember(settings.serverUrl ?: current, token)
                    savedSessions = secureStore.list()
                },
                canUnlock = canUseBiometrics,
                onUnlockRequested = { promptUnlock() },
                biometricsAvailable = biometricsAvailable,
                biometricAllowed = biometricEnabled,
                onBiometricChanged = { allowed ->
                    biometricEnabled = allowed
                    settings.biometricEnabled = allowed
                    // Off means off: the saved login is dropped too.
                    if (!allowed) {
                        secureStore.forgetLogin()
                        Log.i("AurralUnlock", "fingerprint sign-in disabled; saved login dropped")
                    }
                },
                onLoginSeen = { user, pass ->
                    secureStore.rememberLogin(user, pass)
                    Log.i("AurralUnlock", "login saved for " + user)
                },
                onPasswordChanged = { newPassword ->
                    // The forced-change page replaced the temporary password:
                    // keep the same username, save the one they chose now.
                    val saved = secureStore.readLogin()
                    if (saved != null) {
                        secureStore.rememberLogin(saved.username, newPassword)
                        Log.i("AurralUnlock", "saved login updated after password change")
                    }
                },
                injectLogin = injectLogin,
                onLoginInjected = { injectLogin = null },
                onChangeServer = { editingServer = true },
                onDisconnect = {
                    connector?.stop()
                    settings.serverUrl = null
                    settings.tailnetAuthKey = null
                    serverUrl = null
                    tailnetKey = null
                    effectiveUrl = null
                    editingServer = false
                },
            )
        }
    }
}
