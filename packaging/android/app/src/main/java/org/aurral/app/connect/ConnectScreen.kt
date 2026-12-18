package org.aurral.app.connect

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * First screen: one address field. Accepts a tailnet address, MagicDNS name,
 * LAN IP, subdomain or personal domain, then confirms the server answers.
 */
@Composable
fun ConnectScreen(initial: String?, onConnected: (String, String?) -> Unit) {
    var address by remember { mutableStateOf(initial.orEmpty()) }
    var tailnetKey by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    // A public address needs an explicit "I understand" before connecting.
    var pendingPublic by remember { mutableStateOf<Pair<String, String?>?>(null) }
    val scope = rememberCoroutineScope()

    fun proceed(normalized: String, key: String?) {
        // With an auth key the app joins the tailnet itself, so a tailnet
        // address is not reachable from here yet - the WebView proves it.
        if (key != null) {
            onConnected(normalized, key)
            return
        }
        busy = true
        error = null
        scope.launch {
            val result = withContext(Dispatchers.IO) { ServerAddress.probe(normalized) }
            busy = false
            result
                .onSuccess { url -> onConnected(url, null) }
                .onFailure { failure -> error = failure.message ?: "Could not reach the server" }
        }
    }

    fun connect() {
        val normalized = ServerAddress.normalize(address) ?: run {
            error = "Enter the server address"
            return
        }
        val key = tailnetKey.trim().ifBlank { null }
        if (ServerAddress.isPublicAddress(normalized)) {
            pendingPublic = normalized to key
            return
        }
        proceed(normalized, key)
    }

    Column(
        modifier = Modifier.fillMaxSize().padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("Aurral", style = MaterialTheme.typography.displaySmall)
        Text(
            "Connect to your server",
            style = MaterialTheme.typography.bodyLarge,
            modifier = Modifier.padding(top = 8.dp, bottom = 24.dp),
        )
        OutlinedTextField(
            value = address,
            onValueChange = { address = it },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            label = { Text("Server address") },
            placeholder = { Text("100.x.y.z:3001, host.tailnet.ts.net or music.example.com") },
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Uri,
                imeAction = ImeAction.Go,
            ),
            enabled = !busy,
        )
        OutlinedTextField(
            value = tailnetKey,
            onValueChange = { tailnetKey = it },
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
            singleLine = true,
            label = { Text("Tailnet auth key (optional)") },
            placeholder = { Text("tskey-auth-…") },
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Password,
                imeAction = ImeAction.Go,
            ),
            enabled = !busy,
        )
        Text(
            "Only needed to reach a tailnet address without the Tailscale app.",
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
        )
        if (error != null) {
            Text(
                error!!,
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.padding(top = 12.dp),
            )
        }
        pendingPublic?.let { (url, key) ->
            Column(modifier = Modifier.fillMaxWidth().padding(top = 16.dp)) {
                Text(
                    "This server is on the public internet",
                    style = MaterialTheme.typography.titleSmall,
                    color = MaterialTheme.colorScheme.error,
                )
                Text(
                    "Anyone who finds this address can reach its sign-in page, try passwords or ask for an account. Use a strong unique password, keep account approval on, and share the address only with people you trust.",
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(top = 4.dp),
                )
                Row(modifier = Modifier.padding(top = 8.dp)) {
                    Button(onClick = { pendingPublic = null }) { Text("Cancel") }
                    Button(
                        onClick = {
                            pendingPublic = null
                            proceed(url, key)
                        },
                        modifier = Modifier.padding(start = 8.dp),
                    ) { Text("I understand, continue") }
                }
            }
        }
        Button(
            onClick = { connect() },
            enabled = !busy && address.isNotBlank() && pendingPublic == null,
            modifier = Modifier.fillMaxWidth().padding(top = 16.dp),
        ) {
            if (busy) CircularProgressIndicator(modifier = Modifier.padding(end = 12.dp)) else Text("Connect")
        }
        Text(
            "Your credentials are entered on the server's own sign-in page.",
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.padding(top = 24.dp),
        )
        Text(
            "Unofficial Aurral client · github.com/HylosGod/aurral",
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.padding(top = 8.dp),
        )
    }
}
