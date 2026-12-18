package org.aurral.app.cache

import android.content.Context

/**
 * What this phone keeps for offline use, chosen by the person:
 *
 *  - SERVER_ONLY: nothing is kept. If the server is down, the app waits.
 *  - UI_ONLINE:   the app's screens (UI + data) stay available; music only if
 *                 it was already played or saved during a session.
 *  - FULL:        screens plus saved music from the server plus your own files.
 */
enum class OfflineMode(val id: String) {
    SERVER_ONLY("server"),
    UI_ONLINE("ui"),
    FULL("full");

    companion object {
        fun from(value: String?): OfflineMode =
            entries.firstOrNull { it.id == value } ?: UI_ONLINE
    }
}

class OfflineSettings(context: Context) {
    private val prefs = context.getSharedPreferences("aurral-offline", Context.MODE_PRIVATE)

    var mode: OfflineMode
        get() = OfflineMode.from(prefs.getString(KEY_MODE, null))
        set(value) = prefs.edit().putString(KEY_MODE, value.id).apply()

    /** Screen mirror limit in MB (the whole UI is a few MB; the data is larger). */
    var uiCacheLimitMb: Int
        get() = prefs.getInt(KEY_UI_LIMIT, 500)
        set(value) = prefs.edit().putInt(KEY_UI_LIMIT, value.coerceIn(32, 8192)).apply()

    /** Saved-audio limit in MB. */
    var musicCacheLimitMb: Int
        get() = prefs.getInt(KEY_MUSIC_LIMIT, 2048)
        set(value) = prefs.edit().putInt(KEY_MUSIC_LIMIT, value.coerceIn(128, 65536)).apply()

    fun uiCacheLimitBytes(): Long = uiCacheLimitMb.toLong() * 1024 * 1024

    fun musicCacheLimitBytes(): Long = musicCacheLimitMb.toLong() * 1024 * 1024

    private companion object {
        const val KEY_MODE = "mode"
        const val KEY_UI_LIMIT = "ui_limit_mb"
        const val KEY_MUSIC_LIMIT = "music_limit_mb"
    }
}
