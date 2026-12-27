package com.hugol.jarvisphone

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.util.DisplayMetrics
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/** The hands: full PC-style structured reading, indexed taps, scroll, long press, type/clear/enter, gestures, global actions. */
class JarvisAccessibilityService : AccessibilityService() {
    companion object {
        @Volatile var instance: JarvisAccessibilityService? = null
        private const val MAX_NODES = 260
        private const val MAX_DEPTH = 24
        private const val MAX_CHARS = 12_000
    }

    @Volatile private var lastPkg: String = ""
    @Volatile private var lastClass: String = ""
    private var indexedNodes: MutableMap<Int, Rect> = mutableMapOf()

    override fun onServiceConnected() { instance = this }
    override fun onUnbind(intent: Intent?): Boolean {
        if (instance === this) instance = null
        return super.onUnbind(intent)
    }
    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event?.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            event.packageName?.toString()?.let { if (it.isNotBlank()) lastPkg = it }
            event.className?.toString()?.let { if (it.isNotBlank()) lastClass = it }
        }
    }
    override fun onInterrupt() {}

    @Suppress("DEPRECATION")
    private fun recycleCompat(node: AccessibilityNodeInfo?) {
        if (node != null && Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            try { node.recycle() } catch (_: Exception) {}
        }
    }

    private fun realScreenSize(): Pair<Int, Int> {
        val wm = getSystemService(WindowManager::class.java)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && wm != null) {
            val b = wm.currentWindowMetrics.bounds
            b.width().coerceAtLeast(1) to b.height().coerceAtLeast(1)
        } else {
            val real = DisplayMetrics()
            @Suppress("DEPRECATION")
            val display = wm?.defaultDisplay
            if (display != null) {
                @Suppress("DEPRECATION")
                display.getRealMetrics(real)
                real.widthPixels.coerceAtLeast(1) to real.heightPixels.coerceAtLeast(1)
            } else {
                val m = resources.displayMetrics
                m.widthPixels.coerceAtLeast(1) to m.heightPixels.coerceAtLeast(1)
            }
        }
    }

    fun currentAppInfo(): Map<String, String> {
        val rootPkg = try { rootInActiveWindow?.packageName?.toString() } catch (_: Exception) { null }
        val pkg = if (!rootPkg.isNullOrBlank()) rootPkg else lastPkg
        val label = if (pkg.isNotBlank()) {
            try {
                val ai = packageManager.getApplicationInfo(pkg, 0)
                packageManager.getApplicationLabel(ai).toString()
            } catch (_: Exception) { pkg }
        } else ""
        return mapOf("packageName" to pkg, "className" to lastClass, "appLabel" to label)
    }

    fun readScreenText(): String {
        val root = try { rootInActiveWindow } catch (_: Exception) { null } ?: return ""
        val sb = StringBuilder()
        var visited = 0
        fun collect(n: AccessibilityNodeInfo?, depth: Int) {
            if (n == null) return
            try {
                if (depth > MAX_DEPTH || visited >= MAX_NODES || sb.length >= MAX_CHARS) return
                visited++
                if (!n.isVisibleToUser) return
                val label = JarvisLogic.formatNodeLabel(
                    n.text?.toString(),
                    n.contentDescription?.toString(),
                    n.isPassword
                )
                if (!label.isNullOrEmpty()) {
                    val remaining = MAX_CHARS - sb.length
                    if (remaining > 0) sb.append(if (label.length > remaining) label.take(remaining) else label).append('\n')
                }
                val count = n.childCount
                for (i in 0 until count) {
                    if (visited >= MAX_NODES || sb.length >= MAX_CHARS) break
                    val child = try { n.getChild(i) } catch (_: Exception) { null }
                    collect(child, depth + 1)
                }
            } finally {
                recycleCompat(n)
            }
        }
        collect(root, 0)
        return sb.toString().trim()
    }

    /** PC-style indexed control list with roles/flags and bounds for tap_index. */
    fun readScreenStructured(): String {
        val root = try { rootInActiveWindow } catch (_: Exception) { null } ?: return ""
        val info = currentAppInfo()
        val sb = StringBuilder()
        val newMap = mutableMapOf<Int, Rect>()
        if (!info["appLabel"].isNullOrBlank()) {
            sb.append("${info["appLabel"]} (${info["packageName"]})\n")
        }
        var visited = 0
        var nextIdx = 1
        fun roleOf(cls: String?, editable: Boolean, checkable: Boolean, scrollable: Boolean): String {
            val c = cls.orEmpty().lowercase()
            return when {
                editable || c.contains("edittext") -> "field"
                checkable || c.contains("checkbox") || c.contains("switch") -> "toggle"
                c.contains("button") -> "button"
                scrollable || c.contains("recycler") || c.contains("scroll") -> "list"
                c.contains("imageview") -> "image"
                else -> "text"
            }
        }
        fun walk(n: AccessibilityNodeInfo?, depth: Int) {
            if (n == null) return
            try {
                if (depth > MAX_DEPTH || visited >= MAX_NODES || sb.length >= MAX_CHARS) return
                visited++
                if (!n.isVisibleToUser) return
                val label = JarvisLogic.formatNodeLabel(
                    n.text?.toString(),
                    n.contentDescription?.toString(),
                    n.isPassword
                )
                val interactive = n.isClickable || n.isEditable || n.isCheckable || n.isLongClickable
                if ((interactive && !label.isNullOrEmpty()) || (interactive && n.isEditable)) {
                    val r = Rect()
                    n.getBoundsInScreen(r)
                    val id = nextIdx++
                    newMap[id] = r
                    val role = roleOf(n.className?.toString(), n.isEditable, n.isCheckable, n.isScrollable)
                    val flags = buildList {
                        if (n.isFocused) add("focused")
                        if (n.isChecked) add("checked")
                        if (n.isSelected) add("selected")
                        if (!n.isEnabled) add("disabled")
                    }
                    val shown = if (label.isNullOrEmpty()) "" else " \"${label.take(90)}\""
                    val extra = if (flags.isNotEmpty()) " (${flags.joinToString(",")})" else ""
                    sb.append("$id $role$shown$extra\n")
                } else if (!label.isNullOrEmpty() && !n.isClickable) {
                    sb.append("· ${label.take(120)}\n")
                }
                val count = n.childCount
                for (i in 0 until count) {
                    if (visited >= MAX_NODES || sb.length >= MAX_CHARS) break
                    val child = try { n.getChild(i) } catch (_: Exception) { null }
                    walk(child, depth + 1)
                }
            } finally {
                recycleCompat(n)
            }
        }
        walk(root, 0)
        indexedNodes = newMap
        return sb.toString().trim()
    }

    fun tapByIndex(index: Int): Boolean {
        val r = indexedNodes[index] ?: return false
        val cx = r.exactCenterX()
        val cy = r.exactCenterY()
        val p = Path().apply { moveTo(cx, cy) }
        return gesture(p, 60L)
    }

    fun tapByText(query: String): Boolean = actByText(query, AccessibilityNodeInfo.ACTION_CLICK, longPress = false)
    fun longPressByText(query: String): Boolean = actByText(query, AccessibilityNodeInfo.ACTION_LONG_CLICK, longPress = true)

    private fun actByText(query: String, action: Int, longPress: Boolean): Boolean {
        val q = query.trim()
        if (q.isEmpty()) return false
        val root = try { rootInActiveWindow } catch (_: Exception) { null } ?: return false

        var visited = 0
        var bestNode: AccessibilityNodeInfo? = null
        var bestScore = -1

        fun targetOf(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
            var cur: AccessibilityNodeInfo? = node
            var hop = 0
            while (cur != null && hop < 8) {
                val ok = if (longPress) cur.isLongClickable || cur.isClickable else cur.isClickable
                if (ok && cur.isEnabled) return cur
                val next = try { cur.parent } catch (_: Exception) { null }
                if (cur !== node) recycleCompat(cur)
                cur = next
                hop++
            }
            if (cur != null && cur !== node) recycleCompat(cur)
            return null
        }

        fun walk(n: AccessibilityNodeInfo?, depth: Int) {
            if (n == null) return
            var kept = false
            try {
                if (depth > MAX_DEPTH || visited >= MAX_NODES) return
                visited++
                if (!n.isVisibleToUser || n.isPassword) return
                val label = JarvisLogic.formatNodeLabel(n.text?.toString(), n.contentDescription?.toString(), false)
                if (!label.isNullOrEmpty() && label.contains(q, ignoreCase = true)) {
                    val target = targetOf(n)
                    if (target != null) {
                        val score = if (label.equals(q, ignoreCase = true)) 2 else 1
                        if (score > bestScore) {
                            recycleCompat(bestNode)
                            bestNode = target
                            bestScore = score
                            if (target === n) kept = true
                        } else if (target !== n) {
                            recycleCompat(target)
                        }
                    }
                }
                if (bestScore < 2) {
                    val count = n.childCount
                    for (i in 0 until count) {
                        if (visited >= MAX_NODES || bestScore >= 2) break
                        val child = try { n.getChild(i) } catch (_: Exception) { null }
                        walk(child, depth + 1)
                    }
                }
            } finally {
                if (!kept) recycleCompat(n)
            }
        }

        walk(root, 0)
        val target = bestNode ?: return false
        return try {
            target.performAction(action)
        } catch (_: Exception) {
            false
        } finally {
            recycleCompat(target)
        }
    }

    fun typeText(text: String, clearOnly: Boolean = false): Boolean {
        val root = try { rootInActiveWindow } catch (_: Exception) { null } ?: return false
        var target: AccessibilityNodeInfo? = null
        try {
            val focused = try { root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) } catch (_: Exception) { null }
            if (focused != null && focused.isEditable && focused.isEnabled) {
                target = focused
            } else {
                recycleCompat(focused)
                target = findEditable(root, 0, intArrayOf(0))
            }
            val field = target ?: return false
            try { field.performAction(AccessibilityNodeInfo.ACTION_FOCUS) } catch (_: Exception) {}
            val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, if (clearOnly) "" else text) }
            return try { field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args) } catch (_: Exception) { false }
        } finally {
            if (target !== null && target !== root) recycleCompat(target)
            recycleCompat(root)
        }
    }

    fun pressEnter(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false
        val root = try { rootInActiveWindow } catch (_: Exception) { null } ?: return false
        var target: AccessibilityNodeInfo? = null
        return try {
            val focused = try { root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) } catch (_: Exception) { null }
            target = if (focused != null && focused.isEditable) focused else { recycleCompat(focused); findEditable(root, 0, intArrayOf(0)) }
            target?.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id) == true
        } catch (_: Exception) {
            false
        } finally {
            if (target !== null && target !== root) recycleCompat(target)
            recycleCompat(root)
        }
    }

    fun scroll(direction: String): Boolean {
        val dir = direction.trim().lowercase()
        return when (dir) {
            "down" -> swipeRelative(0.5f, 0.78f, 0.5f, 0.24f, 320L)
            "up" -> swipeRelative(0.5f, 0.28f, 0.5f, 0.80f, 320L)
            "left" -> swipeRelative(0.82f, 0.5f, 0.18f, 0.5f, 280L)
            "right" -> swipeRelative(0.18f, 0.5f, 0.82f, 0.5f, 280L)
            else -> false
        }
    }

    private fun findEditable(n: AccessibilityNodeInfo?, depth: Int, visited: IntArray): AccessibilityNodeInfo? {
        if (n == null || depth > MAX_DEPTH || visited[0] >= MAX_NODES) {
            recycleCompat(n)
            return null
        }
        visited[0]++
        if (n.isVisibleToUser && n.isEditable && n.isEnabled) return n
        val count = n.childCount
        for (i in 0 until count) {
            if (visited[0] >= MAX_NODES) break
            val child = try { n.getChild(i) } catch (_: Exception) { null }
            val hit = findEditable(child, depth + 1, visited)
            if (hit != null) return hit
        }
        if (depth > 0) recycleCompat(n)
        return null
    }

    private fun gesture(path: Path, durationMs: Long): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return false
        return try {
            val gd = GestureDescription.Builder()
                .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs.coerceIn(50L, 2000L)))
                .build()
            dispatchGesture(gd, null, null)
        } catch (_: Exception) {
            false
        }
    }

    fun tapRelative(x01: Float, y01: Float): Boolean {
        if (!x01.isFinite() || !y01.isFinite()) return false
        val (w, h) = realScreenSize()
        val p = Path().apply { moveTo(x01.coerceIn(0f, 1f) * w, y01.coerceIn(0f, 1f) * h) }
        return gesture(p, 60L)
    }

    fun longPressRelative(x01: Float, y01: Float, durationMs: Long = 650L): Boolean {
        if (!x01.isFinite() || !y01.isFinite()) return false
        val (w, h) = realScreenSize()
        val p = Path().apply { moveTo(x01.coerceIn(0f, 1f) * w, y01.coerceIn(0f, 1f) * h) }
        return gesture(p, durationMs.coerceIn(450L, 1800L))
    }

    fun swipeRelative(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long): Boolean {
        if (!x1.isFinite() || !y1.isFinite() || !x2.isFinite() || !y2.isFinite()) return false
        val (w, h) = realScreenSize()
        val p = Path().apply {
            moveTo(x1.coerceIn(0f, 1f) * w, y1.coerceIn(0f, 1f) * h)
            lineTo(x2.coerceIn(0f, 1f) * w, y2.coerceIn(0f, 1f) * h)
        }
        return gesture(p, durationMs)
    }

    fun global(name: String): Boolean = when (name.trim().lowercase()) {
        "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
        "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
        "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
        "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
        "quick_settings" -> performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS)
        "power_dialog" -> performGlobalAction(GLOBAL_ACTION_POWER_DIALOG)
        "lock_screen" -> Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN)
        "screenshot" -> Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && performGlobalAction(GLOBAL_ACTION_TAKE_SCREENSHOT)
        else -> false
    }
}
