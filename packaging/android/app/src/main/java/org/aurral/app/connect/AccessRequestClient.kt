package org.aurral.app.connect

import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONObject

/**
 * Talks to the server's public access-request endpoints: ask once, then poll
 * with the one-time token until an admin approves. On approval the server
 * hands out a short-lived tailnet key exactly once.
 */
object AccessRequestClient {
    data class Created(val id: Int, val token: String)

    data class Poll(
        val status: String,
        val tailnetAddress: String? = null,
        val authKey: String? = null,
    )

    private fun call(method: String, url: String, body: String? = null): JSONObject {
        val connection = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 8000
            readTimeout = 15000
            requestMethod = method
            setRequestProperty("Accept", "application/json")
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
        }
        try {
            if (body != null) connection.outputStream.use { it.write(body.toByteArray()) }
            val stream = if (connection.responseCode in 200..299) connection.inputStream
            else connection.errorStream
            val text = stream?.bufferedReader()?.readText().orEmpty()
            val json = if (text.isBlank()) JSONObject() else JSONObject(text)
            if (connection.responseCode == 404) {
                // A stock server has no fork access-request endpoints.
                throw IllegalStateException(
                    "This server doesn't support access requests - ask the admin for a tailnet key, or use the Tailscale app",
                )
            }
            if (connection.responseCode !in 200..299) {
                throw IllegalStateException(
                    json.optString("error").ifBlank { "The server answered HTTP ${connection.responseCode}" },
                )
            }
            return json
        } finally {
            connection.disconnect()
        }
    }

    fun requestAccess(baseUrl: String, email: String, note: String, deviceName: String): Created {
        val payload = JSONObject()
            .put("email", email)
            .put("note", note)
            .put("deviceName", deviceName)
        val json = call("POST", "${baseUrl.trimEnd('/')}/api/fork/access-requests", payload.toString())
        return Created(id = json.optInt("id"), token = json.optString("token"))
    }

    fun poll(baseUrl: String, token: String): Poll {
        val json = call(
            "GET",
            "${baseUrl.trimEnd('/')}/api/fork/access-requests/$token",
        )
        return Poll(
            status = json.optString("status", "unknown"),
            tailnetAddress = json.optString("tailnetAddress").takeIf { it.isNotBlank() },
            authKey = json.optString("authKey").takeIf { it.isNotBlank() },
        )
    }
}
