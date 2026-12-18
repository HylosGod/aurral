package org.aurral.app.security

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKeys
import org.json.JSONArray
import org.json.JSONObject

/**
 * Saved sign-ins, encrypted at rest with a key held by the Android Keystore.
 * They are only handed back after a fingerprint/face check (see AurralApp).
 * Several servers/accounts can be kept; the most recent five.
 */
class SecureStore(context: Context) {
    private val prefs = EncryptedSharedPreferences.create(
        "aurral-secure",
        MasterKeys.getOrCreate(MasterKeys.AES256_GCM_SPEC),
        context,
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

    data class SavedSession(val serverUrl: String, val token: String, val savedAt: Long)

    private val storageKey = "sessions"

    fun list(): List<SavedSession> {
        val raw = prefs.getString(storageKey, null) ?: return emptyList()
        return runCatching {
            val items = JSONObject(raw).optJSONArray("items") ?: JSONArray()
            (0 until items.length()).mapNotNull { index ->
                val item = items.optJSONObject(index) ?: return@mapNotNull null
                val serverUrl = item.optString("serverUrl")
                val token = item.optString("token")
                if (serverUrl.isBlank() || token.isBlank()) null
                else SavedSession(serverUrl, token, item.optLong("savedAt"))
            }
        }.getOrElse { emptyList() }
    }

    /** Keep one entry per server; signing in again replaces the old token. */
    fun remember(serverUrl: String, token: String) {
        if (serverUrl.isBlank() || token.isBlank()) return
        val now = System.currentTimeMillis()
        val items = (list().filterNot { it.serverUrl == serverUrl } +
            SavedSession(serverUrl, token, now))
            .sortedByDescending { it.savedAt }
            .take(5)
        save(items)
    }

    fun forget(serverUrl: String) {
        save(list().filterNot { it.serverUrl == serverUrl })
    }

    fun forgetAll() {
        prefs.edit().remove(storageKey).apply()
    }

    /**
     * The login itself (username + password), encrypted like the sessions and
     * only used after a fingerprint check. Saved after a successful sign-in so
     * the fingerprint can fill the form again - a session token would be dead
     * by then, because signing out revokes it.
     */
    data class SavedLogin(val username: String, val password: String)

    private val loginKey = "login"

    fun readLogin(): SavedLogin? {
        val raw = prefs.getString(loginKey, null) ?: return null
        return runCatching {
            val json = JSONObject(raw)
            val username = json.optString("username")
            val password = json.optString("password")
            if (username.isBlank() || password.isBlank()) null else SavedLogin(username, password)
        }.getOrNull()
    }

    /**
     * Replaces the saved login completely: there is exactly one slot, and it
     * is cleared before the new value is written - an old login can never
     * survive a new one.
     */
    fun rememberLogin(username: String, password: String) {
        if (username.isBlank() || password.isBlank()) return
        val value = JSONObject().put("username", username).put("password", password).toString()
        prefs.edit().remove(loginKey).putString(loginKey, value).commit()
    }

    fun forgetLogin() {
        prefs.edit().remove(loginKey).apply()
    }

    private fun save(items: List<SavedSession>) {
        val array = JSONArray()
        for (item in items) {
            array.put(
                JSONObject()
                    .put("serverUrl", item.serverUrl)
                    .put("token", item.token)
                    .put("savedAt", item.savedAt),
            )
        }
        prefs.edit().putString(storageKey, JSONObject().put("items", array).toString()).apply()
    }
}
