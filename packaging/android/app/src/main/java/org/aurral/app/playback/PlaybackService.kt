package org.aurral.app.playback

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.media.app.NotificationCompat.MediaStyle
import androidx.media.session.MediaButtonReceiver
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import org.aurral.app.MainActivity
import org.aurral.app.R
import org.aurral.app.notify.ApprovalNotifier

/**
 * Media foreground service: keeps the process (and the WebView playing audio)
 * alive in the background and gives Android the media session behind the
 * notification and lock-screen controls. Playback itself stays in the WebView;
 * this service only mirrors it and forwards the buttons.
 */
class PlaybackService : Service() {
    private var session: MediaSessionCompat? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var lastState: State = State()

    data class State(
        val title: String = "",
        val artist: String = "",
        val album: String = "",
        val playing: Boolean = false,
        val positionMs: Long = 0,
        val durationMs: Long = 0,
    )

    override fun onCreate() {
        super.onCreate()
        createChannel()
        val mediaSession = MediaSessionCompat(this, "AurralPlayback").apply {
            setCallback(
                object : MediaSessionCompat.Callback() {
                    override fun onPlay() { PlaybackController.toggle() }
                    override fun onPause() { PlaybackController.toggle() }
                    override fun onSkipToNext() { PlaybackController.next() }
                    override fun onSkipToPrevious() { PlaybackController.previous() }
                    override fun onSeekTo(pos: Long) { PlaybackController.seekToMs(pos) }
                    override fun onStop() {
                        // The web player owns the queue; stop only the mirror.
                        stopSelf()
                    }
                },
            )
            isActive = true
        }
        session = mediaSession
        val power = getSystemService(PowerManager::class.java)
        wakeLock = power?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aurral:playback")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        MediaButtonReceiver.handleIntent(session, intent)
        when (intent?.action) {
            ACTION_PLAY, ACTION_PAUSE -> PlaybackController.toggle()
            ACTION_NEXT -> PlaybackController.next()
            ACTION_PREVIOUS -> PlaybackController.previous()
            ACTION_UPDATE -> {
                lastState = State(
                    title = intent.getStringExtra(EXTRA_TITLE) ?: "",
                    artist = intent.getStringExtra(EXTRA_ARTIST) ?: "",
                    album = intent.getStringExtra(EXTRA_ALBUM) ?: "",
                    playing = intent.getBooleanExtra(EXTRA_PLAYING, false),
                    positionMs = intent.getLongExtra(EXTRA_POSITION, 0),
                    durationMs = intent.getLongExtra(EXTRA_DURATION, 0),
                )
                if (lastState.title.isBlank()) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                updateSession(lastState)
                startForeground(NOTIFICATION_ID, buildNotification(lastState))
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
        session?.setMetadata(
            MediaMetadataCompat.Builder()
                .putString(MediaMetadataCompat.METADATA_KEY_TITLE, state.title)
                .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, state.artist)
                .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, state.album)
                .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, state.durationMs)
                .build(),
        )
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

    private fun buildNotification(state: State): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val previous = actionIntent(ACTION_PREVIOUS, R.drawable.ic_stat_aurral, "Previous")
        val toggle = actionIntent(
            if (state.playing) ACTION_PAUSE else ACTION_PLAY,
            if (state.playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
            if (state.playing) "Pause" else "Play",
        )
        val next = actionIntent(ACTION_NEXT, R.drawable.ic_stat_aurral, "Next")
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_aurral)
            .setContentTitle(state.title)
            .setContentText(listOf(state.artist, state.album).filter { it.isNotBlank() }.joinToString(" · "))
            .setContentIntent(open)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(state.playing)
            .setOnlyAlertOnce(true)
            .addAction(0, "Previous", previous)
            .addAction(0, if (state.playing) "Pause" else "Play", toggle)
            .addAction(0, "Next", next)
            .setStyle(
                MediaStyle()
                    .setMediaSession(session?.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2),
            )
            .build()
    }

    private fun actionIntent(action: String, icon: Int, title: String): PendingIntent =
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

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        wakeLock?.takeIf { it.isHeld }?.release()
        session?.isActive = false
        session?.release()
        session = null
        super.onDestroy()
    }

    companion object {
        const val CHANNEL_ID = "playback"
        private const val NOTIFICATION_ID = 42
        private const val ACTION_UPDATE = "org.aurral.app.playback.UPDATE"
        private const val ACTION_PLAY = "org.aurral.app.playback.PLAY"
        private const val ACTION_PAUSE = "org.aurral.app.playback.PAUSE"
        private const val ACTION_NEXT = "org.aurral.app.playback.NEXT"
        private const val ACTION_PREVIOUS = "org.aurral.app.playback.PREVIOUS"
        private const val ACTION_STOP = "org.aurral.app.playback.STOP"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_ARTIST = "artist"
        private const val EXTRA_ALBUM = "album"
        private const val EXTRA_PLAYING = "playing"
        private const val EXTRA_POSITION = "position"
        private const val EXTRA_DURATION = "duration"

        /** Mirror the web player into the media controls. */
        fun update(context: Context, state: State) {
            val intent = Intent(context, PlaybackService::class.java).apply {
                action = ACTION_UPDATE
                putExtra(EXTRA_TITLE, state.title)
                putExtra(EXTRA_ARTIST, state.artist)
                putExtra(EXTRA_ALBUM, state.album)
                putExtra(EXTRA_PLAYING, state.playing)
                putExtra(EXTRA_POSITION, state.positionMs)
                putExtra(EXTRA_DURATION, state.durationMs)
            }
            if (state.title.isBlank()) {
                intent.action = ACTION_STOP
                context.startService(intent)
                return
            }
            if (state.playing) context.startForegroundService(intent)
            else context.startService(intent)
        }
    }
}
