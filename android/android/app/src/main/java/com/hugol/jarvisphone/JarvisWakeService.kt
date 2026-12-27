package com.hugol.jarvisphone

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.Locale
import kotlin.math.min

/**
 * Foreground on-device "Hey Jarvis" wake-word listener (foregroundServiceType="microphone").
 *
 * Uses Android's built-in SpeechRecognizer with EXTRA_PREFER_OFFLINE=true + partial results and the
 * exact same greeting + phonetic-alias WakeWord matcher as PC voice-win/src/wake.rs.
 *
 * Note: Android restricts hardware low-power screen-off hotword DSP (AlwaysOnHotwordDetector /
 * CAPTURE_AUDIO_HOTWORD) to privileged OEM/system apps, so this service pauses automatically when
 * the screen turns off (and during active Jarvis Live calls) to preserve battery and avoid mic conflicts.
 */
class JarvisWakeService : Service() {
    companion object {
        const val ACTION_START = "com.hugol.jarvisphone.WAKE_START"
        const val ACTION_STOP = "com.hugol.jarvisphone.WAKE_STOP"
        const val ACTION_PAUSE = "com.hugol.jarvisphone.WAKE_PAUSE"
        const val ACTION_RESUME = "com.hugol.jarvisphone.WAKE_RESUME"
        const val EXTRA_WAKE_NAME = "wake_name"
        private const val CHANNEL_ID = "jarvis_wake_listener"
        private const val NOTIFICATION_ID = 4

        @JvmField @Volatile var isRunning = false
        @JvmField @Volatile var isPaused = false
        @JvmField @Volatile var wakeName = "Jarvis"
        @JvmField @Volatile var lastStatus = "idle"

        private val GREETINGS = setOf("hey", "hi", "hay", "heya", "hiya", "ey", "eh", "ok", "okay")
        private val DEFAULT_ALIASES = setOf(
            "jarvis", "jervis", "jarvys", "jarvus", "jarves",
            "jarvish", "jarviz", "jarviss", "jarvies", "charvis", "garvis"
        )

        /** Matches PC wake.rs greeting + phonetic alias / edit-distance logic. Returns trailing command or null. */
        fun matchWakePhrase(rawText: String, targetName: String = wakeName): String? {
            val text = rawText.trim()
            if (text.isEmpty()) return null
            val cleanTarget = targetName.lowercase(Locale.US).filter { it.isLetter() }
            val isDefault = cleanTarget.isEmpty() || cleanTarget == "jarvis"
            val allowed = when {
                isDefault -> 1
                cleanTarget.length >= 8 -> 2
                cleanTarget.length >= 6 -> 1
                else -> 0
            }
            val toks = tokenize(text)
            if (toks.size < 2) return null
            for (i in 0 until toks.size - 1) {
                val g = toks[i]
                if (g.word !in GREETINGS) continue
                val before = if (i == 0) "" else text.substring(toks[i - 1].end, g.start)
                val atStart = i <= 2 || before.any { it == '.' || it == '?' || it == '!' }
                if (!atStart) continue
                val gap = text.substring(g.end, toks[i + 1].start)
                if (!gap.all { it == ' ' || it == ',' }) continue

                val cands = mutableListOf(Triple(toks[i + 1].word, toks[i + 1].end, allowed))
                if (i + 2 < toks.size) {
                    cands.add(Triple(toks[i + 1].word + toks[i + 2].word, toks[i + 2].end, allowed - 1))
                }
                for ((cand, endIdx, maxEdits) in cands) {
                    val aliasHit = isDefault && cand in DEFAULT_ALIASES
                    val d = if (aliasHit) 0 else if (isDefault) edits(cand, "jarvis") else edits(cand, cleanTarget)
                    val firstOk = aliasHit || (cand.firstOrNull() == (if (isDefault) 'j' else cleanTarget.firstOrNull()) &&
                        cand.length + 1 >= (if (isDefault) 6 else cleanTarget.length))
                    if (firstOk && d <= maxEdits) {
                        val rest = text.substring(endIdx).dropWhile { !it.isLetterOrDigit() }.trim()
                        return rest
                    }
                }
            }
            return null
        }

        private data class Tok(val word: String, val start: Int, val end: Int)

        private fun tokenize(text: String): List<Tok> {
            val out = mutableListOf<Tok>()
            var start = -1
            for (i in text.indices) {
                val c = text[i]
                val inWord = c.isLetterOrDigit() || ((c == '\'' || c == '\u2019') && start >= 0)
                if (inWord) {
                    if (start < 0) start = i
                } else if (start >= 0) {
                    val w = text.substring(start, i).lowercase(Locale.US).filter { it != '\'' && it != '\u2019' }
                    if (w.isNotEmpty()) out.add(Tok(w, start, i))
                    start = -1
                }
            }
            if (start >= 0) {
                val w = text.substring(start).lowercase(Locale.US).filter { it != '\'' && it != '\u2019' }
                if (w.isNotEmpty()) out.add(Tok(w, start, text.length))
            }
            return out
        }

        private fun edits(a: String, b: String): Int {
            if (a.isEmpty()) return b.length
            if (b.isEmpty()) return a.length
            var prev = IntArray(b.length + 1) { it }
            var cur = IntArray(b.length + 1)
            for (i in 1..a.length) {
                cur[0] = i
                for (j in 1..b.length) {
                    val cost = if (a[i - 1] == b[j - 1]) 0 else 1
                    cur[j] = min(min(prev[j] + 1, cur[j - 1] + 1), prev[j - 1] + cost)
                }
                val tmp = prev; prev = cur; cur = tmp
            }
            return prev[b.length]
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var recognizer: SpeechRecognizer? = null
    private var listenIntent: Intent? = null
    private var screenInteractive = true
    private var screenReceiverRegistered = false
    private var listening = false
    private var cooldownUntil = 0L
    private var restartToken = 0

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    screenInteractive = false
                    stopListeningNow()
                    lastStatus = "screen-off"
                }
                Intent.ACTION_SCREEN_ON, Intent.ACTION_USER_PRESENT -> {
                    screenInteractive = true
                    if (!isPaused && !JarvisCallService.isRunning) scheduleRestart(300L)
                }
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        intent?.getStringExtra(EXTRA_WAKE_NAME)?.trim()?.takeIf { it.isNotEmpty() }?.let { wakeName = it }
        when (intent?.action) {
            ACTION_STOP -> {
                isPaused = false
                isRunning = false
                lastStatus = "stopped"
                teardown()
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_PAUSE -> {
                isPaused = true
                lastStatus = "paused"
                main.post { stopListeningNow() }
                return START_NOT_STICKY
            }
            ACTION_RESUME -> {
                isPaused = false
                if (isRunning && screenInteractive && !JarvisCallService.isRunning) {
                    scheduleRestart(350L)
                }
                return START_NOT_STICKY
            }
        }

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            lastStatus = "no-mic-permission"
            stopSelf()
            return START_NOT_STICKY
        }
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            lastStatus = "no-recognizer"
            stopSelf()
            return START_NOT_STICKY
        }

