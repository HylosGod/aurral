package org.aurral.app.settings

import android.content.Context

/** Where the app points: one server address, remembered between launches. */
class ServerSettings(context: Context) {
    private val prefs = context.getSharedPreferences("aurral", Context.MODE_PRIVATE)

    var serverUrl: String?
        get() = prefs.getString(KEY_SERVER_URL, null)
        set(value) {
            prefs.edit().apply {
                if (value.isNullOrBlank()) remove(KEY_SERVER_URL) else putString(KEY_SERVER_URL, value)
            }.apply()
        }

    /** One-time Tailscale auth key for the embedded tailnet (never shown again). */
    var tailnetAuthKey: String?
        get() = prefs.getString(KEY_TAILNET_AUTH_KEY, null)
        set(value) {
            prefs.edit().apply {
                if (value.isNullOrBlank()) remove(KEY_TAILNET_AUTH_KEY)
                else putString(KEY_TAILNET_AUTH_KEY, value)
            }.apply()
        }

    /**
     * True once the embedded tailnet has joined at least once. The node
     * identity lives in the app's files, so no auth key is needed afterwards.
     */
    var tailnetEnabled: Boolean
        get() = prefs.getBoolean(KEY_TAILNET_ENABLED, false)
        set(value) {
            prefs.edit().putBoolean(KEY_TAILNET_ENABLED, value).apply()
        }

    /** Fingerprint sign-in on the sign-in page (off keeps no login at all). */
    var biometricEnabled: Boolean
        get() = prefs.getBoolean(KEY_BIOMETRIC, true)
        set(value) = prefs.edit().putBoolean(KEY_BIOMETRIC, value).apply()

    /**
     * Loopback proxy port. It is the WebView origin, so it must stay the same
     * between launches - stored after the first successful start.
     */
    var proxyPort: Int
        get() = prefs.getInt(KEY_PROXY_PORT, 47823)
        set(value) = prefs.edit().putInt(KEY_PROXY_PORT, value).apply()

    private companion object {
        const val KEY_SERVER_URL = "server_url"
        const val KEY_TAILNET_AUTH_KEY = "tailnet_auth_key"
        const val KEY_TAILNET_ENABLED = "tailnet_enabled"
        const val KEY_PROXY_PORT = "proxy_port"
        const val KEY_BIOMETRIC = "biometric_enabled"
    }
}
