package com.hugol.jarvisphone

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.hugol.jarvisphone.ui.AbilitiesScreen
import com.hugol.jarvisphone.ui.HomeScreen
import com.hugol.jarvisphone.ui.JarvisTheme
import com.hugol.jarvisphone.ui.LedAvatarView
import com.hugol.jarvisphone.ui.MemoryScreen
import com.hugol.jarvisphone.ui.SettingsScreen
import com.hugol.jarvisphone.ui.TimelineScreen
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Thin zero-WebView native Kotlin host activity:
 * - Instant cold start (zero Chromium, zero JS bundle)
 * - Delegates UI to modular LED-panel screens under `ui/`
 * - Wires MediaProjection, Camera2, Wake/Call/Bridge services, JSON export/import, timers, shortcuts & Assistant intents.
 */
class MainActivity : AppCompatActivity(), JarvisCoreBridge.Listener {
    companion object {
        fun dispatchHangUp() {
            JarvisCoreBridge.hangUp()
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val bgPool = Executors.newSingleThreadExecutor()

    private lateinit var orbView: LedAvatarView
    private lateinit var titleTv: TextView
    private lateinit var statusTv: TextView
    private lateinit var callBtn: Button
    private lateinit var pageHost: FrameLayout
    private lateinit var navRow: LinearLayout

    private var currentTab = "home"
    private var homeRefs: HomeScreen.Refs? = null
    private val captionLines = mutableListOf<String>()
    private var lastMeter: JSONObject? = null
    private var pendingTextAfterConnect: String? = null
    private var pendingActionAfterPerm: String? = null

    private val timerTicker = object : Runnable {
        override fun run() {
            val done = JarvisCoreBridge.tickTimers()
            if (done.length() > 0) {
                for (i in 0 until done.length()) {
                    Toast.makeText(this@MainActivity, "Timer done: ${done.optString(i)}", Toast.LENGTH_LONG).show()
                }
            }
            if (currentTab == "home") {
                val refs = homeRefs
                if (refs != null) {
                    val snap = JarvisCoreBridge.snapshot()
                    val accent = JarvisTheme.accentForLook(snap.optJSONObject("config")?.optString("look"))
                    HomeScreen.populateTimers(this@MainActivity, refs.timersRow, snap.optJSONArray("timers") ?: JSONArray(), accent) {
                        showTab("home")
                    }
                }
            }
            mainHandler.postDelayed(this, 1000L)
        }
    }

    private val permLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { res ->
        when (pendingActionAfterPerm) {
            "cam" -> {
                pendingActionAfterPerm = null
                if (res[Manifest.permission.CAMERA] == true) {
                    JarvisCoreBridge.updateConfig(JSONObject().put("camera", true))
                    JarvisCoreBridge.syncVisionLoops(this)
                    showTab(currentTab)
                } else Toast.makeText(this, "Camera permission denied.", Toast.LENGTH_SHORT).show()
            }
            "wake" -> {
                pendingActionAfterPerm = null
                if (res[Manifest.permission.RECORD_AUDIO] == true) startWakeServiceNow()
                else Toast.makeText(this, "Microphone permission required for Hey Jarvis.", Toast.LENGTH_SHORT).show()
            }
            else -> {
                if (res[Manifest.permission.RECORD_AUDIO] == true) startLiveNow()
                else Toast.makeText(this, "Microphone permission required.", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private val screenCaptureLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        if (res.resultCode == Activity.RESULT_OK && res.data != null) {
            val i = Intent(this, CaptureService::class.java)
                .setAction(CaptureService.ACTION_START)
                .putExtra(CaptureService.EXTRA_RESULT_CODE, res.resultCode)
                .putExtra(CaptureService.EXTRA_DATA, res.data)
            ContextCompat.startForegroundService(this, i)
            JarvisCoreBridge.updateConfig(JSONObject().put("screen", true))
            JarvisCoreBridge.syncVisionLoops(this)
            Toast.makeText(this, "Screen vision ON.", Toast.LENGTH_SHORT).show()
        } else {
            JarvisCoreBridge.updateConfig(JSONObject().put("screen", false))
            Toast.makeText(this, "Screen sharing cancelled.", Toast.LENGTH_SHORT).show()
        }
        showTab(currentTab)
    }

    private val exportLauncher = registerForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri ->
        if (uri == null) return@registerForActivityResult
        runCatching {
            contentResolver.openOutputStream(uri)?.use { it.write(JarvisCoreBridge.exportJson().toByteArray(Charsets.UTF_8)) }
            Toast.makeText(this, "Backup exported.", Toast.LENGTH_SHORT).show()
        }.onFailure { Toast.makeText(this, "Export failed: ${it.message}", Toast.LENGTH_SHORT).show() }
    }

    private val importLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@registerForActivityResult
        runCatching {
            val raw = contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() }.orEmpty()
            val ok = JarvisCoreBridge.importJson(raw)
            Toast.makeText(this, if (ok) "Backup imported!" else "Invalid backup JSON.", Toast.LENGTH_SHORT).show()
            syncHeader()
            showTab(currentTab)
        }.onFailure { Toast.makeText(this, "Import failed: ${it.message}", Toast.LENGTH_SHORT).show() }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        JarvisCoreBridge.ensureInit(this)
        JarvisCoreBridge.addListener(this)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(JarvisTheme.BG)
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val b: Insets = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(b.left, b.top, b.right, b.bottom)
            WindowInsetsCompat.CONSUMED
        }

        // Top header bar
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            val p = JarvisTheme.dp(this@MainActivity, 10)
            setPadding(p, p, p, JarvisTheme.dp(this@MainActivity, 4))
        }
        orbView = LedAvatarView(this).apply {
            layoutParams = LinearLayout.LayoutParams(JarvisTheme.dp(this@MainActivity, 44), JarvisTheme.dp(this@MainActivity, 44))
            setOnClickListener { toggleCall() }
        }
        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = JarvisTheme.dp(this@MainActivity, 10)
            }
            titleTv = JarvisTheme.monoText(this@MainActivity, "JARVIS ${JarvisCoreBridge.version()}", JarvisTheme.ACCENT, 13f)
            statusTv = JarvisTheme.monoText(this@MainActivity, "Ready", JarvisTheme.DIM, 10.5f)
            addView(titleTv)
            addView(statusTv)
        }
        callBtn = JarvisTheme.pillButton(this, "CALL", true) { toggleCall() }
        head.addView(orbView); head.addView(titleCol); head.addView(callBtn)
        root.addView(head)

        pageHost = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
        }
        root.addView(pageHost)

        navRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setBackgroundColor(JarvisTheme.PANEL)
            val p = JarvisTheme.dp(this@MainActivity, 6)
            setPadding(p, p, p, p)
        }
        root.addView(navRow)
        setContentView(root)

        // Seed recent conversation lines once on boot
        val convos = JarvisCoreBridge.snapshot().optJSONArray("conversations")
        if (convos != null && captionLines.isEmpty()) {
            val start = (convos.length() - 16).coerceAtLeast(0)
            for (i in start until convos.length()) {
                val c = convos.optJSONObject(i) ?: continue
                val who = if (c.optString("role") == "me") "You" else "Jarvis"
                captionLines.add("$who: ${c.optString("text")}")
            }
        }

        syncHeader()
        showTab("home")
        ensureBridgeServiceIfPaired()
        val cfg = JarvisCoreBridge.snapshot().optJSONObject("config") ?: JSONObject()
        if (cfg.optBoolean("background_wake") && ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            startWakeServiceNow()
        }
        handleLaunchIntent(intent)
        mainHandler.postDelayed(timerTicker, 1000L)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleLaunchIntent(intent)
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(timerTicker)
        JarvisCoreBridge.removeListener(this)
        super.onDestroy()
    }

    private fun syncHeader() {
        val cfg = JarvisCoreBridge.snapshot().optJSONObject("config") ?: JSONObject()
        val look = cfg.optString("look", "jarvis")
        val accent = JarvisTheme.accentForLook(look)
        val lbl = JarvisTheme.LOOKS.firstOrNull { it.first == look }?.second ?: "JARVIS"
        titleTv.text = "$lbl ${JarvisCoreBridge.version()} · RUST"
        titleTv.setTextColor(accent)
        orbView.setLook(look)
        orbView.setEco(cfg.optBoolean("battery_saver", true))
        val keep = cfg.optBoolean("keep_awake", true) && JarvisCoreBridge.isLiveActive
        if (keep) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    private fun handleLaunchIntent(intent: Intent?) {
        if (intent == null) return
        val act = intent.getStringExtra("jarvis_action").orEmpty().ifEmpty {
            if (intent.action == Intent.ACTION_ASSIST || intent.action == Intent.ACTION_VOICE_COMMAND) "live" else ""
        }
        val utt = intent.getStringExtra("jarvis_utterance").orEmpty().trim()
        when (act) {
            "live" -> {
                showTab("home")
                if (utt.isNotEmpty()) sendTextToLive(utt)
                else if (!JarvisCoreBridge.isLiveActive) toggleCall()
            }
            "overlay" -> toggleOverlay()
            "abilities" -> showTab("abilities")
        }
    }

    private fun ensureBridgeServiceIfPaired() {
        val base = JarvisCoreBridge.snapshot().optJSONObject("config")?.optString("pc_bridge_url", "").orEmpty().trim()
        val tok = SecretStore.get(this, "pc_bridge_token").trim()
        if (base.isNotBlank() && tok.isNotBlank()) {
            if (!JarvisBridgeService.isRunning) {
                runCatching { ContextCompat.startForegroundService(this, Intent(this, JarvisBridgeService::class.java).setAction(JarvisBridgeService.ACTION_START)) }
            }
            bgPool.execute { JarvisCoreBridge.bridgeSync(base, tok) }
        }
    }

    private fun toggleCall() {
        if (JarvisCoreBridge.isLiveActive) {
            JarvisCoreBridge.hangUp()
            stopService(Intent(this, JarvisCallService::class.java))
            updateCallUi(false)
            return
        }
        val need = mutableListOf<String>()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.POST_NOTIFICATIONS)
        if (need.isNotEmpty()) {
            pendingActionAfterPerm = "call"
            permLauncher.launch(need.toTypedArray())
        } else startLiveNow()
    }

    private fun startLiveNow(micOptional: Boolean = false, modelOverride: String? = null) {
        val key = SecretStore.get(this, "gemini_api_key").trim()
        if (key.isBlank()) {
            Toast.makeText(this, "Add your Gemini API key in SET first.", Toast.LENGTH_SHORT).show()
            showTab("settings")
            return
        }
        if (!micOptional) {
            runCatching { ContextCompat.startForegroundService(this, Intent(this, JarvisCallService::class.java).setAction(JarvisCallService.ACTION_START)) }
        }
        val ok = JarvisCoreBridge.startLive(this, key, micOptional = micOptional, modelOverride = modelOverride)
        updateCallUi(ok)
    }

    private fun sendTextToLive(text: String) {
        captionLines.add("You: $text")
        homeRefs?.captionTv?.text = captionLines.takeLast(24).joinToString("\n\n")
        val cfg = JarvisCoreBridge.snapshot().optJSONObject("config") ?: JSONObject()
        val curModel = if (JarvisCoreBridge.isLiveActive) JarvisCoreBridge.lastActiveModel else cfg.optString("live_model", "gemini-4-live")
        if (JarvisCoreBridge.isLiveActive && curModel != "gemini-live-duplex-1") {
            JarvisCoreBridge.sendText(text)
            return
        }
        if (JarvisCoreBridge.isLiveActive && curModel == "gemini-live-duplex-1") {
            Toast.makeText(this, "Switching to Live 1 for text…", Toast.LENGTH_SHORT).show()
            JarvisCoreBridge.hangUp()
        }
        pendingTextAfterConnect = text
        val override = if (curModel == "gemini-live-duplex-1") "gemini-live-1" else null
        startLiveNow(micOptional = true, modelOverride = override)
    }

    private fun toggleCamera() {
        val cur = JarvisCoreBridge.snapshot().optJSONObject("config")?.optBoolean("camera") == true
        if (!cur && ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            pendingActionAfterPerm = "cam"
            permLauncher.launch(arrayOf(Manifest.permission.CAMERA))
            return
        }
        JarvisCoreBridge.updateConfig(JSONObject().put("camera", !cur))
        JarvisCoreBridge.syncVisionLoops(this)
        showTab(currentTab)
    }

    private fun toggleScreen() {
        if (CaptureService.isRunning) {
            stopService(Intent(this, CaptureService::class.java).setAction(CaptureService.ACTION_STOP))
            JarvisCoreBridge.updateConfig(JSONObject().put("screen", false))
            JarvisCoreBridge.syncVisionLoops(this)
            showTab(currentTab)
            return
        }
        val mpm = getSystemService(MediaProjectionManager::class.java)
        if (mpm != null) screenCaptureLauncher.launch(mpm.createScreenCaptureIntent())
    }

    private fun toggleOverlay() {
        if (!Settings.canDrawOverlays(this)) {
            runCatching { JarvisCoreBridge.deviceHands?.openSettings("overlay") }
            Toast.makeText(this, "Allow Display over other apps, then tap ORB again.", Toast.LENGTH_LONG).show()
            return
        }
        val act = if (JarvisOverlayService.isRunning) "hide" else "show"
        runCatching { JarvisCoreBridge.deviceHands?.overlayControl(act) }
        showTab(currentTab)
    }

    private fun toggleWake(enable: Boolean) {
        JarvisCoreBridge.updateConfig(JSONObject().put("background_wake", enable))
        if (!enable) {
            startService(Intent(this, JarvisWakeService::class.java).setAction(JarvisWakeService.ACTION_STOP))
            Toast.makeText(this, "Hey Jarvis listener stopped.", Toast.LENGTH_SHORT).show()
            showTab(currentTab)
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pendingActionAfterPerm = "wake"
            permLauncher.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
            return
        }
        startWakeServiceNow()
        showTab(currentTab)
    }

    private fun startWakeServiceNow() {
        val name = JarvisCoreBridge.snapshot().optJSONObject("config")?.optString("wake_name", "Jarvis").orEmpty().ifBlank { "Jarvis" }
        runCatching {
            ContextCompat.startForegroundService(
                this,
                Intent(this, JarvisWakeService::class.java)
                    .setAction(JarvisWakeService.ACTION_START)
                    .putExtra(JarvisWakeService.EXTRA_WAKE_NAME, name),
            )
        }
    }

    private fun replayWorkflow(steps: JSONArray) {
        Toast.makeText(this, "Running workflow (${steps.length()} steps)…", Toast.LENGTH_SHORT).show()
        bgPool.execute {
            val out = runCatching {
                JarvisCoreBridge.deviceHands?.runWorkflow(JSONObject().put("steps", steps).put("readAfter", false))
                    ?: "Hands unavailable"
            }.getOrElse { it.message ?: "Workflow failed" }
            mainHandler.post { Toast.makeText(this, out.take(180), Toast.LENGTH_LONG).show() }
        }
    }

    private fun updateCallUi(active: Boolean) {
        callBtn.text = if (active) "END" else "CALL"
        statusTv.text = if (active) "Connecting…" else "Ready"
        orbView.setState(if (active) "listening" else "idle")
        syncHeader()
        if (currentTab == "home") showTab("home")
    }

    override fun onEvent(kind: String, payload: JSONObject) {
        when (kind) {
            "status" -> { statusTv.text = payload.optString("text", "Ready"); orbView.setState(payload.optString("state", "idle")) }
            "connected" -> {
                val model = payload.optString("model")
                statusTv.text = "Live · $model"
                orbView.setState("listening")
                syncHeader()
                val pending = pendingTextAfterConnect
                pendingTextAfterConnect = null
                if (!pending.isNullOrBlank()) JarvisCoreBridge.sendText(pending)
                if (currentTab == "home") showTab("home")
            }
            "failover" -> {
                val msg = payload.optString("message", "Switching Live model…")
                statusTv.text = msg
                Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()
            }
            "caption" -> {
                val who = if (payload.optString("who") == "me") "You" else "Jarvis"
                val line = "$who: ${payload.optString("text")}"
                if (captionLines.isEmpty() || payload.optBoolean("done")) captionLines.add(line)
                else captionLines[captionLines.lastIndex] = line
                while (captionLines.size > 60) captionLines.removeAt(0)
                homeRefs?.captionTv?.text = captionLines.takeLast(24).joinToString("\n\n")
            }
            "tool" -> {
                val mark = if (payload.optBoolean("ok")) "✓" else "✕"
                captionLines.add("$mark ${payload.optString("name")}: ${payload.optString("output")}")
                homeRefs?.captionTv?.text = captionLines.takeLast(24).joinToString("\n\n")
            }
            "unconfirmedClaim" -> {
                if (payload.optBoolean("fallback")) {
                    captionLines.add("⚡ Claim guard: running it directly…")
                    while (captionLines.size > 60) captionLines.removeAt(0)
                    homeRefs?.captionTv?.text = captionLines.takeLast(24).joinToString("\n\n")
                }
            }
            "turnDone" -> {
                val m = payload.optJSONObject("meter")
                if (m != null) {
                    lastMeter = m
                    homeRefs?.meterTv?.text = HomeScreen.formatMeter(m, JarvisCoreBridge.lastActiveModel)
                }
                orbView.setState("listening")
            }
            "error" -> {
                val msg = payload.optString("message", "Error")
                statusTv.text = msg
                orbView.setState("error")
                stopService(Intent(this, JarvisCallService::class.java))
                updateCallUi(false)
                Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
            }
            "closed" -> {
                stopService(Intent(this, JarvisCallService::class.java))
                updateCallUi(false)
            }
        }
    }

    override fun onAudioOut(pcm: ByteArray, rate: Int) {
        orbView.setState("speaking")
        orbView.setEnergy(JarvisCoreBridge.audioEngine?.lastRms ?: 0.2f)
    }

    private fun renderNav() {
        val accent = JarvisTheme.accentForLook(JarvisCoreBridge.snapshot().optJSONObject("config")?.optString("look"))
        navRow.removeAllViews()
        val tabs = listOf("home" to "HOME", "abilities" to "CTRL", "memory" to "MEM", "timeline" to "LOG", "settings" to "SET")
        for ((id, lbl) in tabs) {
            navRow.addView(JarvisTheme.pillButton(this, lbl, currentTab == id, accent) { showTab(id) }.apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    setMargins(JarvisTheme.dp(this@MainActivity, 2), 0, JarvisTheme.dp(this@MainActivity, 2), 0)
                }
            })
        }
    }

    private fun showTab(id: String) {
        currentTab = id
        homeRefs = null
        renderNav()
        val scroll = ScrollView(this).apply { setBackgroundColor(JarvisTheme.BG) }
        val pad = JarvisTheme.dp(this, 12)
        val body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad, pad, pad) }
        val content = when (id) {
            "home" -> {
                val (view, refs) = HomeScreen.build(
                    ctx = this,
                    captionLines = captionLines,
                    lastMeter = lastMeter,
                    onToggleCall = { toggleCall() },
                    onToggleMute = {
                        val eng = JarvisCoreBridge.audioEngine
                        if (eng != null) eng.micMuted = !eng.micMuted
                        showTab("home")
                    },
                    onToggleCam = { toggleCamera() },
                    onToggleScreen = { toggleScreen() },
                    onToggleOverlay = { toggleOverlay() },
                    onToggleTorch = {
                        runCatching { JarvisCoreBridge.deviceHands?.setTorch(null) }.onFailure { Toast.makeText(this, it.message, Toast.LENGTH_SHORT).show() }
                        showTab("home")
                    },
                    onRunRoutine = { r ->
                        val msg = runCatching { JarvisCoreBridge.deviceHands?.runRoutine(r) ?: "Unavailable" }.getOrElse { it.message ?: "Error" }
                        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()
                        showTab("home")
                    },
                    onSendText = { txt -> sendTextToLive(txt) },
                    onNewChat = { captionLines.clear(); showTab("home") },
                    onRefresh = { syncHeader(); showTab("home") },
                )
                homeRefs = refs
                view
            }
            "abilities" -> AbilitiesScreen.build(
                ctx = this,
                onToggleOverlay = { toggleOverlay() },
                onStartBridge = { ensureBridgeServiceIfPaired() },
                onReplayWorkflow = { steps -> replayWorkflow(steps) },
                onRunPrompt = { prompt -> showTab("home"); sendTextToLive(prompt) },
                onRefresh = { showTab("abilities") },
            )
            "memory" -> MemoryScreen.build(
                ctx = this,
                onReplayWorkflow = { steps -> replayWorkflow(steps) },
                onRefresh = { showTab("memory") },
            )
            "timeline" -> TimelineScreen.build(this) { showTab("timeline") }
            else -> SettingsScreen.build(
                ctx = this,
                onToggleWake = { on -> toggleWake(on) },
                onToggleCam = { toggleCamera() },
                onToggleScreen = { toggleScreen() },
                onExportJson = { exportLauncher.launch("jarvis-backup.json") },
                onImportJson = { importLauncher.launch(arrayOf("application/json", "*/*")) },
                onClearHistory = {
                    captionLines.clear()
                    JarvisCoreBridge.clearHistory()
                    Toast.makeText(this, "History cleared.", Toast.LENGTH_SHORT).show()
                    showTab("settings")
                },
                onLookChanged = { look ->
                    syncHeader()
                    Toast.makeText(this, JarvisTheme.LOOK_QUIPS[look] ?: "Ready.", Toast.LENGTH_SHORT).show()
                },
                onRefresh = { syncHeader(); showTab("settings") },
            )
        }
        body.addView(content)
        scroll.addView(body)
        pageHost.removeAllViews()
        pageHost.addView(scroll)
    }
}
