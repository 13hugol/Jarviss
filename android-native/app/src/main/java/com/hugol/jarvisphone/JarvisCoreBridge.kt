package com.hugol.jarvisphone

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors

/** Thin JNI facade owning the single Rust `libjarvis_core.so` runtime, zero-copy audio ByteBuffer, camera/screen vision & failover. */
object JarvisCoreBridge {
    private const val TAG = "JarvisCore"

    interface Listener {
        fun onEvent(kind: String, payload: JSONObject)
        fun onAudioOut(pcm: ByteArray, rate: Int) {}
    }

    @Volatile private var loaded = false
    @Volatile private var initialized = false
    private val listeners = CopyOnWriteArraySet<Listener>()
    private val main = Handler(Looper.getMainLooper())
    private val toolPool = Executors.newCachedThreadPool()
    private var appCtx: Context? = null
    @Volatile var audioEngine: JarvisAudioEngine? = null
    @Volatile var deviceHands: DeviceHands? = null
    @Volatile var cameraStreamer: CameraStreamer? = null
    @Volatile var isLiveActive = false
        private set
    @Volatile var lastActiveModel: String = ""
        private set
    @Volatile var lastErrorMsg: String = ""
        private set
    @Volatile private var activeApiKey: String = ""
    @Volatile private var quotaRetries = 0
    @Volatile private var screenPollRunning = false
    @Volatile private var lastScreenSig = ""
    private val screenTick = object : Runnable {
        override fun run() {
            if (!isLiveActive || !screenPollRunning) return
            val cfg = snapshot().optJSONObject("config")
            val eco = cfg?.optBoolean("battery_saver", true) != false
            val proactive = cfg?.optBoolean("proactive_video", false) == true
            if (CaptureService.isRunning) {
                val jpg = CaptureService.latestJpeg
                if (jpg != null && jpg.isNotEmpty()) {
                    val acc = JarvisAccessibilityService.instance
                    val info = acc?.currentAppInfo()
                    val blocked = if (info != null) isSensitive(info["appLabel"].orEmpty(), info["packageName"].orEmpty()) else false
                    if (!blocked) {
                        if (proactive) {
                            // Rust's 2-frame ProactiveFrameGate needs consecutive ticks to verify changes and actions.
                            pushFrame(jpg)
                        } else {
                            val sig = "${jpg.size}:${jpg.firstOrNull()}:${jpg[jpg.size / 2]}:${jpg.lastOrNull()}"
                            if (sig != lastScreenSig) {
                                lastScreenSig = sig
                                pushFrame(jpg)
                            }
                        }
                    }
                }
            }
            main.postDelayed(this, if (proactive) 900L else if (eco) 1800L else 1000L)
        }
    }

    init {
        loaded = runCatching { System.loadLibrary("jarvis_core"); true }
            .onFailure { Log.e(TAG, "Failed to load libjarvis_core.so: ${it.message}") }
            .getOrDefault(false)
    }

    private external fun nativeInit(dataDir: String, callback: Any): Boolean
    private external fun nativeVersion(): String
    private external fun nativeGetSnapshot(): String
    private external fun nativeSetConfigJson(patchJson: String): Boolean
    private external fun nativeRunLocalTool(name: String, argsJson: String): String
    private external fun nativeSaveWorkflow(title: String, stepsJson: String): String
    private external fun nativeClearTimeline()
    private external fun nativeClearHistory()
    private external fun nativeRecordStatement(text: String, mode: String)
    private external fun nativeTickTimers(): String
    private external fun nativeExportJson(): String
    private external fun nativeImportJson(raw: String): Boolean
    private external fun nativeClearCooldowns()
    private external fun nativeMatchWake(text: String, targetName: String): String
    private external fun nativeMatchScore(q: String, label: String, hint: String, viewId: String, role: String, wantedRole: String): Int
    private external fun nativeStartLive(apiKey: String): Boolean
    private external fun nativePushMicPcm(directBuf: ByteBuffer, byteLen: Int)
    private external fun nativePushFrameJpeg(jpgBytes: ByteArray)
    private external fun nativeSendLiveText(text: String)
    private external fun nativeSubmitToolResult(id: String, name: String, ok: Boolean, output: String, elapsedMs: Int)
    private external fun nativeHangUp()
    private external fun nativeBridgePoll(baseUrl: String, token: String, waitMs: Int, battery: Int): String
    private external fun nativeBridgeResult(baseUrl: String, token: String, id: String, ok: Boolean, output: String)
    private external fun nativeBridgeStatus(baseUrl: String, token: String): String
    private external fun nativeBridgeAsk(baseUrl: String, token: String, text: String, interrupt: Boolean): String
    private external fun nativeBridgeMessages(baseUrl: String, token: String, since: Int): String
    private external fun nativeBridgeStop(baseUrl: String, token: String): String
    private external fun nativeBridgeSync(baseUrl: String, token: String): String
    private external fun nativeBridgeListTools(baseUrl: String, token: String): String
    private external fun nativeBridgeCallTool(baseUrl: String, token: String, name: String, argsJson: String): String
    private external fun nativeBridgeAgent(baseUrl: String, token: String, bodyJson: String): String
    private external fun nativeBridgeRoutine(baseUrl: String, token: String, bodyJson: String): String
    private external fun nativeWebSearch(query: String, url: String, limit: Int): String

