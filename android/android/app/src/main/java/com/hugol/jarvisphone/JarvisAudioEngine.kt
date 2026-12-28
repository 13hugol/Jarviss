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
import android.util.Base64
import android.util.Log
import cn.enaium.webrtc.aec3.Jni
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.sqrt

/**
 * Dual-mode full-duplex Android audio engine:
 *
 * - "comm" (default — exact Google Gemini Live method):
 *   AudioManager.MODE_IN_COMMUNICATION + AudioSource.VOICE_COMMUNICATION + USAGE_VOICE_COMMUNICATION
 *   linked on a SHARED audioSessionId with OS hardware AcousticEchoCanceler + NoiseSuppressor.
 *   Zero speaker-to-mic self-hearing and crisp barge-in on Samsung/Pixel/etc.; restores MODE_NORMAL on exit.
 *
 * - "assistant" (non-call MODE_NORMAL):
 *   AudioManager.MODE_NORMAL + USAGE_ASSISTANT + standalone Google WebRTC AEC3 with tight 20 ms queue cap
 *   (and automatic speaker-bleed safety gate whenever ERLE < 6 dB on devices without hardware DSP AEC).
 *   On wired/BT/USB headsets, both modes bypass software AEC3 for untouched full-duplex audio.
 */
class JarvisAudioEngine(
    private val context: Context,
    private val onMicChunk: (dataB64: String, rms: Float, speaking: Boolean, aecActive: Boolean, mode: String, erleDb: Float) -> Unit
) {
    companion object {
        private const val TAG = "JarvisAudio"
        const val CAPTURE_RATE = 16_000
        const val MODE_COMM = "comm"
        const val MODE_ASSISTANT = "assistant"
        private const val FRAME_SAMPLES_10MS = CAPTURE_RATE / 100 // 160 samples = 10 ms
        private const val EMIT_FRAMES = 4 // 40 ms batch -> low latency + low bridge overhead
        private const val DEFAULT_PLAY_RATE = 24_000
        private const val MAX_RENDER_QUEUE = 2 // tight 20 ms cap prevents AEC3 clock-drift backlog
    }

    private data class PlaybackChunk(val pcm: ByteArray, val rate: Int)

    private val audioLock = Any()
    private val playbackQueue = LinkedBlockingQueue<PlaybackChunk>(240)
    private val renderRefQueue = ConcurrentLinkedQueue<FloatArray>()
    private val zeroFrame = FloatArray(FRAME_SAMPLES_10MS)

    @Volatile private var audioMode: String = MODE_COMM
    @Volatile private var audioTrack: AudioTrack? = null
    @Volatile private var audioTrackRate = 0
    @Volatile private var audioTrackSessionId = AudioManager.AUDIO_SESSION_ID_GENERATE
    @Volatile private var captureSessionId = AudioManager.AUDIO_SESSION_ID_GENERATE
    @Volatile private var writerRunning = false
    private var writerThread: Thread? = null

    private var focusRequest: AudioFocusRequest? = null
    @Volatile private var hasAudioFocus = false
    @Volatile private var lastSpeakerWriteAt = 0L
    @Volatile private var playbackBufferMs = 80
    @Volatile private var headsetConnected = false

    private val capturing = AtomicBoolean(false)
    private var captureThread: Thread? = null
    @Volatile private var aecLoaded = Jni.loaded
    @Volatile private var aecActive = false
    @Volatile private var hwAecActive = false
    @Volatile private var lastErleDb = 0f
    @Volatile private var lastMetrics = "none"

    // Render resampling carry (arbitrary play rate -> 16 kHz, 10 ms frames)
    private val renderAccum = FloatArray(FRAME_SAMPLES_10MS)
    private var renderAccumPos = 0

    @Volatile var isCapturing: Boolean = false
        private set

    fun statusInfo(): Map<String, Any> = mapOf(
        "capturing" to isCapturing,
        "audioMode" to audioMode,
        "aecLoaded" to aecLoaded,
        "aecActive" to aecActive,
        "hwAecActive" to hwAecActive,
        "erleDb" to lastErleDb.toDouble(),
        "headset" to headsetConnected,
        "speaking" to isSpeakerActive(),
        "bufferMs" to playbackBufferMs,
        "metrics" to lastMetrics
    )

    fun isSpeakerActive(): Boolean {
        val now = SystemClock.uptimeMillis()
        return !playbackQueue.isEmpty() || (now - lastSpeakerWriteAt) < (playbackBufferMs + 220L)
    }

    fun detectAudioRoute(): Pair<Boolean, String> {
        var route = "speaker"
        var headset = false
        try {
            val am = context.getSystemService(AudioManager::class.java)
            if (am != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                for (dev in am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    when (dev.type) {
                        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
                        AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> { route = "bluetooth"; headset = true; break }
                        AudioDeviceInfo.TYPE_WIRED_HEADSET,
                        AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> { route = "wired"; headset = true; break }
                        AudioDeviceInfo.TYPE_USB_HEADSET,
                        AudioDeviceInfo.TYPE_USB_DEVICE -> { route = "usb"; headset = true; break }
                        else -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                            (dev.type == AudioDeviceInfo.TYPE_BLE_HEADSET || dev.type == AudioDeviceInfo.TYPE_BLE_SPEAKER)
                        ) {
                            route = "bluetooth"
                            headset = dev.type == AudioDeviceInfo.TYPE_BLE_HEADSET
                            if (headset) break
                        }
                    }
                }
            }
        } catch (_: Exception) {}
        headsetConnected = headset
        return headset to route
    }

    fun setMode(mode: String?) {
        audioMode = if (mode == MODE_ASSISTANT) MODE_ASSISTANT else MODE_COMM
        applySystemAudioMode(active = isCapturing || hasAudioFocus)
    }

    fun enforceAssistantMode() {
        applySystemAudioMode(active = isCapturing || hasAudioFocus)
    }

    private fun applySystemAudioMode(active: Boolean) {
        try {
            val am = context.getSystemService(AudioManager::class.java) ?: return
            val want = if (active && audioMode == MODE_COMM && !headsetConnected) {
                AudioManager.MODE_IN_COMMUNICATION
            } else {
                AudioManager.MODE_NORMAL
            }
            if (am.mode != want) am.mode = want
            @Suppress("DEPRECATION")
            if (want == AudioManager.MODE_IN_COMMUNICATION && !headsetConnected) {
                am.isSpeakerphoneOn = true
            } else if (want == AudioManager.MODE_NORMAL) {
                am.isSpeakerphoneOn = false
            }
        } catch (_: Exception) {}
    }

    private fun playbackAttrs(): AudioAttributes = AudioAttributes.Builder()
        .setUsage(
            if (audioMode == MODE_COMM) AudioAttributes.USAGE_VOICE_COMMUNICATION
            else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) AudioAttributes.USAGE_ASSISTANT
            else AudioAttributes.USAGE_MEDIA
        )
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    private fun requestFocus() {
        if (hasAudioFocus) return
        try {
            val am = context.getSystemService(AudioManager::class.java) ?: return
            applySystemAudioMode(active = true)
            val gain = if (audioMode == MODE_COMM) AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
            else AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val req = AudioFocusRequest.Builder(gain)
                    .setAudioAttributes(playbackAttrs())
                    .setOnAudioFocusChangeListener {}
                    .build()
                focusRequest = req
                hasAudioFocus = am.requestAudioFocus(req) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            } else {
                @Suppress("DEPRECATION")
                hasAudioFocus = am.requestAudioFocus({}, if (audioMode == MODE_COMM) AudioManager.STREAM_VOICE_CALL else AudioManager.STREAM_MUSIC, gain) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            }
        } catch (_: Exception) {}
    }

    private fun abandonFocus() {
        if (!hasAudioFocus) return
        hasAudioFocus = false
        try {
            val am = context.getSystemService(AudioManager::class.java) ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                focusRequest?.let { am.abandonAudioFocusRequest(it) }
            }
        } catch (_: Exception) {}
    }

    private fun ensureAudioTrackLocked(rate: Int): AudioTrack? {
        val wantSession = if (audioMode == MODE_COMM && captureSessionId != AudioManager.AUDIO_SESSION_ID_GENERATE) {
            captureSessionId
        } else {
            AudioManager.AUDIO_SESSION_ID_GENERATE
        }
        val existing = audioTrack
        if (existing != null && audioTrackRate == rate && audioTrackSessionId == wantSession &&
            existing.state == AudioTrack.STATE_INITIALIZED
        ) {
            requestFocus()
            if (existing.playState != AudioTrack.PLAYSTATE_PLAYING) {
                try { existing.play() } catch (_: Exception) {}
            }
            return existing
        }
        try { existing?.stop(); existing?.release() } catch (_: Exception) {}
        audioTrack = null
        requestFocus()
        val minBuf = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val bufBytes = maxOf(minBuf, (rate * 2 * 80) / 1000)
        playbackBufferMs = ((bufBytes.toDouble() / (rate * 2)) * 1000.0).toInt().coerceIn(40, 220)
        val fmt = AudioFormat.Builder()
            .setSampleRate(rate)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()
        val builder = AudioTrack.Builder()
            .setAudioAttributes(playbackAttrs())
            .setAudioFormat(fmt)
            .setBufferSizeInBytes(bufBytes)
            .setTransferMode(AudioTrack.MODE_STREAM)
        if (wantSession != AudioManager.AUDIO_SESSION_ID_GENERATE) {
            builder.setSessionId(wantSession)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
        }
        return try {
            val t = builder.build()
            t.play()
            audioTrack = t
            audioTrackRate = rate
            audioTrackSessionId = wantSession
            t
        } catch (_: Exception) {
            null
        }
    }

    private fun pushRenderRef16k(pcmBytes: ByteArray, offset: Int, length: Int, srcRate: Int) {
        if (audioMode == MODE_COMM) return // Hardware DSP AEC handles echo cancellation directly in comm mode.
        val samples16k = JarvisLogic.resamplePcm16To16kFloats(pcmBytes, offset, length, srcRate)
        var i = 0
        while (i < samples16k.size) {
            val copy = minOf(FRAME_SAMPLES_10MS - renderAccumPos, samples16k.size - i)
            System.arraycopy(samples16k, i, renderAccum, renderAccumPos, copy)
            renderAccumPos += copy
            i += copy
            if (renderAccumPos >= FRAME_SAMPLES_10MS) {
                renderRefQueue.offer(renderAccum.copyOf())
                renderAccumPos = 0
                while (renderRefQueue.size > MAX_RENDER_QUEUE) renderRefQueue.poll()
            }
        }
    }

    private fun startWriterIfNeeded() {
        synchronized(audioLock) {
            if (writerRunning) return
            writerRunning = true
            writerThread = Thread {
                try { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO) } catch (_: Exception) {}
                try {
                    while (writerRunning) {
                        val item = playbackQueue.poll(600L, TimeUnit.MILLISECONDS)
                        if (item == null) {
                            abandonFocus()
                            continue
                        }
                        val tr = synchronized(audioLock) { audioTrack } ?: continue
                        val sliceBytes = ((item.rate * 2 * 20) / 1000).and(1.inv()).coerceAtLeast(320)
                        var off = 0
                        while (off < item.pcm.size && writerRunning) {
                            val len = minOf(sliceBytes, item.pcm.size - off)
                            val written = try { tr.write(item.pcm, off, len) } catch (_: Exception) { -1 }
                            if (written <= 0) break
                            lastSpeakerWriteAt = SystemClock.uptimeMillis()
                            pushRenderRef16k(item.pcm, off, written, item.rate)
                            off += written
                        }
                    }
                } finally {
                    writerRunning = false
                    abandonFocus()
                }
            }.apply {
                isDaemon = true
                name = "JarvisAudioOut"
                start()
            }
        }
    }

    fun playPcm(dataB64: String, rate: Int = DEFAULT_PLAY_RATE, mode: String? = null) {
        if (mode != null) audioMode = if (mode == MODE_ASSISTANT) MODE_ASSISTANT else MODE_COMM
        val pcm = try { Base64.decode(dataB64, Base64.DEFAULT) } catch (_: Exception) { return }
        if (pcm.isEmpty()) return
        val safeRate = rate.coerceIn(8_000, 48_000)
        synchronized(audioLock) { ensureAudioTrackLocked(safeRate) }
        startWriterIfNeeded()
        val chunk = PlaybackChunk(pcm, safeRate)
        if (!playbackQueue.offer(chunk)) {
            playbackQueue.poll()
            playbackQueue.offer(chunk)
        }
    }

    fun stopPlayback() {
        playbackQueue.clear()
        renderRefQueue.clear()
        renderAccumPos = 0
        lastSpeakerWriteAt = 0L
        abandonFocus()
        synchronized(audioLock) {
            val tr = audioTrack
            if (tr != null) {
                try { tr.pause(); tr.flush(); tr.play() } catch (_: Exception) {}
            }
        }
    }

    fun releasePlayback() {
        playbackQueue.clear()
        renderRefQueue.clear()
        renderAccumPos = 0
        lastSpeakerWriteAt = 0L
        abandonFocus()
        synchronized(audioLock) {
            writerRunning = false
            try { audioTrack?.stop(); audioTrack?.release() } catch (_: Exception) {}
            audioTrack = null
            audioTrackRate = 0
            audioTrackSessionId = AudioManager.AUDIO_SESSION_ID_GENERATE
        }
        if (!isCapturing) applySystemAudioMode(active = false)
    }

    fun startCapture(mode: String? = null): Boolean {
        if (mode != null) audioMode = if (mode == MODE_ASSISTANT) MODE_ASSISTANT else MODE_COMM
        if (capturing.getAndSet(true)) return true
        detectAudioRoute()
        applySystemAudioMode(active = true)

        val minBuf = AudioRecord.getMinBufferSize(CAPTURE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (minBuf <= 0) {
            capturing.set(false)
            return false
        }
        val recBufBytes = maxOf(minBuf, FRAME_SAMPLES_10MS * 2 * 8)
        val useComm = audioMode == MODE_COMM
        val source = if (useComm) MediaRecorder.AudioSource.VOICE_COMMUNICATION else MediaRecorder.AudioSource.MIC
        val recorder = try {
            AudioRecord(source, CAPTURE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, recBufBytes)
        } catch (e: SecurityException) {
            Log.e(TAG, "Mic permission missing", e)
            capturing.set(false)
            return false
        } catch (e: Exception) {
            Log.e(TAG, "AudioRecord init failed", e)
            capturing.set(false)
            return false
        }
        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
            try { recorder.release() } catch (_: Exception) {}
            capturing.set(false)
            return false
        }

        captureSessionId = recorder.audioSessionId
        // In Gemini Live comm mode, link OS hardware AEC + NS directly onto the shared audioSessionId.
        val hwAec = if (useComm && AcousticEchoCanceler.isAvailable()) {
            runCatching { AcousticEchoCanceler.create(captureSessionId)?.apply { enabled = true } }.getOrNull()
        } else null
        val hwNs = if (useComm && NoiseSuppressor.isAvailable()) {
            runCatching { NoiseSuppressor.create(captureSessionId)?.apply { enabled = true } }.getOrNull()
        } else null
        hwAecActive = hwAec?.enabled == true
        Log.i(TAG, "Capture started mode=$audioMode src=${if (useComm) "VOICE_COMM" else "MIC"} session=$captureSessionId hwAec=$hwAecActive")

        val t = Thread {
            try { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO) } catch (_: Exception) {}

            var cfgPtr = 0L; var envPtr = 0L; var facPtr = 0L
            var ecPtr = 0L; var renderBufPtr = 0L; var captureBufPtr = 0L
            var hasSwAec = false
            if (!useComm && Jni.loaded) {
                try {
                    cfgPtr = Jni.configCreateDefault()
                    Jni.configSetDelayDefaultDelay(cfgPtr, 20) // ~80 ms speaker->mic hint matching 80 ms buffer
                    Jni.configSetFilterInitialStateSeconds(cfgPtr, 0.25f)
                    Jni.configSetFilterConservativeInitialPhase(cfgPtr, false)
                    envPtr = Jni.environmentCreate()
                    facPtr = Jni.factoryCreateWithConfig(cfgPtr)
                    ecPtr = Jni.echoControlCreate(facPtr, envPtr, CAPTURE_RATE, 1, 1)
                    renderBufPtr = Jni.audioBufferCreate(CAPTURE_RATE, 1)
                    captureBufPtr = Jni.audioBufferCreate(CAPTURE_RATE, 1)
                    Jni.echoControlSetAudioBufferDelay(ecPtr, playbackBufferMs.coerceIn(40, 180))
                    hasSwAec = ecPtr != 0L && renderBufPtr != 0L && captureBufPtr != 0L
                } catch (e: Throwable) {
                    Log.w(TAG, "WebRTC AEC3 init failed", e)
                }
            }
            aecLoaded = Jni.loaded
            aecActive = if (useComm) hwAecActive else hasSwAec
            lastErleDb = 0f

            val rawShort = ShortArray(FRAME_SAMPLES_10MS)
            val capFloats = FloatArray(FRAME_SAMPLES_10MS)
            val outBytes = ByteArray(FRAME_SAMPLES_10MS * 2 * EMIT_FRAMES)
            var outFrames = 0
            var routeTick = 0
            var lastMetricLog = 0L
            var lastDelaySent = -1

            try {
                recorder.startRecording()
                isCapturing = true
                while (capturing.get()) {
                    var filled = 0
                    while (filled < FRAME_SAMPLES_10MS && capturing.get()) {
                        val n = recorder.read(rawShort, filled, FRAME_SAMPLES_10MS - filled)
                        if (n <= 0) break
                        filled += n
                    }
                    if (!capturing.get()) break
                    if (filled < FRAME_SAMPLES_10MS) continue

                    if ((routeTick++ % 150) == 0) {
                        val prevHs = headsetConnected
                        detectAudioRoute()
                        if (prevHs != headsetConnected) applySystemAudioMode(active = true)
                    }

                    val useSwAec = !useComm && hasSwAec && !headsetConnected
                    aecActive = if (headsetConnected) true else if (useComm) hwAecActive else useSwAec

                    val cleaned: FloatArray
                    if (useSwAec) {
                        val curDelay = playbackBufferMs.coerceIn(40, 180)
                        if (curDelay != lastDelaySent) {
                            Jni.echoControlSetAudioBufferDelay(ecPtr, curDelay)
                            lastDelaySent = curDelay
                        }
                        val refFrame = renderRefQueue.poll() ?: zeroFrame
                        Jni.audioBufferWriteChannel(renderBufPtr, 0, refFrame)
                        Jni.echoControlAnalyzeRender(ecPtr, renderBufPtr)
                        for (i in 0 until FRAME_SAMPLES_10MS) capFloats[i] = rawShort[i].toFloat()
                        Jni.audioBufferWriteChannel(captureBufPtr, 0, capFloats)
                        Jni.echoControlAnalyzeCapture(ecPtr, captureBufPtr)
                        Jni.echoControlProcessCapture(ecPtr, captureBufPtr, false)
                        cleaned = Jni.audioBufferReadChannel(captureBufPtr, 0)

                        val now = SystemClock.uptimeMillis()
                        if (isSpeakerActive() && now - lastMetricLog >= 1000L) {
                            lastMetricLog = now
                            runCatching {
                                val m = Jni.echoControlGetMetrics(ecPtr)
                                if (m.size >= 3) {
                                    lastErleDb = m[1].toFloat()
                                    lastMetrics = "ERL=${"%.1f".format(m[0])}dB ERLE=${"%.1f".format(m[1])}dB delay=${m[2].toInt()}ms q=${renderRefQueue.size}"
                                }
                            }
                        }
                    } else {
                        for (i in 0 until FRAME_SAMPLES_10MS) capFloats[i] = rawShort[i].toFloat()
                        cleaned = capFloats
                    }

                    val base = outFrames * FRAME_SAMPLES_10MS * 2
                    for (i in 0 until FRAME_SAMPLES_10MS) {
                        val s = cleaned[i].toInt().coerceIn(-32768, 32767)
                        outBytes[base + i * 2] = (s and 0xff).toByte()
                        outBytes[base + i * 2 + 1] = ((s ushr 8) and 0xff).toByte()
                    }
                    outFrames++
                    if (outFrames >= EMIT_FRAMES) {
                        var sumSq = 0.0
                        val totalSamples = FRAME_SAMPLES_10MS * EMIT_FRAMES
                        for (i in 0 until totalSamples) {
                            val lo = outBytes[i * 2].toInt() and 0xff
                            val hi = outBytes[i * 2 + 1].toInt()
                            val sample = ((hi shl 8) or lo).toShort().toDouble() / 32768.0
                            sumSq += sample * sample
                        }
                        val rms = sqrt(sumSq / totalSamples).toFloat()
                        val b64 = Base64.encodeToString(outBytes, Base64.NO_WRAP)
                        onMicChunk(b64, rms, isSpeakerActive(), aecActive, audioMode, lastErleDb)
                        outFrames = 0
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "Capture loop error", e)
            } finally {
                isCapturing = false
                aecActive = false
                hwAecActive = false
                captureSessionId = AudioManager.AUDIO_SESSION_ID_GENERATE
                try { recorder.stop() } catch (_: Exception) {}
                try { recorder.release() } catch (_: Exception) {}
                try { hwAec?.release() } catch (_: Exception) {}
                try { hwNs?.release() } catch (_: Exception) {}
                if (captureBufPtr != 0L) runCatching { Jni.audioBufferDestroy(captureBufPtr) }
                if (renderBufPtr != 0L) runCatching { Jni.audioBufferDestroy(renderBufPtr) }
                if (ecPtr != 0L) runCatching { Jni.echoControlDestroy(ecPtr) }
                if (facPtr != 0L) runCatching { Jni.factoryDestroy(facPtr) }
                if (envPtr != 0L) runCatching { Jni.environmentDestroy(envPtr) }
                if (cfgPtr != 0L) runCatching { Jni.configDestroy(cfgPtr) }
                applySystemAudioMode(active = false)
            }
        }.apply {
            isDaemon = true
            name = "JarvisAudioIn"
            start()
        }
        captureThread = t
        return true
    }

    fun stopCapture() {
        capturing.set(false)
        val t = captureThread
        captureThread = null
        if (t != null && t !== Thread.currentThread()) {
            try { t.join(700L) } catch (_: InterruptedException) {}
        }
        isCapturing = false
        aecActive = false
        hwAecActive = false
        applySystemAudioMode(active = false)
    }
}
