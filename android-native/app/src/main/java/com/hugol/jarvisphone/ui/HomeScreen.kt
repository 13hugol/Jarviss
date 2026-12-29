package com.hugol.jarvisphone.ui

import android.content.Context
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import com.hugol.jarvisphone.CaptureService
import com.hugol.jarvisphone.JarvisCoreBridge
import com.hugol.jarvisphone.JarvisOverlayService
import org.json.JSONArray
import org.json.JSONObject

/**
 * Full PC LED-panel Home screen:
 * - Hero quick controls (CALL/END, MUTE, CAM, SCREEN, ORB, ECO, TORCH, FOCUS/NIGHT)
 * - Model switcher pills with live cooldown badges (4 LIVE / LIVE 1 / DUPLEX / TRANSLATE)
 * - Running Timers strip with live countdown & Pause/Resume/Cancel
 * - Live Meter telemetry strip
 * - Streaming Console log + composer (switches Duplex -> Live 1 automatically on text send)
 */
object HomeScreen {
    data class Refs(
        val captionTv: TextView,
        val meterTv: TextView,
        val timersRow: LinearLayout,
    )

    fun build(
        ctx: Context,
        captionLines: List<String>,
        lastMeter: JSONObject?,
        onToggleCall: () -> Unit,
        onToggleMute: () -> Unit,
        onToggleCam: () -> Unit,
        onToggleScreen: () -> Unit,
        onToggleOverlay: () -> Unit,
        onToggleTorch: () -> Unit,
        onRunRoutine: (String) -> Unit,
        onSendText: (String) -> Unit,
        onNewChat: () -> Unit,
        onRefresh: () -> Unit,
    ): Pair<LinearLayout, Refs> {
        val snap = JarvisCoreBridge.snapshot()
        val cfg = snap.optJSONObject("config") ?: JSONObject()
        val activeModel = if (JarvisCoreBridge.isLiveActive && JarvisCoreBridge.lastActiveModel.isNotEmpty()) {
            JarvisCoreBridge.lastActiveModel
        } else cfg.optString("live_model", "gemini-4-live")
        val accent = JarvisTheme.accentForLook(cfg.optString("look", "jarvis"))
        val eco = cfg.optBoolean("battery_saver", true)
        val camOn = cfg.optBoolean("camera")
        val scrOn = CaptureService.isRunning
        val muted = JarvisCoreBridge.audioEngine?.micMuted == true
        val torchOn = JarvisCoreBridge.deviceHands?.isTorchOn() == true
        val ovOn = JarvisOverlayService.isRunning
        val cooldowns = cfg.optJSONObject("model_cooldowns") ?: JSONObject()
        val nowMs = System.currentTimeMillis()

        val root = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }

        // Hero Controls Card
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Live Control", "Zero WebView · Rust core · direct ByteBuffer audio", accent))

