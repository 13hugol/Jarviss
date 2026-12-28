package com.hugol.jarvisphone

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.util.Log
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.sqrt

/**
 * Zero-Base64 full-duplex audio engine wired straight to Rust via direct ByteBuffer JNI.
 * Default "comm" mode matches exact Google Gemini Live Android AEC:
 *   MODE_IN_COMMUNICATION + VOICE_COMMUNICATION + shared audioSessionId + HW AcousticEchoCanceler + NoiseSuppressor.
 */
class JarvisAudioEngine(
    private val context: Context,
    private val onDirectMicPcm: (directBuf: ByteBuffer, byteLen: Int) -> Unit
) {
    companion object {
        private const val TAG = "JarvisAudio"
        const val CAPTURE_RATE = 16_000
        private const val FRAME_SAMPLES = 640 // 40 ms @ 16 kHz PCM16
        const val MODE_COMM = "comm"
        const val MODE_ASSISTANT = "assistant"
    }

    private data class Chunk(val pcm: ByteArray, val rate: Int)

    private val lock = Any()
    private val queue = LinkedBlockingQueue<Chunk>(240)
    private val directMic = ByteBuffer.allocateDirect(FRAME_SAMPLES * 2).order(ByteOrder.LITTLE_ENDIAN)
    private val capturing = AtomicBoolean(false)

    @Volatile var audioMode: String = MODE_COMM
        private set
    @Volatile var lastRms: Float = 0f
        private set
    @Volatile var headsetConnected: Boolean = false
        private set
    @Volatile var audioRoute: String = "speaker"
        private set
    @Volatile var hwAecActive: Boolean = false
        private set
    @Volatile var micMuted: Boolean = false

    private var track: AudioTrack? = null
    private var trackRate = 0
    private var trackSession = AudioManager.AUDIO_SESSION_ID_GENERATE
    private var captureSession = AudioManager.AUDIO_SESSION_ID_GENERATE
    @Volatile private var writerRunning = false
    private var writerThread: Thread? = null
    private var captureThread: Thread? = null
    private var focusReq: AudioFocusRequest? = null
    @Volatile private var hasFocus = false
    @Volatile private var lastWriteAt = 0L

    fun setMode(mode: String?) {
        audioMode = if (mode == MODE_ASSISTANT) MODE_ASSISTANT else MODE_COMM
        applySystemMode(capturing.get() || hasFocus)
    }

    fun detectRoute(): Pair<Boolean, String> {
        var route = "speaker"
        var hs = false
        runCatching {
            val am = context.getSystemService(AudioManager::class.java) ?: return@runCatching
            for (d in am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                when (d.type) {
                    AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> { route = "bluetooth"; hs = true; break }
                    AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> { route = "wired"; hs = true; break }
                    AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE -> { route = "usb"; hs = true; break }
                    else -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && d.type == AudioDeviceInfo.TYPE_BLE_HEADSET) {
                        route = "bluetooth"; hs = true; break
                    }
                }
            }
        }
        headsetConnected = hs
        audioRoute = route
        return hs to route
    }

    private fun applySystemMode(active: Boolean) {
        runCatching {
            val am = context.getSystemService(AudioManager::class.java) ?: return
            val want = if (active && audioMode == MODE_COMM && !headsetConnected) {
                AudioManager.MODE_IN_COMMUNICATION
            } else AudioManager.MODE_NORMAL
            if (am.mode != want) am.mode = want
            @Suppress("DEPRECATION")
            am.isSpeakerphoneOn = (want == AudioManager.MODE_IN_COMMUNICATION && !headsetConnected)
        }
    }

    private fun attrs(): AudioAttributes {
        val useAssistant = audioMode == MODE_ASSISTANT || headsetConnected
        return AudioAttributes.Builder()
            .setUsage(
                if (useAssistant && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) AudioAttributes.USAGE_ASSISTANT
                else if (useAssistant) AudioAttributes.USAGE_MEDIA
                else AudioAttributes.USAGE_VOICE_COMMUNICATION
            )
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
    }

    private fun requestFocus() {
        if (hasFocus) return
        runCatching {
            val am = context.getSystemService(AudioManager::class.java) ?: return
            applySystemMode(true)
            val useAssistant = audioMode == MODE_ASSISTANT || headsetConnected
            val gain = if (useAssistant) AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK else AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val r = AudioFocusRequest.Builder(gain).setAudioAttributes(attrs()).setOnAudioFocusChangeListener {}.build()
                focusReq = r
                hasFocus = am.requestAudioFocus(r) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            }
        }
    }

    /** Subtle Gemini-style summon feedback (respects Silent/Vibrate mode). */
    fun playSummonChime() {
        runCatching {
            val am = context.getSystemService(AudioManager::class.java) ?: return
            if (am.ringerMode != AudioManager.RINGER_MODE_NORMAL) return
            val stream = if (audioMode == MODE_ASSISTANT || headsetConnected) AudioManager.STREAM_MUSIC else AudioManager.STREAM_NOTIFICATION
            val tg = android.media.ToneGenerator(stream, 28)
            tg.startTone(android.media.ToneGenerator.TONE_PROP_BEEP2, 75)
            Thread {
                try { Thread.sleep(160L) } catch (_: InterruptedException) {}
                runCatching { tg.release() }
            }.start()
        }
    }

    private fun abandonFocus() {
        if (!hasFocus) return
        hasFocus = false
        runCatching {
            val am = context.getSystemService(AudioManager::class.java) ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) focusReq?.let { am.abandonAudioFocusRequest(it) }
        }
    }

    private fun ensureTrackLocked(rate: Int): AudioTrack? {
        val wantSession = if (audioMode == MODE_COMM && !headsetConnected && captureSession != AudioManager.AUDIO_SESSION_ID_GENERATE) captureSession else AudioManager.AUDIO_SESSION_ID_GENERATE
        val cur = track
        if (cur != null && trackRate == rate && trackSession == wantSession && cur.state == AudioTrack.STATE_INITIALIZED) {
            requestFocus()
            if (cur.playState != AudioTrack.PLAYSTATE_PLAYING) runCatching { cur.play() }
            return cur
        }
        runCatching { cur?.stop(); cur?.release() }
        track = null
        requestFocus()
        val minBuf = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val fmt = AudioFormat.Builder().setSampleRate(rate).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build()
        val b = AudioTrack.Builder().setAudioAttributes(attrs()).setAudioFormat(fmt).setBufferSizeInBytes(maxOf(minBuf, (rate * 2 * 80) / 1000)).setTransferMode(AudioTrack.MODE_STREAM)
        if (wantSession != AudioManager.AUDIO_SESSION_ID_GENERATE) b.setSessionId(wantSession)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) b.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
        return runCatching {
            b.build().also { it.play(); track = it; trackRate = rate; trackSession = wantSession }
        }.getOrNull()
    }

    fun playPcm(pcm: ByteArray, rate: Int, mode: String = audioMode) {
        if (pcm.isEmpty()) return
        audioMode = if (mode == MODE_ASSISTANT) MODE_ASSISTANT else MODE_COMM
        val safeRate = rate.coerceIn(8_000, 48_000)
        synchronized(lock) { ensureTrackLocked(safeRate) }
        synchronized(lock) {
            if (!writerRunning) {
                writerRunning = true
                writerThread = Thread {
                    runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO) }
                    try {
                        while (writerRunning) {
                            val item = queue.poll(600L, TimeUnit.MILLISECONDS)
                            if (item == null) { abandonFocus(); continue }
                            val tr = synchronized(lock) { track } ?: continue
                            val slice = ((item.rate * 2 * 20) / 1000).and(1.inv()).coerceAtLeast(320)
                            var off = 0
                            while (off < item.pcm.size && writerRunning) {
                                val len = minOf(slice, item.pcm.size - off)
                                val w = runCatching { tr.write(item.pcm, off, len) }.getOrDefault(-1)
                                if (w <= 0) break
                                lastWriteAt = SystemClock.uptimeMillis()
                                off += w
                            }
                        }
                    } finally {
                        writerRunning = false
                        abandonFocus()
                    }
                }.apply { isDaemon = true; name = "JarvisAudioOut"; start() }
            }
        }
        if (!queue.offer(Chunk(pcm, safeRate))) { queue.poll(); queue.offer(Chunk(pcm, safeRate)) }
    }

    fun stopPlayback() {
        queue.clear(); lastWriteAt = 0L; abandonFocus()
        synchronized(lock) { track?.let { runCatching { it.pause(); it.flush(); it.play() } } }
    }

    fun releasePlayback() {
        queue.clear(); lastWriteAt = 0L; abandonFocus()
        synchronized(lock) {
            writerRunning = false
            runCatching { track?.stop(); track?.release() }
            track = null; trackRate = 0; trackSession = AudioManager.AUDIO_SESSION_ID_GENERATE
        }
        if (!capturing.get()) applySystemMode(false)
    }

    fun startCapture(mode: String = audioMode): Boolean {
        audioMode = if (mode == MODE_ASSISTANT) MODE_ASSISTANT else MODE_COMM
        if (capturing.getAndSet(true)) return true
        detectRoute()
        applySystemMode(true)
        val minBuf = AudioRecord.getMinBufferSize(CAPTURE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val useComm = audioMode == MODE_COMM
        val rec = try {
            AudioRecord(
                if (useComm) MediaRecorder.AudioSource.VOICE_COMMUNICATION else MediaRecorder.AudioSource.MIC,
                CAPTURE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
                maxOf(minBuf, FRAME_SAMPLES * 2 * 4)
            )
        } catch (e: Exception) {
            Log.e(TAG, "AudioRecord error", e); capturing.set(false); return false
        }
        if (rec.state != AudioRecord.STATE_INITIALIZED) { runCatching { rec.release() }; capturing.set(false); return false }
        captureSession = rec.audioSessionId
        val aec = if (useComm && AcousticEchoCanceler.isAvailable()) runCatching { AcousticEchoCanceler.create(captureSession)?.apply { enabled = true } }.getOrNull() else null
        val ns = if (useComm && NoiseSuppressor.isAvailable()) runCatching { NoiseSuppressor.create(captureSession)?.apply { enabled = true } }.getOrNull() else null
        hwAecActive = aec?.enabled == true

        captureThread = Thread {
            runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO) }
            val pcmShort = ShortArray(FRAME_SAMPLES)
            var tick = 0
            try {
                rec.startRecording()
                while (capturing.get()) {
                    var filled = 0
                    while (filled < FRAME_SAMPLES && capturing.get()) {
                        val n = rec.read(pcmShort, filled, FRAME_SAMPLES - filled)
                        if (n <= 0) break
                        filled += n
                    }
                    if (!capturing.get() || filled < FRAME_SAMPLES) continue
                    if ((tick++ % 40) == 0) {
                        val prev = headsetConnected
                        detectRoute()
                        if (prev != headsetConnected) applySystemMode(true)
                    }
                    val speaking = !queue.isEmpty() || (SystemClock.uptimeMillis() - lastWriteAt) < 300L
                    val muteFallback = micMuted || (speaking && !headsetConnected && !useComm)
                    directMic.clear()
                    var sumSq = 0.0
                    for (i in 0 until FRAME_SAMPLES) {
                        val s = if (muteFallback) 0.toShort() else pcmShort[i]
                        directMic.putShort(s)
                        val x = s.toDouble() / 32768.0
                        sumSq += x * x
                    }
                    lastRms = sqrt(sumSq / FRAME_SAMPLES).toFloat()
                    onDirectMicPcm(directMic, FRAME_SAMPLES * 2)
                }
            } finally {
                hwAecActive = false
                captureSession = AudioManager.AUDIO_SESSION_ID_GENERATE
                runCatching { rec.stop(); rec.release() }
                runCatching { aec?.release() }
                runCatching { ns?.release() }
                applySystemMode(false)
            }
        }.apply { isDaemon = true; name = "JarvisAudioIn"; start() }
        return true
    }

    fun stopCapture() {
        capturing.set(false)
        captureThread?.let { if (it !== Thread.currentThread()) runCatching { it.join(600L) } }
        captureThread = null
        hwAecActive = false
        applySystemMode(false)
    }
}
