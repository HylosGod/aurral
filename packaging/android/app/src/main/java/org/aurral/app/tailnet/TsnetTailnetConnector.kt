package org.aurral.app.tailnet

import android.content.Context
import android.net.ConnectivityManager
import android.util.Log
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import tailnet.Proxy
import tailnet.Tailnet

/**
 * Embedded tailnet: Tailscale's tsnet (Go) runs inside the app and serves a
 * loopback proxy to the server, so the WebView reaches the tailnet without the
 * Tailscale app and without a system VPN.
 */
class TsnetTailnetConnector(
    private val context: Context,
    private val authKey: String,
    private val target: String,
) : TailnetConnector {
    @Volatile
    private var proxy: Proxy? = null

    override suspend fun start(): Boolean = withContext(Dispatchers.IO) {
        if (proxy != null) return@withContext true
        proxy = try {
            val stateDir = File(context.filesDir, "tsnet").apply { mkdirs() }.absolutePath
            // Android denies netlink; hand tsnet the real local addresses.
            Tailnet.setLocalAddresses(localAddresses())
            // An empty key reuses the identity saved by the first join.
            // A stable proxy port keeps the WebView origin (and with it the
            // signed-in session and the offline mirror) across restarts.
            Tailnet.start("aurral-android", authKey, target, stateDir, PREFERRED_PORT)
        } catch (error: Exception) {
            Log.w("AurralTailnet", "join failed: ${error.message}\n${Tailnet.logs()}")
            null
        }
        proxy != null
    }

    /** "ip/prefix,..." for the active network, from ConnectivityManager. */
    private fun localAddresses(): String {
        val manager =
            context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return ""
        val active = manager.activeNetwork ?: return ""
        val properties = manager.getLinkProperties(active) ?: return ""
        return properties.linkAddresses.joinToString(",") { link ->
            "${link.address.hostAddress?.substringBefore('%')}/${link.prefixLength}"
        }
    }

    override fun stop() {
        proxy?.close()
        proxy = null
    }

    override fun localProxyBaseUrl(): String? = proxy?.localURL()

    private companion object {
        // gomobile maps the Go int parameter to a Java long.
        const val PREFERRED_PORT = 47823L
    }
}
