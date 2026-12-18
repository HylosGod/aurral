package org.aurral.app.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import org.aurral.app.connect.ConnectScreen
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
fun AurralApp() {
    val context = LocalContext.current
    val settings = remember { ServerSettings(context) }
    var serverUrl by remember { mutableStateOf(settings.serverUrl) }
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
                onDisconnect = {
                    settings.serverUrl = null
                    serverUrl = null
                },
            )
        }
    }
}
