package org.aurral.app.tailnet

/**
 * "Baked-in" tailnet access, with no second app required.
 *
 * Default: the device's normal network. That already reaches the server on
 * the LAN, through a domain, or when Tailscale is installed system-wide.
 *
 * Embedded tsnet: Tailscale's userspace library (tsnet) can be built as an
 * AAR with gomobile and dropped into app/libs. Only this app's traffic goes
 * over the tailnet - no system VPN, no Tailscale app. Provide a
 * TsnetConnector implementation in AurralApplication once the AAR exists;
 * joining the tailnet needs an auth key or a login once, which the connect
 * screen can collect.
 */
interface TailnetConnector {
    suspend fun start(): Boolean
    fun stop()
    fun localProxyBaseUrl(): String?
}

class SystemTailnetConnector : TailnetConnector {
    override suspend fun start(): Boolean = true
    override fun stop() = Unit
    override fun localProxyBaseUrl(): String? = null
}
