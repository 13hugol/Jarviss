package com.hugol.jarvisphone.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.view.Gravity
import android.view.View
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.LinearLayout
import android.widget.Spinner
import android.widget.Toast
import com.hugol.jarvisphone.CaptureService
import com.hugol.jarvisphone.JarvisCoreBridge
import com.hugol.jarvisphone.JarvisWakeService
import com.hugol.jarvisphone.SecretStore
import org.json.JSONObject

/**
 * Full Settings screen matching PC/Android parity:
 * KeyStore API key, all 4 Live models + cooldowns + thinking depth, 6 Looks w/ live avatars,
 * Voice picker + target lang, HW AEC audio mode, Barge-in w/ live route, Camera/Screen/Proactive video,
 * Background "Hey Jarvis" wake service + live status + noise gate, Eco mode, Export/Import JSON, Diagnostics, Clear History.
 */
object SettingsScreen {
    private var showApiKey = false

    fun build(
        ctx: Context,
        onToggleWake: (Boolean) -> Unit,
        onToggleCam: () -> Unit,
        onToggleScreen: () -> Unit,
        onExportJson: () -> Unit,
        onImportJson: () -> Unit,
        onClearHistory: () -> Unit,
        onLookChanged: (String) -> Unit,
        onRefresh: () -> Unit,
    ): LinearLayout {
        val snap = JarvisCoreBridge.snapshot()
        val cfg = snap.optJSONObject("config") ?: JSONObject()
        val look = cfg.optString("look", "jarvis")
        val accent = JarvisTheme.accentForLook(look)
        val activeModel = cfg.optString("live_model", "gemini-4-live")
        val eco = cfg.optBoolean("battery_saver", true)
        val cooldowns = cfg.optJSONObject("model_cooldowns") ?: JSONObject()
        val nowMs = System.currentTimeMillis()
        val root = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }

