package com.hugol.jarvisphone

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.AppOpsManager
import android.app.usage.UsageStatsManager
import android.bluetooth.BluetoothManager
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
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.projection.MediaProjectionManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.StatFs
import android.os.SystemClock
import android.provider.AlarmClock
import android.provider.Settings
import android.util.Base64
import android.view.KeyEvent
import android.view.WindowManager
import androidx.activity.result.ActivityResult
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.Locale
import java.util.TimeZone

/**
 * Full PC-parity native Android bridge:
 * - Floating on-screen Jarvis overlay (SYSTEM_ALERT_WINDOW)
 * - Upgraded Accessibility controls (structured tree, indexed taps, scroll, long press, IME enter, global actions)
 * - Hardware & system controls (volume, ringer, media keys, brightness, torch, network, alarms, URLs, Settings panels)
 * - Deep telemetry & optional ADB-granted permissions (UsageStats, WriteSettings, WriteSecureSettings, read-only Dumpsys)
 */
@CapacitorPlugin(
    name = "JarvisDevice",
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone"),
        Permission(strings = [Manifest.permission.CAMERA], alias = "camera"),
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")
    ]
)
class JarvisDevicePlugin : Plugin() {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var torchOn = false

    companion object {
        // Explicit safety allowlist for WRITE_SECURE_SETTINGS / WRITE_SETTINGS mutations.
        private val SAFE_SYSTEM_KEYS = setOf(
            "screen_off_timeout", "screen_brightness", "screen_brightness_mode",
            "accelerometer_rotation", "font_scale", "haptic_feedback_enabled",
            "sound_effects_enabled", "vibrate_when_ringing"
        )
        private val SAFE_GLOBAL_KEYS = setOf(
            "animator_duration_scale", "transition_animation_scale", "window_animation_scale",
            "stay_on_while_plugged_in", "private_dns_mode", "private_dns_specifier"
        )
        private val SAFE_SECURE_KEYS = setOf(
            "ui_night_mode", "night_display_activated", "accessibility_display_inversion_enabled",
            "lock_screen_show_notifications", "show_ime_with_hard_keyboard"
        )
        private val SAFE_DUMPSYS = setOf(
            "battery", "meminfo", "thermalservice", "wifi", "connectivity", "power", "cpuinfo", "diskstats"
        )
    }

