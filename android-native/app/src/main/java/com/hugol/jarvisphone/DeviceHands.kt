package com.hugol.jarvisphone

import android.app.ActivityManager
import android.app.AppOpsManager
import android.app.NotificationManager
import android.app.SearchManager
import android.app.usage.UsageStatsManager
import android.bluetooth.BluetoothManager
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.StatFs
import android.os.SystemClock
import android.provider.AlarmClock
import android.provider.CalendarContract
import android.provider.MediaStore
import android.provider.Settings
import android.view.KeyEvent
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Modular native Android OS dispatcher called directly from Rust tools & PC bridge service. */
class DeviceHands(private val ctx: Context) {
    private val main = Handler(Looper.getMainLooper())
    private var torchOn = false
    @Volatile var cancelWorkflow = false
    @Volatile var activeWorkflowTitle: String? = null

    fun cancelActiveWorkflow() { cancelWorkflow = true }

    private val safeSystem = setOf("screen_off_timeout", "screen_brightness", "screen_brightness_mode", "accelerometer_rotation", "font_scale", "haptic_feedback_enabled", "sound_effects_enabled", "vibrate_when_ringing")
    private val safeGlobal = setOf("animator_duration_scale", "transition_animation_scale", "window_animation_scale", "stay_on_while_plugged_in", "private_dns_mode", "private_dns_specifier")
    private val safeSecure = setOf("ui_night_mode", "night_display_activated", "accessibility_display_inversion_enabled", "lock_screen_show_notifications", "show_ime_with_hard_keyboard")
    private val safeDumpsys = setOf("battery", "meminfo", "thermalservice", "wifi", "connectivity", "power", "cpuinfo", "diskstats")

    fun executeTool(name: String, args: JSONObject): String = when (name) {
        "phone_open_app" -> openApp(args.optString("name"), args.optString("package"))
        "phone_read_screen" -> {
            val s = needAcc()
            if (args.optBoolean("structured", true)) s.readScreenStructured() else s.readScreenText()
        }
        "phone_tap_text" -> {
            val s = needAcc()
            val r = s.tapSmart(args.optString("text"), args.optString("role").ifEmpty { null }, args.optInt("occurrence", 1), args.optBoolean("scrollToFind", false))
            if (r.ok) r.detail else error(r.detail)
        }
        "phone_type" -> {
            val s = needAcc()
            val idx = if (args.has("index") && !args.isNull("index")) args.optInt("index") else null
            val r = s.typeSmart(args.optString("text"), args.optString("target").ifEmpty { null }, idx, args.optBoolean("clear", false), args.optBoolean("enter", false))
            if (r.ok) r.detail else error(r.detail)
        }
        "phone_act" -> execAct(args)
        "phone_workflow" -> runWorkflow(args)
        "phone_screenshot" -> {
            val raw = CaptureService.latestJpeg ?: error("Screen sharing is off.")
            val showXhair = JarvisCoreBridge.snapshot().optJSONObject("config")?.optBoolean("click_crosshair", true) != false
            val tap = if (showXhair) JarvisAccessibilityService.instance?.recentTapNorm() else null
            if (tap != null) {
                val (marked, pt) = drawCrosshairOnJpeg(raw, tap.first, tap.second)
                JarvisCoreBridge.pushFrame(marked)
                "Screen frame sent (${CaptureService.latestW}x${CaptureService.latestH}) — red crosshair marks last tap at (${pt.first}, ${pt.second}): adjust from it if missed."
            } else {
                JarvisCoreBridge.pushFrame(raw)
                "Screen frame sent (${CaptureService.latestW}x${CaptureService.latestH})."
            }
        }
        "phone_draw" -> execDraw(args)
        "phone_show_card" -> JarvisCanvasOverlay.showCard(ctx, args)
        "phone_alarm" -> setAlarm(args)
        "phone_system" -> execSystem(args)
        "phone_intent" -> execIntent(args)
        "phone_setting" -> execSetting(args)
        "pc_bridge" -> execPcBridge(args)
        "snippet" -> {
            val clip = args.optString("text")
            setClipboard(clip); "Copied snippet."
        }
        else -> error("Unsupported device tool: $name")
    }

    fun executePcAction(action: String, a: JSONObject): String = when (action) {
        "alarm" -> setAlarm(a)
        "timer" -> {
            val r = JarvisCoreBridge.runLocalTool("timer", a)
            val out = r.optString("output")
            if (r.optBoolean("ok")) out else error(out.ifEmpty { "Timer failed" })
        }
        "reminder" -> {
            val mapped = JSONObject(a.toString())
            val sub = a.optString("action", "list").lowercase()
            mapped.put("action", when (sub) {
                "add" -> "add_reminder"
                "done", "update" -> "update_reminder"
                "remove", "delete" -> "remove_reminder"
                "snooze" -> "snooze"
                else -> "list_reminders"
            })
            if (sub == "done") mapped.put("status", "done")
            val r = JarvisCoreBridge.runLocalTool("memory", mapped)
            val out = r.optString("output")
            if (r.optBoolean("ok")) out else error(out.ifEmpty { "Reminder failed" })
        }
        "open_app" -> openApp(a.optString("name"), a.optString("package"))
        "list_apps" -> listApps()
        "read_screen" -> needAcc().let { if (a.optBoolean("structured", true)) it.readScreenStructured() else it.readScreenText() }
        "tap_text" -> needAcc().tapSmart(a.optString("text"), a.optString("role").ifEmpty { null }, a.optInt("occurrence", 1), a.optBoolean("scrollToFind", false)).let { if (it.ok) it.detail else error(it.detail) }
        "tap_index" -> needAcc().tapByIndexSmart(a.optInt("index")).let { if (it.ok) it.detail else error(it.detail) }
        "long_press" -> execAct(JSONObject(a.toString()).put("action", "long_press"))
        "double_tap" -> execAct(JSONObject(a.toString()).put("action", "double_tap"))
        "swipe", "drag" -> execAct(JSONObject(a.toString()).put("action", "swipe"))
        "wait_for" -> execAct(JSONObject(a.toString()).put("action", "wait_for"))
        "type" -> {
            val idx = if (a.has("index") && !a.isNull("index")) a.optInt("index") else null
            needAcc().typeSmart(a.optString("text"), a.optString("target").ifEmpty { null }, idx, a.optBoolean("clear", false), a.optBoolean("enter", false)).let { if (it.ok) it.detail else error(it.detail) }
        }
        "scroll" -> if (needAcc().scroll(a.optString("direction", "down"))) "Scrolled." else error("Scroll failed.")
        "key" -> if (needAcc().global(a.optString("key"))) "Key sent." else error("Key failed.")
        "workflow" -> runWorkflow(a)
        "torch" -> setTorch(if (a.has("on")) a.optBoolean("on") else null)
        "battery" -> batteryInfo()
        "volume" -> volume(a)
        "dnd" -> setDnd(a.optString("mode", "priority"))
        "brightness" -> brightness(a)
        "network" -> networkInfo()
        "notifications" -> notifications()
        "reply_notification" -> replyNotification(a)
        "auto_reply" -> autoReply(a)
        "read_otp" -> readOtp(a)
        "media" -> mediaTool(a)
        "clipboard_get" -> getClipboard()
        "clipboard_set" -> { setClipboard(a.optString("text")); "Copied to clipboard." }
        "open_url" -> openUrl(a.optString("url"))
        "open_settings" -> openSettings(a.optString("panel"))
        "sms_draft" -> draftSms(a.optString("to"), a.optString("body"))
        "email_draft" -> draftEmail(a.optString("to"), a.optString("subject").ifEmpty { a.optString("title") }, a.optString("body"), a.optString("cc"))
        "dial" -> openDialer(a.optString("number"))
        "calendar_add" -> addCalendar(a)
        "play_media" -> playMedia(a.optString("query"), a.optString("package"))
        "navigate" -> navigate(a.optString("destination").ifEmpty { a.optString("query").ifEmpty { a.optString("location") } }, a.optString("mode"))
        "take_photo" -> takePhoto(a.optString("mode"))
        "share" -> shareText(a.optString("text"))
        "web_search" -> openUrl("https://www.google.com/search?q=" + Uri.encode(a.optString("query")))
        "routine" -> runRoutine(a.optString("name", "focus"))
        "overlay" -> overlayControl(a.optString("action", "status"))
        "draw" -> execDraw(a)
        "show_card" -> JarvisCanvasOverlay.showCard(ctx, a)
        "current_app" -> needAcc().currentAppInfo().let { "${it["appLabel"]} (${it["packageName"]})" }
        "device_info" -> deviceInfo().toString()
        "usage_stats" -> usageStats(a.optInt("hours", 24))
        "sensors" -> sensorsSnapshot()
        "press_enter" -> if (needAcc().pressEnter()) "Pressed Enter." else error("IME enter unavailable.")
        "clear_text" -> needAcc().typeSmart("", a.optString("target").ifEmpty { null }, null, true, false).let { if (it.ok) "Cleared field." else error(it.detail) }
        "notify", "toast" -> {
            val txt = listOf(a.optString("title"), a.optString("message").ifEmpty { a.optString("text") }).filter { it.isNotBlank() }.joinToString(": ").ifEmpty { "Message from PC Jarvis" }
            JarvisOverlayService.update("listening", txt)
            "Shown on phone: $txt"
        }
        "vibrate" -> {
            @Suppress("DEPRECATION")
            val v = ctx.getSystemService(android.os.Vibrator::class.java)
            @Suppress("DEPRECATION")
            v?.vibrate(a.optLong("ms", 220L).coerceIn(40L, 2000L))
            "Vibrated."
        }
        "setting_get" -> settingGet(a.optString("namespace", "system"), a.optString("key"))
        "setting_set" -> settingSet(a.optString("namespace", "system"), a.optString("key"), a.optString("value"))
        "dumpsys" -> dumpsys(a.optString("service", "battery"))
        else -> error("Refused unsupported PC action: $action")
    }