        // 1. Gemini API Key (KeyStore)
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Gemini API Key", "Encrypted in Android KeyStore (AES-256-GCM)", accent))
            val keyIn = JarvisTheme.input(ctx, "AIza…", SecretStore.get(ctx, "gemini_api_key"), password = !showApiKey)
            val row = JarvisTheme.row(ctx, 4)
            row.addView(keyIn.apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 6) } })
            row.addView(JarvisTheme.pillButton(ctx, if (showApiKey) "HIDE" else "SHOW", false, accent) {
                showApiKey = !showApiKey; onRefresh()
            })
            addView(row)
            val saveRow = JarvisTheme.row(ctx, 4)
            saveRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "SAVE KEY", true, accent) {
                SecretStore.put(ctx, "gemini_api_key", keyIn.text.toString().trim())
                Toast.makeText(ctx, "Key saved in KeyStore.", Toast.LENGTH_SHORT).show()
            }, 2))
            saveRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.dangerBtn(ctx, "CLEAR KEY") {
                SecretStore.put(ctx, "gemini_api_key", "")
                keyIn.setText("")
                Toast.makeText(ctx, "Key cleared.", Toast.LENGTH_SHORT).show()
            }, 2))
            addView(saveRow)
            addView(JarvisTheme.toggleRow(ctx, "Remember on this phone", "Disable to forget key across restarts.", cfg.optBoolean("remember_key", true)) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("remember_key", on))
            })
        })

        // 2. Live Model, Cooldowns & Thinking Depth
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Live Model & Reasoning", "Live-to-Live only · automatic quota failover", accent))
            for ((mId, short, why) in JarvisTheme.LIVE_MODELS) {
                val cd = (cooldowns.optLong(mId, 0L) - nowMs).coerceAtLeast(0L)
                val badge = if (cd > 0L) "WAIT ${JarvisTheme.fmtCooldown(cd)}" else "READY"
                val on = activeModel == mId
                val r = JarvisTheme.row(ctx, 6)
                r.addView(LinearLayout(ctx).apply {
                    orientation = LinearLayout.VERTICAL
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 6) }
                    addView(JarvisTheme.monoText(ctx, "${if (on) "●" else "○"} $short  [$badge]", if (on) accent else JarvisTheme.INK, 11.5f))
                    addView(JarvisTheme.monoText(ctx, why, JarvisTheme.DIM, 10f))
                })
                r.addView(JarvisTheme.pillButton(ctx, if (on) "ACTIVE" else "USE", on, accent) {
                    JarvisCoreBridge.updateConfig(JSONObject().put("live_model", mId))
                    onRefresh()
                })
                addView(r)
            }
            addView(JarvisTheme.toggleRow(ctx, "Auto-switch on 429/quota", "Automatically hops to the next healthy Live model.", cfg.optBoolean("auto_switch_model", true)) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("auto_switch_model", on))
            })
            addView(JarvisTheme.pillButton(ctx, "RESET COOLDOWNS", false, accent) {
                JarvisCoreBridge.clearCooldowns()
                Toast.makeText(ctx, "Cooldowns reset.", Toast.LENGTH_SHORT).show()
                onRefresh()
            })
            addView(JarvisTheme.monoText(ctx, "Reasoning depth", JarvisTheme.DIM, 11f).apply { setPadding(0, JarvisTheme.dp(ctx, 8), 0, JarvisTheme.dp(ctx, 4)) })
            val curThink = cfg.optString("live_thinking", "minimal")
            val thRow = JarvisTheme.row(ctx, 0)
            for (lvl in listOf("minimal", "low", "medium", "high")) {
                thRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, lvl.uppercase(), curThink == lvl, accent) {
                    JarvisCoreBridge.updateConfig(JSONObject().put("live_thinking", lvl))
                    onRefresh()
                }, 2))
            }
            addView(thRow)
        })

        // 3. Appearance (All 6 Looks)
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Persona & Look", "Each look sets its own dot-matrix avatar, persona & default voice", accent))
            for (chunk in JarvisTheme.LOOKS.chunked(3)) {
                val r = JarvisTheme.row(ctx, 6)
                for ((id, lbl) in chunk) {
                    val col = LinearLayout(ctx).apply {
                        orientation = LinearLayout.VERTICAL
                        gravity = Gravity.CENTER_HORIZONTAL
                        setPadding(0, JarvisTheme.dp(ctx, 4), 0, JarvisTheme.dp(ctx, 4))
                        setOnClickListener {
                            val defVoice = JarvisTheme.LOOK_DEFAULT_VOICE[id] ?: "Kore"
                            JarvisCoreBridge.updateConfig(JSONObject().put("look", id).put("live_voice", defVoice))
                            onLookChanged(id)
                            onRefresh()
                        }
                    }
                    val av = LedAvatarView(ctx).apply {
                        setLook(id)
                        setEco(eco)
                        setState(if (look == id) "listening" else "idle")
                        layoutParams = LinearLayout.LayoutParams(JarvisTheme.dp(ctx, 56), JarvisTheme.dp(ctx, 56))
                    }
                    col.addView(av)
                    col.addView(JarvisTheme.monoText(ctx, lbl, if (look == id) JarvisTheme.accentForLook(id) else JarvisTheme.DIM, 10.5f))
                    r.addView(JarvisTheme.equalWeight(ctx, col, 2))
                }
                addView(r)
            }
            addView(JarvisTheme.monoText(ctx, "Personality tone", JarvisTheme.DIM, 11f).apply { setPadding(0, JarvisTheme.dp(ctx, 8), 0, JarvisTheme.dp(ctx, 2)) })
            addView(JarvisTheme.monoText(ctx, "Blunt: rude, sarcastic, rough/slurred slang & occasional mild swearing (no slurs/hate speech).", JarvisTheme.DIM, 9.5f).apply { setPadding(0, 0, 0, JarvisTheme.dp(ctx, 4)) })
            val curTone = cfg.optString("tone", "default")
            val toneRow = JarvisTheme.row(ctx, 0)
            toneRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "DEFAULT", curTone != "blunt", accent) {
                JarvisCoreBridge.updateConfig(JSONObject().put("tone", "default"))
                onRefresh()
            }, 2))
            toneRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "BLUNT", curTone == "blunt", accent) {
                JarvisCoreBridge.updateConfig(JSONObject().put("tone", "blunt"))
                onRefresh()
            }, 2))
            addView(toneRow)
            addView(JarvisTheme.toggleRow(ctx, "Eco battery saver", "12/20 FPS LED avatars & 0.5 FPS deduped camera.", eco) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("battery_saver", on))
                onRefresh()
            })
        })

        // 4. Voice & Language
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Voice & Language", "21 preset Gemini Live voices", accent))
            val curVoice = cfg.optString("live_voice", "Kore")
            val spinner = Spinner(ctx).apply {
                adapter = ArrayAdapter(ctx, android.R.layout.simple_spinner_dropdown_item, JarvisTheme.LIVE_VOICES)
                setSelection(JarvisTheme.LIVE_VOICES.indexOf(curVoice).coerceAtLeast(0))
                onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
                    override fun onItemSelected(parent: AdapterView<*>?, view: View?, pos: Int, id: Long) {
                        val pick = JarvisTheme.LIVE_VOICES[pos]
                        if (pick != curVoice) JarvisCoreBridge.updateConfig(JSONObject().put("live_voice", pick))
                    }
                    override fun onNothingSelected(parent: AdapterView<*>?) {}
                }
            }
            addView(spinner)
            val langIn = JarvisTheme.input(ctx, "Translate target lang (es, fr, ne, ar…)", cfg.optString("target_lang", "es"))
            addView(langIn)
            addView(JarvisTheme.pillButton(ctx, "SAVE LANGUAGE", false, accent) {
                JarvisCoreBridge.updateConfig(JSONObject().put("target_lang", langIn.text.toString().trim().ifEmpty { "es" }))
                Toast.makeText(ctx, "Target language saved.", Toast.LENGTH_SHORT).show()
            })
        })

        // 5. Audio & Vision
        val route = JarvisCoreBridge.audioEngine?.detectRoute()?.second ?: "speaker"
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Audio & Vision", "Route: $route · Bluetooth uses USAGE_ASSISTANT (Sound Assistant ducking + stereo A2DP)", accent))
            addView(JarvisTheme.toggleRow(ctx, "Speakerphone HW AEC", "ON = zero-echo MODE_IN_COMMUNICATION on speaker only (Bluetooth/wired always use USAGE_ASSISTANT). OFF = Sound Assistant mode everywhere.", cfg.optString("audio_mode", "comm") != "assistant") { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("audio_mode", if (on) "comm" else "assistant"))
                JarvisCoreBridge.audioEngine?.setMode(if (on) "comm" else "assistant")
            })
            addView(JarvisTheme.toggleRow(ctx, "Barge-in", "Interrupt Jarvis naturally mid-sentence ($route).", cfg.optBoolean("barge_in", true)) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("barge_in", on))
            })
            addView(JarvisTheme.toggleRow(ctx, "Camera vision", "Stream rear camera frames (deduped) during Live calls.", cfg.optBoolean("camera")) { _ ->
                onToggleCam()
            })
            addView(JarvisTheme.toggleRow(ctx, "Screen vision", "Share screen frames via MediaProjection (Privacy Guard checked).", CaptureService.isRunning) { _ ->
                onToggleScreen()
            })
            addView(JarvisTheme.toggleRow(ctx, "Proactive video", "Speak or confirm actions only after 2 frames confirm the change (best on Gemini 4 Live).", cfg.optBoolean("proactive_video")) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("proactive_video", on))
            })
            addView(JarvisTheme.toggleRow(ctx, "Duplex claim guard", "If Duplex claims an action without calling a tool, run it directly via a silent tool pass.", cfg.optBoolean("claim_guard", true)) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("claim_guard", on))
            })
            addView(JarvisTheme.toggleRow(ctx, "Tap crosshair in screenshots", "Draw a red calibration crosshair at your last tap on screenshots sent to Jarvis.", cfg.optBoolean("click_crosshair", true)) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("click_crosshair", on))
            })
            addView(JarvisTheme.toggleRow(ctx, "Keep screen awake", "Prevent sleep during active Live calls.", cfg.optBoolean("keep_awake", true)) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("keep_awake", on))
            })
        })

        // 6. Listening & "Hey Jarvis"
        root.addView(JarvisTheme.card(ctx).apply {
            val wakeStatus = if (JarvisWakeService.isRunning) JarvisWakeService.lastStatus else "stopped"
            addView(JarvisTheme.heading(ctx, "Listening & Wake Word", "Status: $wakeStatus · Android blocks 3rd-party no-dot DSP hotword", accent))
            addView(JarvisTheme.monoText(ctx, "For zero mic dot & zero idle battery (like Hey Google hardware trigger), set Jarvis as Default Digital Assistant (power button / corner swipe). Screen-on software wake below shows Android's green mic dot.", JarvisTheme.DIM, 10f).apply {
                setPadding(0, 0, 0, JarvisTheme.dp(ctx, 6))
            })
            addView(JarvisTheme.pillButton(ctx, "OPEN DEFAULT ASSISTANT SETTINGS", false, accent) {
                runCatching { JarvisCoreBridge.deviceHands?.openSettings("assistant") }
            })
            addView(JarvisTheme.toggleRow(ctx, "Screen-on \"Hey Jarvis\"", "Auto-starts on boot; pauses screen-off & in calls (shows mic dot).", cfg.optBoolean("background_wake")) { on ->
                onToggleWake(on)
            })
            addView(JarvisTheme.toggleRow(ctx, "Wake word inside Live", "Answer only when addressed by wake name.", cfg.optBoolean("wake_word")) { on ->
                JarvisCoreBridge.updateConfig(JSONObject().put("wake_word", on))
            })
            val wakeIn = JarvisTheme.input(ctx, "Wake name (default: Jarvis)", cfg.optString("wake_name", "Jarvis"))
            addView(wakeIn)
            addView(JarvisTheme.pillButton(ctx, "SAVE WAKE NAME", false, accent) {
                JarvisCoreBridge.updateConfig(JSONObject().put("wake_name", wakeIn.text.toString().trim().ifEmpty { "Jarvis" }))
                Toast.makeText(ctx, "Wake name updated.", Toast.LENGTH_SHORT).show()
            })
            addView(JarvisTheme.sliderRow(ctx, "Mic Noise Gate", cfg.optInt("noise_gate", 0)) { v ->
                JarvisCoreBridge.updateConfig(JSONObject().put("noise_gate", v))
            })
        })

        // 7. General, Backup & Diagnostics
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "General & Backups", "Keys are never included in exports or diagnostics", accent))
            val nameIn = JarvisTheme.input(ctx, "Your name", cfg.optString("user_name", "Bhugol"))
            val nRow = JarvisTheme.row(ctx, 6)
            nRow.addView(nameIn.apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 6) } })
            nRow.addView(JarvisTheme.pillButton(ctx, "SAVE", false, accent) {
                JarvisCoreBridge.updateConfig(JSONObject().put("user_name", nameIn.text.toString().trim().ifEmpty { "Bhugol" }))
                Toast.makeText(ctx, "Name saved.", Toast.LENGTH_SHORT).show()
            })
            addView(nRow)
            val bRow = JarvisTheme.row(ctx, 6)
            bRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "EXPORT JSON", false, accent, onExportJson), 2))
            bRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "IMPORT JSON", false, accent, onImportJson), 2))
            addView(bRow)
            val dRow = JarvisTheme.row(ctx, 6)
            dRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "COPY DIAG", false, accent) {
                val diag = JSONObject()
                    .put("version", JarvisCoreBridge.version())
                    .put("engine", "rust-native-zero-webview")
                    .put("model", activeModel)
                    .put("look", look)
                    .put("audioMode", cfg.optString("audio_mode", "comm"))
                    .put("flows", snap.optJSONArray("flows")?.length() ?: 0)
                    .put("facts", snap.optJSONArray("facts")?.length() ?: 0)
                    .put("reminders", snap.optJSONArray("commitments")?.length() ?: 0)
                    .put("notes", snap.optJSONArray("notes")?.length() ?: 0)
                    .toString(2)
                ctx.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("jarvis_diag", diag))
                Toast.makeText(ctx, "Diagnostics copied (no keys).", Toast.LENGTH_SHORT).show()
            }, 2))
            dRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.dangerBtn(ctx, "CLEAR LOGS", onClearHistory), 2))
            addView(dRow)
            addView(JarvisTheme.monoText(
                ctx,
                "Jarvis v${JarvisCoreBridge.version()} · Native Rust + Kotlin\nMade by Bhugol Gautam (based on Roamies).",
                JarvisTheme.DIM,
                10.5f,
            ).apply { setPadding(0, JarvisTheme.dp(ctx, 6), 0, 0) })
        })

        return root
    }
}
