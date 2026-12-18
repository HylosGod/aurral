package org.aurral.app.cache

import android.content.Context
import android.util.Log
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Keeps played audio on disk and serves it locally afterwards: instant
 * replays, no re-download, and tracks stay available while the server is
 * unreachable. Least-recently-used files are evicted past the size cap.
 *
 * Requests are intercepted in the WebView; a first play streams normally and
 * is copied in the background, later plays come from the file (with HTTP
 * range support so seeking still works).
 */
class MediaCache(context: Context) {
    private val dir = File(context.filesDir, "media-cache").apply { mkdirs() }
    private val indexFile = File(context.filesDir, "media-cache-index.json")
    private val entries = ConcurrentHashMap<String, Entry>()
    private val inFlight = ConcurrentHashMap.newKeySet<String>()
    private val workers = Executors.newFixedThreadPool(2)
    private val maxBytes = 2L * 1024 * 1024 * 1024

    data class Entry(
        val key: String,
        val file: String,
        val size: Long,
        var lastUsed: Long,
        val contentType: String,
    )

    init {
        load()
    }

    @Synchronized
    private fun load() {
        runCatching {
            val json = JSONObject(indexFile.readText())
            for (key in json.keys()) {
                val stored = json.getJSONObject(key)
                val file = File(dir, stored.getString("file"))
                if (!file.exists()) continue
                entries[key] = Entry(
                    key,
                    file.name,
                    file.length(),
                    stored.optLong("lastUsed"),
                    stored.optString("contentType", "audio/mpeg"),
                )
            }
        }
    }

    @Synchronized
    private fun save() {
        val json = JSONObject()
        for ((key, entry) in entries) {
            json.put(
                key,
                JSONObject()
                    .put("file", entry.file)
                    .put("lastUsed", entry.lastUsed)
                    .put("contentType", entry.contentType),
            )
        }
        runCatching { indexFile.writeText(json.toString()) }
    }

    private fun keyOf(url: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(url.toByteArray())
            .joinToString("") { "%02x".format(it) }
            .take(24)

    private fun isAudioRequest(url: String): Boolean =
        url.contains("/api/library/stream/") ||
            url.contains("/api/library/file-stream/") ||
            url.contains("/api/playlists/stream/") ||
            url.contains("/api/playlists/staging-stream/")

    /** Serve a cached audio file (ranges included), or null to load normally. */
    fun intercept(request: WebResourceRequest): WebResourceResponse? {
        if (request.method != "GET") return null
        val url = request.url.toString()
        if (!isAudioRequest(url)) return null
        val key = keyOf(url)
        val entry = entries[key] ?: return null
        val file = File(dir, entry.file)
        if (!file.exists()) {
            entries.remove(key)
            return null
        }
        entry.lastUsed = System.currentTimeMillis()
        val range = request.requestHeaders["Range"]
        val total = file.length()
        var start = range?.let { header ->
            Regex("bytes=(\\d+)-").find(header)?.groupValues?.get(1)?.toLongOrNull()
        } ?: 0L
        if (start >= total) start = 0L
        val remaining = total - start
        val headers = mutableMapOf(
            "Accept-Ranges" to "bytes",
            "Content-Length" to remaining.toString(),
            "Cache-Control" to "no-store",
        )
        val data: InputStream = FileRangeInputStream(file, start, remaining)
        if (range == null) {
            return WebResourceResponse(entry.contentType, null, 200, "OK", headers, data)
        }
        headers["Content-Range"] = "bytes $start-${total - 1}/$total"
        return WebResourceResponse(entry.contentType, null, 206, "Partial Content", headers, data)
    }

    /** Copy a streamed track into the cache in the background (once per URL). */
    fun prefetch(url: String, cookie: String?) {
        if (!isAudioRequest(url)) return
        val key = keyOf(url)
        if (entries.containsKey(key) || !inFlight.add(key)) return
        workers.execute {
            try {
                val connection = (URL(url).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 8000
                    readTimeout = 20000
                    if (!cookie.isNullOrBlank()) setRequestProperty("Cookie", cookie)
                }
                try {
                    if (connection.responseCode != 200) return@execute
                    val contentType = connection.contentType ?: "audio/mpeg"
                    val extension = when {
                        contentType.contains("flac") -> "flac"
                        contentType.contains("mp3") || contentType.contains("mpeg") -> "mp3"
                        contentType.contains("mp4") || contentType.contains("m4a") -> "m4a"
                        contentType.contains("ogg") || contentType.contains("opus") -> "ogg"
                        else -> "bin"
                    }
                    val target = File(dir, "$key.$extension")
                    val partial = File(dir, "$key.part")
                    connection.inputStream.use { input ->
                        partial.outputStream().use { output -> input.copyTo(output) }
                    }
                    partial.renameTo(target)
                    entries[key] = Entry(
                        key,
                        target.name,
                        target.length(),
                        System.currentTimeMillis(),
                        contentType,
                    )
                    save()
                    enforceCap()
                } finally {
                    connection.disconnect()
                }
            } catch (error: Exception) {
                Log.d("AurralCache", "prefetch failed: ${error.message}")
                File(dir, "$key.part").delete()
            } finally {
                inFlight.remove(key)
            }
        }
    }

    @Synchronized
    private fun enforceCap() {
        var total = entries.values.sumOf { it.size }
        if (total <= maxBytes) return
        for (entry in entries.values.sortedBy { it.lastUsed }) {
            if (total <= maxBytes) break
            File(dir, entry.file).delete()
            entries.remove(entry.key)
            total -= entry.size
        }
        save()
    }

    fun cachedBytes(): Long = entries.values.sumOf { it.size }
}

/** Reads [length] bytes from [start] of a file, for partial-content responses. */
private class FileRangeInputStream(
    file: File,
    start: Long,
    private var remaining: Long,
) : InputStream() {
    private val source = FileInputStream(file).apply { channel.position(start) }

    override fun read(): Int {
        if (remaining <= 0) return -1
        val value = source.read()
        if (value >= 0) remaining -= 1
        return value
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (remaining <= 0) return -1
        val read = source.read(buffer, offset, minOf(length.toLong(), remaining).toInt())
        if (read > 0) remaining -= read
        return read
    }

    override fun close() = source.close()
}
