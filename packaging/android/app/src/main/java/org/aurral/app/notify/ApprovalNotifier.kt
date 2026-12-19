package org.aurral.app.notify

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.webkit.CookieManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.aurral.app.MainActivity
import org.aurral.app.R
import org.aurral.app.settings.ServerSettings

/**
 * Native "account request" notification without any push service: a periodic
 * background check against the user's own server (authenticated with the
 * WebView session cookie). Tapping it opens the app on the approval page.
 *
 * The minimum periodic interval Android allows is 15 minutes; for instant
 * pushes an FCM sender in the server would be the next step.
 */
object ApprovalNotifier {
    const val CHANNEL_ID = "account-approvals"
    const val WORK_NAME = "account-approval-check"
    const val EXTRA_PATH = "org.aurral.app.PATH"
    const val APPROVAL_PATH = "/settings/users"
    private const val PREFS = "aurral-notify"
    private const val KEY_LAST_SEEN = "lastSeenRequestId"

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Account approvals",
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply { description = "Someone asked for an account on your server" }
        manager.createNotificationChannel(channel)
    }

    fun schedule(context: Context) {
        val request = PeriodicWorkRequestBuilder<ApprovalCheckWorker>(15, TimeUnit.MINUTES)
            .setConstraints(
                Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
            )
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            WORK_NAME,
            ExistingPeriodicWorkPolicy.KEEP,
            request,
        )
    }

    fun cancel(context: Context) {
        WorkManager.getInstance(context).cancelUniqueWork(WORK_NAME)
    }

    private fun canNotify(context: Context) =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    fun showRequestNotification(context: Context, requestId: Number, username: String, note: String?) {
        if (!canNotify(context)) return
        ensureChannel(context)
        val intent = Intent(context, MainActivity::class.java).apply {
            putExtra(EXTRA_PATH, APPROVAL_PATH)
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pending = PendingIntent.getActivity(
            context,
            requestId.toInt(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_aurral)
            .setContentTitle("User approval: $username")
            .setContentText(note?.takeIf { it.isNotBlank() } ?: "Wants an account on your server - tap to review")
            .setContentIntent(pending)
            .setAutoCancel(true)
            .build()
        try {
            NotificationManagerCompat.from(context).notify(requestId.toInt(), notification)
        } catch (_: SecurityException) {
            // Permission was revoked between the check and notify.
        }
    }

    internal fun lastSeen(context: Context): Int =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getInt(KEY_LAST_SEEN, 0)

    internal fun rememberSeen(context: Context, id: Int) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putInt(KEY_LAST_SEEN, maxOf(id, lastSeen(context)))
            .apply()
    }
}

/** Polls the server for pending account requests and notifies once per new one. */
class ApprovalCheckWorker(context: Context, params: WorkerParameters) :
    CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val context = applicationContext
        val serverUrl = ServerSettings(context).serverUrl ?: return Result.success()
        return withContext(Dispatchers.IO) {
            runCatching {
                val cookie = CookieManager.getInstance().getCookie(serverUrl) ?: ""
                val connection = (URL("$serverUrl/api/users/registration-requests")
                    .openConnection() as HttpURLConnection).apply {
                    connectTimeout = 8000
                    readTimeout = 8000
                    setRequestProperty("Cookie", cookie)
                    setRequestProperty("Accept", "application/json")
                }
                try {
                    if (connection.responseCode != 200) return@runCatching Result.success()
                    val body = connection.inputStream.bufferedReader().readText()
                    val match = Regex("\"id\"\\s*:\\s*(\\d+)[^}]*\"username\"\\s*:\\s*\"([^\"]+)\"")
                        .find(body)
                    val noteMatch = Regex("\"note\"\\s*:\\s*\"([^\"]*)\"").find(body)
                    val id = match?.groupValues?.get(1)?.toIntOrNull()
                    val username = match?.groupValues?.get(2)
                    if (id != null && username != null && id > ApprovalNotifier.lastSeen(context)) {
                        ApprovalNotifier.showRequestNotification(
                            context,
                            id,
                            username,
                            noteMatch?.groupValues?.get(1),
                        )
                        ApprovalNotifier.rememberSeen(context, id)
                    }
                } finally {
                    connection.disconnect()
                }
                Result.success()
            }.getOrElse { Result.retry() }
        }
    }
}
