package org.aurral.app.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import org.aurral.app.connect.ConnectScreen
import org.aurral.app.notify.ApprovalNotifier
import org.aurral.app.settings.ServerSettings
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
        val current = serverUrl
        if (current == null) {
            ConnectScreen(initial = null) { url ->
                settings.serverUrl = url
                serverUrl = url
            }
        } else {
            AurralWebScreen(
                serverUrl = current,
                openPath = requestedPath,
                onDisconnect = {
                    settings.serverUrl = null
                    serverUrl = null
                },
            )
        }
    }
}
