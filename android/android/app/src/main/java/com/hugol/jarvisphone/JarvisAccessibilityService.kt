package com.hugol.jarvisphone

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/** The hands: read the current screen's controls, tap by label or position, type, swipe, system keys. */
class JarvisAccessibilityService : AccessibilityService() {
    companion object { @Volatile var instance: JarvisAccessibilityService? = null }

    override fun onServiceConnected() { instance = this }
    override fun onDestroy() { if (instance === this) instance = null; super.onDestroy() }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() {}

    fun readScreenText(): String {
        val root = rootInActiveWindow ?: return ""
        val sb = StringBuilder()
        collect(root, sb)
        return sb.toString().trim()
    }

    private fun collect(n: AccessibilityNodeInfo?, sb: StringBuilder) {
        if (n == null) return
        val label = listOfNotNull(n.text?.toString()?.trim()?.ifEmpty { null }, n.contentDescription?.toString()?.trim()?.ifEmpty { null }).joinToString(" ")
        if (label.isNotEmpty()) sb.append(label).append('\n')
        val kids = (0 until n.childCount).map { n.getChild(it) }
        for (k in kids) collect(k, sb)
        n.recycle()
    }

    private fun findByText(query: String): AccessibilityNodeInfo? {
        fun walk(n: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
            if (n == null) return null
            val label = listOfNotNull(n.text?.toString(), n.contentDescription?.toString()).joinToString(" ")
            if (label.contains(query, ignoreCase = true)) return n
            for (i in 0 until n.childCount) { val r = walk(n.getChild(i)); if (r != null) return r }
            return null
        }
        return walk(rootInActiveWindow)
    }

    fun tapByText(query: String): Boolean {
        var n = findByText(query) ?: return false
        while (n != null && !n.isClickable) n = n.parent
        return n?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
    }

    fun typeText(text: String): Boolean {
        val root = rootInActiveWindow ?: return false
        var target: AccessibilityNodeInfo? = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        if (target == null || !target.isEditable) target = findEditable(root)
        if (target == null) return false
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
        return target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun findEditable(n: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        if (n == null) return null
        if (n.isEditable) return n
        for (i in 0 until n.childCount) { val r = findEditable(n.getChild(i)); if (r != null) return r }
        return null
    }

    private fun gesture(path: Path, durationMs: Long): Boolean {
        val gd = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, durationMs.coerceIn(50, 2000))).build()
        return dispatchGesture(gd, null, null)
    }

    fun tapRelative(x01: Float, y01: Float): Boolean {
        val m = resources.displayMetrics
        val p = Path().apply { moveTo(x01.coerceIn(0f, 1f) * m.widthPixels, y01.coerceIn(0f, 1f) * m.heightPixels) }
        return gesture(p, 60)
    }

    fun swipeRelative(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long): Boolean {
        val m = resources.displayMetrics
        val p = Path().apply {
            moveTo(x1.coerceIn(0f, 1f) * m.widthPixels, y1.coerceIn(0f, 1f) * m.heightPixels)
            lineTo(x2.coerceIn(0f, 1f) * m.widthPixels, y2.coerceIn(0f, 1f) * m.heightPixels)
        }
        return gesture(p, durationMs)
    }

    fun global(name: String): Boolean = when (name.lowercase()) {
        "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
        "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
        "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
        else -> false
    }
}
