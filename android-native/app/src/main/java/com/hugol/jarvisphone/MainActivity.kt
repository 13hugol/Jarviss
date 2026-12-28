package com.hugol.jarvisphone

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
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
import com.hugol.jarvisphone.ui.JarvisTheme
import com.hugol.jarvisphone.ui.LedAvatarView
import org.json.JSONArray
import org.json.JSONObject

/**
 * Zero-WebView native Kotlin MainActivity:
 * - Instant cold start (<200 ms, no Chromium, no Capacitor, no JS bundle)
 * - Direct LED-panel tabs: Home, Console, Abilities, Memory, Timeline, Settings
 * - Handles ACTION_ASSIST / VOICE_COMMAND / shortcuts.xml on frame 1
 */
class MainActivity : AppCompatActivity(), JarvisCoreBridge.Listener {
    companion object {
        fun dispatchHangUp() {
            JarvisCoreBridge.hangUp()
        }
    }

    private lateinit var orbView: LedAvatarView
    private lateinit var statusTv: TextView
    private lateinit var callBtn: Button
    private lateinit var pageHost: FrameLayout
    private lateinit var navRow: LinearLayout
    private var currentTab = "home"
    private var captionLines = mutableListOf<String>()
    private var captionTv: TextView? = null
    private var meterTv: TextView? = null

