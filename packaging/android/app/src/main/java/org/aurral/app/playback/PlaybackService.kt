package org.aurral.app.playback

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.util.Log
import android.support.v4.media.MediaBrowserCompat
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.media.MediaBrowserServiceCompat
import androidx.media.app.NotificationCompat.MediaStyle
import androidx.media.session.MediaButtonReceiver
import java.net.HttpURLConnection
import java.net.URL
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.aurral.app.MainActivity
import org.aurral.app.R

/**
 * Media foreground service: keeps the process (and the WebView playing audio)
 * alive in the background and gives Android the media session behind the
 * notification, the lock-screen controls and the album artwork. Playback
 * itself stays in the WebView; this service only mirrors it and forwards the
 * buttons, including the like (heart) action.
 */
class PlaybackService : MediaBrowserServiceCompat() {
    private var session: MediaSessionCompat? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var lastState: State = State()
    private var artworkSourceUrl: String = ""
    private var artwork: Bitmap? = null

    data class State(
        val title: String = "",
        val artist: String = "",
        val album: String = "",
        val artworkUrl: String = "",
        val playing: Boolean = false,
        val liked: Boolean = false,
        val positionMs: Long = 0,
        val durationMs: Long = 0,
    )

    override fun onCreate() {
        super.onCreate()
        createChannel()
        val mediaSession = MediaSessionCompat(this, "AurralPlayback").apply {
            setCallback(
                object : MediaSessionCompat.Callback() {
                    override fun onPlay() {
                        PlaybackController.toggle()
                    }
                    override fun onPause() {
                        PlaybackController.toggle()
                    }
                    override fun onSkipToNext() {
                        PlaybackController.next()
                    }
                    override fun onSkipToPrevious() {
                        PlaybackController.previous()
                    }
                    override fun onSeekTo(pos: Long) {
                        PlaybackController.seekToMs(pos)
                    }
                    override fun onStop() {
                        // The web player owns the queue; stop only the mirror.
                        stopSelf()
                    }
                },
            )
            isActive = true
        }
        session = mediaSession
        // Wear OS and Android Auto discover controllable media apps through
        // the browser service, so the mirror has to expose the session here.
        setSessionToken(mediaSession.sessionToken)
        mediaSession.setSessionActivity(openAppIntent())
        val power = getSystemService(PowerManager::class.java)
        wakeLock = power?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aurral:playback")
    }

    override fun onGetRoot(
        clientPackageName: String,
        clientUid: Int,
        rootHints: Bundle?,
    ): BrowserRoot? = BrowserRoot(BROWSER_ROOT_ID, null)

    override fun onLoadChildren(
        parentId: String,
        result: Result<List<MediaBrowserCompat.MediaItem>>,
    ) {
        // The web player owns the queue; companion devices only need the
        // media session to drive transport controls.
        result.sendResult(emptyList())
    }