    fun ensureInit(ctx: Context) {
        val ac = ctx.applicationContext
        appCtx = ac
        if (deviceHands == null) deviceHands = DeviceHands(ac)
        if (cameraStreamer == null) cameraStreamer = CameraStreamer(ac)
        if (audioEngine == null) {
            audioEngine = JarvisAudioEngine(ac) { directBuf, byteLen ->
                if (initialized && isLiveActive) nativePushMicPcm(directBuf, byteLen)
            }
        }
        if (loaded && !initialized) {
            initialized = nativeInit(ac.filesDir.absolutePath, this)
            Log.i(TAG, "init loaded=$loaded ok=$initialized ver=${if (initialized) nativeVersion() else "n/a"}")
        }
    }

    fun addListener(l: Listener) { listeners.add(l) }
    fun removeListener(l: Listener) { listeners.remove(l) }

    fun version(): String = if (loaded && initialized) nativeVersion() else "0.3.0"
    fun snapshot(): JSONObject = if (loaded && initialized) runCatching { JSONObject(nativeGetSnapshot()) }.getOrDefault(JSONObject()) else JSONObject()
    fun updateConfig(patch: JSONObject): Boolean = if (loaded && initialized) nativeSetConfigJson(patch.toString()) else false

    fun runLocalTool(name: String, args: JSONObject): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeRunLocalTool(name, args.toString())) }
            .getOrDefault(JSONObject().put("ok", false).put("output", "Parse error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    fun saveWorkflow(title: String, steps: JSONArray): String =
        if (loaded && initialized) nativeSaveWorkflow(title, steps.toString()) else "ERR:Core not ready"

    fun clearTimeline() { if (loaded && initialized) nativeClearTimeline() }
    fun clearHistory() { if (loaded && initialized) nativeClearHistory() }
    fun recordStatement(text: String, mode: String = "live") { if (loaded && initialized) nativeRecordStatement(text, mode) }
    fun tickTimers(): JSONArray =
        if (loaded && initialized) runCatching { JSONArray(nativeTickTimers()) }.getOrDefault(JSONArray()) else JSONArray()
    fun exportJson(): String = if (loaded && initialized) nativeExportJson() else "{}"
    fun importJson(raw: String): Boolean = if (loaded && initialized) nativeImportJson(raw) else false
    fun clearCooldowns() { if (loaded && initialized) nativeClearCooldowns() }

    fun matchWake(text: String, wakeName: String): String? {
        if (!loaded || !initialized) return JarvisWakeService.matchWakePhrase(text, wakeName)
        val res = nativeMatchWake(text, wakeName)
        return if (res == "\u0000NO_MATCH") null else res
    }

    fun matchScore(q: String, label: String, hint: String, viewId: String, role: String, wantedRole: String): Int =
        if (loaded && initialized) nativeMatchScore(q, label, hint, viewId, role, wantedRole)
        else JarvisLogic.matchScore(q, label, hint, viewId, role, wantedRole.ifEmpty { null })

    private fun isSensitive(app: String, title: String): Boolean {
        val cfg = snapshot().optJSONObject("config") ?: return false
        if (!cfg.optBoolean("privacy_enabled", true)) return false
        val hay = "$app $title".lowercase()
        val defaults = listOf("bitwarden", "1password", "keepass", "lastpass", "authenticator", "authy", "bank", "wallet", "paypal", "esewa", "khalti", "ime pay")
        if (defaults.any { hay.contains(it) }) return true
        val extra = cfg.optJSONArray("privacy_extra") ?: return false
        for (i in 0 until extra.length()) {
            val r = extra.optString(i).trim().lowercase()
            if (r.isNotEmpty() && hay.contains(r)) return true
        }
        return false
    }

    fun startLive(ctx: Context, apiKey: String, micOptional: Boolean = false, modelOverride: String? = null): Boolean {
        ensureInit(ctx)
        if (!loaded || !initialized) {
            Log.e(TAG, "startLive aborted: core not initialized")
            return false
        }
        if (!modelOverride.isNullOrBlank()) {
            updateConfig(JSONObject().put("live_model", modelOverride))
        }
        val cfg = snapshot().optJSONObject("config") ?: JSONObject()
        val mode = cfg.optString("audio_mode", "comm")
        lastActiveModel = cfg.optString("live_model", "gemini-4-live")
        lastErrorMsg = ""
        activeApiKey = apiKey

        if (JarvisWakeService.isRunning) {
            runCatching { ctx.startService(Intent(ctx, JarvisWakeService::class.java).setAction(JarvisWakeService.ACTION_PAUSE)) }
        }
        if (!micOptional) {
            audioEngine?.setMode(mode)
            audioEngine?.startCapture(mode)
        }
        isLiveActive = true
        Log.i(TAG, "startLive model=$lastActiveModel mode=$mode micOpt=$micOptional")
        val ok = nativeStartLive(apiKey)
        if (!ok) {
            Log.e(TAG, "nativeStartLive returned false")
            cleanupMedia(ctx)
            return false
        }
        syncVisionLoops(ctx)
        return true
    }

    fun syncVisionLoops(ctx: Context) {
        val cfg = snapshot().optJSONObject("config") ?: return
        val eco = cfg.optBoolean("battery_saver", true)
        if (isLiveActive && cfg.optBoolean("camera")) {
            cameraStreamer?.start(eco) { jpg -> pushFrame(jpg) }
        } else {
            cameraStreamer?.stop()
        }
        if (isLiveActive && cfg.optBoolean("screen")) {
            if (!screenPollRunning) {
                screenPollRunning = true
                lastScreenSig = ""
                main.post(screenTick)
            }
        } else {
            screenPollRunning = false
            main.removeCallbacks(screenTick)
        }
    }

    private fun cleanupMedia(ctx: Context? = appCtx) {
        isLiveActive = false
        screenPollRunning = false
        main.removeCallbacks(screenTick)
        cameraStreamer?.stop()
        audioEngine?.stopCapture()
        audioEngine?.releasePlayback()
        if (ctx != null) {
            val wakeOn = snapshot().optJSONObject("config")?.optBoolean("background_wake", false) == true
            if (wakeOn && JarvisWakeService.isRunning) {
                runCatching { ctx.startService(Intent(ctx, JarvisWakeService::class.java).setAction(JarvisWakeService.ACTION_RESUME)) }
            }
        }
    }

    fun hangUp() {
        Log.i(TAG, "hangUp")
        quotaRetries = 0
        cleanupMedia()
        if (loaded && initialized) nativeHangUp()
    }

    fun sendText(text: String) {
        val clean = text.trim()
        if (clean.isEmpty()) return
        recordStatement(clean, "live")
        if (loaded && initialized) nativeSendLiveText(clean)
    }

    fun pushFrame(jpg: ByteArray) {
        if (loaded && initialized && isLiveActive) nativePushFrameJpeg(jpg)
    }

    fun pollBridge(baseUrl: String, token: String, waitMs: Int, battery: Int): String =
        if (loaded && initialized) nativeBridgePoll(baseUrl, token, waitMs, battery) else "[]"

    fun sendBridgeResult(baseUrl: String, token: String, id: String, ok: Boolean, output: String) {
        if (loaded && initialized) nativeBridgeResult(baseUrl, token, id, ok, output)
    }

    fun bridgeStatus(baseUrl: String, token: String): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeBridgeStatus(baseUrl, token)) }.getOrDefault(JSONObject().put("ok", false).put("output", "Bridge error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    fun bridgeAsk(baseUrl: String, token: String, text: String, interrupt: Boolean = false): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeBridgeAsk(baseUrl, token, text, interrupt)) }.getOrDefault(JSONObject().put("ok", false).put("output", "Bridge error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    fun bridgeMessages(baseUrl: String, token: String, since: Int = 0): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeBridgeMessages(baseUrl, token, since)) }.getOrDefault(JSONObject().put("ok", false).put("output", "Bridge error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    fun bridgeStop(baseUrl: String, token: String): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeBridgeStop(baseUrl, token)) }.getOrDefault(JSONObject().put("ok", false).put("output", "Bridge error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    fun bridgeSync(baseUrl: String, token: String): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeBridgeSync(baseUrl, token)) }.getOrDefault(JSONObject().put("ok", false).put("output", "Bridge error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    fun bridgeListTools(baseUrl: String, token: String): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeBridgeListTools(baseUrl, token)) }.getOrDefault(JSONObject().put("ok", false).put("output", "Bridge error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    fun bridgeCallTool(baseUrl: String, token: String, name: String, args: JSONObject): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeBridgeCallTool(baseUrl, token, name, args.toString())) }.getOrDefault(JSONObject().put("ok", false).put("output", "Bridge error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    fun bridgeAgent(baseUrl: String, token: String, body: JSONObject): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeBridgeAgent(baseUrl, token, body.toString())) }.getOrDefault(JSONObject().put("ok", false).put("output", "Bridge error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    fun bridgeRoutine(baseUrl: String, token: String, body: JSONObject): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeBridgeRoutine(baseUrl, token, body.toString())) }.getOrDefault(JSONObject().put("ok", false).put("output", "Bridge error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    fun webSearch(query: String, url: String = "", limit: Int = 5): JSONObject =
        if (loaded && initialized) runCatching { JSONObject(nativeWebSearch(query, url, limit)) }.getOrDefault(JSONObject().put("ok", false).put("output", "Search error"))
        else JSONObject().put("ok", false).put("output", "Core not ready")

    @Suppress("unused")
    fun onCoreAudio(pcm: ByteArray, rate: Int) {
        val cfg = snapshot().optJSONObject("config")
        audioEngine?.playPcm(pcm, rate, cfg?.optString("audio_mode", "comm") ?: "comm")
        for (l in listeners) l.onAudioOut(pcm, rate)
    }

    @Suppress("unused")
    fun onCoreEvent(kind: String, json: String) {
        val obj = runCatching { JSONObject(json) }.getOrDefault(JSONObject())
        when (kind) {
            "status" -> Log.i(TAG, "status=${obj.optString("state")} text=${obj.optString("text")}")
            "connected" -> {
                quotaRetries = 0
                lastActiveModel = obj.optString("model", lastActiveModel)
                Log.i(TAG, "connected model=$lastActiveModel")
            }
            "interrupted" -> audioEngine?.stopPlayback()
            "closed" -> {
                Log.i(TAG, "closed")
                cleanupMedia()
            }
            "error" -> {
                lastErrorMsg = obj.optString("message", "Error")
                val reason = obj.optString("reason")
                val nextModel = obj.optString("nextModel").takeIf { it.isNotBlank() && it != "null" }
                Log.e(TAG, "error reason=$reason msg=$lastErrorMsg nextModel=$nextModel")
                cleanupMedia()
                val ctx = appCtx
                if (reason == "quota" && nextModel != null && ctx != null && activeApiKey.isNotBlank() && quotaRetries < 3) {
                    quotaRetries++
                    Log.i(TAG, "auto-failover #$quotaRetries -> $nextModel")
                    val note = JSONObject().put("from", obj.optString("model")).put("to", nextModel).put("message", "Quota hit — switching to $nextModel…")
                    main.post { for (l in listeners) l.onEvent("failover", note) }
                    main.postDelayed({ startLive(ctx, activeApiKey, modelOverride = nextModel) }, 250L)
                    return
                }
            }
            "deviceTool" -> {
                val id = obj.optString("id")
                val name = obj.optString("name")
                val args = obj.optJSONObject("args") ?: JSONObject()
                Log.i(TAG, "deviceTool name=$name id=$id")
                toolPool.execute {
                    val t0 = System.currentTimeMillis()
                    val (ok, out) = runCatching {
                        val res = deviceHands?.executeTool(name, args) ?: "Device hands unavailable"
                        true to res
                    }.getOrElse { e -> false to (e.message ?: e.javaClass.simpleName) }
                    val elapsed = (System.currentTimeMillis() - t0).toInt()
                    Log.i(TAG, "deviceTool done name=$name ok=$ok ms=$elapsed")
                    if (!id.startsWith("claim-fallback-") && loaded && initialized) nativeSubmitToolResult(id, name, ok, out, elapsed)
                    val uiEv = JSONObject().put("id", id).put("name", name).put("ok", ok).put("output", out.take(180))
                    main.post { for (l in listeners) l.onEvent("tool", uiEv) }
                }
                return
            }
            "unconfirmedClaim" -> {
                if (obj.optBoolean("fallback") && JarvisOverlayService.isRunning) {
                    JarvisOverlayService.update("thinking", "Running it directly…")
                }
            }
            "caption" -> {
                if (obj.optString("who") == "jarvis" && JarvisOverlayService.isRunning) {
                    JarvisOverlayService.update("listening", obj.optString("text"))
                } else if (obj.optString("who") == "me" && obj.optBoolean("done")) {
                    val t = obj.optString("text").trim()
                    if (t.isNotEmpty()) recordStatement(t, "live")
                }
            }
        }
        main.post { for (l in listeners) l.onEvent(kind, obj) }
    }
}
