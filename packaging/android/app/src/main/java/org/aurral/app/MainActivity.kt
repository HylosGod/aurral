package org.aurral.app

import android.content.Intent
import android.os.Bundle
import android.util.Log
import android.webkit.WebView
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.mutableStateOf
import androidx.fragment.app.FragmentActivity
import org.aurral.app.notify.ApprovalNotifier
import org.aurral.app.ui.AurralApp

// FragmentActivity (not just ComponentActivity) because the fingerprint
// prompt requires it; Compose setContent works the same.
class MainActivity : FragmentActivity() {
    // A tapped notification carries the path to open (e.g. the approvals page).
    private val requestedPath = mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // Lets `chrome://inspect` and adb DevTools see the WebView in debug builds.
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        installCrashRecorder()
        requestedPath.value = intent?.getStringExtra(ApprovalNotifier.EXTRA_PATH)
        setContent {
            AurralApp(requestedPath = requestedPath.value)
        }
    }

    // The JVM cannot do work after an uncaught exception, so save the stack
    // for the next launch and let the web layer upload it.
    private fun installCrashRecorder() {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                getSharedPreferences("aurral-diagnostics", MODE_PRIVATE)
                    .edit()
                    .putString("last-crash", Log.getStackTraceString(error))
                    .apply()
            } catch (_: Throwable) {}
            previous?.uncaughtException(thread, error)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        intent.getStringExtra(ApprovalNotifier.EXTRA_PATH)?.let { requestedPath.value = it }
    }
}
