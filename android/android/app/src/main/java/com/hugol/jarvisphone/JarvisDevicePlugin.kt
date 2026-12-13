package com.hugol.jarvisphone

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Base64
import androidx.core.content.ContextCompat
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

/** Everything Jarvis can do on the phone itself: screen capture, accessibility control, apps, clipboard, battery, notifications. */
@CapacitorPlugin(
    name = "JarvisDevice",
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone"),
        Permission(strings = [Manifest.permission.CAMERA], alias = "camera"),
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")
    ]
)
class JarvisDevicePlugin : Plugin() {

    // ---- media permissions (mic/camera/post notifications) ----
    private fun granted(p: String) = ContextCompat.checkSelfPermission(context, p) == PackageManager.PERMISSION_GRANTED
    private fun permState(): JSObject = JSObject()
        .put("microphone", granted(Manifest.permission.RECORD_AUDIO))
        .put("camera", granted(Manifest.permission.CAMERA))
        .put("notifications", granted(Manifest.permission.POST_NOTIFICATIONS))

    @PluginMethod
    fun ensureMediaPermissions(call: PluginCall) {
        val aliases = mutableListOf("microphone")
        if (call.getBoolean("camera", false) == true) aliases.add("camera")
        if (Build.VERSION.SDK_INT >= 33) aliases.add("notifications")
        requestPermissionForAliases(aliases.toTypedArray(), call, "permResult")
    }

    @PermissionCallback
    fun permResult(call: PluginCall) { call.resolve(permState()) }

    // ---- screen capture (MediaProjection + foreground service) ----
    @PluginMethod
    fun requestScreenCapture(call: PluginCall) {
        if (CaptureService.projection != null) { call.resolve(JSObject().put("ok", true)); return }
        val mpm = context.getSystemService(MediaProjectionManager::class.java)
        startActivityForResult(call, mpm.createScreenCaptureIntent(), "screenCaptureResult")
    }

    @ActivityCallback
    fun screenCaptureResult(call: PluginCall, result: ActivityResult) {
        val data = result.data
        if (result.resultCode == Activity.RESULT_OK && data != null) {
            val mpm = context.getSystemService(MediaProjectionManager::class.java)
            CaptureService.projection = mpm.getMediaProjection(result.resultCode, data)
            ContextCompat.startForegroundService(context, Intent(context, CaptureService::class.java))
            call.resolve(JSObject().put("ok", true))
        } else call.reject("Screen sharing permission denied")
    }

    @PluginMethod
    fun stopScreenCapture(call: PluginCall) {
        try { context.stopService(Intent(context, CaptureService::class.java)) } catch (_: Exception) {}
        CaptureService.release()
        call.resolve(JSObject().put("ok", true))
    }

    @PluginMethod
    fun grabFrame(call: PluginCall) {
        val jpg = CaptureService.latestJpeg
        if (jpg == null) { call.reject("No screen frame yet — start screen sharing and wait a second."); return }
        call.resolve(JSObject()
            .put("data", Base64.encodeToString(jpg, Base64.NO_WRAP))
            .put("mimeType", "image/jpeg")
            .put("width", CaptureService.latestW)
            .put("height", CaptureService.latestH))
    }

    // ---- accessibility control ----
    private fun svc(call: PluginCall): JarvisAccessibilityService? {
        val s = JarvisAccessibilityService.instance
        if (s == null) call.reject("Accessibility is off. Enable Jarvis in Android Settings → Accessibility, then try again.")
        return s
    }

