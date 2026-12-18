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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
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
private fun UnlockScreen(
    serverUrl: String,
    error: String?,
    biometricsAvailable: Boolean,
    onUnlock: () -> Unit,
    onUsePassword: () -> Unit,
) {
    Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
    Column(
        modifier = Modifier.fillMaxSize().padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("Aurral", style = MaterialTheme.typography.displaySmall)
        Text(
            "Unlock ${serverUrl.removePrefix("http://").removePrefix("https://")}",
            style = MaterialTheme.typography.bodyLarge,
            modifier = Modifier.padding(top = 8.dp),
        )
        if (error != null) {
            Text(
                error,
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodyMedium,
                textAlign = TextAlign.Center,
                modifier = Modifier.padding(top = 12.dp),
            )
        }
        Button(
            onClick = onUnlock,
            enabled = biometricsAvailable,
            modifier = Modifier.fillMaxWidth().padding(top = 24.dp),
        ) { Text(if (biometricsAvailable) "Unlock with fingerprint" else "No fingerprint set up") }
        TextButton(onClick = onUsePassword) { Text("Use a password instead") }
    }
    }
}

@Composable
fun AurralApp(requestedPath: String? = null) {
    val context = LocalContext.current
    val settings = remember { ServerSettings(context) }
    val secureStore = remember { SecureStore(context) }
    val savedSessions = remember { secureStore.list() }
    val biometricsAvailable = remember {
        BiometricManager.from(context)
            .canAuthenticate(
                BiometricManager.Authenticators.BIOMETRIC_STRONG or
                    BiometricManager.Authenticators.BIOMETRIC_WEAK,
            ) == BiometricManager.BIOMETRIC_SUCCESS
    }
    val firstSaved = savedSessions.firstOrNull()
    // The fingerprint can only stand in when a session was saved before.
    val canUseBiometrics = biometricsAvailable && savedSessions.isNotEmpty()
    var serverUrl by remember { mutableStateOf(settings.serverUrl ?: firstSaved?.serverUrl) }
    var tailnetKey by remember { mutableStateOf(settings.tailnetAuthKey) }
    var effectiveUrl by remember { mutableStateOf<String?>(null) }
    var joiningTailnet by remember { mutableStateOf(false) }
    var tailnetFailed by remember { mutableStateOf(false) }
    var editingServer by remember { mutableStateOf(false) }
    // Normal use just goes in with the saved session. The fingerprint screen
    // only appears when that session has to be re-established.
    var locked by remember { mutableStateOf(false) }
    var unlockError by remember { mutableStateOf<String?>(null) }
    // Only set after a biometric unlock: normal launches use the WebView's
    // own session, which survives restarts.
    var injectToken by remember { mutableStateOf<String?>(null) }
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
                    settings.serverUrl = session.serverUrl
                    serverUrl = session.serverUrl
                    injectToken = session.token
                    unlockError = null
                    locked = false
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    unlockError = errString.toString()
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

    LaunchedEffect(locked) {
        if (locked) promptUnlock()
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
            locked -> UnlockScreen(
                serverUrl = savedSessions.firstOrNull()?.serverUrl.orEmpty(),
                error = unlockError,
                biometricsAvailable = biometricsAvailable,
                onUnlock = { promptUnlock() },
                onUsePassword = {
                    locked = false
                    editingServer = true
                },
            )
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
                    modifier = Modifier.padding(top = 16.dp),
                )
            }
            else -> AurralWebScreen(
                serverUrl = current,
                openPath = requestedPath,
                injectToken = injectToken,
                onInjected = { injectToken = null },
                // Save under the real server address, never the loopback proxy.
                onTokenSeen = { token ->
                    secureStore.remember(settings.serverUrl ?: current, token)
                },
                onTokenLost = {
                    // A hard re-login is needed: the fingerprint can stand in
                    // for the password, with the saved session.
                    if (savedSessions.isNotEmpty()) locked = true
                },
                canUnlock = canUseBiometrics,
                onUnlockRequested = { promptUnlock() },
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