    private fun openAppIntent(): PendingIntent =
        PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        MediaButtonReceiver.handleIntent(session, intent)
        when (intent?.action) {
            ACTION_PLAY, ACTION_PAUSE -> PlaybackController.toggle()
            ACTION_NEXT -> PlaybackController.next()
            ACTION_PREVIOUS -> PlaybackController.previous()
            ACTION_LIKE -> PlaybackController.toggleLike()
            ACTION_UPDATE -> {
                lastState = State(
                    title = intent.getStringExtra(EXTRA_TITLE) ?: "",
                    artist = intent.getStringExtra(EXTRA_ARTIST) ?: "",
                    album = intent.getStringExtra(EXTRA_ALBUM) ?: "",
                    artworkUrl = intent.getStringExtra(EXTRA_ARTWORK) ?: "",
                    playing = intent.getBooleanExtra(EXTRA_PLAYING, false),
                    liked = intent.getBooleanExtra(EXTRA_LIKED, false),
                    positionMs = intent.getLongExtra(EXTRA_POSITION, 0),
                    durationMs = intent.getLongExtra(EXTRA_DURATION, 0),
                )
                if (lastState.title.isBlank()) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                updateSession(lastState)
                if (!showInForeground()) return START_NOT_STICKY
                if (lastState.playing) {
                    wakeLock?.acquire(10 * 60 * 1000L)
                } else {
                    wakeLock?.takeIf { it.isHeld }?.release()
                }
            }
            ACTION_STOP -> stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun updateSession(state: State) {
        val metadata = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, state.title)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, state.artist)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, state.album)
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, state.durationMs)
            .apply { artworkFor(state.artworkUrl)?.let { putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, it) } }
            .build()
        session?.setMetadata(metadata)
        session?.setPlaybackState(
            PlaybackStateCompat.Builder()
                .setActions(
                    PlaybackStateCompat.ACTION_PLAY or
                        PlaybackStateCompat.ACTION_PAUSE or
                        PlaybackStateCompat.ACTION_PLAY_PAUSE or
                        PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
                        PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or
                        PlaybackStateCompat.ACTION_SEEK_TO,
                )
                .setState(
                    if (state.playing) PlaybackStateCompat.STATE_PLAYING
                    else PlaybackStateCompat.STATE_PAUSED,
                    state.positionMs,
                    1f,
                )
                .build(),
        )
    }

    /** Cached artwork for this URL; loads it in the background once. */
    private fun artworkFor(url: String): Bitmap? {
        val wanted = url.trim()
        if (wanted.isEmpty()) return null
        if (wanted == artworkSourceUrl) return artwork
        artworkSourceUrl = wanted
        artwork = null
        scope.launch {
            val loaded = runCatching {
                val connection = (URL(wanted).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 8000
                    readTimeout = 8000
                }
                try {
                    connection.inputStream.use { BitmapFactory.decodeStream(it) }
                } finally {
                    connection.disconnect()
                }
            }.getOrNull()
            val scaled = loaded?.let { bitmap ->
                val longest = maxOf(bitmap.width, bitmap.height)
                val max = 512
                if (longest <= max) bitmap
                else {
                    val factor = max.toFloat() / longest
                    Bitmap.createScaledBitmap(
                        bitmap,
                        (bitmap.width * factor).toInt().coerceAtLeast(1),
                        (bitmap.height * factor).toInt().coerceAtLeast(1),
                        true,
                    )
                }
            }
            if (artworkSourceUrl == wanted && scaled != null) {
                artwork = scaled
                updateSession(lastState)
                showInForeground()
            }
        }
        return null
    }

    private fun showInForeground(): Boolean =
        try {
            startForeground(NOTIFICATION_ID, buildNotification(lastState))
            true
        } catch (e: IllegalStateException) {
            // Android 12+ refuses to promote a service started from the
            // background. The WebView keeps playing; drop the mirror
            // instead of crashing.
            Log.w("AurralPlayback", "Could not enter foreground: ${e.message}")
            stopSelf()
            false
        }

    private fun buildNotification(state: State): Notification {
        val open = openAppIntent()
        val previous = actionIntent(ACTION_PREVIOUS)
        val toggle = actionIntent(if (state.playing) ACTION_PAUSE else ACTION_PLAY)
        val next = actionIntent(ACTION_NEXT)
        val like = actionIntent(ACTION_LIKE)
        val subtitle = listOf(state.artist, state.album).filter { it.isNotBlank() }.joinToString(" · ")
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_aurral)
            .setContentTitle(state.title)
            .setContentText(subtitle)
            .setLargeIcon(artwork)
            .setContentIntent(open)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(state.playing)
            .setOnlyAlertOnce(true)
            .addAction(
                R.drawable.ic_stat_aurral,
                "Previous",
                previous,
            )
            .addAction(
                if (state.playing) android.R.drawable.ic_media_pause
                else android.R.drawable.ic_media_play,
                if (state.playing) "Pause" else "Play",
                toggle,
            )
            .addAction(R.drawable.ic_stat_aurral, "Next", next)
            .addAction(
                if (state.liked) R.drawable.ic_heart else R.drawable.ic_heart_outline,
                if (state.liked) "Unlike" else "Like",
                like,
            )
            .setStyle(
                MediaStyle()
                    .setMediaSession(session?.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2),
            )
            .build()
    }

    private fun actionIntent(action: String): PendingIntent =
        PendingIntent.getService(
            this,
            action.hashCode(),
            Intent(this, PlaybackService::class.java).setAction(action),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Playback", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Now playing controls"
                setShowBadge(false)
            },
        )
    }

    override fun onDestroy() {
        scope.cancel()
        wakeLock?.takeIf { it.isHeld }?.release()
        session?.isActive = false
        session?.release()
        session = null
        super.onDestroy()
    }

    companion object {
        const val CHANNEL_ID = "playback"
        private const val BROWSER_ROOT_ID = "aurral"
        private const val NOTIFICATION_ID = 42
        private const val ACTION_UPDATE = "org.aurral.app.playback.UPDATE"
        private const val ACTION_PLAY = "org.aurral.app.playback.PLAY"
        private const val ACTION_PAUSE = "org.aurral.app.playback.PAUSE"
        private const val ACTION_NEXT = "org.aurral.app.playback.NEXT"
        private const val ACTION_PREVIOUS = "org.aurral.app.playback.PREVIOUS"
        private const val ACTION_LIKE = "org.aurral.app.playback.LIKE"
        private const val ACTION_STOP = "org.aurral.app.playback.STOP"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_ARTIST = "artist"
        private const val EXTRA_ALBUM = "album"
        private const val EXTRA_ARTWORK = "artwork"
        private const val EXTRA_PLAYING = "playing"
        private const val EXTRA_LIKED = "liked"
        private const val EXTRA_POSITION = "position"
        private const val EXTRA_DURATION = "duration"

        /** Mirror the web player into the media controls. */
        fun update(context: Context, state: State) {
            val intent = Intent(context, PlaybackService::class.java).apply {
                action = ACTION_UPDATE
                putExtra(EXTRA_TITLE, state.title)
                putExtra(EXTRA_ARTIST, state.artist)
                putExtra(EXTRA_ALBUM, state.album)
                putExtra(EXTRA_ARTWORK, state.artworkUrl)
                putExtra(EXTRA_PLAYING, state.playing)
                putExtra(EXTRA_LIKED, state.liked)
                putExtra(EXTRA_POSITION, state.positionMs)
                putExtra(EXTRA_DURATION, state.durationMs)
            }
            if (state.title.isBlank()) intent.action = ACTION_STOP
            // Updates never promote the service themselves: a plain
            // startService reaches a running foreground service and cannot
            // trip Android 12+'s background foreground-service restriction.
            try {
                context.startService(intent)
            } catch (e: IllegalStateException) {
                Log.w("AurralPlayback", "Could not update playback service: ${e.message}")
            }
        }
    }
}
