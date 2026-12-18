package org.aurral.app.identify

/**
 * ShazamKit integration point - DISABLED until an Apple developer token
 * exists. The Android AAR is already planned in app/build.gradle.kts:
 *
 *  1. Drop shazamkit-android-release.aar into app/libs and uncomment the
 *     dependencies.
 *  2. The Aurral server mints developer tokens (/api/shazam/token) so the
 *     Apple private key never ships in the APK.
 *  3. Implement identify() with SignatureGenerator + StreamingSession and
 *     flip ENABLED.
 *
 * Audio must be PCM 16-bit mono at 48000/44100/32000/16000 Hz.
 */
object ShazamIdentifier {
    const val ENABLED = false

    data class IdentifyResult(val artist: String?, val title: String?)

    @Suppress("UNUSED_PARAMETER")
    suspend fun identify(pcm: ByteArray, sampleRateHz: Int): IdentifyResult? {
        if (!ENABLED) return null
        return null
    }
}