    private fun needAcc(): JarvisAccessibilityService =
        JarvisAccessibilityService.instance ?: error("Accessibility is off. Enable Jarvis control in Abilities.")

    /** Draws a MiniSkydive-style crisp red calibration crosshair at normalized (x01, y01) onto a JPEG frame. */
    private fun drawCrosshairOnJpeg(raw: ByteArray, x01: Float, y01: Float): Pair<ByteArray, Pair<Int, Int>> = runCatching {
        val opts = android.graphics.BitmapFactory.Options().apply { inMutable = true }
        val bmp = android.graphics.BitmapFactory.decodeByteArray(raw, 0, raw.size, opts) ?: return raw to (0 to 0)
        val cx = (x01 * (bmp.width - 1)).coerceIn(0f, (bmp.width - 1).toFloat())
        val cy = (y01 * (bmp.height - 1)).coerceIn(0f, (bmp.height - 1).toFloat())
        val c = android.graphics.Canvas(bmp)
        val rad = 14f
        val halo = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
            style = android.graphics.Paint.Style.STROKE
            color = android.graphics.Color.WHITE
            strokeWidth = 2.5f
        }
        val redStroke = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
            style = android.graphics.Paint.Style.STROKE
            color = android.graphics.Color.rgb(255, 32, 32)
            strokeWidth = 3f
        }
        val redFill = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
            style = android.graphics.Paint.Style.FILL
            color = android.graphics.Color.rgb(255, 32, 32)
        }
        c.drawCircle(cx, cy, rad + 1.5f, halo)
        c.drawCircle(cx, cy, rad, redStroke)
        c.drawLine(cx - rad - 7f, cy, cx + rad + 7f, cy, redStroke)
        c.drawLine(cx, cy - rad - 7f, cx, cy + rad + 7f, redStroke)
        c.drawCircle(cx, cy, 3.5f, redFill)
        val out = java.io.ByteArrayOutputStream()
        bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, 72, out)
        bmp.recycle()
        out.toByteArray() to (cx.toInt() to cy.toInt())
    }.getOrElse { raw to (0 to 0) }

    private fun execDraw(a: JSONObject): String = when (a.optString("action", "annotate").lowercase()) {
        "pen", "open_pen" -> JarvisCanvasOverlay.openPen(ctx, a.optString("color", "#78ffe2"))
        "clear", "hide" -> { JarvisCanvasOverlay.clearAnnotations(); JarvisCanvasOverlay.closePen(); "Cleared screen drawings." }
        else -> {
            val arr = a.optJSONArray("shapes") ?: JSONArray()
            val list = mutableListOf<JarvisCanvasOverlay.Shape>()
            for (i in 0 until minOf(arr.length(), 20)) {
                val o = arr.optJSONObject(i) ?: continue
                val t = o.optString("type", "rect").lowercase()
                val nx = JarvisLogic.normalizeCoord(o.optDouble("x"), 500.0) ?: 0.5f
                val ny = JarvisLogic.normalizeCoord(o.optDouble("y"), 500.0) ?: 0.5f
                val nw = if (o.has("w")) (JarvisLogic.normalizeCoord(o.optDouble("w"), 200.0) ?: 0.2f) else 0f
                val nh = if (o.has("h")) (JarvisLogic.normalizeCoord(o.optDouble("h"), 80.0) ?: 0.08f) else 0f
                val x2 = JarvisLogic.normalizeCoord(o.optDouble("x2"), 600.0) ?: 0.6f
                val y2 = JarvisLogic.normalizeCoord(o.optDouble("y2"), 600.0) ?: 0.6f
                val nr = if (o.has("r")) (JarvisLogic.normalizeCoord(o.optDouble("r"), 90.0) ?: 0.09f) else 0.09f
                val colHex = when (o.optString("color", a.optString("color")).lowercase()) {
                    "amber", "warn", "yellow" -> "#ffc46b"
                    "coral", "red", "error" -> "#ff7b6b"
                    "green", "ok" -> "#5cf2a5"
                    "white" -> "#eefcfa"
                    else -> "#78ffe2"
                }
                list.add(
                    JarvisCanvasOverlay.Shape(
                        type = t, x = nx, y = ny, w = nw, h = nh, x2 = x2, y2 = y2, r = nr,
                        label = o.optString("label"), color = android.graphics.Color.parseColor(colHex),
                    )
                )
            }
            if (list.isEmpty()) error("phone_draw annotate needs a non-empty shapes array.")
            JarvisCanvasOverlay.drawShapes(ctx, list, a.optBoolean("clearFirst", true), a.optInt("durationSec", 10))
        }
    }

    private fun execAct(a: JSONObject): String = when (a.optString("action")) {
        "tap_index" -> needAcc().tapByIndexSmart(a.optInt("index")).let { if (it.ok) it.detail else error(it.detail) }
        "tap_pos" -> {
            val x = JarvisLogic.normalizeCoord(a.optDouble("x"), 500.0) ?: error("Invalid x")
            val y = JarvisLogic.normalizeCoord(a.optDouble("y"), 500.0) ?: error("Invalid y")
            if (needAcc().tapRelative(x, y)) "Tapped." else error("Tap failed.")
        }
        "double_tap" -> {
            val x = JarvisLogic.normalizeCoord(a.optDouble("x"), 500.0) ?: error("Invalid x")
            val y = JarvisLogic.normalizeCoord(a.optDouble("y"), 500.0) ?: error("Invalid y")
            if (needAcc().doubleTapRelative(x, y)) "Double-tapped." else error("Double-tap failed.")
        }
        "long_press" -> {
            val t = a.optString("text")
            if (t.isNotBlank()) if (needAcc().longPressByText(t)) "Long-pressed." else error("Not found.")
            else {
                val x = JarvisLogic.normalizeCoord(a.optDouble("x"), 500.0) ?: error("Invalid x")
                val y = JarvisLogic.normalizeCoord(a.optDouble("y"), 500.0) ?: error("Invalid y")
                if (needAcc().longPressRelative(x, y)) "Long-pressed." else error("Failed.")
            }
        }
        "scroll" -> if (needAcc().scroll(a.optString("direction", "down"))) "Scrolled." else error("Scroll failed.")
        "swipe", "drag" -> {
            needAcc().safetyBlockReason()?.let { error(it) }
            val x1 = JarvisLogic.normalizeCoord(a.optDouble("x1"), 500.0) ?: error("Invalid x1")
            val y1 = JarvisLogic.normalizeCoord(a.optDouble("y1"), 700.0) ?: error("Invalid y1")
            val x2 = JarvisLogic.normalizeCoord(a.optDouble("x2"), 500.0) ?: error("Invalid x2")
            val y2 = JarvisLogic.normalizeCoord(a.optDouble("y2"), 300.0) ?: error("Invalid y2")
            if (needAcc().swipeRelative(x1, y1, x2, y2, a.optLong("durationMs", 300L))) "Swiped." else error("Swipe failed.")
        }
        "key" -> if (needAcc().global(a.optString("key"))) "Executed." else error("Key failed.")
        "press_enter" -> if (needAcc().pressEnter()) "Pressed Enter." else error("IME enter unavailable.")
        "clear_text" -> needAcc().typeSmart("", a.optString("target").ifEmpty { null }, null, true, false).let { if (it.ok) "Cleared field." else error(it.detail) }
        "wait_for" -> if (needAcc().waitForText(a.optString("text"), a.optBoolean("gone", false), a.optLong("timeoutMs", 6000L))) "Verified." else error("Timed out.")
        "list_apps" -> listApps()
        "current_app" -> needAcc().currentAppInfo().let { "${it["appLabel"]} (${it["packageName"]})" }
        else -> error("Unknown phone_act action")
    }

    private fun execSystem(a: JSONObject): String = when (a.optString("action")) {
        "battery" -> batteryInfo()
        "volume" -> volume(a)
        "brightness" -> brightness(a)
        "torch" -> setTorch(if (a.has("on")) a.optBoolean("on") else null)
        "network" -> networkInfo()
        "overlay" -> overlayControl(a.optString("subAction", "status"))
        "clipboard_get" -> getClipboard()
        "clipboard_set" -> { setClipboard(a.optString("text")); "Copied." }
        "notifications" -> notifications()
        "reply_notification" -> replyNotification(a)
        "auto_reply" -> autoReply(a)
        "read_otp" -> readOtp(a)
        "media" -> mediaTool(a)
        "device_info" -> deviceInfo().toString()
        "usage_stats" -> usageStats(a.optInt("hours", 24))
        "sensors" -> sensorsSnapshot()
        "dumpsys" -> dumpsys(a.optString("service", "battery"))
        "routine" -> runRoutine(a.optString("name", "focus"))
        else -> error("Unknown phone_system action")
    }

    private fun execIntent(a: JSONObject): String = when (a.optString("action")) {
        "open_url" -> openUrl(a.optString("url"))
        "open_settings" -> openSettings(a.optString("panel"))
        "sms_draft" -> draftSms(a.optString("to"), a.optString("body"))
        "email_draft" -> draftEmail(a.optString("to"), a.optString("subject").ifEmpty { a.optString("title") }, a.optString("body"), a.optString("cc"))
        "dial" -> openDialer(a.optString("number"))
        "calendar_add" -> addCalendar(a)
        "play_media" -> playMedia(a.optString("query"), a.optString("package"))
        "navigate" -> navigate(a.optString("destination").ifEmpty { a.optString("query").ifEmpty { a.optString("location") } }, a.optString("mode"))
        "take_photo" -> takePhoto(a.optString("mode"))
        "share" -> shareText(a.optString("text"))
        "web_search" -> openUrl("https://www.google.com/search?q=" + Uri.encode(a.optString("query")))
        else -> error("Unknown phone_intent action")
    }

    private fun execSetting(a: JSONObject): String =
        if (a.optString("action") == "set") settingSet(a.optString("namespace", "system"), a.optString("key"), a.optString("value"))
        else settingGet(a.optString("namespace", "system"), a.optString("key"))

    private fun execPcBridge(a: JSONObject): String {
        val base = JarvisCoreBridge.snapshot().optJSONObject("config")?.optString("pc_bridge_url", "").orEmpty().trim()
        val tok = SecretStore.get(ctx, "pc_bridge_token").trim()
        if (base.isEmpty() || tok.isEmpty()) error("Set PC Bridge URL & token in Controls first.")
        val res = when (a.optString("action").lowercase()) {
            "status" -> JarvisCoreBridge.bridgeStatus(base, tok)
            "ask" -> JarvisCoreBridge.bridgeAsk(base, tok, a.optString("text"), a.optBoolean("interrupt", false))
            "messages" -> JarvisCoreBridge.bridgeMessages(base, tok, a.optInt("since", 0))
            "stop" -> JarvisCoreBridge.bridgeStop(base, tok)
            "sync_flows", "sync", "sync_all" -> JarvisCoreBridge.bridgeSync(base, tok)
            "list_tools" -> JarvisCoreBridge.bridgeListTools(base, tok)
            "call_tool" -> JarvisCoreBridge.bridgeCallTool(base, tok, a.optString("toolName"), a.optJSONObject("toolArgs") ?: JSONObject())
            "agent" -> JarvisCoreBridge.bridgeAgent(
                base, tok,
                JSONObject()
                    .put("action", a.optString("subAction", "list"))
                    .put("id", a.optString("id"))
                    .put("type", a.optString("type", "researcher"))
                    .put("title", a.optString("title"))
                    .put("brief", a.optString("brief").ifEmpty { a.optString("text") })
                    .put("text", a.optString("text"))
                    .put("returns", a.optString("returns", "answer")),
            )
            "routine" -> JarvisCoreBridge.bridgeRoutine(
                base, tok,
                JSONObject()
                    .put("action", a.optString("subAction", "list"))
                    .put("id", a.optString("id"))
                    .put("title", a.optString("title"))
                    .put("brief", a.optString("brief").ifEmpty { a.optString("text") })
                    .put("type", a.optString("type", "researcher"))
                    .put("due", a.optString("due"))
                    .put("repeat", a.optString("repeat")),
            )
            else -> error("Unknown pc_bridge action")
        }
        val out = res.optString("output")
        if (res.optBoolean("ok") && a.optString("action").equals("agent", true) && a.optString("subAction").lowercase() in setOf("start", "send")) {
            Regex("""\[([^\]]+)]""").find(out)?.groupValues?.getOrNull(1)?.let { JarvisBridgeService.watchAgent(it) }
        }
        return if (res.optBoolean("ok")) out else error(out.ifEmpty { "PC bridge failed" })
    }

    fun runWorkflow(args: JSONObject): String {
        val s = needAcc()
        val savedName = args.optString("saved").trim()
        val steps: JSONArray = if (savedName.isNotEmpty() && !args.has("steps")) {
            val flows = JarvisCoreBridge.snapshot().optJSONArray("flows") ?: JSONArray()
            var hit: JSONArray? = null
            for (i in 0 until flows.length()) {
                val f = flows.optJSONObject(i) ?: continue
                if (f.optString("title").contains(savedName, true) || f.optString("id") == savedName) {
                    val ws = f.optJSONArray("workflow_steps")
                    if (ws != null && ws.length() > 0) { hit = ws; break }
                }
            }
            hit ?: error("No saved workflow matching \"$savedName\".")
        } else {
            args.optJSONArray("steps") ?: error("phone_workflow needs steps array")
        }
        val saveAs = args.optString("saveAs").trim()
        if (saveAs.isNotEmpty() && steps.length() > 0) {
            JarvisCoreBridge.saveWorkflow(saveAs, steps)
        }
        val max = minOf(steps.length(), 40)
        val stopOnError = args.optBoolean("stopOnError", true)
        val log = StringBuilder()
        val deadline = SystemClock.uptimeMillis() + 120_000L
        cancelWorkflow = false
        activeWorkflowTitle = saveAs.ifEmpty { savedName.ifEmpty { "Workflow" } }
        var done = 0
        try {
            for (i in 0 until max) {
                if (cancelWorkflow) { log.append("${i + 1}. cancelled by user\n"); break }
                if (SystemClock.uptimeMillis() > deadline) { log.append("${i + 1}. timeout\n"); break }
                val st = steps.optJSONObject(i) ?: continue
                val act = st.optString("action").trim().lowercase()
                val opt = st.optBoolean("optional", false)
                val res = runCatching {
                    when (act) {
                        "open_app" -> openApp(st.optString("name"), st.optString("package")).also { Thread.sleep(600L) }
                        "tap" -> {
                            val idx = if (st.has("index")) st.optInt("index") else -1
                            val r = if (idx > 0) s.tapByIndexSmart(idx) else s.tapSmart(st.optString("text"), st.optString("role").ifEmpty { null }, st.optInt("occurrence", 1), st.optBoolean("scrollToFind", false))
                            if (r.ok) r.detail else error(r.detail)
                        }
                        "type" -> s.typeSmart(st.optString("text"), st.optString("target").ifEmpty { null }, null, st.optBoolean("clear", false), st.optBoolean("enter", false)).let { if (it.ok) it.detail else error(it.detail) }
                        "scroll" -> { if (s.scroll(st.optString("direction", "down"))) "Scrolled" else error("Scroll failed") }
                        "key" -> { if (s.global(st.optString("key"))) "Key" else error("Key failed") }
                        "wait" -> { Thread.sleep(st.optLong("ms", 500L).coerceIn(50L, 15_000L)); "Waited" }
                        "wait_for" -> { if (s.waitForText(st.optString("text"), st.optBoolean("gone", false), st.optLong("timeoutMs", 8000L))) "Found" else error("Timed out") }
                        "open_url" -> openUrl(st.optString("url")).also { Thread.sleep(500L) }
                        "open_settings" -> openSettings(st.optString("panel")).also { Thread.sleep(450L) }
                        "read" -> s.readScreenStructured().take(800)
                        else -> error("Unknown step action: $act")
                    }
                }
                if (res.isSuccess || opt) { done++; log.append("${i + 1}. $act: ok\n") }
                else { log.append("${i + 1}. $act: FAIL (${res.exceptionOrNull()?.message})\n"); if (stopOnError) break }
            }
        } finally {
            activeWorkflowTitle = null
            cancelWorkflow = false
        }
        val screen = if (args.optBoolean("readAfter", true)) "\n\nScreen now:\n" + s.readScreenStructured().take(3000) else ""
        return "Workflow $done/$max\n$log$screen"
    }

    private fun openApp(name: String, pkgArg: String): String {
        val pm = ctx.packageManager
        val targetPkg = pkgArg.trim().ifEmpty { findPackage(name.trim()) }
        if (targetPkg.isEmpty()) error("No app matching \"$name\".")
        val i = pm.getLaunchIntentForPackage(targetPkg)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) ?: error("Cannot launch $targetPkg")
        ctx.startActivity(i)
        return "Opened $targetPkg."
    }

    private fun findPackage(query: String): String {
        if (query.isEmpty()) return ""
        val pm = ctx.packageManager
        if (pm.getLaunchIntentForPackage(query) != null) return query
        val resolved = pm.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
        val low = query.lowercase()
        var partial = ""
        for (ri in resolved) {
            val pkg = ri.activityInfo?.packageName ?: continue
            val lbl = runCatching { ri.loadLabel(pm).toString() }.getOrDefault(pkg)
            if (lbl.equals(query, true) || pkg.equals(query, true)) return pkg
            if (partial.isEmpty() && (lbl.lowercase().contains(low) || pkg.lowercase().contains(low))) partial = pkg
        }
        return partial
    }

    private fun listApps(): String {
        val pm = ctx.packageManager
        val resolved = pm.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
        return resolved.mapNotNull { ri ->
            val p = ri.activityInfo?.packageName ?: return@mapNotNull null
            "${runCatching { ri.loadLabel(pm).toString() }.getOrDefault(p)} ($p)"
        }.distinct().sorted().take(200).joinToString("\n")
    }

    private fun setAlarm(a: JSONObject): String {
        val op = a.optString("action", "set").lowercase()
        val isTimer = a.optString("type") == "timer"
        val label = a.optString("label").ifBlank { "Jarvis" }
        val skipUi = a.optBoolean("skipUi", true)

        fun launch(intent: Intent, okMsg: String, fallbackMsg: String? = null): String = try {
            ctx.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            okMsg
        } catch (_: ActivityNotFoundException) {
            if (fallbackMsg != null) error(fallbackMsg)
            else error("Clock app does not support this action.")
        }

        return when (op) {
            "show_alarms", "list" -> launch(Intent(AlarmClock.ACTION_SHOW_ALARMS), "Opened Alarms.")
            "show_timers" -> launch(
                Intent(AlarmClock.ACTION_SHOW_TIMERS),
                "Opened Timers.",
                "Clock app doesn't expose show_timers directly; try show_alarms."
            )
            "dismiss" -> {
                val intent = if (isTimer) {
                    Intent(AlarmClock.ACTION_DISMISS_TIMER)
                } else {
                    Intent(AlarmClock.ACTION_DISMISS_ALARM).apply {
                        val lbl = a.optString("label").trim()
                        if (lbl.isNotEmpty()) {
                            putExtra(AlarmClock.EXTRA_ALARM_SEARCH_MODE, AlarmClock.ALARM_SEARCH_MODE_LABEL)
                            putExtra(AlarmClock.EXTRA_MESSAGE, lbl)
                        } else {
                            putExtra(AlarmClock.EXTRA_ALARM_SEARCH_MODE, AlarmClock.ALARM_SEARCH_MODE_NEXT)
                        }
                    }
                }
                launch(intent, if (isTimer) "Dismissed timer." else "Dismissed alarm.", "Clock app didn't accept dismiss; use show_alarms.")
            }
            "snooze" -> launch(
                Intent(AlarmClock.ACTION_SNOOZE_ALARM).apply {
                    if (a.has("minutes")) putExtra(AlarmClock.EXTRA_ALARM_SNOOZE_DURATION, a.optInt("minutes", 10).coerceIn(1, 60))
                },
                "Snoozed alarm.",
                "Clock app didn't accept snooze; use show_alarms."
            )
            else -> if (isTimer) {
                val secs = (if (a.has("seconds")) a.optInt("seconds") else a.optInt("minutes", 1) * 60).coerceIn(1, 86400)
                val intent = Intent(AlarmClock.ACTION_SET_TIMER)
                    .putExtra(AlarmClock.EXTRA_LENGTH, secs)
                    .putExtra(AlarmClock.EXTRA_MESSAGE, label)
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, skipUi)
                launch(intent, "Timer set ($label, ${secs}s).")
            } else {
                val h = a.optInt("hour", 8).coerceIn(0, 23)
                val m = (if (a.has("minute")) a.optInt("minute") else a.optInt("minutes", 0)).coerceIn(0, 59)
                val daysRaw = when (val d = a.opt("days")) {
                    is JSONArray -> (0 until d.length()).joinToString(",") { d.optString(it) }
                    is String -> d
                    else -> ""
                }
                val days = JarvisLogic.parseAlarmDays(daysRaw)
                val intent = Intent(AlarmClock.ACTION_SET_ALARM)
                    .putExtra(AlarmClock.EXTRA_HOUR, h)
                    .putExtra(AlarmClock.EXTRA_MINUTES, m)
                    .putExtra(AlarmClock.EXTRA_MESSAGE, label)
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, skipUi)
                if (days.isNotEmpty()) intent.putIntegerArrayListExtra(AlarmClock.EXTRA_DAYS, ArrayList(days))
                if (a.has("vibrate")) intent.putExtra(AlarmClock.EXTRA_VIBRATE, a.optBoolean("vibrate"))
                val repeatNote = if (days.isNotEmpty()) " [repeats: $daysRaw]" else ""
                launch(intent, "Alarm set for %02d:%02d (%s)%s.".format(h, m, label, repeatNote))
            }
        }
    }

    fun setTorch(want: Boolean?): String {
        val cm = ctx.getSystemService(CameraManager::class.java) ?: error("No camera service")
        val id = cm.cameraIdList.firstOrNull { cm.getCameraCharacteristics(it).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true } ?: error("No flash")
        val next = want ?: !torchOn
        cm.setTorchMode(id, next)
        torchOn = next
        return "Flashlight ${if (next) "ON" else "OFF"}."
    }

    private fun batteryInfo(): String {
        val s = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return "Unavailable"
        val pct = JarvisLogic.clampBatteryPercent(s.getIntExtra(BatteryManager.EXTRA_LEVEL, -1), s.getIntExtra(BatteryManager.EXTRA_SCALE, 100))
        val chg = s.getIntExtra(BatteryManager.EXTRA_STATUS, -1).let { it == BatteryManager.BATTERY_STATUS_CHARGING || it == BatteryManager.BATTERY_STATUS_FULL }
        return "Battery $pct%${if (chg) ", charging" else ""}."
    }

    fun volume(a: JSONObject): String {
        val am = ctx.getSystemService(AudioManager::class.java) ?: error("No AudioManager")
        val act = a.optString("subAction").ifEmpty { a.optString("action", "get") }.lowercase()
        val stream = when (a.optString("stream").lowercase()) {
            "ring" -> AudioManager.STREAM_RING
            "alarm" -> AudioManager.STREAM_ALARM
            "notification" -> AudioManager.STREAM_NOTIFICATION
            "call" -> AudioManager.STREAM_VOICE_CALL
            else -> AudioManager.STREAM_MUSIC
        }
        when (act) {
            "set" -> am.setStreamVolume(stream, ((a.optInt("value", 50).coerceIn(0, 100) / 100.0) * am.getStreamMaxVolume(stream)).toInt(), 0)
            "ringer" -> am.ringerMode = when (a.optString("mode").lowercase()) { "silent" -> AudioManager.RINGER_MODE_SILENT; "vibrate" -> AudioManager.RINGER_MODE_VIBRATE; else -> AudioManager.RINGER_MODE_NORMAL }
            "dnd" -> return setDnd(a.optString("mode", "priority"))
            "media" -> {
                val code = when (a.optString("command").lowercase()) { "next" -> KeyEvent.KEYCODE_MEDIA_NEXT; "previous", "prev" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS; "stop" -> KeyEvent.KEYCODE_MEDIA_STOP; "play" -> KeyEvent.KEYCODE_MEDIA_PLAY; "pause" -> KeyEvent.KEYCODE_MEDIA_PAUSE; else -> KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE }
                am.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, code)); am.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, code))
            }
        }
        val pct = (am.getStreamVolume(stream) * 100) / am.getStreamMaxVolume(stream).coerceAtLeast(1)
        return "Volume $pct%"
    }

    fun brightness(a: JSONObject): String {
        if (a.optString("subAction").ifEmpty { a.optString("action", "get") } == "set") {
            if (!Settings.System.canWrite(ctx)) error("Grant Write Settings in Abilities first.")
            val raw = ((a.optInt("value", 50).coerceIn(1, 100) / 100.0) * 255).toInt().coerceIn(1, 255)
            Settings.System.putInt(ctx.contentResolver, Settings.System.SCREEN_BRIGHTNESS_MODE, Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL)
            Settings.System.putInt(ctx.contentResolver, Settings.System.SCREEN_BRIGHTNESS, raw)
        }
        val cur = runCatching { Settings.System.getInt(ctx.contentResolver, Settings.System.SCREEN_BRIGHTNESS) }.getOrDefault(-1)
        return "Brightness ${if (cur >= 0) ((cur / 255.0) * 100).toInt() else -1}%"
    }

    private fun networkInfo(): String {
        val cm = ctx.getSystemService(ConnectivityManager::class.java)
        val caps = cm?.activeNetwork?.let { cm.getNetworkCapabilities(it) }
        val tr = when { caps == null -> "none"; caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"; caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"; caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"; else -> "other" }
        val bt = runCatching { ctx.getSystemService(BluetoothManager::class.java)?.adapter?.isEnabled == true }.getOrDefault(false)
        return JSONObject().put("transport", tr).put("bluetooth", bt).toString()
    }

    private fun notifications(): String {
        val nl = JarvisNotificationListener.instance ?: return "Notification access is off."
        val list = nl.snapshot()
        return if (list.isEmpty()) "No notifications." else list.take(20).joinToString("\n") {
            val rep = if (it["canReply"] == true) " [replyable]" else ""
            "[${it["app"]}$rep] ${it["title"]}: ${it["text"]}"
        }
    }

    private fun replyNotification(a: JSONObject): String {
        val nl = JarvisNotificationListener.instance ?: error("Notification access is off. Enable Jarvis notifications in Abilities.")
        return nl.replyToNotification(
            a.optString("target").ifEmpty { a.optString("query") },
            a.optString("app"),
            a.optString("text"),
        )
    }

    private fun autoReply(a: JSONObject): String {
        val nl = JarvisNotificationListener.instance ?: error("Notification access is off. Enable Jarvis notifications in Abilities.")
        return when (a.optString("subAction", "list").lowercase()) {
            "add", "set" -> nl.addAutoReplyRule(a.optString("target").ifEmpty { a.optString("query") }, a.optString("app"), a.optString("text"), a.optInt("maxReplies", 5))
            "remove", "delete" -> nl.removeAutoReplyRule(a.optString("target").ifEmpty { a.optString("query") })
            "clear", "stop" -> nl.clearAutoReplyRules()
            "pause" -> nl.setAutoReplyPaused(true)
            "resume" -> nl.setAutoReplyPaused(false)
            else -> nl.listAutoReplyRules()
        }
    }

    private fun readOtp(a: JSONObject): String {
        val nl = JarvisNotificationListener.instance ?: error("Notification access is off. Enable Jarvis notifications in Abilities.")
        return nl.readRecentOtp(a.optString("query").ifEmpty { a.optString("app") })
    }

    private fun hasMediaPermission(kind: String): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val imgOk = ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED
            val vidOk = ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.READ_MEDIA_VIDEO) == PackageManager.PERMISSION_GRANTED
            when (kind) {
                "image", "photo" -> imgOk
                "video" -> vidOk
                else -> imgOk || vidOk
            }
        } else {
            ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        }
    }

    private fun mediaTool(a: JSONObject): String {
        val sub = a.optString("subAction", "recent").lowercase()
        val kind = a.optString("kind", "all").lowercase()
        val rawUri = a.optString("uri").trim()
        if (sub == "share" || sub == "open") {
            if (rawUri.isEmpty() || !rawUri.startsWith("content://media/")) {
                error("Pass a content://media/... uri returned by media recent/search.")
            }
            val uri = Uri.parse(rawUri)
            val mime = if (kind == "video" || rawUri.contains("/video/")) "video/*" else "image/*"
            val intent = if (sub == "share") {
                Intent.createChooser(
                    Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
                    "Share media"
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            } else {
                Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            ctx.startActivity(intent)
            return if (sub == "share") "Opened share sheet for $rawUri." else "Opened $rawUri."
        }
        if (!hasMediaPermission(kind)) {
            return "Photos/Media permission is off. Allow Photos and videos in Settings -> Apps -> Jarvis -> Permissions to browse gallery."
        }
        val query = a.optString("query").trim().lowercase()
        val limit = a.optInt("limit", 15).coerceIn(1, 30)
        val col = MediaStore.Files.getContentUri("external")
        val proj = arrayOf(
            MediaStore.Files.FileColumns._ID,
            MediaStore.Files.FileColumns.DISPLAY_NAME,
            MediaStore.Files.FileColumns.MEDIA_TYPE,
            MediaStore.Files.FileColumns.SIZE,
            MediaStore.Files.FileColumns.DATE_ADDED,
            MediaStore.MediaColumns.BUCKET_DISPLAY_NAME,
        )
        val sel = when (kind) {
            "image", "photo" -> "${MediaStore.Files.FileColumns.MEDIA_TYPE}=${MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE}"
            "video" -> "${MediaStore.Files.FileColumns.MEDIA_TYPE}=${MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO}"
            else -> "${MediaStore.Files.FileColumns.MEDIA_TYPE} IN (${MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE},${MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO})"
        }
        val items = mutableListOf<JSONObject>()
        val folders = linkedMapOf<String, Int>()
        ctx.contentResolver.query(col, proj, sel, null, "${MediaStore.Files.FileColumns.DATE_ADDED} DESC")?.use { c ->
            val idCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID)
            val nameCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.DISPLAY_NAME)
            val typeCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MEDIA_TYPE)
            val sizeCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.SIZE)
            val dateCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.DATE_ADDED)
            val bucketCol = c.getColumnIndexOrThrow(MediaStore.MediaColumns.BUCKET_DISPLAY_NAME)
            var scanned = 0
            while (c.moveToNext() && scanned < 250) {
                scanned++
                val name = c.getString(nameCol).orEmpty()
                val folder = c.getString(bucketCol).orEmpty().ifEmpty { "Unknown" }
                val mType = c.getInt(typeCol)
                val isVid = mType == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO
                if (sub == "folders") {
                    folders[folder] = (folders[folder] ?: 0) + 1
                    continue
                }
                if (query.isNotEmpty() && !name.lowercase().contains(query) && !folder.lowercase().contains(query)) continue
                val id = c.getLong(idCol)
                val baseUri = if (isVid) MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                val uri = Uri.withAppendedPath(baseUri, id.toString()).toString()
                items.add(
                    JSONObject()
                        .put("name", name)
                        .put("folder", folder)
                        .put("kind", if (isVid) "video" else "image")
                        .put("sizeKB", (c.getLong(sizeCol) / 1024L))
                        .put("dateEpochSec", c.getLong(dateCol))
                        .put("uri", uri)
                )
                if (items.size >= limit) break
            }
        }
        return if (sub == "folders") {
            if (folders.isEmpty()) "No media folders found."
            else folders.entries.sortedByDescending { it.value }.take(20).joinToString("\n") { "${it.key}: ${it.value}" }
        } else {
            if (items.isEmpty()) "No matching gallery media found."
            else JSONArray(items).toString()
        }
    }

    private fun getClipboard(): String {
        val ref = AtomicReference("")
        val l = CountDownLatch(1)
        main.post {
            val cm = ctx.getSystemService(ClipboardManager::class.java)
            ref.set(cm?.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(ctx)?.toString().orEmpty())
            l.countDown()
        }
        l.await(800, TimeUnit.MILLISECONDS)
        return ref.get().ifEmpty { "(empty)" }
    }

    private fun setClipboard(text: String) {
        main.post { ctx.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("jarvis", text)) }
    }

    private fun openUrl(raw: String): String {
        val scheme = raw.substringBefore(':', "").lowercase()
        if (scheme !in setOf("https", "http", "geo", "mailto", "tel")) error("Blocked URL scheme: $scheme")
        ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(raw)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return "Opened $raw."
    }

    private fun setDnd(mode: String): String {
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: error("NotificationManager unavailable")
        if (!nm.isNotificationPolicyAccessGranted) {
            runCatching { ctx.startActivity(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            return "Opened Do Not Disturb access settings — allow Jarvis once to toggle DND directly."
        }
        val filter = when (mode.lowercase()) {
            "off", "all", "normal" -> NotificationManager.INTERRUPTION_FILTER_ALL
            "none", "total", "silent" -> NotificationManager.INTERRUPTION_FILTER_NONE
            "alarms" -> NotificationManager.INTERRUPTION_FILTER_ALARMS
            else -> NotificationManager.INTERRUPTION_FILTER_PRIORITY
        }
        nm.setInterruptionFilter(filter)
        return "Do Not Disturb set to $mode."
    }

    fun openSettings(panel: String): String {
        val action = when (panel.lowercase()) {
            "wifi" -> Settings.ACTION_WIFI_SETTINGS
            "bluetooth" -> Settings.ACTION_BLUETOOTH_SETTINGS
            "display" -> Settings.ACTION_DISPLAY_SETTINGS
            "sound" -> Settings.ACTION_SOUND_SETTINGS
            "dnd" -> Settings.ACTION_ZEN_MODE_PRIORITY_SETTINGS
            "alarms", "clock" -> AlarmClock.ACTION_SHOW_ALARMS
            "location" -> Settings.ACTION_LOCATION_SOURCE_SETTINGS
            "nfc" -> Settings.ACTION_NFC_SETTINGS
            "airplane" -> Settings.ACTION_AIRPLANE_MODE_SETTINGS
            "apps" -> Settings.ACTION_APPLICATION_SETTINGS
            "data" -> Settings.ACTION_DATA_USAGE_SETTINGS
            "date_time", "time", "date" -> Settings.ACTION_DATE_SETTINGS
            "battery" -> Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS
            "storage" -> Settings.ACTION_INTERNAL_STORAGE_SETTINGS
            "developer", "wireless_debug" -> Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS
            "accessibility" -> Settings.ACTION_ACCESSIBILITY_SETTINGS
            "notifications" -> Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS
            "overlay" -> Settings.ACTION_MANAGE_OVERLAY_PERMISSION
            "write_settings" -> Settings.ACTION_MANAGE_WRITE_SETTINGS
            "usage_access" -> Settings.ACTION_USAGE_ACCESS_SETTINGS
            "assistant" -> Settings.ACTION_VOICE_INPUT_SETTINGS
            else -> Settings.ACTION_SETTINGS
        }
        val i = Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (action == Settings.ACTION_MANAGE_OVERLAY_PERMISSION || action == Settings.ACTION_MANAGE_WRITE_SETTINGS) i.data = Uri.parse("package:${ctx.packageName}")
        try {
            ctx.startActivity(i)
        } catch (_: ActivityNotFoundException) {
            ctx.startActivity(Intent(if (panel.lowercase() == "dnd") Settings.ACTION_SOUND_SETTINGS else Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
        return "Opened $panel settings."
    }

    private fun draftSms(to: String, body: String): String {
        ctx.startActivity(Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:${Uri.encode(to)}")).putExtra("sms_body", body).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return "Opened SMS draft."
    }

    private fun draftEmail(to: String, subject: String, body: String, cc: String): String {
        val intent = Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:${Uri.encode(to.trim())}"))
            .putExtra(Intent.EXTRA_SUBJECT, subject)
            .putExtra(Intent.EXTRA_TEXT, body)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val ccList = cc.split(',').map { it.trim() }.filter { it.isNotEmpty() }.toTypedArray()
        if (ccList.isNotEmpty()) intent.putExtra(Intent.EXTRA_CC, ccList)
        return try {
            ctx.startActivity(intent)
            "Opened email draft."
        } catch (_: ActivityNotFoundException) {
            error("No email app installed.")
        }
    }

    private fun playMedia(query: String, pkg: String): String {
        val q = query.trim()
        if (q.isEmpty()) error("play_media needs a query.")
        val intent = Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH)
            .putExtra(SearchManager.QUERY, q)
            .putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (pkg.isNotBlank()) intent.`package` = pkg.trim()
        return try {
            ctx.startActivity(intent)
            "Playing \"$q\"${if (pkg.isNotBlank()) " in $pkg" else ""}."
        } catch (_: ActivityNotFoundException) {
            openUrl("https://www.youtube.com/results?search_query=" + Uri.encode(q))
            "No media player handled search; opened YouTube results for \"$q\"."
        }
    }

    private fun navigate(destination: String, mode: String): String {
        val dest = destination.trim()
        if (dest.isEmpty()) error("navigate needs a destination.")
        val m = when (mode.lowercase()) {
            "walk", "walking", "w" -> "w"
            "bike", "biking", "cycling", "b" -> "b"
            "two_wheeler", "motorcycle", "l" -> "l"
            else -> "d"
        }
        val navIntent = Intent(Intent.ACTION_VIEW, Uri.parse("google.navigation:q=${Uri.encode(dest)}&mode=$m"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            ctx.startActivity(navIntent)
            "Starting navigation to $dest."
        } catch (_: ActivityNotFoundException) {
            val geoIntent = Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=${Uri.encode(dest)}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(geoIntent)
            "Opened maps for $dest."
        }
    }

    private fun takePhoto(mode: String): String {
        val action = if (mode.equals("video", true)) MediaStore.INTENT_ACTION_VIDEO_CAMERA else MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA
        return try {
            ctx.startActivity(Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            "Opened ${if (mode.equals("video", true)) "video camera" else "camera"}."
        } catch (_: ActivityNotFoundException) {
            error("Camera app unavailable.")
        }
    }

    private fun openDialer(number: String): String {
        ctx.startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:${Uri.encode(number)}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return "Opened dialer."
    }

    private fun addCalendar(a: JSONObject): String {
        val intent = Intent(Intent.ACTION_INSERT, CalendarContract.Events.CONTENT_URI)
            .putExtra(CalendarContract.Events.TITLE, a.optString("title"))
            .putExtra(CalendarContract.Events.DESCRIPTION, a.optString("description"))
            .putExtra(CalendarContract.Events.EVENT_LOCATION, a.optString("location"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (a.has("startMs") && a.optLong("startMs") > 0L) {
            val start = a.optLong("startMs")
            intent.putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, start)
            val end = a.optLong("endMs", start + 3_600_000L)
            intent.putExtra(CalendarContract.EXTRA_EVENT_END_TIME, end.coerceAtLeast(start))
        }
        if (a.optBoolean("allDay", false)) {
            intent.putExtra(CalendarContract.EXTRA_EVENT_ALL_DAY, true)
        }
        ctx.startActivity(intent)
        return "Opened Calendar event."
    }

    private fun shareText(text: String): String {
        ctx.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), "Share").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return "Opened Share sheet."
    }

    fun isTorchOn(): Boolean = torchOn

    fun runRoutine(name: String): String = when (name.lowercase()) {
        "focus" -> { runCatching { volume(JSONObject().put("action", "ringer").put("mode", "vibrate")) }; runCatching { brightness(JSONObject().put("action", "set").put("value", 35)) }; "Focus routine applied." }
        "night" -> { runCatching { volume(JSONObject().put("action", "ringer").put("mode", "silent")) }; runCatching { brightness(JSONObject().put("action", "set").put("value", 12)) }; runCatching { setTorch(false) }; "Night routine applied." }
        "ready" -> { runCatching { volume(JSONObject().put("action", "ringer").put("mode", "normal")) }; runCatching { brightness(JSONObject().put("action", "set").put("value", 80)) }; runCatching { overlayControl("show") }; "Ready routine applied." }
        "drive" -> { runCatching { volume(JSONObject().put("action", "set").put("stream", "music").put("value", 75)) }; "Drive routine applied." }
        else -> error("Unknown routine: $name")
    }

    fun overlayControl(action: String): String = when (action) {
        "show" -> {
            if (!Settings.canDrawOverlays(ctx)) error("Allow Display over other apps first.")
            ContextCompat.startForegroundService(ctx, Intent(ctx, JarvisOverlayService::class.java).setAction(JarvisOverlayService.ACTION_START))
            "Overlay ON."
        }
        "hide" -> { ctx.stopService(Intent(ctx, JarvisOverlayService::class.java)); JarvisOverlayService.isRunning = false; "Overlay OFF." }
        else -> "Overlay active=${JarvisOverlayService.isRunning}, permitted=${Settings.canDrawOverlays(ctx)}"
    }

    fun currentVolumeInfo(): Pair<Int, String> {
        val am = ctx.getSystemService(AudioManager::class.java) ?: return 50 to "normal"
        val cur = am.getStreamVolume(AudioManager.STREAM_MUSIC)
        val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
        val ringer = when (am.ringerMode) {
            AudioManager.RINGER_MODE_SILENT -> "silent"
            AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
            else -> "normal"
        }
        return ((cur * 100) / max) to ringer
    }

    fun currentBrightnessPct(): Int {
        val cur = runCatching { Settings.System.getInt(ctx.contentResolver, Settings.System.SCREEN_BRIGHTNESS) }.getOrDefault(-1)
        return if (cur >= 0) ((cur / 255.0) * 100).toInt() else -1
    }

    fun adbGrantCommands(): String = buildString {
        appendLine("adb shell pm grant ${ctx.packageName} android.permission.WRITE_SECURE_SETTINGS")
        appendLine("adb shell pm grant ${ctx.packageName} android.permission.DUMP")
        append("adb shell appops set ${ctx.packageName} GET_USAGE_STATS allow")
    }

    private fun usageStats(hoursRaw: Int): String {
        if (!hasUsageStats()) error("Usage Access is off. Grant it in Controls → Usage Access.")
        val hours = hoursRaw.coerceIn(1, 168)
        val usm = ctx.getSystemService(UsageStatsManager::class.java) ?: error("UsageStatsManager unavailable")
        val end = System.currentTimeMillis()
        val stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, end - hours * 3_600_000L, end) ?: emptyList()
        val pm = ctx.packageManager
        val grouped = mutableMapOf<String, Long>()
        for (u in stats) if (u.totalTimeInForeground > 0) grouped[u.packageName] = (grouped[u.packageName] ?: 0L) + u.totalTimeInForeground
        if (grouped.isEmpty()) return "No app usage recorded in last ${hours}h."
        return grouped.entries.sortedByDescending { it.value }.take(12).joinToString("\n") { (pkg, ms) ->
            val lbl = runCatching { pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)
            "$lbl: ${ms / 60_000L}m"
        }
    }

    private fun sensorsSnapshot(): String {
        val sm = ctx.getSystemService(SensorManager::class.java) ?: error("SensorManager unavailable")
        val list = sm.getSensorList(Sensor.TYPE_ALL) ?: emptyList()
        return "${list.size} sensors: " + list.take(15).joinToString(", ") { it.name }
    }

    fun deviceInfo(): JSONObject {
        val am = ctx.getSystemService(ActivityManager::class.java)
        val mi = ActivityManager.MemoryInfo(); am?.getMemoryInfo(mi)
        val st = StatFs(Environment.getDataDirectory().path)
        val totalGb = Math.round((st.totalBytes / 1_073_741_824.0) * 10) / 10.0
        val freeGb = Math.round((st.availableBytes / 1_073_741_824.0) * 10) / 10.0
        val usedGb = Math.round((totalGb - freeGb).coerceAtLeast(0.0) * 10) / 10.0
        val dm = ctx.resources.displayMetrics
        val devOpts = runCatching { Settings.Global.getInt(ctx.contentResolver, Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 0) == 1 }.getOrDefault(false)
        val usbDebug = runCatching { Settings.Global.getInt(ctx.contentResolver, Settings.Global.ADB_ENABLED, 0) == 1 }.getOrDefault(false)
        val wifiDebug = runCatching { Settings.Global.getInt(ctx.contentResolver, "adb_wifi_enabled", 0) == 1 }.getOrDefault(false)
        val net = runCatching {
            val cm = ctx.getSystemService(ConnectivityManager::class.java)
            val caps = cm?.activeNetwork?.let { cm.getNetworkCapabilities(it) }
            when { caps == null -> "none"; caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"; caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"; caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"; else -> "other" }
        }.getOrDefault("unknown")
        val bt = runCatching { ctx.getSystemService(BluetoothManager::class.java)?.adapter?.isEnabled == true }.getOrDefault(false)
        return JSONObject()
            .put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
            .put("android", Build.VERSION.RELEASE)
            .put("sdk", Build.VERSION.SDK_INT)
            .put("securityPatch", Build.VERSION.SECURITY_PATCH)
            .put("screen", "${dm.widthPixels}x${dm.heightPixels} @${dm.densityDpi}dpi")
            .put("uptimeMin", (SystemClock.elapsedRealtime() / 60_000L).toInt())
            .put("ramTotalMb", mi.totalMem / 1_048_576L)
            .put("ramAvailMb", mi.availMem / 1_048_576L)
            .put("storageTotalGb", totalGb)
            .put("storageUsedGb", usedGb)
            .put("storageFreeGb", freeGb)
            .put("net", net)
            .put("bluetooth", bt)
            .put("devOptions", devOpts)
            .put("usbDebug", usbDebug)
            .put("wifiDebug", wifiDebug)
            .put("accessibility", JarvisAccessibilityService.instance != null)
            .put("overlay", Settings.canDrawOverlays(ctx))
            .put("overlayRunning", JarvisOverlayService.isRunning)
            .put("notifications", JarvisNotificationListener.instance != null)
            .put("writeSettings", Settings.System.canWrite(ctx))
            .put("writeSecure", ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED)
            .put("dump", ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.DUMP) == PackageManager.PERMISSION_GRANTED)
            .put("usageStats", hasUsageStats())
            .put("bridgeRunning", JarvisBridgeService.isRunning)
            .put("adbCommands", adbGrantCommands())
    }

    private fun hasUsageStats(): Boolean {
        val aom = ctx.getSystemService(AppOpsManager::class.java) ?: return false
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) aom.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), ctx.packageName)
        else @Suppress("DEPRECATION") aom.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), ctx.packageName)
        return mode == AppOpsManager.MODE_ALLOWED
    }

    private fun settingGet(ns: String, key: String): String = when (ns) {
        "global" -> Settings.Global.getString(ctx.contentResolver, key)
        "secure" -> Settings.Secure.getString(ctx.contentResolver, key)
        else -> Settings.System.getString(ctx.contentResolver, key)
    } ?: "(null)"

    private fun settingSet(ns: String, key: String, value: String): String {
        val ok = when (ns) { "global" -> key in safeGlobal; "secure" -> key in safeSecure; else -> key in safeSystem }
        if (!ok) error("Blocked: $ns/$key is not allowlisted.")
        when (ns) {
            "global" -> Settings.Global.putString(ctx.contentResolver, key, value)
            "secure" -> Settings.Secure.putString(ctx.contentResolver, key, value)
            else -> Settings.System.putString(ctx.contentResolver, key, value)
        }
        return "Set $ns/$key=$value"
    }

    private fun dumpsys(service: String): String {
        if (service !in safeDumpsys) error("Allowed services: ${safeDumpsys.joinToString()}")
        val proc = ProcessBuilder("dumpsys", service).redirectErrorStream(true).start()
        val out = BufferedReader(InputStreamReader(proc.inputStream)).use { br ->
            val sb = StringBuilder(); var line = br.readLine()
            while (line != null && sb.length < 4000) { sb.append(line).append('\n'); line = br.readLine() }
            sb.toString()
        }
        proc.waitFor(); return out.trim()
    }
}
