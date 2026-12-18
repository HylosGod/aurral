package org.aurral.app.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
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
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import org.aurral.app.connect.ConnectScreen
import org.aurral.app.notify.ApprovalNotifier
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
    var serverUrl by remember { mutableStateOf(settings.serverUrl) }
    var tailnetKey by remember { mutableStateOf(settings.tailnetAuthKey) }
    // What the WebView loads: the loopback proxy when the tailnet is embedded,
    // otherwise the server address itself.
    var effectiveUrl by remember { mutableStateOf<String?>(null) }
    var joiningTailnet by remember { mutableStateOf(false) }
    var tailnetFailed by remember { mutableStateOf(false) }
    // From the native error screen: go back to the address form without
    // forgetting what was saved.
    var editingServer by remember { mutableStateOf(false) }
    val connector = remember(serverUrl, tailnetKey) {
        val target = serverUrl
        val key = tailnetKey
        // A saved node identity is enough after the first join.
        if (target != null && (!key.isNullOrBlank() || settings.tailnetEnabled)) {
            TsnetTailnetConnector(context, key.orEmpty(), target)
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
        effectiveUrl = active.localProxyBaseUrl() ?: target
        if (started && !tailnetKey.isNullOrBlank()) {
            // The node identity is saved now: drop the key, it is not needed again.
            settings.tailnetAuthKey = null
            settings.tailnetEnabled = true
        }
    }
    DisposableEffect(connector) {
        onDispose { connector?.stop() }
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
            serverUrl == null || editingServer -> ConnectScreen(
                initial = serverUrl,
            ) { url, key ->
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
                onChangeServer = { editingServer = true },
                onDisconnect = {
                    connector?.stop()
                    settings.serverUrl = null
                    settings.tailnetAuthKey = null
                    serverUrl = null
                    tailnetKey = null
                    effectiveUrl = null
                },
            )
        }
    }
}