            // Primary action row: Call / Hang Up + Mute
            val callRow = JarvisTheme.row(ctx)
            val primaryBtn = if (JarvisCoreBridge.isLiveActive) {
                JarvisTheme.dangerBtn(ctx, "HANG UP", onToggleCall)
            } else {
                JarvisTheme.pillButton(ctx, "START LIVE CALL", true, accent, onToggleCall)
            }
            callRow.addView(JarvisTheme.equalWeight(ctx, primaryBtn))
            callRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (muted) "UNMUTE" else "MUTE", muted, JarvisTheme.WARN, onToggleMute).apply {
                isEnabled = JarvisCoreBridge.isLiveActive
                alpha = if (JarvisCoreBridge.isLiveActive) 1f else 0.5f
            }))
            addView(callRow)

            // Model switcher pills w/ live cooldown badges
            val mRow = JarvisTheme.row(ctx)
            for ((mId, short, _) in JarvisTheme.LIVE_MODELS) {
                val cdLeft = (cooldowns.optLong(mId, 0L) - nowMs).coerceAtLeast(0L)
                val lbl = if (cdLeft > 0L) "$short ${JarvisTheme.fmtCooldown(cdLeft)}" else short
                val isOn = activeModel == mId
                val btn = JarvisTheme.pillButton(ctx, lbl, isOn, if (cdLeft > 0L && !isOn) JarvisTheme.WARN else accent) {
                    JarvisCoreBridge.updateConfig(JSONObject().put("live_model", mId))
                    if (JarvisCoreBridge.isLiveActive) {
                        JarvisCoreBridge.hangUp()
                        onToggleCall()
                    } else onRefresh()
                }
                mRow.addView(JarvisTheme.equalWeight(ctx, btn, 2))
            }
            addView(mRow)

            // Quick hardware toggles: CAM / SCREEN / ORB / ECO
            val q1 = JarvisTheme.row(ctx)
            q1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (camOn) "CAM ON" else "CAM", camOn, accent, onToggleCam), 2))
            q1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (scrOn) "SCR ON" else "SCREEN", scrOn, accent, onToggleScreen), 2))
            q1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (ovOn) "ORB ON" else "ORB", ovOn, accent, onToggleOverlay), 2))
            q1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (eco) "ECO ON" else "ECO", eco, accent) {
                JarvisCoreBridge.updateConfig(JSONObject().put("battery_saver", !eco))
                onRefresh()
            }, 2))
            addView(q1)

            // Torch + Draw + Routines
            val q2 = JarvisTheme.row(ctx, 2)
            q2.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (torchOn) "TORCH ON" else "TORCH", torchOn, accent, onToggleTorch), 2))
            q2.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "DRAW", false, accent) {
                runCatching { com.hugol.jarvisphone.JarvisCanvasOverlay.openPen(ctx) }
            }, 2))
            q2.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "FOCUS", false, accent) { onRunRoutine("focus") }, 2))
            q2.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "NIGHT", false, accent) { onRunRoutine("night") }, 2))
            addView(q2)
        })

        // Running timers strip
        val timersScroll = HorizontalScrollView(ctx).apply { isHorizontalScrollBarEnabled = false }
        val timersRow = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        timersScroll.addView(timersRow)
        populateTimers(ctx, timersRow, snap.optJSONArray("timers") ?: JSONArray(), accent, onRefresh)
        root.addView(timersScroll)

        // Live meter strip
        val meterTv = JarvisTheme.monoText(ctx, formatMeter(lastMeter, activeModel), JarvisTheme.DIM, 10.5f).apply {
            setPadding(JarvisTheme.dp(ctx, 4), JarvisTheme.dp(ctx, 2), 0, JarvisTheme.dp(ctx, 6))
        }
        root.addView(meterTv)

        // Console card
        val captionTv = JarvisTheme.monoText(
            ctx,
            if (captionLines.isEmpty()) "Tap START LIVE CALL or type below." else captionLines.takeLast(24).joinToString("\n\n"),
            JarvisTheme.INK,
            11.5f,
        ).apply {
            setPadding(JarvisTheme.dp(ctx, 8), JarvisTheme.dp(ctx, 8), JarvisTheme.dp(ctx, 8), JarvisTheme.dp(ctx, 8))
            background = GradientDrawable().apply {
                setColor(JarvisTheme.PANEL_ALT)
                cornerRadius = JarvisTheme.dp(ctx, 8).toFloat()
                setStroke(JarvisTheme.dp(ctx, 1), JarvisTheme.LINE)
            }
        }
        root.addView(JarvisTheme.card(ctx).apply {
            val headRow = JarvisTheme.row(ctx, 6)
            headRow.addView(JarvisTheme.heading(ctx, "Console", "Live captions & tool confirmations", accent).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            if (captionLines.isNotEmpty()) {
                headRow.addView(JarvisTheme.pillButton(ctx, "CLEAR", false, accent, onNewChat))
            }
            addView(headRow)
            addView(captionTv)

            val comp = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(0, JarvisTheme.dp(ctx, 8), 0, 0)
            }
            val msgIn = JarvisTheme.input(ctx, if (activeModel == "gemini-live-duplex-1") "Text (switches to Live 1)…" else "Ask Jarvis live…").apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    rightMargin = JarvisTheme.dp(ctx, 6)
                }
            }
            val sendBtn = JarvisTheme.pillButton(ctx, "SEND", true, accent) {
                val txt = msgIn.text.toString().trim()
                if (txt.isNotEmpty()) { msgIn.setText(""); onSendText(txt) }
            }
            comp.addView(msgIn)
            comp.addView(sendBtn)
            addView(comp)
        })

        return root to Refs(captionTv, meterTv, timersRow)
    }

    fun populateTimers(ctx: Context, row: LinearLayout, arr: JSONArray, accent: Int, onChange: () -> Unit) {
        row.removeAllViews()
        var shown = 0
        for (i in 0 until arr.length()) {
            val t = arr.optJSONObject(i) ?: continue
            val status = t.optString("status")
            val id = t.optString("id")
            val label = t.optString("label", "Timer")
            val rem = if (status == "done") "DONE" else JarvisTheme.fmtRemaining(t.optLong("remaining_ms"))
            val actSym = if (status == "running") "‖" else if (status == "paused") "▶" else "✕"
            val chip = JarvisTheme.chip(ctx, "$label $rem  $actSym", if (status == "done") JarvisTheme.WARN else accent) {
                val cmd = if (status == "running") "pause" else if (status == "paused") "resume" else "cancel"
                JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", cmd).put("id", id))
                onChange()
            }.apply {
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    rightMargin = JarvisTheme.dp(ctx, 6)
                    bottomMargin = JarvisTheme.dp(ctx, 6)
                }
            }
            row.addView(chip)
            shown++
        }
        row.visibility = if (shown > 0) View.VISIBLE else View.GONE
    }

    fun formatMeter(m: JSONObject?, activeModel: String): String {
        if (m == null) {
            val mode = JarvisCoreBridge.snapshot().optJSONObject("config")?.optString("audio_mode", "comm") ?: "comm"
            return "Model: $activeModel · Audio: ${if (mode == "comm") "HW AEC (comm)" else "Non-call (assistant)"}"
        }
        return "${m.optString("model", activeModel)} · ${m.optInt("elapsedSec")}s · in/out ${m.optDouble("audioInSec")}s/${m.optDouble("audioOutSec")}s · frames ${m.optInt("framesSent")} · tools ${m.optInt("toolsOk")}✓/${m.optInt("toolsErr")}✕"
    }
}
