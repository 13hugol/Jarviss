package com.hugol.jarvisphone

import android.view.accessibility.AccessibilityEvent
import org.json.JSONArray
import org.json.JSONObject

/**
 * Records user taps, text inputs, and app switches directly from JarvisAccessibilityService
 * so any multi-step routine can be saved to Flows and replayed with 1 tap or by voice.
 * Zero idle overhead: onEvent returns immediately unless [isRecording] is true.
 */
object WorkflowRecorder {
    @Volatile var isRecording: Boolean = false
        private set

    private val lock = Any()
    private val steps = mutableListOf<JSONObject>()
    private var lastPkg: String = ""
    private var lastTextTarget: String = ""
    private var lastTextAt: Long = 0L

    fun start(currentPkg: String = "") {
        synchronized(lock) {
            steps.clear()
            lastPkg = currentPkg
            lastTextTarget = ""
            lastTextAt = 0L
            isRecording = true
        }
    }

    fun stop(): JSONArray = synchronized(lock) {
        isRecording = false
        JSONArray().also { arr -> steps.forEach { arr.put(it) } }
    }

    fun cancel() {
        synchronized(lock) {
            isRecording = false
            steps.clear()
        }
    }

    fun stepCount(): Int = synchronized(lock) { steps.size }

    fun previewLines(): List<String> = synchronized(lock) {
        steps.mapIndexed { idx, s ->
            val act = s.optString("action")
            val detail = s.optString("text").ifEmpty { s.optString("package") }.take(40)
            "${idx + 1}. $act${if (detail.isNotEmpty()) " ($detail)" else ""}"
        }
    }

    fun onEvent(event: AccessibilityEvent, ownPkg: String) {
        if (!isRecording) return
        val pkg = event.packageName?.toString().orEmpty()
        if (pkg.isBlank() || pkg == ownPkg || pkg.startsWith("com.android.systemui")) return

        synchronized(lock) {
            if (steps.size >= 25) return
            when (event.eventType) {
                AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> {
                    if (pkg != lastPkg && !pkg.contains("inputmethod") && !pkg.contains("honeyboard") && !pkg.contains("gboard")) {
                        lastPkg = pkg
                        steps.add(JSONObject().put("action", "open_app").put("package", pkg))
                    }
                }
                AccessibilityEvent.TYPE_VIEW_CLICKED -> {
                    val label = event.text.joinToString(" ").trim()
                        .ifEmpty { event.contentDescription?.toString()?.trim().orEmpty() }
                    if (label.isNotBlank() && label.length <= 60) {
                        val last = steps.lastOrNull()
                        if (last?.optString("action") == "tap" && last.optString("text").equals(label, true)) return
                        steps.add(JSONObject().put("action", "tap").put("text", label))
                    }
                }
                AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED -> {
                    val src = event.source
                    val isPw = runCatching { src?.isPassword == true }.getOrDefault(false)
                    if (isPw) return
                    val typed = event.text.joinToString("").trim()
                    if (typed.isBlank() || typed.length > 160) return
                    val target = runCatching {
                        src?.contentDescription?.toString()?.trim()
                            ?: src?.hintText?.toString()?.trim()
                            ?: ""
                    }.getOrDefault("")
                    val now = System.currentTimeMillis()
                    val last = steps.lastOrNull()
                    if (last?.optString("action") == "type" && target == lastTextTarget && now - lastTextAt < 4000L) {
                        last.put("text", typed)
                        lastTextAt = now
                    } else {
                        val obj = JSONObject().put("action", "type").put("text", typed).put("clear", true)
                        if (target.isNotBlank()) obj.put("target", target)
                        steps.add(obj)
                        lastTextTarget = target
                        lastTextAt = now
                    }
                }
            }
        }
    }
}