        val notif = buildNotification()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                ServiceCompat.startForeground(this, NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            } else {
                startForeground(NOTIFICATION_ID, notif)
            }
        } catch (_: Exception) {
            lastStatus = "fgs-failed"
            stopSelf()
            return START_NOT_STICKY
        }

        isRunning = true
        isPaused = false
        val pm = getSystemService(PowerManager::class.java)
        screenInteractive = pm?.isInteractive ?: true
        if (!screenReceiverRegistered) {
            val f = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_USER_PRESENT)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(screenReceiver, f, Context.RECEIVER_NOT_EXPORTED)
            } else {
                registerReceiver(screenReceiver, f)
            }
            screenReceiverRegistered = true
        }
        main.post {
            initRecognizer()
            if (screenInteractive && !JarvisCallService.isRunning) startListeningNow()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        isPaused = false
        teardown()
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Keep running only if user left it active and screen interactive; release cleanly otherwise.
        super.onTaskRemoved(rootIntent)
    }

    private fun initRecognizer() {
        if (recognizer != null) return
        val sr = SpeechRecognizer.createSpeechRecognizer(this)
        sr.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) { lastStatus = "listening" }
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onEvent(eventType: Int, params: Bundle?) {}
            override fun onError(error: Int) {
                listening = false
                if (!isRunning || isPaused || !screenInteractive || JarvisCallService.isRunning) return
                val delay = when (error) {
                    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
                        lastStatus = "no-mic-permission"
                        stopSelf()
                        return
                    }
                    SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> 400L
                    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> 1800L
                    else -> 1500L
                }
                scheduleRestart(delay)
            }
            override fun onPartialResults(partialResults: Bundle?) {
                handleResults(partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION), isFinal = false)
            }
            override fun onResults(results: Bundle?) {
                listening = false
                val hit = handleResults(results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION), isFinal = true)
                if (!hit && isRunning && !isPaused && screenInteractive && !JarvisCallService.isRunning) {
                    scheduleRestart(350L)
                }
            }
        })
        recognizer = sr
        listenIntent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
            putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1200L)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 900L)
        }
    }

    private fun handleResults(list: List<String>?, isFinal: Boolean): Boolean {
        if (list.isNullOrEmpty()) return false
        if (System.currentTimeMillis() < cooldownUntil || isPaused || JarvisCallService.isRunning) return false
        for (phrase in list) {
            val rest = matchWakePhrase(phrase, wakeName) ?: continue
            // Avoid firing on bare "Hey Jarvis" partial if speaker is mid-sentence; wait briefly for final or command.
            if (!isFinal && rest.length < 3) continue
            triggerWake(rest)
            return true
        }
        return false
    }

    private fun triggerWake(utterance: String) {
        cooldownUntil = System.currentTimeMillis() + 2500L
        lastStatus = "triggered"
        stopListeningNow()
        try {
            val vib = getSystemService(Vibrator::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vib?.vibrate(VibrationEffect.createOneShot(35L, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                @Suppress("DEPRECATION")
                vib?.vibrate(35L)
            }
        } catch (_: Exception) {}
        val i = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            putExtra("jarvis_action", "live")
            if (utterance.isNotBlank()) putExtra("jarvis_utterance", utterance)
        }
        try { startActivity(i) } catch (_: Exception) {}
    }

    private fun startListeningNow() {
        if (!isRunning || isPaused || !screenInteractive || JarvisCallService.isRunning || listening) return
        val sr = recognizer ?: run { initRecognizer(); recognizer } ?: return
        val intent = listenIntent ?: return
        try {
            listening = true
            lastStatus = "listening"
            sr.startListening(intent)
        } catch (_: Exception) {
            listening = false
            scheduleRestart(2000L)
        }
    }

    private fun stopListeningNow() {
        restartToken++
        if (!listening) return
        listening = false
        try { recognizer?.cancel() } catch (_: Exception) {}
    }

    private fun scheduleRestart(delayMs: Long) {
        val tok = ++restartToken
        main.postDelayed({
            if (tok != restartToken || !isRunning || isPaused || !screenInteractive || JarvisCallService.isRunning) return@postDelayed
            startListeningNow()
        }, delayMs)
    }

    private fun teardown() {
        main.post {
            stopListeningNow()
            try { recognizer?.destroy() } catch (_: Exception) {}
            recognizer = null
            if (screenReceiverRegistered) {
                try { unregisterReceiver(screenReceiver) } catch (_: Exception) {}
                screenReceiverRegistered = false
            }
        }
    }

    private fun buildNotification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm?.getNotificationChannel(CHANNEL_ID) == null) {
            nm?.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Hey Jarvis wake listener", NotificationManager.IMPORTANCE_MIN).apply {
                    setShowBadge(false)
                    enableVibration(false)
                    enableLights(false)
                    setSound(null, null)
                }
            )
        }
        val openPi = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopPi = PendingIntent.getService(
            this, 1, Intent(this, JarvisWakeService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Listening for \"Hey $wakeName\"")
            .setContentText("On-device wake listener · pauses when screen is off or in call")
            .setContentIntent(openPi)
            .addAction(0, "Stop", stopPi)
            .setOngoing(true)
            .build()
    }
}
