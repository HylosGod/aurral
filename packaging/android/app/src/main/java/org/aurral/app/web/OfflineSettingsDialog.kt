package org.aurral.app.web

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.aurral.app.cache.OfflineMode
import org.aurral.app.cache.OfflineSettings

private fun megabytes(bytes: Long): String = "%.1f MB".format(bytes / (1024.0 * 1024.0))

/**
 * The person's choice of what stays on the phone, in plain words, with the
 * space it uses and the limits.
 */
@Composable
fun OfflineSettingsDialog(
    settings: OfflineSettings,
    savedMusicBytes: Long,
    onDismiss: () -> Unit,
    onModeChanged: (OfflineMode) -> Unit,
    onClearUiCache: () -> Unit,
    onClearMediaCache: () -> Unit,
) {
    var mode by remember { mutableStateOf(settings.mode) }
    var musicLimit by remember { mutableStateOf(settings.musicCacheLimitMb.toString()) }

    val options = listOf(
        Triple(
            OfflineMode.SERVER_ONLY,
            "Server only",
            "Nothing is kept on this phone. If the server goes down, the app waits for it to come back.",
        ),
        Triple(
            OfflineMode.UI_ONLINE,
            "Keep the app",
            "The screens keep working without the server. Music plays only if it was already played or saved.",
        ),
        Triple(
            OfflineMode.FULL,
            "Full offline",
            "Screens, music saved from the server, and your own music files.",
        ),
    )

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Offline use") },
        text = {
            Column {
                for ((value, label, detail) in options) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .selectable(selected = mode == value, onClick = {
                                mode = value
                                settings.mode = value
                                onModeChanged(value)
                            })
                            .padding(vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(selected = mode == value, onClick = null)
                        Column(modifier = Modifier.padding(start = 8.dp)) {
                            Text(label)
                            Text(detail, style = androidx.compose.material3.MaterialTheme.typography.bodySmall)
                        }
                    }
                }
                Text(
                    "Saved music on this phone: ${megabytes(savedMusicBytes)}",
                    modifier = Modifier.padding(top = 8.dp),
                )
                Row {
                    TextButton(onClick = onClearMediaCache) { Text("Clear saved music") }
                    TextButton(onClick = onClearUiCache) { Text("Clear app screens") }
                }
                OutlinedTextField(
                    value = musicLimit,
                    onValueChange = {
                        musicLimit = it.filter(Char::isDigit)
                        musicLimit.toIntOrNull()?.let { mb -> settings.musicCacheLimitMb = mb }
                    },
                    label = { Text("Saved music limit (MB)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                )
                Text(
                    "The app screens are a few MB; their mirror is capped at 60 pages automatically.",
                    style = androidx.compose.material3.MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(top = 8.dp),
                )
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Done") } },
    )
}
