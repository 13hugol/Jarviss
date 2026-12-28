package com.hugol.jarvisphone.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.widget.LinearLayout
import android.widget.Toast
import com.hugol.jarvisphone.JarvisBridgeService
import com.hugol.jarvisphone.JarvisCoreBridge
import com.hugol.jarvisphone.JarvisOverlayService
import com.hugol.jarvisphone.SecretStore
import com.hugol.jarvisphone.WorkflowRecorder
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Full PC-like Controls & Abilities screen:
 * Hardware sliders/ringer/media/torch, Routines, Quick Settings, Workflow Recorder,
 * System Access Matrix (+ Battery opt & ADB grant copy), Telemetry, PC Bridge chat/sync/test, Privacy Guard, Timers & Undo.
 */
object AbilitiesScreen {
    private val ioPool = Executors.newSingleThreadExecutor()
    private var showPcToken = false
    private var pcBridgeOut = ""
    private var pcChatFeed = mutableListOf<Pair<String, String>>()

    fun build(
        ctx: Context,
        onToggleOverlay: () -> Unit,
        onStartBridge: () -> Unit,
        onReplayWorkflow: (JSONArray) -> Unit,
        onRefresh: () -> Unit,
    ): LinearLayout {
        val hands = JarvisCoreBridge.deviceHands
        val info = hands?.deviceInfo() ?: JSONObject()
        val snap = JarvisCoreBridge.snapshot()
        val cfg = snap.optJSONObject("config") ?: JSONObject()
        val accent = JarvisTheme.accentForLook(cfg.optString("look"))
        val (volPct, ringer) = hands?.currentVolumeInfo() ?: (50 to "normal")
        val brightPct = hands?.currentBrightnessPct()?.let { if (it >= 0) it else 50 } ?: 50
        val torchOn = hands?.isTorchOn() == true
        val ovRunning = JarvisOverlayService.isRunning

        val root = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }

