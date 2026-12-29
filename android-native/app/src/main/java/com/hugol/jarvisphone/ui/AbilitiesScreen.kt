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
    private var agentType = "researcher"
    private var agentReturns = "answer"
    private var showRoutineForm = false

    fun build(
        ctx: Context,
        onToggleOverlay: () -> Unit,
        onStartBridge: () -> Unit,
        onReplayWorkflow: (JSONArray) -> Unit,
        onRunPrompt: (String) -> Unit = {},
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
            // Active workflow abort bar (shown only while a long accessibility workflow runs)
            val activeWf = hands?.activeWorkflowTitle
            if (!activeWf.isNullOrBlank()) {
                val wfRow = JarvisTheme.row(ctx, 4)
                wfRow.addView(JarvisTheme.monoText(ctx, "Running: $activeWf", JarvisTheme.WARN, 11f).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                })
                wfRow.addView(JarvisTheme.dangerBtn(ctx, "STOP WF") {
                    hands.cancelActiveWorkflow()
                    toast(ctx, "Stopping workflow…")
                    onRefresh()
                })
                addView(wfRow)
            }
            val qs2 = JarvisTheme.row(ctx, 2)
            for (p in listOf("dnd", "alarms", "developer")) {
                qs2.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, p.uppercase(), false, accent) {
                    runCatching { hands?.openSettings(p) }
                }, 2))
            }
            addView(qs2)
        })

        // 1b. Long-Duration Multi-Turn Plans (survive app restarts, call drops & model switches)
        val allFlows = snap.optJSONArray("flows") ?: JSONArray()
        val plans = (0 until allFlows.length()).mapNotNull { i ->
            val f = allFlows.optJSONObject(i) ?: return@mapNotNull null
            if (f.optString("mode") == "plan" && f.optString("status") in setOf("active", "paused")) f else null
        }
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Long-Duration Plans (${plans.size})", "Multi-turn tasks that survive restarts & reconnects", accent))
            val pTitleIn = JarvisTheme.input(ctx, "Plan title (e.g. Research laptops)")
            val pStepsIn = JarvisTheme.input(ctx, "Steps separated by | (Step 1 | Step 2 | Step 3)")
            addView(pTitleIn)
            addView(pStepsIn)
            val createRow = JarvisTheme.row(ctx, 4)
            createRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "SAVE PLAN", true, accent) {
                val steps = pStepsIn.text.toString().trim()
                if (steps.isEmpty()) { toast(ctx, "Enter pipe-separated steps."); return@pillButton }
                val res = JarvisCoreBridge.runLocalTool("flows", JSONObject().put("action", "plan").put("title", pTitleIn.text.toString().trim().ifEmpty { "Execution plan" }).put("steps", steps))
                toast(ctx, res.optString("output").removePrefix("[PLAN_CONTINUE] "))
                onRefresh()
            }, 2))
            createRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "SAVE & START", false, accent) {
                val steps = pStepsIn.text.toString().trim()
                if (steps.isEmpty()) { toast(ctx, "Enter pipe-separated steps."); return@pillButton }
                val title = pTitleIn.text.toString().trim().ifEmpty { "Execution plan" }
                val res = JarvisCoreBridge.runLocalTool("flows", JSONObject().put("action", "plan").put("title", title).put("steps", steps))
                val out = res.optString("output")
                if (res.optBoolean("ok")) onRunPrompt("Execute my plan \"$title\": ${out.removePrefix("[PLAN_CONTINUE] ")}")
                else toast(ctx, out)
            }, 2))
            addView(createRow)

            for (p in plans.take(5)) {
                val pid = p.optString("id")
                val ptitle = p.optString("title")
                val pstatus = p.optString("status")
                val sArr = p.optJSONArray("steps") ?: JSONArray()
                var doneCnt = 0
                var firstOpen = ""
                val stepLines = buildString {
                    for (j in 0 until sArr.length()) {
                        val s = sArr.optString(j)
                        val isDone = s.startsWith("✓ ") || s.startsWith("⊘ ")
                        if (isDone) {
                            doneCnt++
                            appendLine(s)
                        } else if (firstOpen.isEmpty()) {
                            firstOpen = s
                            appendLine("→ $s")
                        } else {
                            appendLine("○ $s")
                        }
                    }
                }.trim()
                addView(JarvisTheme.monoText(ctx, "${if (pstatus == "paused") "‖" else "▶"} $ptitle ($doneCnt/${sArr.length()} · ${pstatus.uppercase()})", if (pstatus == "paused") JarvisTheme.DIM else accent, 11f).apply {
                    setPadding(0, JarvisTheme.dp(ctx, 6), 0, JarvisTheme.dp(ctx, 2))
                })
                if (stepLines.isNotEmpty()) {
                    addView(JarvisTheme.monoText(ctx, stepLines, JarvisTheme.DIM, 10f))
                }
                val r1 = JarvisTheme.row(ctx, 4)
                r1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "RUN", true, accent) {
                    val res = JarvisCoreBridge.runLocalTool("flows", JSONObject().put("action", "plan_resume").put("id", pid))
                    onRunPrompt("Continue my active plan \"$ptitle\": ${res.optString("output").removePrefix("[PLAN_CONTINUE] ")}")
                }, 2))
                r1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "NEXT ✓", false, accent) {
                    toast(ctx, JarvisCoreBridge.runLocalTool("flows", JSONObject().put("action", "plan_next").put("id", pid)).optString("output").removePrefix("[PLAN_CONTINUE] "))
                    onRefresh()
                }, 2))
                r1.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "SKIP ⊘", false, accent) {
                    toast(ctx, JarvisCoreBridge.runLocalTool("flows", JSONObject().put("action", "plan_skip").put("id", pid)).optString("output").removePrefix("[PLAN_CONTINUE] "))
                    onRefresh()
                }, 2))
                addView(r1)
                val r2 = JarvisTheme.row(ctx, 4)
                r2.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (pstatus == "paused") "RESUME" else "PAUSE", false, accent) {
                    val act = if (pstatus == "paused") "plan_resume" else "plan_pause"
                    toast(ctx, JarvisCoreBridge.runLocalTool("flows", JSONObject().put("action", act).put("id", pid)).optString("output").removePrefix("[PLAN_CONTINUE] "))
                    onRefresh()
                }, 2))
                r2.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "TO PC AGENT", false, accent) {
                    val u = cfg.optString("pc_bridge_url")
                    val t = SecretStore.get(ctx, "pc_bridge_token")
                    val brief = "Complete this multi-step plan \"$ptitle\".\n$stepLines"
                    ioPool.execute {
                        val res = JarvisCoreBridge.bridgeAgent(u, t, JSONObject().put("action", "start").put("type", agentType).put("title", ptitle).put("brief", brief).put("returns", agentReturns))
                        val out = res.optString("output")
                        if (res.optBoolean("ok")) Regex("""\[([^\]]+)]""").find(out)?.groupValues?.getOrNull(1)?.let { JarvisBridgeService.watchAgent(it) }
                        pcBridgeOut = out
                        JarvisCoreBridge.bridgeSync(u, t)
                        (ctx as? android.app.Activity)?.runOnUiThread { toast(ctx, out); onRefresh() }
                    }
                }, 2))
                r2.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.dangerBtn(ctx, "CANCEL") {
                    toast(ctx, JarvisCoreBridge.runLocalTool("flows", JSONObject().put("action", "plan_cancel").put("id", pid)).optString("output"))
                    onRefresh()
                }, 2))
                addView(r2)
            }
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

            // PC Agents (long-duration background workers with live list, report, steer, answer, stop)
            addView(JarvisTheme.heading(ctx, "PC Background Agents", "Long tasks run hands-off on PC with phone alerts", accent))
            val typeRow = JarvisTheme.row(ctx, 3)
            for (tp in listOf("researcher", "maker", "organizer", "operator")) {
                typeRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, tp.take(4).uppercase(), agentType == tp, accent) {
                    agentType = tp; onRefresh()
                }, 2))
            }
            typeRow.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (agentReturns == "files") "FILES" else "ANS", agentReturns == "files", JarvisTheme.WARN) {
                agentReturns = if (agentReturns == "files") "answer" else "files"; onRefresh()
            }, 2))
            addView(typeRow)

            val agentIn = JarvisTheme.input(ctx, "Brief for $agentType agent (returns $agentReturns)…")
            val agRow = JarvisTheme.row(ctx, 4)
            agRow.addView(agentIn.apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    rightMargin = JarvisTheme.dp(ctx, 6)
                }
            })
            agRow.addView(JarvisTheme.pillButton(ctx, "START", true, accent) {
                val brief = agentIn.text.toString().trim()
                if (brief.isEmpty()) return@pillButton
                agentIn.setText("")
                val u = urlIn.text.toString().trim()
                val t = tokIn.text.toString().trim()
                ioPool.execute {
                    val res = JarvisCoreBridge.bridgeAgent(u, t, JSONObject().put("action", "start").put("type", agentType).put("brief", brief).put("returns", agentReturns))
                    val out = res.optString("output")
                    if (res.optBoolean("ok")) Regex("""\[([^\]]+)]""").find(out)?.groupValues?.getOrNull(1)?.let { JarvisBridgeService.watchAgent(it) }
                    pcBridgeOut = out
                    JarvisCoreBridge.bridgeSync(u, t)
                    (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                }
            }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 4) } })
            agRow.addView(JarvisTheme.pillButton(ctx, "LIST", false, accent) {
                val u = urlIn.text.toString().trim()
                val t = tokIn.text.toString().trim()
                ioPool.execute {
                    val res = JarvisCoreBridge.bridgeAgent(u, t, JSONObject().put("action", "list"))
                    pcBridgeOut = res.optString("output")
                    JarvisCoreBridge.bridgeSync(u, t)
                    (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                }
            })
            addView(agRow)

            val agents = snap.optJSONArray("pc_agents") ?: JSONArray()
            for (i in 0 until minOf(agents.length(), 6)) {
                val a = agents.optJSONObject(i) ?: continue
                val aid = a.optString("id")
                val st = a.optString("state").lowercase()
                val color = when (st) { "working" -> accent; "waiting" -> JarvisTheme.WARN; "error" -> JarvisTheme.WARN; else -> JarvisTheme.DIM }
                addView(JarvisTheme.monoText(ctx, "[$st] ${a.optString("title")} (${a.optString("type")})", color, 10.5f).apply {
                    setPadding(0, JarvisTheme.dp(ctx, 4), 0, JarvisTheme.dp(ctx, 2))
                })
                val outc = a.optString("outcome")
                if (outc.isNotEmpty()) addView(JarvisTheme.monoText(ctx, outc.take(120), JarvisTheme.DIM, 9.5f))
                val actRow = JarvisTheme.row(ctx, 3)
                actRow.addView(JarvisTheme.pillButton(ctx, "REPORT", false, accent) {
                    val u = cfg.optString("pc_bridge_url"); val t = SecretStore.get(ctx, "pc_bridge_token")
                    ioPool.execute {
                        pcBridgeOut = JarvisCoreBridge.bridgeAgent(u, t, JSONObject().put("action", "report").put("id", aid)).optString("output")
                        (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                    }
                }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 4) } })
                if (st == "working" || st == "waiting") {
                    actRow.addView(JarvisTheme.dangerBtn(ctx, "STOP") {
                        val u = cfg.optString("pc_bridge_url"); val t = SecretStore.get(ctx, "pc_bridge_token")
                        ioPool.execute {
                            pcBridgeOut = JarvisCoreBridge.bridgeAgent(u, t, JSONObject().put("action", "stop").put("id", aid)).optString("output")
                            JarvisCoreBridge.bridgeSync(u, t)
                            (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                        }
                    })
                }
                addView(actRow)
                if (st == "working" || st == "waiting") {
                    val msgIn = JarvisTheme.input(ctx, if (st == "waiting") "Answer agent question…" else "Steer agent mid-run…")
                    val mr = JarvisTheme.row(ctx, 4)
                    mr.addView(msgIn.apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 4) } })
                    mr.addView(JarvisTheme.pillButton(ctx, if (st == "waiting") "ANSWER" else "STEER", true, accent) {
                        val txt = msgIn.text.toString().trim()
                        if (txt.isEmpty()) return@pillButton
                        val u = cfg.optString("pc_bridge_url"); val t = SecretStore.get(ctx, "pc_bridge_token")
                        val sub = if (st == "waiting") "answer" else "steer"
                        ioPool.execute {
                            pcBridgeOut = JarvisCoreBridge.bridgeAgent(u, t, JSONObject().put("action", sub).put("id", aid).put("text", txt)).optString("output")
                            JarvisBridgeService.watchAgent(aid)
                            (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                        }
                    })
                    addView(mr)
                }
            }
        })

        // 5b. Shared Routines (synced two-way with PC Jarvis jobs.json)
        val routines = snap.optJSONArray("routines") ?: JSONArray()
        root.addView(JarvisTheme.card(ctx).apply {
            val h = JarvisTheme.row(ctx, 4)
            h.addView(JarvisTheme.heading(ctx, "Shared Routines (${routines.length()})", "Same scheduled jobs on PC & Phone", accent).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            h.addView(JarvisTheme.pillButton(ctx, if (showRoutineForm) "CLOSE" else "+ NEW", showRoutineForm, accent) {
                showRoutineForm = !showRoutineForm; onRefresh()
            }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 4) } })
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
            if (showRoutineForm) {
                val rtTitle = JarvisTheme.input(ctx, "Routine title (e.g. Morning briefing)")
                val rtBrief = JarvisTheme.input(ctx, "Complete brief for background agent…", multiLine = true)
                val rtDue = JarvisTheme.input(ctx, "First run (e.g. in 1h, 2026-12-30T08:00)", "in 1h")
                val rtRep = JarvisTheme.input(ctx, "Repeat (daily, weekdays, every 6 hours, or blank)")
                addView(rtTitle); addView(rtBrief); addView(rtDue); addView(rtRep)
                addView(JarvisTheme.pillButton(ctx, "CREATE ROUTINE", true, accent) {
                    val u = cfg.optString("pc_bridge_url"); val t = SecretStore.get(ctx, "pc_bridge_token")
                    val body = JSONObject()
                        .put("action", "add")
                        .put("title", rtTitle.text.toString().trim())
                        .put("brief", rtBrief.text.toString().trim())
                        .put("due", rtDue.text.toString().trim().ifEmpty { "in 1h" })
                        .put("type", agentType)
                        .put("returns", agentReturns)
                    val rep = rtRep.text.toString().trim()
                    if (rep.isNotEmpty()) body.put("repeat", rep)
                    ioPool.execute {
                        val res = JarvisCoreBridge.bridgeRoutine(u, t, body)
                        if (res.optBoolean("ok")) JarvisCoreBridge.bridgeSync(u, t)
                        (ctx as? android.app.Activity)?.runOnUiThread {
                            toast(ctx, res.optString("output"))
                            if (res.optBoolean("ok")) showRoutineForm = false
                            onRefresh()
                        }
                    }
                })
            }
            if (routines.length() == 0) {
                addView(JarvisTheme.monoText(ctx, "No shared PC routines yet — tap + NEW, SYNC ALL, or create one by voice.", JarvisTheme.DIM, 10.5f))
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
                            val out = res.optString("output")
                            Regex("""agent ([^\)]+)""").find(out)?.groupValues?.getOrNull(1)?.let { JarvisBridgeService.watchAgent(it) }
                            (ctx as? android.app.Activity)?.runOnUiThread { toast(ctx, out) }
                        }
                    }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 4) } })
                    rr.addView(JarvisTheme.pillButton(ctx, if (paused) "ON" else "‖", false, accent) {
                        val u = cfg.optString("pc_bridge_url")
                        val t = SecretStore.get(ctx, "pc_bridge_token")
                        ioPool.execute {
                            JarvisCoreBridge.bridgeRoutine(u, t, JSONObject().put("action", if (paused) "resume" else "pause").put("id", rid))
                            JarvisCoreBridge.bridgeSync(u, t)
                            (ctx as? android.app.Activity)?.runOnUiThread { onRefresh() }
                        }
                    }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 4) } })
                    rr.addView(JarvisTheme.dangerBtn(ctx, "✕") {
                        val u = cfg.optString("pc_bridge_url")
                        val t = SecretStore.get(ctx, "pc_bridge_token")
                        ioPool.execute {
                            val res = JarvisCoreBridge.bridgeRoutine(u, t, JSONObject().put("action", "remove").put("id", rid))
                            JarvisCoreBridge.bridgeSync(u, t)
                            (ctx as? android.app.Activity)?.runOnUiThread { toast(ctx, res.optString("output")); onRefresh() }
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
