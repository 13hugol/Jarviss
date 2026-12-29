package com.hugol.jarvisphone

import android.app.assist.AssistStructure
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.VibrationEffect
import android.os.Vibrator
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import com.hugol.jarvisphone.ui.JarvisTheme
import com.hugol.jarvisphone.ui.LedAvatarView
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * True Android Default Digital Assistant service — mirrors default Google Gemini / "Hey Google" UX:
 * - Instant translucent LED-panel popup sheet over any app or lock screen (<120 ms, zero WebView)
 * - Soft summon chime + haptic (respects Silent/Vibrate mode)
 * - Automatic AssistContext capture (foreground app, web URL, redacted text nodes + Privacy Guard)
 * - Automatic Assist screenshot capture ("ASK SCREEN" chip & direct vision push into Gemini Live)
 * - Inline text composer, Mute toggle, Open App, and clean Close/back dismissal
 *
 * Note: Android restricts screen-off hardware DSP hotword (AlwaysOnHotwordDetector / CAPTURE_AUDIO_HOTWORD)
 * to privileged OEM/preinstalled apps; third-party assistants use VoiceInteractionService + screen-on WakeService.
 */
class JarvisVoiceInteractionService : VoiceInteractionService()

class JarvisVoiceInteractionSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle?): VoiceInteractionSession = JarvisVoiceInteractionSession(this)
}

class JarvisVoiceInteractionSession(private val ctx: Context) : VoiceInteractionSession(ctx), JarvisCoreBridge.Listener {
    private var orb: LedAvatarView? = null
    private var statusTv: TextView? = null
    private var contextBadge: TextView? = null
    private var captionTv: TextView? = null
    private var muteBtn: TextView? = null
    private var screenBtn: TextView? = null
    private var lastScreenJpeg: ByteArray? = null
    private var lastAssistContext: String = ""
    private var assistBlocked = false

    private fun dp(v: Int): Int = JarvisTheme.dp(ctx, v)

