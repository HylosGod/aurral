package org.aurral.app.connect

import android.net.Uri
import java.net.HttpURLConnection
import java.net.URL

/**
 * One address field accepts everything: a tailnet address (100.x.y.z), a
 * MagicDNS name, a LAN IP, a subdomain or a personal domain. The scheme and
 * port are inferred, then the address is verified against the server.
 */
object ServerAddress {
    private val tailnet = Regex("^100\\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\\.")
    private val privateHost = Regex("^(10\\.|127\\.|172\\.(1[6-9]|2[0-9]|3[01])\\.|192\\.168\\.)")
    val DEFAULT_HTTP_PORT = 3001

    fun normalize(raw: String): String? {
        val text = raw.trim().removeSuffix("/")
        if (text.isEmpty()) return null
        val hasScheme = text.startsWith("http://") || text.startsWith("https://")
        val localLike =
            tailnet.containsMatchIn(text) || privateHost.containsMatchIn(text) || text.startsWith("localhost")
        val withScheme = when {
            hasScheme -> text
            localLike -> "http://$text"
            else -> "https://$text"
        }
        val uri = Uri.parse(withScheme)
        val host = uri.host ?: return null
        val port = when {
            uri.port > 0 -> uri.port
            uri.scheme == "http" -> DEFAULT_HTTP_PORT
            else -> -1
        }
        return buildString {
            append(uri.scheme)
            append("://")
            append(host)
            if (port > 0) {
                append(':')
                append(port)
            }
            val path = uri.path?.trimEnd('/')
            if (!path.isNullOrBlank()) append(path)
        }
    }

    /**
     * True when the address is reachable from the open internet (a domain or
     * public IP) rather than the LAN or the tailnet.
     */
    fun isPublicAddress(baseUrl: String): Boolean {
        val uri = Uri.parse(baseUrl)
        val host = uri.host ?: return false
        if (host == "localhost" || host.endsWith(".local")) return false
        val ipv4 = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$").find(host) ?: return true
        val (a, b) = ipv4.destructured.component1().toInt() to
            ipv4.destructured.component2().toInt()
        // Private ranges plus 100.64/10 (tailnet / CGNAT).
        return !(a == 10 || a == 127 || (a == 192 && b == 168) || (a == 172 && b in 16..31) || (a == 100 && b in 64..127))
    }

    /** Reachability check against the server's public health endpoint. */
    fun probe(baseUrl: String): Result<String> = runCatching {
        val connection = (URL("$baseUrl/api/health/bootstrap").openConnection() as HttpURLConnection).apply {
            connectTimeout = 6000
            readTimeout = 6000
            requestMethod = "GET"
            instanceFollowRedirects = true
        }
        try {
            val status = connection.responseCode
            if (status !in 200..399) error("The server answered HTTP $status")
            baseUrl
        } finally {
            connection.disconnect()
        }
    }
}
