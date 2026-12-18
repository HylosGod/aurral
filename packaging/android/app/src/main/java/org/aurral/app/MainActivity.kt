package org.aurral.app

import android.content.Intent
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.mutableStateOf
import org.aurral.app.notify.ApprovalNotifier
import org.aurral.app.ui.AurralApp

class MainActivity : ComponentActivity() {
    // A tapped notification carries the path to open (e.g. the approvals page).
    private val requestedPath = mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // Lets `chrome://inspect` and adb DevTools see the WebView in debug builds.
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        requestedPath.value = intent?.getStringExtra(ApprovalNotifier.EXTRA_PATH)
        setContent {
            AurralApp(requestedPath = requestedPath.value)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        intent.getStringExtra(ApprovalNotifier.EXTRA_PATH)?.let { requestedPath.value = it }
    }
}