    // ---- media permissions ----
    private fun granted(p: String) = ContextCompat.checkSelfPermission(context, p) == PackageManager.PERMISSION_GRANTED
    private fun notificationsAllowed(): Boolean = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        granted(Manifest.permission.POST_NOTIFICATIONS)
    } else {
        NotificationManagerCompat.from(context).areNotificationsEnabled()
    }
    private fun permState(): JSObject = JSObject()
        .put("microphone", granted(Manifest.permission.RECORD_AUDIO))
        .put("camera", granted(Manifest.permission.CAMERA))
        .put("notifications", notificationsAllowed())

    @PluginMethod
    fun ensureMediaPermissions(call: PluginCall) {
        if (activity == null) { call.reject("Activity unavailable"); return }
        val aliases = mutableListOf("microphone")
        if (call.getBoolean("camera", false) == true) aliases.add("camera")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) aliases.add("notifications")
        requestPermissionForAliases(aliases.toTypedArray(), call, "permResult")
    }

    @PermissionCallback
    fun permResult(call: PluginCall) { call.resolve(permState()) }

    // ---- floating on-screen Jarvis overlay ----
    private fun canOverlay(): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(context)

    @PluginMethod
    fun overlayStatus(call: PluginCall) {
        call.resolve(JSObject().put("permitted", canOverlay()).put("active", JarvisOverlayService.isRunning))
    }

    @PluginMethod
    fun openOverlaySettings(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                val i = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${context.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(i)
                call.resolve(JSObject().put("ok", true))
                return
            } catch (_: Exception) {}
        }
        openSettingsIntent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, call, packageScoped = true)
    }

    @PluginMethod
    fun startOverlay(call: PluginCall) {
        if (!canOverlay()) { call.reject("Display over other apps permission is off. Grant it in Abilities → Overlay."); return }
        try {
            val i = Intent(context, JarvisOverlayService::class.java).setAction(JarvisOverlayService.ACTION_START)
            ContextCompat.startForegroundService(context, i)
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            call.reject("Could not start overlay: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun stopOverlay(call: PluginCall) {
        try { context.stopService(Intent(context, JarvisOverlayService::class.java)) } catch (_: Exception) {}
        JarvisOverlayService.isRunning = false
        call.resolve(JSObject().put("ok", true))
    }

    @PluginMethod
    fun updateOverlay(call: PluginCall) {
        JarvisOverlayService.update(call.getString("state"), call.getString("caption"))
        call.resolve(JSObject().put("ok", true))
    }

    // ---- background live-call microphone foreground service ----
    @PluginMethod
    fun startCallService(call: PluginCall) {
        if (!granted(Manifest.permission.RECORD_AUDIO)) {
            call.reject("Microphone permission is required before starting background call mode.")
            return
        }
        try {
            val i = Intent(context, JarvisCallService::class.java).setAction(JarvisCallService.ACTION_START)
            ContextCompat.startForegroundService(context, i)
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            call.reject("Could not start background mic service: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun stopCallService(call: PluginCall) {
        try {
            context.stopService(Intent(context, JarvisCallService::class.java))
            JarvisCallService.isRunning = false
        } catch (_: Exception) {}
        call.resolve(JSObject().put("ok", true))
    }

    // ---- screen capture (MediaProjection) ----
    @PluginMethod
    fun requestScreenCapture(call: PluginCall) {
        if (CaptureService.isRunning && CaptureService.projection != null) {
            call.resolve(JSObject().put("ok", true)); return
        }
        val mpm = context.getSystemService(MediaProjectionManager::class.java)
            ?: run { call.reject("Screen capture service unavailable"); return }
        try {
            startActivityForResult(call, mpm.createScreenCaptureIntent(), "screenCaptureResult")
        } catch (e: Exception) {
            call.reject("Could not start screen sharing prompt: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @ActivityCallback
    fun screenCaptureResult(call: PluginCall, result: ActivityResult) {
        val data = result.data
        if (result.resultCode == Activity.RESULT_OK && data != null) {
            CaptureService.lastError = null
            val intent = Intent(context, CaptureService::class.java).apply {
                action = CaptureService.ACTION_START
                putExtra(CaptureService.EXTRA_RESULT_CODE, result.resultCode)
                putExtra(CaptureService.EXTRA_DATA, data)
            }
            try {
                ContextCompat.startForegroundService(context, intent)
                call.resolve(JSObject().put("ok", true))
            } catch (e: Exception) {
                call.reject("Could not launch screen sharing service: ${e.message ?: e.javaClass.simpleName}")
            }
        } else {
            call.reject("Screen sharing permission denied")
        }
    }

    @PluginMethod
    fun screenCaptureStatus(call: PluginCall) {
        call.resolve(JSObject()
            .put("active", CaptureService.isRunning)
            .put("hasFrame", CaptureService.latestJpeg != null)
            .put("width", CaptureService.latestW)
            .put("height", CaptureService.latestH)
            .put("error", CaptureService.lastError))
    }

    @PluginMethod
    fun stopScreenCapture(call: PluginCall) {
        try { context.stopService(Intent(context, CaptureService::class.java)) } catch (_: Exception) {}
        CaptureService.release()
        CaptureService.lastError = null
        call.resolve(JSObject().put("ok", true))
    }

    @PluginMethod
    fun grabFrame(call: PluginCall) {
        val err = CaptureService.lastError
        if (err != null && !CaptureService.isRunning) { call.reject(err); return }
        val jpg = CaptureService.latestJpeg
        if (jpg == null) {
            call.reject(if (CaptureService.isRunning) "No screen frame yet — wait a second and try again." else "Screen sharing is off — turn on Phone screen vision first.")
            return
        }
        call.resolve(JSObject()
            .put("data", Base64.encodeToString(jpg, Base64.NO_WRAP))
            .put("mimeType", "image/jpeg")
            .put("width", CaptureService.latestW)
            .put("height", CaptureService.latestH))
    }

    // ---- deep access matrix (all official Android & ADB-grantable privileges) ----
    private fun hasUsageStats(): Boolean {
        val aom = context.getSystemService(AppOpsManager::class.java) ?: return false
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            aom.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
        } else {
            @Suppress("DEPRECATION")
            aom.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    private fun canWriteSystemSettings(): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.System.canWrite(context)

    @PluginMethod
    fun systemAccessStatus(call: PluginCall) {
        val enabledSetting = try {
            Settings.Secure.getString(context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES)
        } catch (_: Exception) { null }
        val accEnabled = JarvisAccessibilityService.instance != null ||
            JarvisLogic.isAccessibilityServiceEnabled(enabledSetting, context.packageName, JarvisAccessibilityService::class.java.name)
        val pkg = context.packageName
        val adbCmds = listOf(
            "adb shell appops set $pkg SYSTEM_ALERT_WINDOW allow",
            "adb shell appops set $pkg WRITE_SETTINGS allow",
            "adb shell appops set $pkg GET_USAGE_STATS allow",
            "adb shell pm grant $pkg android.permission.WRITE_SECURE_SETTINGS",
            "adb shell pm grant $pkg android.permission.DUMP"
        ).joinToString("\n")
        call.resolve(JSObject()
            .put("overlay", canOverlay())
            .put("overlayRunning", JarvisOverlayService.isRunning)
            .put("accessibility", accEnabled)
            .put("notifications", JarvisNotificationListener.instance != null)
            .put("writeSettings", canWriteSystemSettings())
            .put("usageStats", hasUsageStats())
            .put("writeSecureSettings", granted(Manifest.permission.WRITE_SECURE_SETTINGS))
            .put("dump", granted(Manifest.permission.DUMP))
            .put("packageName", pkg)
            .put("adbCommands", adbCmds))
    }

    // ---- accessibility control ----
    private fun svc(call: PluginCall): JarvisAccessibilityService? {
        val s = JarvisAccessibilityService.instance
        if (s == null) call.reject("Accessibility is off. Enable Jarvis control in Abilities → Accessibility.")
        return s
    }

    @PluginMethod
    fun accessibilityStatus(call: PluginCall) {
        val enabledSetting = try {
            Settings.Secure.getString(context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES)
        } catch (_: Exception) { null }
        val accEnabled = JarvisAccessibilityService.instance != null ||
            JarvisLogic.isAccessibilityServiceEnabled(enabledSetting, context.packageName, JarvisAccessibilityService::class.java.name)
        call.resolve(JSObject()
            .put("enabled", accEnabled)
            .put("notificationsEnabled", JarvisNotificationListener.instance != null))
    }

    @PluginMethod
    fun currentApp(call: PluginCall) {
        val info = JarvisAccessibilityService.instance?.currentAppInfo() ?: mapOf("packageName" to "", "className" to "", "appLabel" to "")
        call.resolve(JSObject().put("packageName", info["packageName"]).put("className", info["className"]).put("appLabel", info["appLabel"]))
    }

    private fun openSettingsIntent(action: String, call: PluginCall, packageScoped: Boolean = false) {
        try {
            val i = Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (packageScoped) i.data = Uri.fromParts("package", context.packageName, null)
            context.startActivity(i)
            call.resolve(JSObject().put("ok", true))
        } catch (_: Exception) {
            try {
                val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                    .setData(Uri.fromParts("package", context.packageName, null))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(fallback)
                call.resolve(JSObject().put("ok", true))
            } catch (e: Exception) {
                call.reject("Could not open Android Settings: ${e.message ?: e.javaClass.simpleName}")
            }
        }
    }

    @PluginMethod fun openAccessibilitySettings(call: PluginCall) = openSettingsIntent(Settings.ACTION_ACCESSIBILITY_SETTINGS, call)
    @PluginMethod fun openNotificationSettings(call: PluginCall) = openSettingsIntent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS, call)

    private fun resolveSettingsAction(panel: String?): Pair<String, Boolean> = when (panel?.trim()?.lowercase()) {
        "wifi" -> Settings.ACTION_WIFI_SETTINGS to false
        "bluetooth" -> Settings.ACTION_BLUETOOTH_SETTINGS to false
        "airplane" -> Settings.ACTION_AIRPLANE_MODE_SETTINGS to false
        "display" -> Settings.ACTION_DISPLAY_SETTINGS to false
        "sound" -> Settings.ACTION_SOUND_SETTINGS to false
        "battery" -> Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS to false
        "apps" -> Settings.ACTION_APPLICATION_SETTINGS to false
        "storage" -> Settings.ACTION_INTERNAL_STORAGE_SETTINGS to false
        "developer", "wireless_debug" -> Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS to false
        "accessibility" -> Settings.ACTION_ACCESSIBILITY_SETTINGS to false
        "notifications" -> Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS to false
        "overlay" -> Settings.ACTION_MANAGE_OVERLAY_PERMISSION to true
        "write_settings" -> Settings.ACTION_MANAGE_WRITE_SETTINGS to true
        "usage_access" -> Settings.ACTION_USAGE_ACCESS_SETTINGS to false
        "location" -> Settings.ACTION_LOCATION_SOURCE_SETTINGS to false
        "security" -> Settings.ACTION_SECURITY_SETTINGS to false
        "date" -> Settings.ACTION_DATE_SETTINGS to false
        else -> Settings.ACTION_SETTINGS to false
    }

    @PluginMethod
    fun openSettingsPanel(call: PluginCall) {
        val p = call.getString("panel")?.trim()?.lowercase()
        if (p == "overlay") { openOverlaySettings(call); return }
        val (action, scoped) = resolveSettingsAction(p)
        openSettingsIntent(action, call, packageScoped = scoped)
    }

    @PluginMethod
    fun readScreen(call: PluginCall) {
        val s = svc(call) ?: return
        val text = s.readScreenText()
        call.resolve(JSObject().put("text", text).put("chars", text.length))
    }

    @PluginMethod
    fun readScreenStructured(call: PluginCall) {
        val s = svc(call) ?: return
        val text = s.readScreenStructured()
        call.resolve(JSObject().put("text", text).put("chars", text.length))
    }

    @PluginMethod
    fun tapIndex(call: PluginCall) {
        val s = svc(call) ?: return
        val idx = call.getInt("index") ?: run { call.reject("tapIndex needs index"); return }
        val res = s.tapByIndexSmart(idx)
        if (res.ok) call.resolve(JSObject().put("ok", true).put("detail", res.detail).put("changed", res.changed))
        else call.reject(res.detail)
    }

    @PluginMethod
    fun tapText(call: PluginCall) {
        val s = svc(call) ?: return
        val text = call.getString("text")?.trim()
        if (text.isNullOrEmpty()) { call.reject("tapText needs text"); return }
        val res = s.tapSmart(
            query = text,
            role = call.getString("role")?.trim()?.ifEmpty { null },
            occurrence = call.getInt("occurrence") ?: 1,
            scrollToFind = call.getBoolean("scrollToFind", false) == true,
            maxScrolls = call.getInt("maxScrolls") ?: 5
        )
        if (res.ok) call.resolve(JSObject().put("ok", true).put("detail", res.detail).put("changed", res.changed))
        else call.reject(res.detail)
    }

    @PluginMethod
    fun waitForText(call: PluginCall) {
        val s = svc(call) ?: return
        val text = call.getString("text")?.trim()
        if (text.isNullOrEmpty()) { call.reject("waitForText needs text"); return }
        val gone = call.getBoolean("gone", false) == true
        val timeoutMs = (call.getInt("timeoutMs") ?: 6000).toLong()
        val ok = s.waitForText(text, gone = gone, timeoutMs = timeoutMs)
        if (ok) call.resolve(JSObject().put("ok", true).put("detail", if (gone) "\"$text\" disappeared" else "\"$text\" appeared"))
        else call.reject(if (gone) "\"$text\" is still on screen after ${timeoutMs}ms" else "\"$text\" did not appear within ${timeoutMs}ms")
    }

    @PluginMethod
    fun longPressText(call: PluginCall) {
        val s = svc(call) ?: return
        val text = call.getString("text")?.trim()
        if (text.isNullOrEmpty()) { call.reject("longPressText needs text"); return }
        val dur = (call.getInt("durationMs") ?: 650).toLong()
        if (s.longPressByText(text, dur)) call.resolve(JSObject().put("ok", true))
        else call.reject("No long-pressable control matching \"$text\"")
    }

    @PluginMethod
    fun longPressPosition(call: PluginCall) {
        val s = svc(call) ?: return
        val x = JarvisLogic.normalizeCoord(call.getDouble("x"), 500.0) ?: run { call.reject("Invalid x"); return }
        val y = JarvisLogic.normalizeCoord(call.getDouble("y"), 500.0) ?: run { call.reject("Invalid y"); return }
        val dur = (call.getInt("durationMs") ?: 650).toLong()
        if (s.longPressRelative(x, y, dur)) call.resolve(JSObject().put("ok", true))
        else call.reject("Long-press gesture failed")
    }

    @PluginMethod
    fun typeText(call: PluginCall) {
        val s = svc(call) ?: return
        val text = call.getString("text") ?: run { call.reject("typeText needs text"); return }
        val res = s.typeSmart(
            text = text,
            target = call.getString("target")?.trim()?.ifEmpty { null },
            index = call.getInt("index"),
            clearFirst = call.getBoolean("clear", false) == true,
            pressEnterAfter = call.getBoolean("enter", false) == true
        )
        if (res.ok) call.resolve(JSObject().put("ok", true).put("detail", res.detail).put("changed", res.changed))
        else call.reject(res.detail)
    }

    @PluginMethod
    fun clearText(call: PluginCall) {
        val s = svc(call) ?: return
        val res = s.typeSmart(
            text = "",
            target = call.getString("target")?.trim()?.ifEmpty { null },
            index = call.getInt("index"),
            clearFirst = true
        )
        if (res.ok) call.resolve(JSObject().put("ok", true).put("detail", "Cleared field"))
        else call.reject(res.detail)
    }

    @PluginMethod
    fun pressEnter(call: PluginCall) {
        val s = svc(call) ?: return
        if (s.pressEnter()) call.resolve(JSObject().put("ok", true)) else call.reject("IME enter unavailable or failed")
    }

    @PluginMethod
    fun scroll(call: PluginCall) {
        val s = svc(call) ?: return
        val dir = call.getString("direction")?.trim() ?: "down"
        if (s.scroll(dir)) call.resolve(JSObject().put("ok", true)) else call.reject("Invalid direction \"$dir\" (use up/down/left/right)")
    }

    @PluginMethod
    fun tapPosition(call: PluginCall) {
        val s = svc(call) ?: return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) { call.reject("Tap gestures require Android 7.0+"); return }
        val x = JarvisLogic.normalizeCoord(call.getDouble("x"), 500.0) ?: run { call.reject("tapPosition needs x (0-1000)"); return }
        val y = JarvisLogic.normalizeCoord(call.getDouble("y"), 500.0) ?: run { call.reject("tapPosition needs y (0-1000)"); return }
        if (s.tapRelative(x, y)) call.resolve(JSObject().put("ok", true)) else call.reject("Tap gesture failed")
    }

    @PluginMethod
    fun swipe(call: PluginCall) {
        val s = svc(call) ?: return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) { call.reject("Swipe gestures require Android 7.0+"); return }
        val x1 = JarvisLogic.normalizeCoord(call.getDouble("x1"), 500.0) ?: run { call.reject("swipe needs x1"); return }
        val y1 = JarvisLogic.normalizeCoord(call.getDouble("y1"), 700.0) ?: run { call.reject("swipe needs y1"); return }
        val x2 = JarvisLogic.normalizeCoord(call.getDouble("x2"), 500.0) ?: run { call.reject("swipe needs x2"); return }
        val y2 = JarvisLogic.normalizeCoord(call.getDouble("y2"), 300.0) ?: run { call.reject("swipe needs y2"); return }
        val duration = (call.getInt("durationMs") ?: 300).toLong().coerceIn(50L, 2000L)
        if (s.swipeRelative(x1, y1, x2, y2, duration)) call.resolve(JSObject().put("ok", true)) else call.reject("Swipe gesture failed")
    }

    @PluginMethod
    fun key(call: PluginCall) {
        val s = svc(call) ?: return
        val name = call.getString("key")?.trim()
        if (name.isNullOrEmpty()) { call.reject("key needs a name"); return }
        if (s.global(name)) call.resolve(JSObject().put("ok", true)) else call.reject("Unknown or failed key \"$name\"")
    }

    /** Looks up a launchable app package by exact package name or fuzzy label. */
    private fun findLaunchPackage(pkgOrName: String): String? {
        val q = pkgOrName.trim()
        if (q.isEmpty()) return null
        val pm = context.packageManager
        if (pm.getLaunchIntentForPackage(q) != null) return q
        val launchIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.queryIntentActivities(launchIntent, PackageManager.ResolveInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.queryIntentActivities(launchIntent, 0)
        }
        val low = q.lowercase()
        var partialHit: String? = null
        for (ri in resolved) {
            val pkg = ri.activityInfo?.packageName ?: continue
            val label = try { ri.loadLabel(pm).toString() } catch (_: Exception) { pkg }
            if (label.equals(q, ignoreCase = true) || pkg.equals(q, ignoreCase = true)) return pkg
            if (partialHit == null && (label.lowercase().contains(low) || pkg.lowercase().contains(low))) partialHit = pkg
        }
        return partialHit
    }

    /** Executes an ordered multi-step Android UI workflow atomically in a single native round-trip. */
    @PluginMethod
    fun runWorkflow(call: PluginCall) {
        val s = svc(call) ?: return
        val stepsArr = call.getArray("steps")
        if (stepsArr == null || stepsArr.length() == 0) { call.reject("runWorkflow needs a non-empty steps array"); return }
        if (stepsArr.length() > 25) { call.reject("Workflow too long (max 25 steps)"); return }
        val stopOnError = call.getBoolean("stopOnError", true) != false
        val readAfter = call.getBoolean("readAfter", true) != false

        Thread {
            val startedAll = SystemClock.uptimeMillis()
            val deadline = startedAll + 45_000L
            val results = JSArray()
            var completed = 0
            var failedStep = -1
            var allOk = true

            for (i in 0 until stepsArr.length()) {
                if (SystemClock.uptimeMillis() > deadline) {
                    allOk = false
                    failedStep = i + 1
                    results.put(JSObject().put("step", i + 1).put("action", "timeout").put("ok", false).put("detail", "Workflow exceeded 45s budget"))
                    break
                }
                val stepObj = try { stepsArr.getJSONObject(i) } catch (_: Exception) { null }
                val action = stepObj?.optString("action")?.trim()?.lowercase().orEmpty()
                val optional = stepObj?.optBoolean("optional", false) == true
                val maxRetries = (stepObj?.optInt("retry", 1) ?: 1).coerceIn(0, 2)
                val stepStart = SystemClock.uptimeMillis()
                var ok = false
                var detail = ""

                if (stepObj == null || action.isEmpty()) {
                    ok = false; detail = "Missing action"
                } else {
                    for (attempt in 0..maxRetries) {
                        val res = runCatching {
                            when (action) {
                                "open_app" -> {
                                    val want = stepObj.optString("package").ifBlank { stepObj.optString("name") }
                                    val pkg = findLaunchPackage(want)
                                        ?: return@runCatching false to "No app matching \"$want\""
                                    val intent = context.packageManager.getLaunchIntentForPackage(pkg)?.apply {
                                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                    } ?: return@runCatching false to "Cannot launch $pkg"
                                    val beforePkg = s.currentAppInfo()["packageName"].orEmpty()
                                    context.startActivity(intent)
                                    // Wait briefly until the new app actually takes focus.
                                    val waitEnd = SystemClock.uptimeMillis() + 3500L
                                    while (SystemClock.uptimeMillis() < waitEnd) {
                                        val cur = s.currentAppInfo()["packageName"].orEmpty()
                                        if (cur == pkg || (cur.isNotEmpty() && cur != beforePkg)) break
                                        Thread.sleep(150L)
                                    }
                                    Thread.sleep(250L)
                                    true to "Opened $pkg"
                                }
                                "tap" -> {
                                    val idx = if (stepObj.has("index") && !stepObj.isNull("index")) stepObj.optInt("index") else -1
                                    val txt = stepObj.optString("text").trim()
                                    when {
                                        idx > 0 -> s.tapByIndexSmart(idx).let { it.ok to it.detail }
                                        txt.isNotEmpty() -> s.tapSmart(
                                            query = txt,
                                            role = stepObj.optString("role").trim().ifEmpty { null },
                                            occurrence = stepObj.optInt("occurrence", 1),
                                            scrollToFind = stepObj.optBoolean("scrollToFind", false),
                                            maxScrolls = stepObj.optInt("maxScrolls", 5)
                                        ).let { it.ok to it.detail }
                                        stepObj.has("x") && stepObj.has("y") -> {
                                            val x = JarvisLogic.normalizeCoord(stepObj.optDouble("x"), 500.0)
                                            val y = JarvisLogic.normalizeCoord(stepObj.optDouble("y"), 500.0)
                                            if (x == null || y == null) false to "Invalid x/y"
                                            else {
                                                val tapped = s.tapRelative(x, y)
                                                if (tapped) s.waitForUiSettled(SystemClock.uptimeMillis() - 50)
                                                tapped to if (tapped) "Tapped (${stepObj.optInt("x")},${stepObj.optInt("y")})" else "Tap gesture cancelled"
                                            }
                                        }
                                        else -> false to "tap needs text, index, or x/y"
                                    }
                                }
                                "long_press" -> {
                                    val txt = stepObj.optString("text").trim()
                                    val dur = stepObj.optLong("durationMs", 650L)
                                    if (txt.isNotEmpty()) {
                                        val lp = s.longPressByText(txt, dur)
                                        lp to if (lp) "Long-pressed \"$txt\"" else "No control matching \"$txt\""
                                    } else {
                                        val x = JarvisLogic.normalizeCoord(stepObj.optDouble("x"), 500.0)
                                        val y = JarvisLogic.normalizeCoord(stepObj.optDouble("y"), 500.0)
                                        if (x == null || y == null) false to "Invalid x/y"
                                        else s.longPressRelative(x, y, dur).let { it to if (it) "Long-pressed coords" else "Long-press cancelled" }
                                    }
                                }
                                "type" -> {
                                    val text = stepObj.optString("text", "")
                                    val target = stepObj.optString("target").trim().ifEmpty { null }
                                    val idx = if (stepObj.has("index") && !stepObj.isNull("index")) stepObj.optInt("index") else null
                                    val clear = stepObj.optBoolean("clear", false)
                                    val enter = stepObj.optBoolean("enter", false)
                                    s.typeSmart(text, target = target, index = idx, clearFirst = clear, pressEnterAfter = enter)
                                        .let { it.ok to it.detail }
                                }
                                "scroll" -> {
                                    val dir = stepObj.optString("direction", "down").trim().lowercase()
                                    val count = stepObj.optInt("count", 1).coerceIn(1, 6)
                                    var did = 0
                                    for (k in 0 until count) {
                                        if (s.scroll(dir)) { did++; Thread.sleep(160L) } else break
                                    }
                                    (did == count) to "Scrolled $dir x$did"
                                }
                                "swipe" -> {
                                    val x1 = JarvisLogic.normalizeCoord(stepObj.optDouble("x1"), 500.0)
                                    val y1 = JarvisLogic.normalizeCoord(stepObj.optDouble("y1"), 700.0)
                                    val x2 = JarvisLogic.normalizeCoord(stepObj.optDouble("x2"), 500.0)
                                    val y2 = JarvisLogic.normalizeCoord(stepObj.optDouble("y2"), 300.0)
                                    val dur = stepObj.optLong("durationMs", 300L)
                                    if (x1 == null || y1 == null || x2 == null || y2 == null) false to "Invalid swipe coords"
                                    else s.swipeRelative(x1, y1, x2, y2, dur).let { it to if (it) "Swiped" else "Swipe cancelled" }
                                }
                                "key" -> {
                                    val k = stepObj.optString("key").trim()
                                    val okKey = s.global(k)
                                    if (okKey) Thread.sleep(200L)
                                    okKey to if (okKey) "Pressed $k" else "Unknown/failed key \"$k\""
                                }
                                "wait" -> {
                                    val ms = stepObj.optLong("ms", 500L).coerceIn(50L, 10_000L)
                                    Thread.sleep(ms)
                                    true to "Waited ${ms}ms"
                                }
                                "wait_for" -> {
                                    val txt = stepObj.optString("text").trim()
                                    val gone = stepObj.optBoolean("gone", false)
                                    val tmo = stepObj.optLong("timeoutMs", 6000L)
                                    if (txt.isEmpty()) false to "wait_for needs text"
                                    else s.waitForText(txt, gone = gone, timeoutMs = tmo)
                                        .let { it to if (it) (if (gone) "\"$txt\" gone" else "Found \"$txt\"") else "Timed out waiting for \"$txt\"" }
                                }
                                "assert_text" -> {
                                    val txt = stepObj.optString("text").trim()
                                    val gone = stepObj.optBoolean("gone", false)
                                    if (txt.isEmpty()) false to "assert_text needs text"
                                    else {
                                        val present = s.hasText(txt)
                                        val hit = if (gone) !present else present
                                        hit to if (hit) "Verified \"$txt\"" else "Assert failed for \"$txt\" (present=$present)"
                                    }
                                }
                                "open_url" -> {
                                    val raw = stepObj.optString("url").trim()
                                    val scheme = raw.substringBefore(':', "").lowercase()
                                    if (scheme !in setOf("https", "http", "geo", "mailto", "tel")) {
                                        false to "Blocked URL scheme \"$scheme\""
                                    } else {
                                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(raw)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                                        Thread.sleep(600L)
                                        true to "Opened $raw"
                                    }
                                }
                                "open_settings" -> {
                                    val panel = stepObj.optString("panel").trim().lowercase()
                                    val (act, scoped) = resolveSettingsAction(panel)
                                    val i = Intent(act).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                    if (scoped) i.data = Uri.fromParts("package", context.packageName, null)
                                    context.startActivity(i)
                                    Thread.sleep(450L)
                                    true to "Opened $panel settings"
                                }
                                "read" -> {
                                    val txt = if (stepObj.optBoolean("structured", true)) s.readScreenStructured() else s.readScreenText()
                                    true to txt.take(1200)
                                }
                                else -> false to "Unknown action \"$action\""
                            }
                        }.getOrElse { e -> false to (e.message ?: e.javaClass.simpleName) }
                        ok = res.first
                        detail = res.second
                        if (ok || action in setOf("wait", "wait_for", "assert_text", "open_app", "open_url", "open_settings", "read")) break
                        if (attempt < maxRetries) try { Thread.sleep(280L) } catch (_: InterruptedException) { break }
                    }
                }

                val elapsed = SystemClock.uptimeMillis() - stepStart
                results.put(JSObject()
                    .put("step", i + 1)
                    .put("action", action)
                    .put("ok", ok || optional)
                    .put("skipped", !ok && optional)
                    .put("detail", detail)
                    .put("ms", elapsed))
                if (ok || optional) {
                    completed++
                } else {
                    allOk = false
                    failedStep = i + 1
                    if (stopOnError) break
                }
            }

            val screen = if (readAfter) s.readScreenStructured().take(4500) else ""
            call.resolve(JSObject()
                .put("ok", allOk)
                .put("completed", completed)
                .put("total", stepsArr.length())
                .put("failedStep", failedStep)
                .put("elapsedMs", SystemClock.uptimeMillis() - startedAll)
                .put("results", results)
                .put("screen", screen))
        }.start()
    }

    // ---- hardware & system controls ----
    @PluginMethod
    fun deviceVolume(call: PluginCall) {
        val am = context.getSystemService(AudioManager::class.java)
            ?: run { call.reject("AudioManager unavailable"); return }
        val action = call.getString("action")?.trim()?.lowercase() ?: "get"
        val streamName = call.getString("stream")?.trim()?.lowercase() ?: "music"
        val stream = when (streamName) {
            "ring" -> AudioManager.STREAM_RING
            "alarm" -> AudioManager.STREAM_ALARM
            "notification" -> AudioManager.STREAM_NOTIFICATION
            "call" -> AudioManager.STREAM_VOICE_CALL
            else -> AudioManager.STREAM_MUSIC
        }
        try {
            when (action) {
                "set" -> {
                    val pct = (call.getInt("value") ?: 50).coerceIn(0, 100)
                    val max = am.getStreamMaxVolume(stream)
                    val target = ((pct / 100.0) * max).toInt().coerceIn(0, max)
                    am.setStreamVolume(stream, target, 0)
                }
                "ringer" -> {
                    val mode = when (call.getString("mode")?.lowercase()) {
                        "silent" -> AudioManager.RINGER_MODE_SILENT
                        "vibrate" -> AudioManager.RINGER_MODE_VIBRATE
                        else -> AudioManager.RINGER_MODE_NORMAL
                    }
                    am.ringerMode = mode
                }
                "media" -> {
                    val code = when (call.getString("command")?.lowercase()) {
                        "next" -> KeyEvent.KEYCODE_MEDIA_NEXT
                        "previous", "prev" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS
                        "stop" -> KeyEvent.KEYCODE_MEDIA_STOP
                        "play" -> KeyEvent.KEYCODE_MEDIA_PLAY
                        "pause" -> KeyEvent.KEYCODE_MEDIA_PAUSE
                        else -> KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
                    }
                    am.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, code))
                    am.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, code))
                }
            }
            val cur = am.getStreamVolume(stream)
            val max = am.getStreamMaxVolume(stream).coerceAtLeast(1)
            val ringer = when (am.ringerMode) {
                AudioManager.RINGER_MODE_SILENT -> "silent"
                AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
                else -> "normal"
            }
            call.resolve(JSObject()
                .put("stream", streamName)
                .put("percent", (cur * 100) / max)
                .put("level", cur)
                .put("max", max)
                .put("ringer", ringer))
        } catch (e: Exception) {
            call.reject("Volume error: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun deviceBrightness(call: PluginCall) {
        val action = call.getString("action")?.trim()?.lowercase() ?: "get"
        if (action == "set") {
            if (!canWriteSystemSettings()) {
                call.reject("Modify system settings permission is off. Grant it in Abilities → Write Settings.")
                return
            }
            val pct = (call.getInt("value") ?: 50).coerceIn(1, 100)
            val raw = ((pct / 100.0) * 255).toInt().coerceIn(1, 255)
            try {
                Settings.System.putInt(context.contentResolver, Settings.System.SCREEN_BRIGHTNESS_MODE, Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL)
                Settings.System.putInt(context.contentResolver, Settings.System.SCREEN_BRIGHTNESS, raw)
            } catch (e: Exception) {
                call.reject("Brightness error: ${e.message ?: e.javaClass.simpleName}")
                return
            }
        }
        val cur = try { Settings.System.getInt(context.contentResolver, Settings.System.SCREEN_BRIGHTNESS) } catch (_: Exception) { -1 }
        val pct = if (cur >= 0) ((cur / 255.0) * 100).toInt() else -1
        call.resolve(JSObject().put("percent", pct).put("raw", cur).put("canWrite", canWriteSystemSettings()))
    }

    @PluginMethod
    fun deviceTorch(call: PluginCall) {
        val cm = context.getSystemService(CameraManager::class.java)
            ?: run { call.reject("Camera service unavailable"); return }
        try {
            val camId = cm.cameraIdList.firstOrNull { id ->
                cm.getCameraCharacteristics(id).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            } ?: run { call.reject("No flashlight on this device"); return }
            val target = call.getBoolean("on") ?: !torchOn
            cm.setTorchMode(camId, target)
            torchOn = target
            call.resolve(JSObject().put("on", torchOn))
        } catch (e: Exception) {
            call.reject("Torch error: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun deviceNetwork(call: PluginCall) {
        val cm = context.getSystemService(ConnectivityManager::class.java)
        val caps = cm?.activeNetwork?.let { cm.getNetworkCapabilities(it) }
        val transport = when {
            caps == null -> "none"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
            else -> "other"
        }
        val wm = context.applicationContext.getSystemService(WifiManager::class.java)
        @Suppress("DEPRECATION")
        val wi = try { wm?.connectionInfo } catch (_: Exception) { null }
        val airplane = try { Settings.Global.getInt(context.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 0) == 1 } catch (_: Exception) { false }
        val btOn = try {
            val bm = context.getSystemService(BluetoothManager::class.java)
            bm?.adapter?.isEnabled == true
        } catch (_: Exception) { false }
        call.resolve(JSObject()
            .put("transport", transport)
            .put("online", caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true)
            .put("vpn", caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true)
            .put("wifiEnabled", wm?.isWifiEnabled == true)
            .put("wifiRssi", wi?.rssi ?: 0)
            .put("wifiLinkMbps", wi?.linkSpeed ?: 0)
            .put("airplane", airplane)
            .put("bluetoothEnabled", btOn))
    }

    @PluginMethod
    fun openUrl(call: PluginCall) {
        val raw = call.getString("url")?.trim() ?: run { call.reject("openUrl needs url"); return }
        val scheme = raw.substringBefore(':', "").lowercase()
        if (scheme !in setOf("https", "http", "geo", "mailto", "tel")) {
            call.reject("Blocked URL scheme \"$scheme\" (allowed: https, http, geo, mailto, tel)")
            return
        }
        try {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(raw)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            call.reject("Could not open link: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun setSystemAlarm(call: PluginCall) {
        val type = call.getString("type")?.lowercase() ?: "alarm"
        val label = call.getString("label") ?: "Jarvis"
        try {
            val intent = if (type == "timer") {
                val secs = (call.getInt("seconds") ?: 60).coerceIn(1, 86400)
                Intent(AlarmClock.ACTION_SET_TIMER)
                    .putExtra(AlarmClock.EXTRA_LENGTH, secs)
                    .putExtra(AlarmClock.EXTRA_MESSAGE, label)
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, false)
            } else {
                val h = (call.getInt("hour") ?: 8).coerceIn(0, 23)
                val m = (call.getInt("minute") ?: 0).coerceIn(0, 59)
                Intent(AlarmClock.ACTION_SET_ALARM)
                    .putExtra(AlarmClock.EXTRA_HOUR, h)
                    .putExtra(AlarmClock.EXTRA_MINUTES, m)
                    .putExtra(AlarmClock.EXTRA_MESSAGE, label)
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, false)
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            call.reject("Clock error: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun usageStats(call: PluginCall) {
        if (!hasUsageStats()) {
            call.reject("Usage Access is off. Grant it in Abilities → Usage Access.")
            return
        }
        val hours = (call.getInt("hours") ?: 24).coerceIn(1, 168)
        val usm = context.getSystemService(UsageStatsManager::class.java)
            ?: run { call.reject("UsageStatsManager unavailable"); return }
        val end = System.currentTimeMillis()
        val start = end - hours * 3_600_000L
        val stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, start, end) ?: emptyList()
        val pm = context.packageManager
        val grouped = mutableMapOf<String, Long>()
        for (u in stats) {
            if (u.totalTimeInForeground > 0) grouped[u.packageName] = (grouped[u.packageName] ?: 0L) + u.totalTimeInForeground
        }
        val arr = JSArray()
        for ((pkg, ms) in grouped.entries.sortedByDescending { it.value }.take(15)) {
            val label = try { pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString() } catch (_: Exception) { pkg }
            arr.put(JSObject().put("package", pkg).put("name", label).put("minutes", (ms / 60_000L).toInt()))
        }
        call.resolve(JSObject().put("hours", hours).put("apps", arr))
    }

    @PluginMethod
    fun sensorsSnapshot(call: PluginCall) {
        val sm = context.getSystemService(SensorManager::class.java)
            ?: run { call.reject("SensorManager unavailable"); return }
        val list = sm.getSensorList(Sensor.TYPE_ALL) ?: emptyList()
        val arr = JSArray()
        for (s in list.take(40)) arr.put(JSObject().put("name", s.name).put("vendor", s.vendor).put("type", s.stringType))
        call.resolve(JSObject().put("count", list.size).put("sensors", arr))
    }

    // ---- Android Settings table (read + safe allowlisted write when user granted permissions via ADB/Settings) ----
    @PluginMethod
    fun settingGet(call: PluginCall) {
        val ns = call.getString("namespace")?.trim()?.lowercase() ?: "system"
        val key = call.getString("key")?.trim() ?: run { call.reject("settingGet needs key"); return }
        val v = try {
            when (ns) {
                "global" -> Settings.Global.getString(context.contentResolver, key)
                "secure" -> Settings.Secure.getString(context.contentResolver, key)
                else -> Settings.System.getString(context.contentResolver, key)
            }
        } catch (e: Exception) {
            call.reject("Could not read $ns/$key: ${e.message}")
            return
        }
        call.resolve(JSObject().put("namespace", ns).put("key", key).put("value", v))
    }

    @PluginMethod
    fun settingSet(call: PluginCall) {
        val ns = call.getString("namespace")?.trim()?.lowercase() ?: "system"
        val key = call.getString("key")?.trim() ?: run { call.reject("settingSet needs key"); return }
        val value = call.getString("value") ?: run { call.reject("settingSet needs value"); return }
        val allowed = when (ns) {
            "global" -> key in SAFE_GLOBAL_KEYS
            "secure" -> key in SAFE_SECURE_KEYS
            "system" -> key in SAFE_SYSTEM_KEYS
            else -> false
        }
        if (!allowed) { call.reject("Blocked for safety: $ns/$key is not in the safe settings allowlist."); return }
        if (ns == "system" && !canWriteSystemSettings()) {
            call.reject("WRITE_SETTINGS is off. Enable it in Abilities → Write Settings."); return
        }
        if ((ns == "secure" || ns == "global") && !granted(Manifest.permission.WRITE_SECURE_SETTINGS)) {
            call.reject("WRITE_SECURE_SETTINGS is not granted. Run the ADB grant command from Abilities."); return
        }
        val ok = try {
            when (ns) {
                "global" -> Settings.Global.putString(context.contentResolver, key, value)
                "secure" -> Settings.Secure.putString(context.contentResolver, key, value)
                else -> Settings.System.putString(context.contentResolver, key, value)
            }
        } catch (e: Exception) {
            call.reject("Failed to write $ns/$key: ${e.message}")
            return
        }
        call.resolve(JSObject().put("ok", ok).put("namespace", ns).put("key", key).put("value", value))
    }

    @PluginMethod
    fun dumpsys(call: PluginCall) {
        val service = call.getString("service")?.trim()?.lowercase() ?: "battery"
        if (service !in SAFE_DUMPSYS) {
            call.reject("Allowed read-only services: ${SAFE_DUMPSYS.joinToString(", ")}")
            return
        }
        if (!granted(Manifest.permission.DUMP)) {
            call.reject("DUMP permission not granted yet. Run the ADB grant command from Abilities.")
            return
        }
        try {
            val proc = ProcessBuilder("dumpsys", service).redirectErrorStream(true).start()
            val out = BufferedReader(InputStreamReader(proc.inputStream)).use { br ->
                val sb = StringBuilder()
                var line = br.readLine()
                while (line != null && sb.length < 6000) { sb.append(line).append('\n'); line = br.readLine() }
                sb.toString()
            }
            proc.waitFor()
            call.resolve(JSObject().put("service", service).put("output", out.trim()))
        } catch (e: Exception) {
            call.reject("dumpsys $service unavailable on this Android build: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    // ---- apps, notifications, clipboard, rich device telemetry ----
    @PluginMethod
    fun listApps(call: PluginCall) {
        val pm = context.packageManager
        val launchIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.queryIntentActivities(launchIntent, PackageManager.ResolveInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.queryIntentActivities(launchIntent, 0)
        }
        val byPkg = linkedMapOf<String, String>()
        for (ri in resolved) {
            val pkg = ri.activityInfo?.packageName ?: continue
            if (pkg in byPkg) continue
            val label = try { ri.loadLabel(pm).toString().ifBlank { pkg } } catch (_: Exception) { pkg }
            byPkg[pkg] = label
        }
        val arr = JSArray()
        for ((pkg, label) in byPkg.entries.sortedBy { it.value.lowercase() }.take(400)) {
            arr.put(JSObject().put("package", pkg).put("name", label))
        }
        call.resolve(JSObject().put("apps", arr))
    }

    @PluginMethod
    fun openApp(call: PluginCall) {
        val pkg = call.getString("packageName")?.trim()
        if (pkg.isNullOrEmpty()) { call.reject("openApp needs packageName"); return }
        val intent = context.packageManager.getLaunchIntentForPackage(pkg)?.apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
        if (intent == null) { call.reject("No launchable app with package $pkg"); return }
        try { context.startActivity(intent); call.resolve(JSObject().put("ok", true)) }
        catch (e: Exception) { call.reject("Could not open $pkg: ${e.message ?: e.javaClass.simpleName}") }
    }

    @PluginMethod
    fun notifications(call: PluginCall) {
        val arr = JSArray()
        for (n in JarvisNotificationListener.instance?.snapshot() ?: emptyList()) {
            arr.put(JSObject().put("app", n["app"]).put("title", n["title"]).put("text", n["text"]).put("time", n["time"]))
        }
        call.resolve(JSObject().put("enabled", JarvisNotificationListener.instance != null).put("items", arr))
    }

    @PluginMethod
    fun battery(call: PluginCall) {
        val sticky = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = sticky?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = sticky?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val status = sticky?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val tempC = (sticky?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) ?: 0) / 10.0
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        call.resolve(JSObject()
            .put("percent", JarvisLogic.clampBatteryPercent(level, scale))
            .put("charging", charging)
            .put("tempC", tempC))
    }

    @PluginMethod
    fun clipboardGet(call: PluginCall) {
        mainHandler.post {
            try {
                val cm = context.getSystemService(ClipboardManager::class.java)
                val clip = cm?.primaryClip
                val text = if (clip != null && clip.itemCount > 0) clip.getItemAt(0).coerceToText(context)?.toString() ?: "" else ""
                call.resolve(JSObject().put("text", text))
            } catch (e: Exception) {
                call.reject("Could not read clipboard: ${e.message ?: e.javaClass.simpleName}")
            }
        }
    }

    @PluginMethod
    fun clipboardSet(call: PluginCall) {
        val text = call.getString("text") ?: run { call.reject("clipboardSet needs text"); return }
        mainHandler.post {
            try {
                val cm = context.getSystemService(ClipboardManager::class.java)
                    ?: run { call.reject("Clipboard service unavailable"); return@post }
                cm.setPrimaryClip(ClipData.newPlainText("jarvis", text))
                call.resolve(JSObject().put("ok", true))
            } catch (e: Exception) {
                call.reject("Could not set clipboard: ${e.message ?: e.javaClass.simpleName}")
            }
        }
    }

    @PluginMethod
    fun deviceInfo(call: PluginCall) {
        val am = context.getSystemService(ActivityManager::class.java)
        val mi = ActivityManager.MemoryInfo()
        am?.getMemoryInfo(mi)
        val stat = StatFs(Environment.getDataDirectory().path)
        val totalGb = Math.round((stat.totalBytes / 1_073_741_824.0) * 10.0) / 10.0
        val freeGb = Math.round((stat.availableBytes / 1_073_741_824.0) * 10.0) / 10.0
        val usedGb = Math.round(((totalGb - freeGb).coerceAtLeast(0.0)) * 10.0) / 10.0
        val wm = context.getSystemService(WindowManager::class.java)
        val metrics = context.resources.displayMetrics
        val (sw, sh) = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && wm != null) {
            wm.currentWindowMetrics.bounds.width() to wm.currentWindowMetrics.bounds.height()
        } else metrics.widthPixels to metrics.heightPixels
        val devOpts = try { Settings.Global.getInt(context.contentResolver, Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 0) == 1 } catch (_: Exception) { false }
        val usbDebug = try { Settings.Global.getInt(context.contentResolver, Settings.Global.ADB_ENABLED, 0) == 1 } catch (_: Exception) { false }
        val wifiDebug = try { Settings.Global.getInt(context.contentResolver, "adb_wifi_enabled", 0) == 1 } catch (_: Exception) { false }
        call.resolve(JSObject()
            .put("manufacturer", Build.MANUFACTURER)
            .put("model", Build.MODEL)
            .put("android", Build.VERSION.RELEASE)
            .put("sdk", Build.VERSION.SDK_INT)
            .put("securityPatch", if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) Build.VERSION.SECURITY_PATCH else "")
            .put("abi", Build.SUPPORTED_ABIS.firstOrNull() ?: "")
            .put("uptimeMin", (SystemClock.elapsedRealtime() / 60_000L).toInt())
            .put("ramTotalMb", (mi.totalMem / 1_048_576L).toInt())
            .put("ramAvailMb", (mi.availMem / 1_048_576L).toInt())
            .put("storageTotalGb", totalGb)
            .put("storageFreeGb", freeGb)
            .put("storageUsedGb", usedGb)
            .put("screen", "${sw}x${sh} @${metrics.densityDpi}dpi")
            .put("locale", Locale.getDefault().toLanguageTag())
            .put("timezone", TimeZone.getDefault().id)
            .put("devOptions", devOpts)
            .put("usbDebug", usbDebug)
            .put("wifiDebug", wifiDebug)
            .put("accessibility", JarvisAccessibilityService.instance != null)
            .put("notifications", JarvisNotificationListener.instance != null)
            .put("overlay", canOverlay()))
    }

    // ---- Bixby / Gemini Digital Assistant actions ----
    @PluginMethod
    fun consumeLaunchAction(call: PluginCall) {
        val a = MainActivity.pendingAction ?: ""
        val t = MainActivity.pendingUtterance ?: ""
        MainActivity.pendingAction = ""
        MainActivity.pendingUtterance = ""
        call.resolve(JSObject().put("action", a).put("text", t))
    }

    // ---- Background "Hey Jarvis" wake listener ----
    @PluginMethod
    fun startWakeService(call: PluginCall) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            call.reject("Microphone permission required for Hey Jarvis listener")
            return
        }
        val name = call.getString("wakeName")?.trim().takeUnless { it.isNullOrEmpty() } ?: "Jarvis"
        val i = Intent(context, JarvisWakeService::class.java)
            .setAction(JarvisWakeService.ACTION_START)
            .putExtra(JarvisWakeService.EXTRA_WAKE_NAME, name)
        try {
            ContextCompat.startForegroundService(context, i)
            call.resolve(JSObject().put("ok", true).put("wakeName", name))
        } catch (e: Exception) {
            call.reject("Could not start wake listener: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun stopWakeService(call: PluginCall) {
        val i = Intent(context, JarvisWakeService::class.java).setAction(JarvisWakeService.ACTION_STOP)
        try { context.startService(i) } catch (_: Exception) {}
        call.resolve(JSObject().put("ok", true))
    }

    @PluginMethod
    fun pauseWakeService(call: PluginCall) {
        if (JarvisWakeService.isRunning) {
            val i = Intent(context, JarvisWakeService::class.java).setAction(JarvisWakeService.ACTION_PAUSE)
            try { context.startService(i) } catch (_: Exception) {}
        }
        call.resolve(JSObject().put("ok", true))
    }

    @PluginMethod
    fun resumeWakeService(call: PluginCall) {
        if (JarvisWakeService.isRunning) {
            val i = Intent(context, JarvisWakeService::class.java).setAction(JarvisWakeService.ACTION_RESUME)
            try { context.startService(i) } catch (_: Exception) {}
        }
        call.resolve(JSObject().put("ok", true))
    }

    @PluginMethod
    fun wakeServiceStatus(call: PluginCall) {
        call.resolve(JSObject()
            .put("running", JarvisWakeService.isRunning)
            .put("paused", JarvisWakeService.isPaused)
            .put("status", JarvisWakeService.lastStatus)
            .put("wakeName", JarvisWakeService.wakeName))
    }

    @PluginMethod
    fun openAssistantSettings(call: PluginCall) {
        openSettingsIntent(Settings.ACTION_VOICE_INPUT_SETTINGS, call)
    }

    @PluginMethod
    fun draftSms(call: PluginCall) {
        val to = call.getString("to")?.trim().orEmpty()
        val body = call.getString("body").orEmpty()
        try {
            val uri = Uri.parse("smsto:" + Uri.encode(to))
            val i = Intent(Intent.ACTION_SENDTO, uri)
                .putExtra("sms_body", body)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(i)
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            call.reject("Could not open SMS composer: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun openDialer(call: PluginCall) {
        val number = call.getString("number")?.trim().orEmpty()
        try {
            val i = Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(number)))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(i)
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            call.reject("Could not open dialer: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun addCalendarEvent(call: PluginCall) {
        val title = call.getString("title")?.trim().orEmpty()
        if (title.isEmpty()) { call.reject("addCalendarEvent needs title"); return }
        try {
            val i = Intent(Intent.ACTION_INSERT, android.provider.CalendarContract.Events.CONTENT_URI)
                .putExtra(android.provider.CalendarContract.Events.TITLE, title)
                .putExtra(android.provider.CalendarContract.Events.DESCRIPTION, call.getString("description").orEmpty())
                .putExtra(android.provider.CalendarContract.Events.EVENT_LOCATION, call.getString("location").orEmpty())
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val startMs = call.getDouble("startMs")?.toLong()
            val endMs = call.getDouble("endMs")?.toLong()
            if (startMs != null && startMs > 0) i.putExtra(android.provider.CalendarContract.EXTRA_EVENT_BEGIN_TIME, startMs)
            if (endMs != null && endMs > 0) i.putExtra(android.provider.CalendarContract.EXTRA_EVENT_END_TIME, endMs)
            context.startActivity(i)
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            call.reject("Could not open Calendar: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun shareText(call: PluginCall) {
        val text = call.getString("text").orEmpty()
        if (text.isBlank()) { call.reject("shareText needs text"); return }
        try {
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_TEXT, text)
            }
            val chooser = Intent.createChooser(send, "Share from Jarvis").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(chooser)
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            call.reject("Could not share: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    @PluginMethod
    fun searchWeb(call: PluginCall) {
        val q = call.getString("query")?.trim().orEmpty()
        if (q.isEmpty()) { call.reject("searchWeb needs query"); return }
        try {
            val i = Intent(Intent.ACTION_VIEW, Uri.parse("https://www.google.com/search?q=" + Uri.encode(q)))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(i)
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            call.reject("Could not search web: ${e.message ?: e.javaClass.simpleName}")
        }
    }

    // ---- Native AI Assistant PCM player (USAGE_ASSISTANT + MAY_DUCK, MODE_NORMAL — avoids Samsung Call Mode!) ----
    private val audioLock = Any()
    private val audioQueue = java.util.concurrent.LinkedBlockingQueue<ByteArray>(200)
    @Volatile private var audioTrack: AudioTrack? = null
    @Volatile private var audioTrackRate = 0
    @Volatile private var audioWriterRunning = false
    private var audioThread: Thread? = null
    private var focusRequest: AudioFocusRequest? = null
    private var hasAudioFocus = false

    private fun assistantAttrs(): AudioAttributes = AudioAttributes.Builder()
        .setUsage(
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) AudioAttributes.USAGE_ASSISTANT
            else AudioAttributes.USAGE_MEDIA
        )
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    private fun requestAssistantFocus() {
        if (hasAudioFocus) return
        try {
            val am = context.getSystemService(AudioManager::class.java) ?: return
            if (am.mode != AudioManager.MODE_NORMAL) am.mode = AudioManager.MODE_NORMAL
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val req = focusRequest ?: AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                    .setAudioAttributes(assistantAttrs())
                    .setOnAudioFocusChangeListener {}
                    .build()
                    .also { focusRequest = it }
                hasAudioFocus = am.requestAudioFocus(req) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            } else {
                @Suppress("DEPRECATION")
                hasAudioFocus = am.requestAudioFocus({}, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            }
        } catch (_: Exception) {}
    }

    private fun abandonAssistantFocus() {
        if (!hasAudioFocus) return
        hasAudioFocus = false
        try {
            val am = context.getSystemService(AudioManager::class.java) ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                focusRequest?.let { am.abandonAudioFocusRequest(it) }
            }
        } catch (_: Exception) {}
    }

    @PluginMethod
    fun setAssistantAudioMode(call: PluginCall) {
        try {
            val am = context.getSystemService(AudioManager::class.java)
            if (am != null && am.mode != AudioManager.MODE_NORMAL) {
                am.mode = AudioManager.MODE_NORMAL
            }
        } catch (_: Exception) {}
        call.resolve(JSObject().put("ok", true))
    }

    /** Detects wired/Bluetooth/USB headphones so full-duplex barge-in runs ungated when there's zero speaker bleed. */
    @PluginMethod
    fun audioOutputInfo(call: PluginCall) {
        var route = "speaker"
        var headset = false
        try {
            val am = context.getSystemService(AudioManager::class.java)
            if (am != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                for (dev in am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    when (dev.type) {
                        android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
                        android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> { route = "bluetooth"; headset = true; break }
                        android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET,
                        android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> { route = "wired"; headset = true; break }
                        android.media.AudioDeviceInfo.TYPE_USB_HEADSET,
                        android.media.AudioDeviceInfo.TYPE_USB_DEVICE -> { route = "usb"; headset = true; break }
                        else -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                            (dev.type == android.media.AudioDeviceInfo.TYPE_BLE_HEADSET || dev.type == android.media.AudioDeviceInfo.TYPE_BLE_SPEAKER)) {
                            route = "bluetooth"; headset = dev.type == android.media.AudioDeviceInfo.TYPE_BLE_HEADSET
                            if (headset) break
                        }
                    }
                }
            }
        } catch (_: Exception) {}
        call.resolve(JSObject().put("headset", headset).put("route", route))
    }

    private fun ensureAudioTrackLocked(rate: Int): AudioTrack? {
        val existing = audioTrack
        if (existing != null && audioTrackRate == rate && existing.state == AudioTrack.STATE_INITIALIZED) {
            requestAssistantFocus()
            if (existing.playState != AudioTrack.PLAYSTATE_PLAYING) {
                try { existing.play() } catch (_: Exception) {}
            }
            return existing
        }
        try { existing?.stop(); existing?.release() } catch (_: Exception) {}
        audioTrack = null
        requestAssistantFocus()
        val minBuf = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val bufBytes = maxOf(minBuf * 2, rate * 2 / 4) // ~250 ms smooth playback buffer
        val attrs = assistantAttrs()
        val fmt = AudioFormat.Builder()
            .setSampleRate(rate)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()
        val builder = AudioTrack.Builder()
            .setAudioAttributes(attrs)
            .setAudioFormat(fmt)
            .setBufferSizeInBytes(bufBytes)
            .setTransferMode(AudioTrack.MODE_STREAM)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
        }
        return try {
            val t = builder.build()
            t.play()
            audioTrack = t
            audioTrackRate = rate
            t
        } catch (_: Exception) {
            null
        }
    }

    private fun startAudioThreadIfNeeded() {
        synchronized(audioLock) {
            if (audioWriterRunning) return
            audioWriterRunning = true
            audioThread = Thread {
                try {
                    while (audioWriterRunning) {
                        val chunk = audioQueue.poll(600L, java.util.concurrent.TimeUnit.MILLISECONDS)
                        if (chunk == null) {
                            abandonAssistantFocus() // Ducking ends cleanly when Jarvis stops talking!
                            continue
                        }
                        val tr = synchronized(audioLock) { audioTrack } ?: continue
                        try {
                            tr.write(chunk, 0, chunk.size)
                        } catch (_: Exception) {}
                    }
                } finally {
                    audioWriterRunning = false
                    abandonAssistantFocus()
                }
            }.apply {
                isDaemon = true
                name = "JarvisAudioOut"
                start()
            }
        }
    }

    @PluginMethod
    fun playPcm(call: PluginCall) {
        val data = call.getString("data") ?: run { call.resolve(); return }
        val rate = (call.getInt("rate") ?: 24000).coerceIn(8000, 48000)
        val pcm = try { Base64.decode(data, Base64.DEFAULT) } catch (_: Exception) { call.resolve(); return }
        if (pcm.isEmpty()) { call.resolve(); return }
        synchronized(audioLock) { ensureAudioTrackLocked(rate) }
        startAudioThreadIfNeeded()
        if (!audioQueue.offer(pcm)) {
            audioQueue.poll()
            audioQueue.offer(pcm)
        }
        call.resolve()
    }

    @PluginMethod
    fun stopAudio(call: PluginCall) {
        audioQueue.clear()
        abandonAssistantFocus()
        synchronized(audioLock) {
            val tr = audioTrack
            if (tr != null) {
                try {
                    tr.pause()
                    tr.flush()
                    tr.play()
                } catch (_: Exception) {}
            }
        }
        call.resolve()
    }

    @PluginMethod
    fun releaseAudio(call: PluginCall) {
        audioQueue.clear()
        abandonAssistantFocus()
        synchronized(audioLock) {
            audioWriterRunning = false
            try { audioTrack?.stop(); audioTrack?.release() } catch (_: Exception) {}
            audioTrack = null
            audioTrackRate = 0
        }
        call.resolve()
    }

    // ---- Built-in background shell (/system/bin/sh inside Jarvis's own sandbox — no external terminal app) ----
    private fun isBlockedShellCommand(cmd: String): String? {
        val low = cmd.lowercase()
        val blocked = listOf(
            Regex("""\brm\s+-[a-z]*r[a-z]*f?\s+/(\s|$|\*)""") to "recursive delete on root is blocked",
            Regex("""\b(mkfs|fdisk|dd\s+if=|reboot|shutdown|poweroff|fastboot|recovery)\b""") to "destructive/system-power command is blocked",
            Regex("""\b(su|sudo|magisk|kernelsu|chmod\s+777\s+/)\b""") to "privilege escalation is blocked",
            Regex("""\b(pm\s+(clear|uninstall|disable)|settings\s+delete)\b""") to "package/settings removal is blocked",
            Regex("""/data/data/(?!com\.hugol\.jarvisphone)""") to "accessing other apps' private data is blocked",
            Regex("""(jarvis-data\.json|secrets\.json)""") to "direct access to Jarvis secrets/data file is blocked"
        )
        for ((re, why) in blocked) if (re.containsMatchIn(low)) return why
        return null
    }

    @PluginMethod
    fun runShell(call: PluginCall) {
        val cmd = call.getString("command")?.trim().orEmpty()
        if (cmd.isEmpty()) { call.reject("runShell needs command"); return }
        if (cmd.length > 1000) { call.reject("Command too long (max 1000 chars)"); return }
        val blockReason = isBlockedShellCommand(cmd)
        if (blockReason != null) { call.reject("Blocked for safety: $blockReason"); return }

        Thread {
            try {
                val pb = ProcessBuilder("/system/bin/sh", "-c", cmd)
                pb.directory(context.filesDir)
                val proc = pb.start()
                val outBuf = StringBuilder()
                val errBuf = StringBuilder()
                fun drain(stream: java.io.InputStream, buf: StringBuilder) {
                    try {
                        BufferedReader(InputStreamReader(stream)).use { br ->
                            val ch = CharArray(1024)
                            while (buf.length < 12_000) {
                                val n = br.read(ch)
                                if (n <= 0) break
                                buf.append(ch, 0, minOf(n, 12_000 - buf.length))
                            }
                        }
                    } catch (_: Exception) {}
                }
                val tOut = Thread { drain(proc.inputStream, outBuf) }.apply { start() }
                val tErr = Thread { drain(proc.errorStream, errBuf) }.apply { start() }
                val finished = proc.waitFor(15L, java.util.concurrent.TimeUnit.SECONDS)
                if (!finished) proc.destroyForcibly()
                tOut.join(1000L)
                tErr.join(1000L)
                call.resolve(JSObject()
                    .put("exitCode", if (finished) proc.exitValue() else -1)
                    .put("timedOut", !finished)
                    .put("stdout", outBuf.toString().trim())
                    .put("stderr", errBuf.toString().trim()))
            } catch (e: Exception) {
                call.reject("Shell failed: ${e.message ?: e.javaClass.simpleName}")
            }
        }.start()
    }
}
