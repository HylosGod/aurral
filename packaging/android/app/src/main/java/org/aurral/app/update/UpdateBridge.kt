package org.aurral.app.update

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.util.Log
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.aurral.app.BuildConfig

/**
 * Over-the-air update bridge for the native shell. The web UI decides an
 * update exists, then hands us the authenticated APK URL; we download it and
 * open Android's package installer. Android always asks before installing.
 */
class UpdateBridge(
    private val context: Context,
    private val serverUrl: String,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @JavascriptInterface
    fun versionCode(): Int = BuildConfig.VERSION_CODE

    @JavascriptInterface
    fun versionName(): String = BuildConfig.VERSION_NAME

    @JavascriptInterface
    fun install(url: String, versionName: String) {
        if (!url.startsWith(serverUrl.trimEnd('/'))) {
            toast("Update URL is not this server")
            return
        }
        scope.launch {
            try {
                val directory = File(context.getExternalFilesDir(null), "updates").apply { mkdirs() }
                val safeName = versionName.replace(Regex("[^A-Za-z0-9._-]"), "_")
                val apk = File(directory, "aurral-$safeName.apk")
                val connection = (URL(url).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 15_000
                    readTimeout = 120_000
                    instanceFollowRedirects = true
                    CookieManager.getInstance().getCookie(serverUrl)?.let {
                        setRequestProperty("Cookie", it)
                    }
                }
                try {
                    val status = connection.responseCode
                    if (status != HttpURLConnection.HTTP_OK) throw IOException("HTTP $status")
                    connection.inputStream.use { input ->
                        apk.outputStream().use { output -> input.copyTo(output) }
                    }
                } finally {
                    connection.disconnect()
                }
                withContext(Dispatchers.Main) { openInstaller(apk) }
            } catch (error: Exception) {
                Log.w("AurralUpdate", "download failed", error)
                withContext(Dispatchers.Main) {
                    toast("Update download failed: ${error.message ?: "unknown error"}")
                }
            }
        }
    }

    private fun openInstaller(apk: File) {
        if (!context.packageManager.canRequestPackageInstalls()) {
            toast("Allow Aurral to install unknown apps, then try again")
            context.startActivity(
                Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${context.packageName}"),
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
            return
        }
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", apk)
        context.startActivity(
            Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            },
        )
    }

    private fun toast(message: String) {
        Toast.makeText(context, message, Toast.LENGTH_LONG).show()
    }
}