        // 1. Hardware Controls & Routines
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "PC-Like Controls & Routines", "Hardware, audio, brightness, media & Quick Settings", accent))
            val top = JarvisTheme.row(ctx)
            top.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (ovRunning) "HIDE ORB" else "FLOAT ORB", ovRunning, accent, onToggleOverlay), 2))
            top.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (torchOn) "TORCH ON" else "TORCH OFF", torchOn, accent) {
                runCatching { hands?.setTorch(!torchOn) }.onFailure { toast(ctx, it.message) }
                onRefresh()
            }, 2))
            top.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "ASSISTANT", false, accent) {
                runCatching { hands?.openSettings("assistant") }
            }, 2))
            addView(top)

            addView(JarvisTheme.sliderRow(ctx, "Media Volume", volPct) { v ->
                runCatching { hands?.volume(JSONObject().put("action", "set").put("stream", "music").put("value", v)) }
                    .onFailure { toast(ctx, it.message) }
            })
            addView(JarvisTheme.sliderRow(ctx, "Brightness${if (info.optBoolean("writeSettings")) "" else " (needs Write Settings)"}", brightPct) { v ->
                runCatching { hands?.brightness(JSONObject().put("action", "set").put("value", v)) }
                    .onFailure { toast(ctx, it.message) }
            })

            val rng = JarvisTheme.row(ctx)
            for ((mode, lbl) in listOf("normal" to "NORMAL", "vibrate" to "VIBRATE", "silent" to "SILENT")) {
                rng.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, lbl, ringer == mode, accent) {
                    runCatching { hands?.volume(JSONObject().put("action", "ringer").put("mode", mode)) }.onFailure { toast(ctx, it.message) }
                    onRefresh()
                }, 2))
            }
            addView(rng)

            val media = JarvisTheme.row(ctx)
            for ((cmd, lbl) in listOf("previous" to "PREV", "play_pause" to "PLAY / PAUSE", "next" to "NEXT")) {
                media.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, lbl, false, accent) {
                    runCatching { hands?.volume(JSONObject().put("action", "media").put("command", cmd)) }
                }, 2))
            }
            addView(media)

            val rt = JarvisTheme.row(ctx)
            for ((rId, lbl) in listOf("focus" to "FOCUS", "night" to "NIGHT", "ready" to "READY", "drive" to "DRIVE")) {
                rt.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, lbl, false, accent) {
                    val msg = runCatching { hands?.runRoutine(rId) ?: "Unavailable" }.getOrElse { it.message ?: "Error" }
                    toast(ctx, msg)
                    onRefresh()
                }, 2))
            }
            addView(rt)

            val qs1 = JarvisTheme.row(ctx)
            for (p in listOf("wifi", "bluetooth", "display")) {
                qs1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, p.uppercase(), false, accent) {
                    runCatching { hands?.openSettings(p) }
                }, 2))
            }
            addView(qs1)
            val qs2 = JarvisTheme.row(ctx, 2)
            for (p in listOf("battery", "storage", "developer")) {
                qs2.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, p.uppercase(), false, accent) {
                    runCatching { hands?.openSettings(p) }
                }, 2))
            }
            addView(qs2)
        })

        // 2. Workflow Recorder
        root.addView(JarvisTheme.card(ctx).apply {
            val rec = WorkflowRecorder.isRecording
            val count = WorkflowRecorder.stepCount()
            addView(JarvisTheme.heading(ctx, "Workflow Recorder", if (rec) "Recording… $count step(s) captured" else "Record taps/typing once, replay by 1 tap or voice", if (rec) JarvisTheme.WARN else accent))
            val nameIn = JarvisTheme.input(ctx, "Workflow title (e.g. Morning routine)")
            addView(nameIn)
            val row = JarvisTheme.row(ctx)
            if (!rec) {
                row.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "START RECORDING", true, accent) {
                    if (!info.optBoolean("accessibility")) {
                        toast(ctx, "Enable Accessibility Control first.")
                        runCatching { hands?.openSettings("accessibility") }
                        return@pillButton
                    }
                    WorkflowRecorder.start()
                    toast(ctx, "Recording started — perform your steps in any app.")
                    onRefresh()
                }, 2))
            } else {
                row.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "STOP & SAVE", true, accent) {
                    val steps = WorkflowRecorder.stop()
                    if (steps.length() == 0) {
                        toast(ctx, "No steps captured.")
                    } else {
                        val title = nameIn.text.toString().trim().ifEmpty { "Recorded workflow" }
                        val res = JarvisCoreBridge.saveWorkflow(title, steps)
                        toast(ctx, if (res.startsWith("ERR:")) res else "Saved \"$title\" (${steps.length()} steps) to Flows!")
                    }
                    onRefresh()
                }, 2))
                row.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.dangerBtn(ctx, "CANCEL") {
                    WorkflowRecorder.cancel()
                    onRefresh()
                }, 2))
            }
            addView(row)
            val preview = WorkflowRecorder.previewLines()
            if (preview.isNotEmpty()) {
                addView(JarvisTheme.monoText(ctx, preview.takeLast(8).joinToString("\n"), JarvisTheme.DIM, 10.5f))
            }
        })

        // 3. System Access Matrix
        val pm = ctx.getSystemService(PowerManager::class.java)
        val batteryOptIgnored = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || pm?.isIgnoringBatteryOptimizations(ctx.packageName) == true
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "System Access Matrix", "Official OS permissions + optional ADB grants", accent))
            val perms = listOf(
                Triple("Floating Overlay", info.optBoolean("overlay"), "overlay"),
                Triple("Accessibility Control", info.optBoolean("accessibility"), "accessibility"),
                Triple("Notification Access", info.optBoolean("notifications"), "notifications"),
                Triple("Write Settings", info.optBoolean("writeSettings"), "write_settings"),
                Triple("Usage Access", info.optBoolean("usageStats"), "usage_access"),
            )
            for ((label, ok, panel) in perms) {
                val r = JarvisTheme.row(ctx, 4)
                r.addView(JarvisTheme.monoText(ctx, "${if (ok) "●" else "○"} $label", if (ok) accent else JarvisTheme.INK, 11.5f).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                })
                r.addView(JarvisTheme.pillButton(ctx, if (ok) "ON" else "ENABLE", ok, accent) {
                    runCatching { hands?.openSettings(panel) }
                })
                addView(r)
            }
            val batRow = JarvisTheme.row(ctx, 4)
            batRow.addView(JarvisTheme.monoText(ctx, "${if (batteryOptIgnored) "●" else "○"} Unrestricted Battery", if (batteryOptIgnored) accent else JarvisTheme.INK, 11.5f).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            batRow.addView(JarvisTheme.pillButton(ctx, if (batteryOptIgnored) "ON" else "ALLOW", batteryOptIgnored, accent) {
                runCatching {
                    val i = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    ctx.startActivity(i)
                }
            })
            addView(batRow)
            addView(JarvisTheme.monoText(
                ctx,
                "${if (info.optBoolean("writeSecure")) "●" else "○"} WRITE_SECURE_SETTINGS (ADB)   ${if (info.optBoolean("dump")) "●" else "○"} DUMP (ADB)",
                JarvisTheme.DIM,
                10.5f,
            ).apply { setPadding(0, JarvisTheme.dp(ctx, 4), 0, JarvisTheme.dp(ctx, 6)) })
            val actRow = JarvisTheme.row(ctx, 2)
            actRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "COPY ADB CMDS", true, accent) {
                val cmds = hands?.adbGrantCommands().orEmpty()
                copyText(ctx, cmds)
                toast(ctx, "ADB grant commands copied!")
            }, 2))
            actRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "REFRESH", false, accent, onRefresh), 2))
            addView(actRow)
        })

        // 4. Live Device Telemetry
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Live Device Telemetry", "${info.optString("model")} · Android ${info.optString("android")} (SDK ${info.optInt("sdk")})", accent))
            val ramUsed = ((info.optLong("ramTotalMb") - info.optLong("ramAvailMb")).coerceAtLeast(0L) / 102.4).toInt() / 10.0
            val ramTot = (info.optLong("ramTotalMb") / 102.4).toInt() / 10.0
            val lines = listOf(
                "RAM: $ramUsed / $ramTot GB · Storage: ${info.optDouble("storageUsedGb")}/${info.optDouble("storageTotalGb")} GB (${info.optDouble("storageFreeGb")} GB free)",
                "Screen: ${info.optString("screen")} · Uptime: ${info.optInt("uptimeMin")}m · Patch: ${info.optString("securityPatch")}",
                "Net: ${info.optString("net")} · BT: ${if (info.optBoolean("bluetooth")) "ON" else "OFF"} · Dev: ${if (info.optBoolean("devOptions")) "ON" else "OFF"} · USB: ${if (info.optBoolean("usbDebug")) "ON" else "OFF"} · WiFi ADB: ${if (info.optBoolean("wifiDebug")) "ON" else "OFF"}",
            )
            addView(JarvisTheme.monoText(ctx, lines.joinToString("\n"), JarvisTheme.DIM, 10.5f))
        })

        // 5. PC Remote Bridge
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "PC Remote Bridge", if (JarvisBridgeService.isRunning) "Doze-safe background link ACTIVE" else "Stopped — pair with PC Funnel URL & token", if (JarvisBridgeService.isRunning) accent else JarvisTheme.DIM))
            val urlIn = JarvisTheme.input(ctx, "https://<your-pc>.ts.net/jarvis", cfg.optString("pc_bridge_url"))
            val tokIn = JarvisTheme.input(ctx, "PC Bridge Bearer token", SecretStore.get(ctx, "pc_bridge_token"), password = !showPcToken)
            val tokRow = JarvisTheme.row(ctx, 4)
            tokRow.addView(tokIn.apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    rightMargin = JarvisTheme.dp(ctx, 6)
                }
            })
            tokRow.addView(JarvisTheme.pillButton(ctx, if (showPcToken) "HIDE" else "SHOW", false, accent) {
                showPcToken = !showPcToken
                onRefresh()
            })
            addView(urlIn)
            addView(tokRow)

            val bRow1 = JarvisTheme.row(ctx, 4)
            bRow1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "SAVE & START", true, accent) {
                JarvisCoreBridge.updateConfig(JSONObject().put("pc_bridge_url", urlIn.text.toString().trim()))
                SecretStore.put(ctx, "pc_bridge_token", tokIn.text.toString().trim())
                onStartBridge()
                toast(ctx, "Bridge saved & starting.")
                onRefresh()
            }, 2))
            bRow1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "TEST", false, accent) {
                val u = urlIn.text.toString().trim()
                val t = tokIn.text.toString().trim()
                ioPool.execute {
                    val res = JarvisCoreBridge.bridgeStatus(u, t)
                    pcBridgeOut = res.optString("output")
                    (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                }
            }, 2))
            bRow1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "SYNC", false, accent) {
                val u = urlIn.text.toString().trim()
                val t = tokIn.text.toString().trim()
                ioPool.execute {
                    val res = JarvisCoreBridge.bridgeSync(u, t)
                    pcBridgeOut = res.optString("output")
                    (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                }
            }, 2))
            bRow1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.dangerBtn(ctx, "STOP") {
                val u = urlIn.text.toString().trim()
                val t = tokIn.text.toString().trim()
                ioPool.execute {
                    val res = JarvisCoreBridge.bridgeStop(u, t)
                    pcBridgeOut = res.optString("output")
                    (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                }
            }, 2))
            addView(bRow1)

            val askIn = JarvisTheme.input(ctx, "Ask your PC Jarvis directly…")
            val askRow = JarvisTheme.row(ctx, 4)
            askRow.addView(askIn.apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    rightMargin = JarvisTheme.dp(ctx, 6)
                }
            })
            askRow.addView(JarvisTheme.pillButton(ctx, "ASK PC", true, accent) {
                val q = askIn.text.toString().trim()
                if (q.isEmpty()) return@pillButton
                askIn.setText("")
                pcChatFeed.add("You" to q)
                val u = urlIn.text.toString().trim()
                val t = tokIn.text.toString().trim()
                ioPool.execute {
                    val res = JarvisCoreBridge.bridgeAsk(u, t, q, false)
                    pcChatFeed.add((if (res.optBoolean("ok")) "PC Jarvis" else "Error") to res.optString("output"))
                    while (pcChatFeed.size > 16) pcChatFeed.removeAt(0)
                    (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                }
            })
            addView(askRow)
            if (pcChatFeed.isNotEmpty()) {
                addView(JarvisTheme.monoText(ctx, pcChatFeed.takeLast(6).joinToString("\n\n") { "${it.first}: ${it.second}" }, JarvisTheme.INK, 10.5f))
            }
            if (pcBridgeOut.isNotBlank()) {
                addView(JarvisTheme.monoText(ctx, pcBridgeOut.take(360), JarvisTheme.DIM, 10f).apply {
                    setPadding(0, JarvisTheme.dp(ctx, 6), 0, 0)
                })
            }

            // PC Agent direct delegation (multi-turn background PC worker)
            val agentIn = JarvisTheme.input(ctx, "Send multi-turn task to PC agent…")
            val agRow = JarvisTheme.row(ctx, 4)
            agRow.addView(agentIn.apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    rightMargin = JarvisTheme.dp(ctx, 6)
                }
            })
            agRow.addView(JarvisTheme.pillButton(ctx, "AGENT", true, accent) {
                val brief = agentIn.text.toString().trim()
                if (brief.isEmpty()) return@pillButton
                agentIn.setText("")
                val u = urlIn.text.toString().trim()
                val t = tokIn.text.toString().trim()
                ioPool.execute {
                    val res = JarvisCoreBridge.bridgeAgent(u, t, JSONObject().put("action", "start").put("type", "researcher").put("brief", brief))
                    pcBridgeOut = res.optString("output")
                    (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                }
            })
            addView(agRow)
        })

        // 5b. Shared Routines (synced two-way with PC Jarvis jobs.json)
        val routines = snap.optJSONArray("routines") ?: JSONArray()
        root.addView(JarvisTheme.card(ctx).apply {
            val h = JarvisTheme.row(ctx, 4)
            h.addView(JarvisTheme.heading(ctx, "Shared Routines (${routines.length()})", "Same scheduled jobs on PC & Phone", accent).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            h.addView(JarvisTheme.pillButton(ctx, "SYNC ALL", false, accent) {
                val u = cfg.optString("pc_bridge_url")
                val t = SecretStore.get(ctx, "pc_bridge_token")
                ioPool.execute {
                    val res = JarvisCoreBridge.bridgeSync(u, t)
                    pcBridgeOut = res.optString("output")
                    (ctx as? android.app.Activity)?.runOnUiThread {
                        toast(ctx, res.optString("output"))
                        onRefresh()
                    }
                }
            })
            addView(h)
            if (routines.length() == 0) {
                addView(JarvisTheme.monoText(ctx, "No shared PC routines yet — tap SYNC ALL or create one by voice.", JarvisTheme.DIM, 10.5f))
            } else {
                for (i in 0 until minOf(routines.length(), 10)) {
                    val r = routines.optJSONObject(i) ?: continue
                    val rid = r.optString("id")
                    val paused = r.optBoolean("paused")
                    val rr = JarvisTheme.row(ctx, 4)
                    rr.addView(LinearLayout(ctx).apply {
                        orientation = LinearLayout.VERTICAL
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 6) }
                        addView(JarvisTheme.monoText(ctx, "${if (paused) "‖" else "●"} ${r.optString("title")}", if (paused) JarvisTheme.DIM else accent, 11f))
                        addView(JarvisTheme.monoText(ctx, "${r.optString("repeat").ifEmpty { "once" }} · ${r.optString("next")}", JarvisTheme.DIM, 9.5f))
                    })
                    rr.addView(JarvisTheme.pillButton(ctx, "RUN", true, accent) {
                        val u = cfg.optString("pc_bridge_url")
                        val t = SecretStore.get(ctx, "pc_bridge_token")
                        ioPool.execute {
                            val res = JarvisCoreBridge.bridgeRoutine(u, t, JSONObject().put("action", "run").put("id", rid))
                            (ctx as? android.app.Activity)?.runOnUiThread { toast(ctx, res.optString("output")) }
                        }
                    }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 4) } })
                    rr.addView(JarvisTheme.pillButton(ctx, if (paused) "RESUME" else "PAUSE", false, accent) {
                        val u = cfg.optString("pc_bridge_url")
                        val t = SecretStore.get(ctx, "pc_bridge_token")
                        ioPool.execute {
                            JarvisCoreBridge.bridgeRoutine(u, t, JSONObject().put("action", if (paused) "resume" else "pause").put("id", rid))
                            JarvisCoreBridge.bridgeSync(u, t)
                            (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                        }
                    })
                    addView(rr)
                }
            }
        })

        // 6. Privacy Guard
        val extra = cfg.optJSONArray("privacy_extra") ?: JSONArray()
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.toggleRow(ctx, "Privacy Guard", "Blocks screen capture on 12 built-in sensitive apps + ${extra.length()} custom.", cfg.optBoolean("privacy_enabled", true)) { on ->
                JarvisCoreBridge.runLocalTool("privacy_guard", JSONObject().put("action", if (on) "enable" else "disable"))
                onRefresh()
            })
            val ruleIn = JarvisTheme.input(ctx, "Add app/site keyword (e.g. bank)…")
            val rRow = JarvisTheme.row(ctx, 4)
            rRow.addView(ruleIn.apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    rightMargin = JarvisTheme.dp(ctx, 6)
                }
            })
            rRow.addView(JarvisTheme.pillButton(ctx, "ADD RULE", false, accent) {
                val entry = ruleIn.text.toString().trim()
                if (entry.isNotEmpty()) {
                    JarvisCoreBridge.runLocalTool("privacy_guard", JSONObject().put("action", "add").put("entry", entry))
                    onRefresh()
                }
            })
            addView(rRow)
            if (extra.length() > 0) {
                val chips = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
                for (i in 0 until minOf(extra.length(), 10)) {
                    val rule = extra.optString(i)
                    chips.addView(JarvisTheme.chip(ctx, "$rule ✕", JarvisTheme.WARN) {
                        JarvisCoreBridge.runLocalTool("privacy_guard", JSONObject().put("action", "remove").put("entry", rule))
                        onRefresh()
                    }.apply {
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                            rightMargin = JarvisTheme.dp(ctx, 5)
                        }
                    })
                }
                addView(chips)
            }
        })

        // 7. Timers & Undo
        val timers = snap.optJSONArray("timers") ?: JSONArray()
        val undos = snap.optJSONArray("undo") ?: JSONArray()
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Timers (${timers.length()})", "Independent countdowns across calls", accent))
            val durIn = JarvisTheme.input(ctx, "3m, 90s, 1h")
            val lblIn = JarvisTheme.input(ctx, "Label")
            val tRow = JarvisTheme.row(ctx, 4)
            tRow.addView(durIn.apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 0.8f).apply { rightMargin = JarvisTheme.dp(ctx, 4) } })
            tRow.addView(lblIn.apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 4) } })
            tRow.addView(JarvisTheme.pillButton(ctx, "START", true, accent) {
                val res = JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", "set").put("duration", durIn.text.toString().trim().ifEmpty { "3m" }).put("label", lblIn.text.toString().trim().ifEmpty { "Timer" }))
                toast(ctx, res.optString("output"))
                onRefresh()
            })
            addView(tRow)
            for (i in 0 until minOf(timers.length(), 8)) {
                val t = timers.optJSONObject(i) ?: continue
                val id = t.optString("id")
                val st = t.optString("status")
                val row = JarvisTheme.row(ctx, 3)
                row.addView(JarvisTheme.monoText(ctx, "${t.optString("label")} · ${if (st == "done") "DONE" else JarvisTheme.fmtRemaining(t.optLong("remaining_ms"))}", JarvisTheme.INK, 11f).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                })
                if (st == "running") row.addView(JarvisTheme.pillButton(ctx, "‖", false, accent) {
                    JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", "pause").put("id", id)); onRefresh()
                })
                if (st == "paused") row.addView(JarvisTheme.pillButton(ctx, "▶", false, accent) {
                    JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", "resume").put("id", id)); onRefresh()
                })
                row.addView(JarvisTheme.pillButton(ctx, "+1m", false, accent) {
                    JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", "extend").put("id", id).put("duration", "1m")); onRefresh()
                })
                row.addView(JarvisTheme.dangerBtn(ctx, "✕") {
                    JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", "cancel").put("id", id)); onRefresh()
                })
                addView(row)
            }
        })

        // Saved workflows quick replay if any exist
        val flows = snap.optJSONArray("flows") ?: JSONArray()
        val recorded = (0 until flows.length()).mapNotNull { flows.optJSONObject(it)?.takeIf { f -> (f.optJSONArray("workflow_steps")?.length() ?: 0) > 0 } }
        if (recorded.isNotEmpty()) {
            root.addView(JarvisTheme.card(ctx).apply {
                addView(JarvisTheme.heading(ctx, "Saved Workflows (${recorded.size})", "1-tap replay via native Accessibility", accent))
                for (wf in recorded.take(8)) {
                    val r = JarvisTheme.row(ctx, 4)
                    r.addView(JarvisTheme.monoText(ctx, "${wf.optString("title")} (${wf.optJSONArray("workflow_steps")?.length() ?: 0} steps)", JarvisTheme.INK, 11f).apply {
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                    })
                    r.addView(JarvisTheme.pillButton(ctx, "RUN", true, accent) {
                        wf.optJSONArray("workflow_steps")?.let(onReplayWorkflow)
                    })
                    addView(r)
                }
            })
        }

        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Undo History (${undos.length()})", "Reverse recent note, snippet, or flow changes", accent))
            addView(JarvisTheme.pillButton(ctx, "UNDO LAST ACTION", undos.length() > 0, accent) {
                val res = JarvisCoreBridge.runLocalTool("undo", JSONObject())
                toast(ctx, res.optString("output"))
                onRefresh()
            })
            if (undos.length() > 0) {
                val preview = (0 until minOf(undos.length(), 5)).joinToString("\n") { i ->
                    "· ${undos.optJSONObject(i)?.optString("label").orEmpty()}"
                }
                addView(JarvisTheme.monoText(ctx, preview, JarvisTheme.DIM, 10.5f).apply { setPadding(0, JarvisTheme.dp(ctx, 6), 0, 0) })
            }
        })

        return root
    }

    private fun copyText(ctx: Context, txt: String) {
        ctx.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("jarvis", txt))
    }

    private fun toast(ctx: Context, msg: String?) {
        if (!msg.isNullOrBlank()) Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show()
    }
}