    private val permLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        if (it[Manifest.permission.RECORD_AUDIO] == true) startLiveNow()
        else Toast.makeText(this, "Microphone permission required.", Toast.LENGTH_SHORT).show()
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
            val p = JarvisTheme.dp(this@MainActivity, 12)
            setPadding(p, p, p, JarvisTheme.dp(this@MainActivity, 6))
        }
        orbView = LedAvatarView(this).apply {
            layoutParams = LinearLayout.LayoutParams(JarvisTheme.dp(this@MainActivity, 44), JarvisTheme.dp(this@MainActivity, 44))
        }
        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = JarvisTheme.dp(this@MainActivity, 10)
            }
            addView(JarvisTheme.monoText(this@MainActivity, "JARVIS ${JarvisCoreBridge.version()} · RUST NATIVE", JarvisTheme.ACCENT, 13f))
            statusTv = JarvisTheme.monoText(this@MainActivity, "Ready", JarvisTheme.DIM, 11f)
            addView(statusTv)
        }
        callBtn = JarvisTheme.pillButton(this, "CALL", true) { toggleCall() }
        head.addView(orbView); head.addView(titleCol); head.addView(callBtn)
        root.addView(head)

        // Page container
        pageHost = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
        }
        root.addView(pageHost)

        // Bottom nav
        navRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setBackgroundColor(JarvisTheme.PANEL)
            val p = JarvisTheme.dp(this@MainActivity, 6)
            setPadding(p, p, p, p)
        }
        root.addView(navRow)
        setContentView(root)

        renderNav()
        showTab("home")
        ensureBridgeServiceIfPaired()
        handleLaunchIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleLaunchIntent(intent)
    }

    override fun onDestroy() {
        JarvisCoreBridge.removeListener(this)
        super.onDestroy()
    }

    private fun handleLaunchIntent(intent: Intent?) {
        if (intent == null) return
        val act = intent.getStringExtra("jarvis_action").orEmpty().ifEmpty {
            if (intent.action == Intent.ACTION_ASSIST || intent.action == Intent.ACTION_VOICE_COMMAND) "live" else ""
        }
        when (act) {
            "live" -> { showTab("home"); if (!JarvisCoreBridge.isLiveActive) toggleCall() }
            "overlay" -> runCatching { JarvisCoreBridge.deviceHands?.executePcAction("overlay", JSONObject().put("action", "show")) }
            "abilities" -> showTab("abilities")
        }
    }

    private fun ensureBridgeServiceIfPaired() {
        val base = JarvisCoreBridge.snapshot().optJSONObject("config")?.optString("pc_bridge_url", "").orEmpty()
        val tok = SecretStore.get(this, "pc_bridge_token")
        if (base.isNotBlank() && tok.isNotBlank() && !JarvisBridgeService.isRunning) {
            runCatching { ContextCompat.startForegroundService(this, Intent(this, JarvisBridgeService::class.java).setAction(JarvisBridgeService.ACTION_START)) }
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
        if (need.isNotEmpty()) permLauncher.launch(need.toTypedArray()) else startLiveNow()
    }

    private fun startLiveNow() {
        val key = SecretStore.get(this, "gemini_api_key")
        if (key.isBlank()) {
            Toast.makeText(this, "Add your Gemini API key in Settings first.", Toast.LENGTH_SHORT).show()
            showTab("settings")
            return
        }
        runCatching { ContextCompat.startForegroundService(this, Intent(this, JarvisCallService::class.java).setAction(JarvisCallService.ACTION_START)) }
        JarvisCoreBridge.startLive(this, key)
        updateCallUi(true)
    }

    private fun updateCallUi(active: Boolean) {
        callBtn.text = if (active) "END" else "CALL"
        statusTv.text = if (active) "Connecting…" else "Ready"
        orbView.setState(if (active) "listening" else "idle")
    }

    override fun onEvent(kind: String, payload: JSONObject) {
        when (kind) {
            "status" -> { statusTv.text = payload.optString("text", "Ready"); orbView.setState(payload.optString("state", "idle")) }
            "connected" -> { statusTv.text = "Live · ${payload.optString("model")}"; orbView.setState("listening"); updateCallUi(true) }
            "caption" -> {
                val who = if (payload.optString("who") == "me") "You" else "Jarvis"
                val line = "$who: ${payload.optString("text")}"
                if (captionLines.isEmpty() || payload.optBoolean("done")) captionLines.add(line)
                else captionLines[captionLines.lastIndex] = line
                while (captionLines.size > 60) captionLines.removeAt(0)
                captionTv?.text = captionLines.takeLast(12).joinToString("\n\n")
            }
            "tool" -> {
                val mark = if (payload.optBoolean("ok")) "✓" else "✕"
                captionLines.add("$mark ${payload.optString("name")}: ${payload.optString("output")}")
                captionTv?.text = captionLines.takeLast(12).joinToString("\n\n")
            }
            "turnDone" -> {
                val m = payload.optJSONObject("meter")
                if (m != null) meterTv?.text = "${m.optString("model")} · ${m.optInt("elapsedSec")}s · tools ${m.optInt("toolsOk")}✓/${m.optInt("toolsErr")}✕"
                orbView.setState("listening")
            }
            "error" -> {
                statusTv.text = payload.optString("message", "Error")
                orbView.setState("error")
                updateCallUi(false)
                Toast.makeText(this, statusTv.text, Toast.LENGTH_LONG).show()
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
        navRow.removeAllViews()
        val tabs = listOf("home" to "HOME", "abilities" to "CTRL", "memory" to "MEM", "timeline" to "LOG", "settings" to "SET")
        for ((id, lbl) in tabs) {
            navRow.addView(JarvisTheme.pillButton(this, lbl, currentTab == id) { showTab(id) }.apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    setMargins(JarvisTheme.dp(this@MainActivity, 2), 0, JarvisTheme.dp(this@MainActivity, 2), 0)
                }
            })
        }
    }

    private fun showTab(id: String) {
        currentTab = id
        renderNav()
        val scroll = ScrollView(this).apply { setBackgroundColor(JarvisTheme.BG) }
        val pad = JarvisTheme.dp(this, 14)
        val body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad, pad, pad) }
        when (id) {
            "home" -> buildHome(body)
            "abilities" -> buildAbilities(body)
            "memory" -> buildMemory(body)
            "timeline" -> buildTimeline(body)
            "settings" -> buildSettings(body)
        }
        scroll.addView(body)
        pageHost.removeAllViews()
        pageHost.addView(scroll)
    }

    private fun buildHome(body: LinearLayout) {
        val cfg = JarvisCoreBridge.snapshot().optJSONObject("config") ?: JSONObject()
        val activeModel = cfg.optString("live_model", "gemini-4-live")
        body.addView(JarvisTheme.card(this).apply {
            addView(JarvisTheme.heading(this@MainActivity, "Live Model", "Zero Chromium · Rust core · direct ByteBuffer audio"))
            val row = LinearLayout(this@MainActivity).apply { orientation = LinearLayout.HORIZONTAL }
            for ((mId, label) in listOf("gemini-4-live" to "4 LIVE", "gemini-live-1" to "LIVE 1", "gemini-live-duplex-1" to "DUPLEX")) {
                row.addView(JarvisTheme.pillButton(this@MainActivity, label, activeModel == mId) {
                    JarvisCoreBridge.updateConfig(JSONObject().put("live_model", mId))
                    showTab("home")
                }.apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                        setMargins(JarvisTheme.dp(this@MainActivity, 3), 0, JarvisTheme.dp(this@MainActivity, 3), 0)
                    }
                })
            }
            addView(row)
            meterTv = JarvisTheme.monoText(this@MainActivity, "", JarvisTheme.DIM, 11f).apply { setPadding(0, JarvisTheme.dp(this@MainActivity, 8), 0, 0) }
            addView(meterTv)
        })
        body.addView(JarvisTheme.card(this).apply {
            addView(JarvisTheme.heading(this@MainActivity, "Console", "Live captions & tool confirmations"))
            captionTv = JarvisTheme.monoText(this@MainActivity, if (captionLines.isEmpty()) "Tap CALL or type below." else captionLines.takeLast(12).joinToString("\n\n"), JarvisTheme.INK, 12f)
            addView(captionTv)
            val sendRow = LinearLayout(this@MainActivity).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, JarvisTheme.dp(this@MainActivity, 10), 0, 0) }
            val input = EditText(this@MainActivity).apply {
                hint = "Message Jarvis…"
                setTextColor(JarvisTheme.INK); setHintTextColor(JarvisTheme.DIM)
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val send = JarvisTheme.pillButton(this@MainActivity, "SEND", true) {
                val txt = input.text.toString().trim()
                if (txt.isNotEmpty()) { input.setText(""); JarvisCoreBridge.sendText(txt) }
            }
            sendRow.addView(input); sendRow.addView(send); addView(sendRow)
        })
    }

    private fun buildAbilities(body: LinearLayout) {
        val info = JarvisCoreBridge.deviceHands?.deviceInfo() ?: JSONObject()
        body.addView(JarvisTheme.card(this).apply {
            addView(JarvisTheme.heading(this@MainActivity, "Device Controls", "Native Kotlin hands & system access"))
            for ((k, label, panel) in listOf(
                Triple("accessibility", "Accessibility Control", "accessibility"),
                Triple("overlay", "Floating Orb Overlay", "overlay"),
                Triple("notifications", "Notification Access", "notifications"),
                Triple("writeSettings", "Write Settings", "write_settings"),
                Triple("usageStats", "Usage Access", "usage_access"),
            )) {
                val on = info.optBoolean(k)
                addView(JarvisTheme.toggleRow(this@MainActivity, label, if (on) "ON" else "Tap to enable in Android Settings", on) {
                    runCatching { JarvisCoreBridge.deviceHands?.openSettings(panel) }
                })
            }
            addView(JarvisTheme.pillButton(this@MainActivity, "Set as Default Assistant") {
                runCatching { JarvisCoreBridge.deviceHands?.openSettings("assistant") }
            })
        })
        body.addView(JarvisTheme.card(this).apply {
            addView(JarvisTheme.heading(this@MainActivity, "PC Bridge (Doze-safe Service)", if (JarvisBridgeService.isRunning) "Running in background" else "Stopped"))
            val urlIn = EditText(this@MainActivity).apply {
                hint = "https://<your-pc>.ts.net/jarvis"
                setText(JarvisCoreBridge.snapshot().optJSONObject("config")?.optString("pc_bridge_url", ""))
                setTextColor(JarvisTheme.INK); setHintTextColor(JarvisTheme.DIM)
            }
            val tokIn = EditText(this@MainActivity).apply {
                hint = "PC Bridge Bearer token"
                setText(SecretStore.get(this@MainActivity, "pc_bridge_token"))
                setTextColor(JarvisTheme.INK); setHintTextColor(JarvisTheme.DIM)
            }
            addView(urlIn); addView(tokIn)
            addView(JarvisTheme.pillButton(this@MainActivity, "SAVE & START BRIDGE", true) {
                JarvisCoreBridge.updateConfig(JSONObject().put("pc_bridge_url", urlIn.text.toString().trim()))
                SecretStore.put(this@MainActivity, "pc_bridge_token", tokIn.text.toString().trim())
                ensureBridgeServiceIfPaired()
                Toast.makeText(this@MainActivity, "Bridge saved.", Toast.LENGTH_SHORT).show()
                showTab("abilities")
            })
        })
    }

    private fun buildMemory(body: LinearLayout) {
        val snap = JarvisCoreBridge.snapshot()
        for ((key, title) in listOf("flows" to "Flows", "facts" to "Facts", "commitments" to "Reminders", "snippets" to "Snippets", "notes" to "Notes", "timers" to "Timers")) {
            val arr = snap.optJSONArray(key) ?: JSONArray()
            body.addView(JarvisTheme.card(this).apply {
                addView(JarvisTheme.heading(this@MainActivity, "$title (${arr.length()})"))
                val lines = (0 until minOf(arr.length(), 8)).map { i ->
                    val o = arr.optJSONObject(i) ?: JSONObject()
                    "• " + o.optString("title").ifEmpty { o.optString("label") }.ifEmpty { o.optString("text").take(80) }
                }
                addView(JarvisTheme.monoText(this@MainActivity, if (lines.isEmpty()) "(empty)" else lines.joinToString("\n"), JarvisTheme.DIM, 11f))
            })
        }
    }

    private fun buildTimeline(body: LinearLayout) {
        val arr = JarvisCoreBridge.snapshot().optJSONArray("timeline") ?: JSONArray()
        body.addView(JarvisTheme.card(this).apply {
            addView(JarvisTheme.heading(this@MainActivity, "Action Timeline (${arr.length()})", "Recent Rust & Android tool actions"))
            val text = (0 until minOf(arr.length(), 25)).joinToString("\n") { i ->
                val o = arr.optJSONObject(i) ?: JSONObject()
                "${if (o.optBoolean("ok")) "✓" else "✕"} [${o.optString("device")}] ${o.optString("action")} (${o.optInt("ms")}ms) ${o.optString("detail").take(60)}"
            }.ifEmpty { "No actions recorded yet." }
            addView(JarvisTheme.monoText(this@MainActivity, text, JarvisTheme.INK, 11f))
        })
    }

    private fun buildSettings(body: LinearLayout) {
        val cfg = JarvisCoreBridge.snapshot().optJSONObject("config") ?: JSONObject()
        body.addView(JarvisTheme.card(this).apply {
            addView(JarvisTheme.heading(this@MainActivity, "Gemini API Key", "Encrypted in Android KeyStore (AES-256-GCM)"))
            val keyIn = EditText(this@MainActivity).apply {
                hint = "AIza..."
                setText(SecretStore.get(this@MainActivity, "gemini_api_key"))
                setTextColor(JarvisTheme.INK); setHintTextColor(JarvisTheme.DIM)
            }
            addView(keyIn)
            addView(JarvisTheme.pillButton(this@MainActivity, "SAVE KEY", true) {
                SecretStore.put(this@MainActivity, "gemini_api_key", keyIn.text.toString().trim())
                Toast.makeText(this@MainActivity, "Key saved securely.", Toast.LENGTH_SHORT).show()
            })
        })
        body.addView(JarvisTheme.card(this).apply {
            addView(JarvisTheme.heading(this@MainActivity, "Audio & Vision", "Google Gemini Live native pipeline"))
            addView(JarvisTheme.toggleRow(this@MainActivity, "Gemini Live HW AEC", "ON = MODE_IN_COMMUNICATION + shared session AEC (zero echo). OFF = non-call mode.", cfg.optString("audio_mode", "comm") != "assistant") { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("audio_mode", if (on) "comm" else "assistant"))
            })
            addView(JarvisTheme.toggleRow(this@MainActivity, "Proactive video", "Speak briefly on meaningful screen/camera changes.", cfg.optBoolean("proactive_video")) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("proactive_video", on))
            })
            addView(JarvisTheme.toggleRow(this@MainActivity, "Auto model failover", "Switch Live model automatically on 429/quota.", cfg.optBoolean("auto_switch_model", true)) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("auto_switch_model", on))
            })
            addView(JarvisTheme.toggleRow(this@MainActivity, "Privacy Guard", "Block sensitive password/banking screens.", cfg.optBoolean("privacy_enabled", true)) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("privacy_enabled", on))
            })
        })
    }
}
