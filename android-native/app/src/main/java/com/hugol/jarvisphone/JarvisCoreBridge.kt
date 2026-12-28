package com.hugol.jarvisphone

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.nio.ByteBuffer
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors

/** Thin JNI facade owning the single Rust `libjarvis_core.so` runtime & zero-copy audio ByteBuffer. */
object JarvisCoreBridge {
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
    @Volatile var isLiveActive = false
        private set

    init {
        loaded = runCatching { System.loadLibrary("jarvis_core"); true }.getOrDefault(false)
    }

    private external fun nativeInit(dataDir: String, callback: Any): Boolean
    private external fun nativeVersion(): String
    private external fun nativeGetSnapshot(): String
    private external fun nativeSetConfigJson(patchJson: String): Boolean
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

    fun ensureInit(ctx: Context) {
        val ac = ctx.applicationContext
        appCtx = ac
        if (deviceHands == null) deviceHands = DeviceHands(ac)
        if (audioEngine == null) {
            audioEngine = JarvisAudioEngine(ac) { directBuf, byteLen ->
                if (initialized && isLiveActive) nativePushMicPcm(directBuf, byteLen)
            }
        }
        if (loaded && !initialized) {
            initialized = nativeInit(ac.filesDir.absolutePath, this)
        }
    }

    fun addListener(l: Listener) { listeners.add(l) }
    fun removeListener(l: Listener) { listeners.remove(l) }

    fun version(): String = if (loaded && initialized) nativeVersion() else "0.3.0"
    fun snapshot(): JSONObject = if (loaded && initialized) runCatching { JSONObject(nativeGetSnapshot()) }.getOrDefault(JSONObject()) else JSONObject()
    fun updateConfig(patch: JSONObject): Boolean = if (loaded && initialized) nativeSetConfigJson(patch.toString()) else false
    fun matchWake(text: String, wakeName: String): String? {
        if (!loaded || !initialized) return JarvisWakeService.matchWakePhrase(text, wakeName)
        val res = nativeMatchWake(text, wakeName)
        return if (res == "\u0000NO_MATCH") null else res
    }
    fun matchScore(q: String, label: String, hint: String, viewId: String, role: String, wantedRole: String): Int =
        if (loaded && initialized) nativeMatchScore(q, label, hint, viewId, role, wantedRole)
        else JarvisLogic.matchScore(q, label, hint, viewId, role, wantedRole.ifEmpty { null })

    fun startLive(ctx: Context, apiKey: String): Boolean {
        ensureInit(ctx)
        if (!loaded || !initialized) return false
        val cfg = snapshot().optJSONObject("config") ?: JSONObject()
        val mode = cfg.optString("audio_mode", "comm")
        audioEngine?.setMode(mode)
        audioEngine?.startCapture(mode)
        isLiveActive = true
        return nativeStartLive(apiKey)
    }

    fun hangUp() {
        isLiveActive = false
        audioEngine?.stopCapture()
        audioEngine?.releasePlayback()
        if (loaded && initialized) nativeHangUp()
    }

    fun sendText(text: String) {
        if (loaded && initialized) nativeSendLiveText(text)
    }

    fun pushFrame(jpg: ByteArray) {
        if (loaded && initialized && isLiveActive) nativePushFrameJpeg(jpg)
    }

    fun pollBridge(baseUrl: String, token: String, waitMs: Int, battery: Int): String =
        if (loaded && initialized) nativeBridgePoll(baseUrl, token, waitMs, battery) else "[]"

    fun sendBridgeResult(baseUrl: String, token: String, id: String, ok: Boolean, output: String) {
        if (loaded && initialized) nativeBridgeResult(baseUrl, token, id, ok, output)
    }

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
            "interrupted" -> audioEngine?.stopPlayback()
            "closed", "error" -> {
                isLiveActive = false
                audioEngine?.stopCapture()
                audioEngine?.releasePlayback()
            }
            "deviceTool" -> {
                val id = obj.optString("id")
                val name = obj.optString("name")
                val args = obj.optJSONObject("args") ?: JSONObject()
                toolPool.execute {
                    val t0 = System.currentTimeMillis()
                    val (ok, out) = runCatching {
                        val res = deviceHands?.executeTool(name, args) ?: "Device hands unavailable"
                        true to res
                    }.getOrElse { e -> false to (e.message ?: e.javaClass.simpleName) }
                    val elapsed = (System.currentTimeMillis() - t0).toInt()
                    if (loaded && initialized) nativeSubmitToolResult(id, name, ok, out, elapsed)
                    val uiEv = JSONObject().put("id", id).put("name", name).put("ok", ok).put("output", out.take(180))
                    main.post { for (l in listeners) l.onEvent("tool", uiEv) }
                }
                return
            }
            "caption" -> {
                if (obj.optString("who") == "jarvis") {
                    JarvisOverlayService.update("listening", obj.optString("text"))
                }
            }
        }
        main.post { for (l in listeners) l.onEvent(kind, obj) }
    }
}