    @PluginMethod
    fun accessibilityStatus(call: PluginCall) {
        val enabledSetting = try { Settings.Secure.getString(context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: "" } catch (_: Exception) { "" }
        call.resolve(JSObject().put("enabled", JarvisAccessibilityService.instance != null || enabledSetting.contains(context.packageName)))
    }

    @PluginMethod
    fun openAccessibilitySettings(call: PluginCall) {
        context.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        call.resolve(JSObject().put("ok", true))
    }

    @PluginMethod
    fun readScreen(call: PluginCall) {
        val s = svc(call) ?: return
        val text = s.readScreenText()
        call.resolve(JSObject().put("text", text).put("chars", text.length))
    }

    @PluginMethod
    fun tapText(call: PluginCall) {
        val s = svc(call) ?: return
        val text = call.getString("text") ?: run { call.reject("tapText needs text"); return }
        if (s.tapByText(text)) call.resolve(JSObject().put("ok", true)) else call.reject("No tappable control matching \"$text\" on this screen")
    }

    @PluginMethod
    fun typeText(call: PluginCall) {
        val s = svc(call) ?: return
        val text = call.getString("text") ?: run { call.reject("typeText needs text"); return }
        if (s.typeText(text)) call.resolve(JSObject().put("ok", true)) else call.reject("No text field is focused/on screen to type into")
    }

    @PluginMethod
    fun tapPosition(call: PluginCall) {
        val s = svc(call) ?: return
        val x = (call.getDouble("x") ?: 500.0).toFloat() / 1000f
        val y = (call.getDouble("y") ?: 500.0).toFloat() / 1000f
        call.resolve(JSObject().put("ok", s.tapRelative(x, y)))
    }

    @PluginMethod
    fun swipe(call: PluginCall) {
        val s = svc(call) ?: return
        fun rel(k: String, d: Double) = ((call.getDouble(k) ?: d).toFloat() / 1000f)
        val ok = s.swipeRelative(rel("x1", 500.0), rel("y1", 700.0), rel("x2", 500.0), rel("y2", 300.0), (call.getInt("durationMs") ?: 300).toLong())
        call.resolve(JSObject().put("ok", ok))
    }

    @PluginMethod
    fun key(call: PluginCall) {
        val s = svc(call) ?: return
        val name = call.getString("key") ?: run { call.reject("key needs a name"); return }
        if (s.global(name)) call.resolve(JSObject().put("ok", true)) else call.reject("Unknown key \"$name\" (use back, home, recents)")
    }

    // ---- apps, notifications, device ----
    @PluginMethod
    fun listApps(call: PluginCall) {
        val pm = context.packageManager
        val arr = JSArray()
        val apps = pm.getInstalledApplications(0)
            .filter { pm.getLaunchIntentForPackage(it.packageName) != null }
            .map { it.packageName to pm.getApplicationLabel(it).toString() }
            .sortedBy { it.second.lowercase() }
            .take(400)
        for ((pkg, label) in apps) arr.put(JSObject().put("package", pkg).put("name", label))
        call.resolve(JSObject().put("apps", arr))
    }

    @PluginMethod
    fun openApp(call: PluginCall) {
        val pkg = call.getString("packageName") ?: run { call.reject("openApp needs packageName"); return }
        val intent = context.packageManager.getLaunchIntentForPackage(pkg)?.apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
        if (intent == null) { call.reject("No launchable app with package $pkg"); return }
        context.startActivity(intent)
        call.resolve(JSObject().put("ok", true))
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
    fun openNotificationSettings(call: PluginCall) {
        context.startActivity(Intent("android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        call.resolve(JSObject().put("ok", true))
    }

    @PluginMethod
    fun battery(call: PluginCall) {
        val sticky = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = sticky?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = sticky?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val charging = sticky?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) == BatteryManager.BATTERY_STATUS_CHARGING
        call.resolve(JSObject().put("percent", if (level >= 0) level * 100 / maxOf(scale, 1) else -1).put("charging", charging))
    }

    @PluginMethod
    fun clipboardGet(call: PluginCall) {
        val cm = context.getSystemService(ClipboardManager::class.java)
        val text = cm.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString() ?: ""
        call.resolve(JSObject().put("text", text))
    }

    @PluginMethod
    fun clipboardSet(call: PluginCall) {
        val text = call.getString("text") ?: run { call.reject("clipboardSet needs text"); return }
        val cm = context.getSystemService(ClipboardManager::class.java)
        cm.setPrimaryClip(ClipData.newPlainText("jarvis", text))
        call.resolve(JSObject().put("ok", true))
    }

    @PluginMethod
    fun deviceInfo(call: PluginCall) {
        call.resolve(JSObject()
            .put("manufacturer", Build.MANUFACTURER).put("model", Build.MODEL)
            .put("sdk", Build.VERSION.SDK_INT).put("accessibility", JarvisAccessibilityService.instance != null))
    }
}