    override fun onCreate() {
        super.onCreate()
        runCatching {
            @Suppress("DEPRECATION")
            window?.window?.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                    WindowManager.LayoutParams.FLAG_DIM_BEHIND
            )
            window?.window?.setDimAmount(0.28f)
        }
    }

    override fun onCreateContentView(): View {
        JarvisCoreBridge.ensureInit(ctx)
        val cfg = JarvisCoreBridge.snapshot().optJSONObject("config") ?: JSONObject()
        val look = cfg.optString("look", "jarvis")
        val accent = JarvisTheme.accentForLook(look)
        val route = JarvisCoreBridge.audioEngine?.detectRoute()?.second ?: "speaker"
        val modeLbl = if (route != "speaker" || cfg.optString("audio_mode", "comm") == "assistant") "ASSISTANT AUDIO ($route)" else "HW AEC (speaker)"

        val card = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(14), dp(16), dp(16))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#F2071619"))
                cornerRadius = dp(24).toFloat()
                setStroke(dp(1), accent)
            }
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                setMargins(dp(10), dp(8), dp(10), dp(14))
            }
        }

        // Top row: orb + status + mode badge
        val topRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        orb = LedAvatarView(ctx).apply {
            setLook(look)
            setEco(cfg.optBoolean("battery_saver", true))
            setState("listening")
            layoutParams = LinearLayout.LayoutParams(dp(56), dp(56))
            setOnClickListener { toggleMute() }
        }
        val titleCol = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = dp(12)
            }
            statusTv = JarvisTheme.monoText(ctx, "Listening…", accent, 12.5f)
            contextBadge = JarvisTheme.monoText(ctx, modeLbl, JarvisTheme.DIM, 10f)
            addView(statusTv)
            addView(contextBadge)
        }
        val closeBtn = JarvisTheme.chip(ctx, "✕", JarvisTheme.DIM) { hide() }
        topRow.addView(orb)
        topRow.addView(titleCol)
        topRow.addView(closeBtn)
        card.addView(topRow)

        // Full caption area (scrollable so long answers never truncate; orb vanishes while caption is showing)
        val capScroll = android.widget.ScrollView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        }
        captionTv = TextView(ctx).apply {
            text = ""
            setTextColor(JarvisTheme.INK)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
            setPadding(0, dp(10), 0, dp(10))
            maxLines = 36
        }
        capScroll.addView(captionTv)
        card.addView(capScroll)

        // Action chips row
        val chips = JarvisTheme.row(ctx, 8)
        screenBtn = JarvisTheme.chip(ctx, "ASK SCREEN", accent) { sendScreenContext("What is on my screen? Summarize or help with it.") }.apply {
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = dp(6) }
        }
        muteBtn = JarvisTheme.chip(ctx, "MUTE", JarvisTheme.INK) { toggleMute() }.apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = dp(6) }
        }
        val openBtn = JarvisTheme.chip(ctx, "OPEN APP", JarvisTheme.INK) {
            runCatching {
                startAssistantActivity(Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            }.onFailure {
                runCatching { ctx.startActivity(Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)) }
            }
            hide()
        }
        chips.addView(screenBtn)
        chips.addView(muteBtn)
        chips.addView(openBtn)
        card.addView(chips)

        // Inline silent composer
        val comp = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val input = JarvisTheme.input(ctx, "Ask Jarvis…").apply {
            typeface = Typeface.MONOSPACE
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = dp(6) }
        }
        val sendBtn = JarvisTheme.pillButton(ctx, "SEND", true, accent) {
            val txt = input.text.toString().trim()
            if (txt.isEmpty()) return@pillButton
            input.setText("")
            sendScreenContext(txt)
        }
        comp.addView(input)
        comp.addView(sendBtn)
        card.addView(comp)

        return LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.BOTTOM
            setOnClickListener { hide() }
            addView(card.apply { isClickable = true })
        }
    }

    override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        JarvisCoreBridge.ensureInit(ctx)
        JarvisCoreBridge.addListener(this)
        lastScreenJpeg = null
        lastAssistContext = ""
        assistBlocked = false
        screenBtn?.visibility = View.GONE
        captionTv?.text = ""
        orb?.visibility = View.VISIBLE
        orb?.setState("listening")
        statusTv?.text = "Listening…"
        muteBtn?.text = "MUTE"
        JarvisCoreBridge.audioEngine?.micMuted = false

        // Gemini-like summon haptic + gentle chime (respects silent/vibrate ringer)
        runCatching {
            val vib = ctx.getSystemService(Vibrator::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vib?.vibrate(VibrationEffect.createOneShot(25L, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                @Suppress("DEPRECATION")
                vib?.vibrate(25L)
            }
        }
        JarvisCoreBridge.audioEngine?.playSummonChime()

        val key = SecretStore.get(ctx, "gemini_api_key").trim()
        if (key.isNotBlank()) {
            val ok = JarvisCoreBridge.startLive(ctx, key)
            if (!ok) statusTv?.text = "Could not start Live"
        } else {
            statusTv?.text = "Add Gemini key in Jarvis SET tab"
        }
    }

    override fun onHandleAssist(state: AssistState) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        val pkg = state.assistStructure?.activityComponent?.packageName.orEmpty()
        val webUrl = state.assistContent?.webUri?.toString().orEmpty()
        if (isSensitiveContext(pkg, webUrl)) {
            assistBlocked = true
            contextBadge?.text = "Privacy Guard blocked screen capture"
            return
        }
        val snippets = mutableListOf<String>()
        state.assistStructure?.let { collectText(it, snippets) }
        val ctxParts = mutableListOf<String>()
        if (pkg.isNotBlank()) ctxParts.add("App: $pkg")
        if (webUrl.isNotBlank()) ctxParts.add("URL: $webUrl")
        if (snippets.isNotEmpty()) ctxParts.add("Visible: " + snippets.take(18).joinToString(" | ").take(700))
        lastAssistContext = ctxParts.joinToString("\n")
        if (lastAssistContext.isNotBlank()) {
            screenBtn?.visibility = View.VISIBLE
            contextBadge?.text = pkg.substringAfterLast('.').ifEmpty { "Screen ready" } + " · ready"
        }
    }

    override fun onHandleScreenshot(screenshot: Bitmap?) {
        if (screenshot == null || assistBlocked) return
        runCatching {
            val maxDim = max(screenshot.width, screenshot.height).coerceAtLeast(1)
            val scale = minOf(1.0, 1024.0 / maxDim)
            val w = (screenshot.width * scale).roundToInt().coerceAtLeast(1)
            val h = (screenshot.height * scale).roundToInt().coerceAtLeast(1)
            val scaled = if (scale < 1.0) Bitmap.createScaledBitmap(screenshot, w, h, true) else screenshot
            val out = ByteArrayOutputStream()
            if (scaled.compress(Bitmap.CompressFormat.JPEG, 70, out)) {
                lastScreenJpeg = out.toByteArray()
                screenBtn?.visibility = View.VISIBLE
                if (JarvisCoreBridge.isLiveActive) {
                    JarvisCoreBridge.pushFrame(lastScreenJpeg!!)
                }
            }
            if (scaled !== screenshot) scaled.recycle()
        }
    }

    private fun isSensitiveContext(pkg: String, url: String): Boolean {
        val cfg = JarvisCoreBridge.snapshot().optJSONObject("config") ?: return false
        if (!cfg.optBoolean("privacy_enabled", true)) return false
        val hay = "$pkg $url".lowercase()
        val defaults = listOf("bitwarden", "1password", "keepass", "lastpass", "authenticator", "authy", "bank", "wallet", "paypal", "esewa", "khalti", "ime pay")
        if (defaults.any { hay.contains(it) }) return true
        val extra = cfg.optJSONArray("privacy_extra") ?: return false
        for (i in 0 until extra.length()) {
            val r = extra.optString(i).trim().lowercase()
            if (r.isNotEmpty() && hay.contains(r)) return true
        }
        return false
    }

    private fun collectText(structure: AssistStructure, out: MutableList<String>) {
        for (i in 0 until structure.windowNodeCount) {
            walkNode(structure.getWindowNodeAt(i).rootViewNode, out, 0)
            if (out.size >= 24) break
        }
    }

    private fun walkNode(node: AssistStructure.ViewNode?, out: MutableList<String>, depth: Int) {
        if (node == null || depth > 18 || out.size >= 24) return
        if (node.inputType and 0x00000080 != 0 || node.inputType and 0x000000e0 != 0) return // skip password inputs
        val txt = node.text?.toString()?.trim()?.take(80).orEmpty()
        if (txt.length >= 2 && out.none { it.equals(txt, true) }) out.add(txt)
        for (i in 0 until node.childCount) {
            if (out.size >= 24) break
            walkNode(node.getChildAt(i), out, depth + 1)
        }
    }

    private fun sendScreenContext(userPrompt: String) {
        lastScreenJpeg?.let { JarvisCoreBridge.pushFrame(it) }
        val payload = if (lastAssistContext.isNotBlank()) {
            "$userPrompt\n\n[Active screen context]\n$lastAssistContext"
        } else userPrompt
        JarvisCoreBridge.sendText(payload)
        captionTv?.text = "You: $userPrompt"
    }

    private fun toggleMute() {
        val eng = JarvisCoreBridge.audioEngine ?: return
        eng.micMuted = !eng.micMuted
        muteBtn?.text = if (eng.micMuted) "UNMUTE" else "MUTE"
        statusTv?.text = if (eng.micMuted) "Muted" else "Listening…"
        orb?.setState(if (eng.micMuted) "idle" else "listening")
    }

    override fun onHide() {
        JarvisCoreBridge.removeListener(this)
        JarvisCoreBridge.audioEngine?.micMuted = false
        if (JarvisCoreBridge.isLiveActive) JarvisCoreBridge.hangUp()
        lastScreenJpeg = null
        super.onHide()
    }

    override fun onEvent(kind: String, payload: JSONObject) {
        when (kind) {
            "status" -> {
                statusTv?.text = payload.optString("text", "Listening…")
                orb?.setState(payload.optString("state", "listening"))
            }
            "connected" -> {
                statusTv?.text = "Live · ${payload.optString("model")}"
                orb?.setState("listening")
                lastScreenJpeg?.let { JarvisCoreBridge.pushFrame(it) }
            }
            "caption" -> {
                val txt = payload.optString("text")
                val prefix = if (payload.optString("who") == "me") "You: " else ""
                captionTv?.text = prefix + txt
                if (payload.optString("who") == "jarvis" && txt.isNotBlank()) {
                    orb?.visibility = View.GONE
                }
            }
            "error" -> {
                statusTv?.text = payload.optString("message")
                orb?.setState("error")
            }
            "closed" -> hide()
        }
    }

    override fun onAudioOut(pcm: ByteArray, rate: Int) {
        orb?.setState("speaking")
        orb?.setEnergy(JarvisCoreBridge.audioEngine?.lastRms ?: 0.2f)
    }
}
