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

    private companion object {
        const val KEY_SERVER_URL = "server_url"
        const val KEY_TAILNET_AUTH_KEY = "tailnet_auth_key"
    }
}
