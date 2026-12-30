package com.hugol.jarvisphone

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.DisplayMetrics
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.hypot
import kotlin.math.roundToInt

/**
 * Smart Android accessibility hands:
 * - Multi-window traversal (dialogs, sheets, popups, IME), skipping Jarvis's own floating overlay
 * - Hoisted descendant labels on clickable Compose/RN/Flutter/One UI containers
 * - Semantic ACTION_CLICK first, re-resolved live before tapping, with GestureResultCallback-verified fallback
 * - Fuzzy text/hint/state/tooltip/viewId scoring, occurrence selection, scroll-to-find, and wait-for-UI settling
 * - Targeted typing with clipboard ACTION_PASTE fallback (non-password only) + IME enter / Send button fallback
 * - Native ACTION_SCROLL_FORWARD/BACKWARD on real scrollable containers before swipe fallback
 */
class JarvisAccessibilityService : AccessibilityService() {
    companion object {
        @Volatile var instance: JarvisAccessibilityService? = null
        private const val MAX_NODES = 1200
        private const val MAX_AUX_NODES = 180
        private const val MAX_DEPTH = 36
        private const val MAX_CHARS = 22_000
    }

    data class ActionResult(
        val ok: Boolean,
        val detail: String,
        val changed: Boolean = false
    )

    private data class IndexedTarget(
        val rect: Rect,
        val label: String,
        val hint: String,
        val viewId: String,
        val role: String,
        val pkg: String
    )

    private data class ScoredNode(
        val node: AccessibilityNodeInfo,
        val score: Int,
        val rect: Rect,
        val label: String,
        val role: String,
        val fromIme: Boolean
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile private var lastPkg: String = ""
    @Volatile private var lastClass: String = ""
    @Volatile private var lastUiChangeAt: Long = SystemClock.uptimeMillis()
    @Volatile private var indexedNodes: Map<Int, IndexedTarget> = emptyMap()
    private val snapshotGen = java.util.concurrent.atomic.AtomicLong(0L)
    @Volatile private var indexedAtGen: Long = 0L
    private val recentActions = ArrayDeque<String>()

    private fun recordAction(entry: String) {
        synchronized(recentActions) {
            recentActions.addLast(entry.take(40))
            while (recentActions.size > 6) recentActions.removeFirst()
        }
    }

    /** General failure snapshot for ANY failed tap/type: current app, recent action sequence, closest candidates, visible controls. */
    private fun diagnoseFailure(query: String, wantedRole: String? = null): String {
        val info = currentAppInfo()
        val prior = synchronized(recentActions) { recentActions.toList() }
        val closest = if (query.isNotBlank()) {
            val raw = findScoredNodes(query, wantedRole = wantedRole, includeIme = true, preferClickable = false)
            try { raw.take(4).map { "${it.role}:\"${it.label.take(28)}\"" } } finally { releaseCandidates(raw) }
        } else emptyList()
        val visible = indexedNodes.values.mapNotNull { t ->
            t.label.trim().takeIf { it.isNotEmpty() }?.let { "${t.role}:\"${it.take(24)}\"" }
        }.distinct().take(10)
        return JarvisLogic.formatFailureContext(
            info["appLabel"].orEmpty(),
            info["packageName"].orEmpty(),
            prior,
            closest,
            visible,
        )
    }

    override fun onServiceConnected() {
        instance = this
        lastUiChangeAt = SystemClock.uptimeMillis()
    }

    override fun onUnbind(intent: Intent?): Boolean {
        if (instance === this) instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        if (WorkflowRecorder.isRecording) {
            WorkflowRecorder.onEvent(event, packageName)
        }
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> {
                val p = event.packageName?.toString().orEmpty()
                if (p.isNotBlank()) lastPkg = p
                val c = event.className?.toString().orEmpty()
                if (c.isNotBlank()) lastClass = c
                lastUiChangeAt = SystemClock.uptimeMillis()
                snapshotGen.incrementAndGet()
            }
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED -> {
                lastUiChangeAt = SystemClock.uptimeMillis()
                snapshotGen.incrementAndGet()
            }
        }
    }

    override fun onInterrupt() {}

    @Suppress("DEPRECATION")
    private fun recycleCompat(node: AccessibilityNodeInfo?) {
        if (node != null && Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            try { node.recycle() } catch (_: Exception) {}
        }
    }

    @Suppress("DEPRECATION")
    private fun obtainCompat(node: AccessibilityNodeInfo): AccessibilityNodeInfo =
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) AccessibilityNodeInfo.obtain(node) else node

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

    private fun hintOf(n: AccessibilityNodeInfo): String =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) n.hintText?.toString().orEmpty() else ""

    private fun stateOf(n: AccessibilityNodeInfo): String =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) n.stateDescription?.toString().orEmpty() else ""

    private fun tooltipOf(n: AccessibilityNodeInfo): String =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) n.tooltipText?.toString().orEmpty() else ""

    private fun roleOf(n: AccessibilityNodeInfo): String {
        val c = n.className?.toString().orEmpty().lowercase()
        return when {
            n.isEditable || c.contains("edittext") || c.contains("autocompletetextview") -> "field"
            n.isCheckable || c.contains("checkbox") || c.contains("switch") || c.contains("radiobutton") || c.contains("togglebutton") -> "toggle"
            c.contains("button") || c.contains("imagebutton") -> "button"
            n.isScrollable || c.contains("recycler") || c.contains("scrollview") || c.contains("listview") || c.contains("viewpager") -> "list"
            c.contains("imageview") -> "image"
            else -> "text"
        }
    }

    private fun directLabel(n: AccessibilityNodeInfo): String? = JarvisLogic.composeNodeLabel(
        text = n.text?.toString(),
        contentDescription = n.contentDescription?.toString(),
        hint = hintOf(n),
        stateDescription = stateOf(n),
        tooltip = tooltipOf(n),
        isPassword = n.isPassword
    )

    /** Gathers visible text from immediate descendants so clickable containers without their own label are readable & tappable. */
    private fun hoistedLabel(n: AccessibilityNodeInfo): String {
        if (n.isPassword) return "[password field]"
        val direct = directLabel(n)
        if (!direct.isNullOrBlank()) return direct
        val found = mutableListOf<String>()
        var seen = 0
        fun dive(cur: AccessibilityNodeInfo?, depth: Int) {
            if (cur == null || depth > 3 || seen >= 20 || found.size >= 4) return
            seen++
            val own = if (cur !== n && cur.isVisibleToUser && !cur.isPassword) {
                JarvisLogic.composeNodeLabel(
                    cur.text?.toString(),
                    cur.contentDescription?.toString(),
                    hintOf(cur),
                    stateOf(cur),
                    tooltipOf(cur),
                    false
                )
            } else null
            if (!own.isNullOrBlank() && found.none { it.equals(own, ignoreCase = true) }) {
                found.add(own)
            }
            val count = cur.childCount
            for (i in 0 until count) {
                if (seen >= 20 || found.size >= 4) break
                val child = try { cur.getChild(i) } catch (_: Exception) { null } ?: continue
                try { dive(child, depth + 1) } finally { recycleCompat(child) }
            }
        }
        dive(n, 0)
        return found.joinToString(" · ").take(140)
    }

    /** Returns front-to-back interactive window roots (dialogs, sheets, IME, main app), skipping Jarvis's floating orb. */
    private fun activeRoots(includeIme: Boolean = true): List<Pair<AccessibilityNodeInfo, Boolean>> {
        val out = mutableListOf<Pair<AccessibilityNodeInfo, Boolean>>()
        val winList = try { windows } catch (_: Exception) { null }
        if (!winList.isNullOrEmpty()) {
            val sorted = winList.sortedByDescending { it.layer }
            for (w in sorted) {
                val type = w.type
                if (type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY) continue
                if (!includeIme && type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue
                val root = try { w.root } catch (_: Exception) { null } ?: continue
                val rPkg = root.packageName?.toString().orEmpty()
                // Skip our own floating overlay orb window so Jarvis never reads or taps its own orb.
                if (rPkg == packageName && type != AccessibilityWindowInfo.TYPE_INPUT_METHOD && sorted.any {
                        it.type == AccessibilityWindowInfo.TYPE_APPLICATION &&
                            it !== w && (try { it.root?.packageName?.toString() } catch (_: Exception) { null }) != packageName
                    }
                ) {
                    recycleCompat(root)
                    continue
                }
                if (type == AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER) {
                    recycleCompat(root)
                    continue
                }
                out.add(root to (type == AccessibilityWindowInfo.TYPE_INPUT_METHOD))
            }
        }
        if (out.isEmpty()) {
            val fallback = try { rootInActiveWindow } catch (_: Exception) { null }
            if (fallback != null) out.add(fallback to false)
        }
        return out
    }

    private fun releaseRoots(roots: List<Pair<AccessibilityNodeInfo, Boolean>>) {
        for ((r, _) in roots) recycleCompat(r)
    }

    fun currentAppInfo(): Map<String, String> {
        val roots = activeRoots(includeIme = false)
        var rootPkg = ""
        try {
            rootPkg = roots.firstOrNull { !it.second }?.first?.packageName?.toString().orEmpty()
        } finally {
            releaseRoots(roots)
        }
        val pkg = if (rootPkg.isNotBlank()) rootPkg else lastPkg
        val label = if (pkg.isNotBlank()) {
            try {
                val ai = packageManager.getApplicationInfo(pkg, 0)
                packageManager.getApplicationLabel(ai).toString()
            } catch (_: Exception) { pkg }
        } else ""
        return mapOf("packageName" to pkg, "className" to lastClass, "appLabel" to label)
    }

    /** Computes a quick fingerprint of currently visible text to confirm UI changed after tap/scroll/open. */
    fun currentSignature(): Long {
        val roots = activeRoots(includeIme = false)
        val labels = mutableListOf<String>()
        var visited = 0
        fun walk(n: AccessibilityNodeInfo?, depth: Int) {
            if (n == null || depth > 22 || visited >= 220 || labels.size >= 80) return
            visited++
            if (!n.isVisibleToUser) return
            val lbl = directLabel(n)
            if (!lbl.isNullOrBlank()) labels.add(lbl.take(40))
            val count = n.childCount
            for (i in 0 until count) {
                if (visited >= 220 || labels.size >= 80) break
                val ch = try { n.getChild(i) } catch (_: Exception) { null } ?: continue
                try { walk(ch, depth + 1) } finally { recycleCompat(ch) }
            }
        }
        try {
            for ((r, _) in roots) {
                if (visited >= 220 || labels.size >= 80) break
                walk(r, 0)
            }
        } finally {
            releaseRoots(roots)
        }
        return JarvisLogic.screenSignature(labels)
    }

    /** Waits until UI events settle briefly after an action (returns true if UI changed since beforeAt). */
    fun waitForUiSettled(beforeChangeAt: Long, quietMs: Long = 220L, maxWaitMs: Long = 1400L): Boolean {
        if (Looper.myLooper() == Looper.getMainLooper()) return false
        val start = SystemClock.uptimeMillis()
        var sawChange = lastUiChangeAt > beforeChangeAt
        while (SystemClock.uptimeMillis() - start < maxWaitMs) {
            val now = SystemClock.uptimeMillis()
            if (lastUiChangeAt > beforeChangeAt) sawChange = true
            if (sawChange && now - lastUiChangeAt >= quietMs) return true
            if (!sawChange && now - start >= 450L) return false
            try { Thread.sleep(60L) } catch (_: InterruptedException) { break }
        }
        return sawChange
    }

    fun readScreenText(): String {
        val roots = activeRoots(includeIme = false)
        val sb = StringBuilder()
        var visited = 0
        fun collect(n: AccessibilityNodeInfo?, depth: Int) {
            if (n == null || depth > MAX_DEPTH || visited >= MAX_NODES || sb.length >= MAX_CHARS) return
            visited++
            if (!n.isVisibleToUser) return
            val label = directLabel(n)
            if (!label.isNullOrEmpty()) {
                val remaining = MAX_CHARS - sb.length
                if (remaining > 0) sb.append(if (label.length > remaining) label.take(remaining) else label).append('\n')
            }
            val count = n.childCount
            for (i in 0 until count) {
                if (visited >= MAX_NODES || sb.length >= MAX_CHARS) break
                val child = try { n.getChild(i) } catch (_: Exception) { null } ?: continue
                try { collect(child, depth + 1) } finally { recycleCompat(child) }
            }
        }
        try {
            for ((r, _) in roots) {
                if (visited >= MAX_NODES || sb.length >= MAX_CHARS) break
                collect(r, 0)
            }
        } finally {
            releaseRoots(roots)
        }
        return sb.toString().trim()
    }

    /** PC-style indexed control list with hoisted labels, normalized [x,y] coordinates, roles, and flags. */
    fun readScreenStructured(): String {
        val (sw, sh) = realScreenSize()
        val info = currentAppInfo()
        val roots = activeRoots(includeIme = true)
        val sb = StringBuilder()
        val newMap = linkedMapOf<Int, IndexedTarget>()
        if (!info["appLabel"].isNullOrBlank()) {
            sb.append("${info["appLabel"]} (${info["packageName"]})\n")
        }
        var visited = 0
        var nextIdx = 1
        val seenTextLines = HashSet<String>()
        val readGen = snapshotGen.get()

        fun walk(n: AccessibilityNodeInfo?, depth: Int, isIme: Boolean, insideIndexedClickable: Boolean, budget: IntArray) {
            if (n == null || depth > MAX_DEPTH || budget[0] <= 0 || visited >= MAX_NODES || sb.length >= MAX_CHARS) return
            visited++
            budget[0]--
            if (!n.isVisibleToUser) return

            val r = Rect()
            n.getBoundsInScreen(r)
            val onScreen = r.width() > 2 && r.height() > 2 && r.right > 0 && r.bottom > 0 && r.left < sw && r.top < sh
            val interactive = onScreen && (n.isClickable || n.isEditable || n.isCheckable || n.isLongClickable)
            val viewId = n.viewIdResourceName.orEmpty()
            val idLabel = JarvisLogic.cleanViewIdLabel(viewId)
            val direct = directLabel(n)
            val role = roleOf(n)

            var indexedThis = false
            if (interactive && !insideIndexedClickable) {
                val hoisted = hoistedLabel(n).ifEmpty { idLabel.orEmpty() }
                if (hoisted.isNotEmpty() || n.isEditable) {
                    val id = nextIdx++
                    newMap[id] = IndexedTarget(
                        rect = Rect(r),
                        label = hoisted,
                        hint = hintOf(n),
                        viewId = viewId,
                        role = role,
                        pkg = n.packageName?.toString().orEmpty()
                    )
                    val cx = ((r.exactCenterX() / sw) * 1000f).roundToInt().coerceIn(0, 1000)
                    val cy = ((r.exactCenterY() / sh) * 1000f).roundToInt().coerceIn(0, 1000)
                    val flags = buildList {
                        if (n.isFocused) add("focused")
                        if (n.isChecked) add("checked")
                        if (n.isSelected) add("selected")
                        if (!n.isEnabled) add("disabled")
                        if (isIme) add("ime")
                    }
                    val shown = if (hoisted.isEmpty()) "" else " \"${hoisted.take(90)}\""
                    val extra = if (flags.isNotEmpty()) " (${flags.joinToString(",")})" else ""
                    sb.append("$id $role$shown [$cx,$cy]$extra\n")
                    indexedThis = true
                }
            } else if (!direct.isNullOrEmpty() && !insideIndexedClickable && onScreen && !isIme) {
                val trimmed = direct.take(120)
                if (seenTextLines.add(trimmed)) sb.append("· $trimmed\n")
            }

            // Still descend into indexed containers when they hold nested editable/checkable children (e.g. rows with switches).
            val nextSuppress = indexedThis && !n.isScrollable
            val count = n.childCount
            for (i in 0 until count) {
                if (visited >= MAX_NODES || sb.length >= MAX_CHARS) break
                val child = try { n.getChild(i) } catch (_: Exception) { null } ?: continue
                try {
                    val childOverrides = child.isEditable || child.isCheckable
                    walk(child, depth + 1, isIme, if (childOverrides) false else nextSuppress, budget)
                } finally {
                    recycleCompat(child)
                }
            }
        }
        try {
            for ((root, isIme) in roots) {
                if (visited >= MAX_NODES || sb.length >= MAX_CHARS) break
                val winBudget = intArrayOf(if (isIme) MAX_AUX_NODES else MAX_NODES)
                walk(root, 0, isIme, false, winBudget)
            }
        } finally {
            releaseRoots(roots)
        }
        indexedNodes = newMap
        indexedAtGen = readGen
        return sb.toString().trim()
    }

    /** Finds matching candidate nodes across all interactive windows using smart fuzzy scoring. */
    private fun findScoredNodes(
        query: String,
        wantedRole: String? = null,
        includeIme: Boolean = true,
        preferClickable: Boolean = true
    ): List<ScoredNode> {
        val (sw, sh) = realScreenSize()
        val roots = activeRoots(includeIme = includeIme)
        val candidates = mutableListOf<ScoredNode>()
        var visited = 0

        fun walk(n: AccessibilityNodeInfo?, depth: Int, fromIme: Boolean, budget: IntArray) {
            if (n == null || depth > MAX_DEPTH || budget[0] <= 0 || visited >= MAX_NODES) return
            visited++
            budget[0]--
            if (!n.isVisibleToUser || n.isPassword) return
            val r = Rect()
            n.getBoundsInScreen(r)
            val onScreen = r.width() > 2 && r.height() > 2 && r.right > 0 && r.bottom > 0 && r.left < sw && r.top < sh
            if (onScreen) {
                val role = roleOf(n)
                val clickable = n.isClickable || n.isEditable || n.isCheckable || n.isLongClickable
                val label = if (clickable) hoistedLabel(n) else directLabel(n).orEmpty()
                val hint = hintOf(n)
                val viewId = n.viewIdResourceName.orEmpty()
                val score = JarvisCoreBridge.matchScore(query, label, hint, viewId, role, wantedRole.orEmpty())
                if (score > 0 && (!preferClickable || clickable || label.isNotEmpty())) {
                    val adjScore = score + if (preferClickable && clickable) 10 else 0
                    if (candidates.size < 24 || adjScore > (candidates.minOfOrNull { it.score } ?: 0)) {
                        candidates.add(ScoredNode(obtainCompat(n), adjScore, Rect(r), label.ifEmpty { hint }, role, fromIme))
                        candidates.sortByDescending { it.score }
                        if (candidates.size > 24) {
                            recycleCompat(candidates.removeAt(candidates.lastIndex).node)
                        }
                    }
                }
            }
            val count = n.childCount
            for (i in 0 until count) {
                if (visited >= MAX_NODES) break
                val child = try { n.getChild(i) } catch (_: Exception) { null } ?: continue
                try { walk(child, depth + 1, fromIme, budget) } finally { recycleCompat(child) }
            }
        }
        try {
            for ((root, fromIme) in roots) {
                if (visited >= MAX_NODES) break
                val winBudget = intArrayOf(if (fromIme) MAX_AUX_NODES else MAX_NODES)
                walk(root, 0, fromIme, winBudget)
            }
        } finally {
            releaseRoots(roots)
        }
        return candidates
    }

    private fun releaseCandidates(list: List<ScoredNode>) {
        for (c in list) recycleCompat(c.node)
    }

    private fun performClickWithAncestor(node: AccessibilityNodeInfo, longPress: Boolean = false): Boolean {
        val action = if (longPress) AccessibilityNodeInfo.ACTION_LONG_CLICK else AccessibilityNodeInfo.ACTION_CLICK
        var cur: AccessibilityNodeInfo? = obtainCompat(node)
        var hops = 0
        try {
            while (cur != null && hops < 7) {
                val eligible = if (longPress) cur.isLongClickable || cur.isClickable else cur.isClickable || cur.isCheckable || cur.isEditable
                if (eligible && cur.isEnabled) {
                    val ok = try { cur.performAction(action) } catch (_: Exception) { false }
                    if (ok) return true
                }
                val parent = try { cur.parent } catch (_: Exception) { null }
                recycleCompat(cur)
                cur = parent
                hops++
            }
        } finally {
            recycleCompat(cur)
        }
        return false
    }

    /** Executes a gesture and waits for Android's GestureResultCallback (off main thread) so failures aren't silently ignored. */
    private fun dispatchGestureVerified(path: Path, durationMs: Long): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return false
        val dur = durationMs.coerceIn(50L, 2000L)
        val gd = try {
            GestureDescription.Builder()
                .addStroke(GestureDescription.StrokeDescription(path, 0, dur))
                .build()
        } catch (_: Exception) { return false }

        if (Looper.myLooper() == Looper.getMainLooper()) {
            return try { dispatchGesture(gd, null, null) } catch (_: Exception) { false }
        }
        val latch = CountDownLatch(1)
        val completed = AtomicBoolean(false)
        val dispatched = try {
            dispatchGesture(gd, object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) {
                    completed.set(true)
                    latch.countDown()
                }
                override fun onCancelled(gestureDescription: GestureDescription?) {
                    completed.set(false)
                    latch.countDown()
                }
            }, mainHandler)
        } catch (_: Exception) { false }
        if (!dispatched) return false
        try { latch.await(dur + 800L, TimeUnit.MILLISECONDS) } catch (_: InterruptedException) {}
        return completed.get()
    }

    @Volatile var lastTapX01: Float = -1f
    @Volatile var lastTapY01: Float = -1f
    @Volatile var lastTapAtMs: Long = 0L

    private fun recordTapNorm(x01: Float, y01: Float) {
        if (x01.isFinite() && y01.isFinite()) {
            lastTapX01 = x01.coerceIn(0f, 1f)
            lastTapY01 = y01.coerceIn(0f, 1f)
            lastTapAtMs = SystemClock.uptimeMillis()
        }
    }

    fun recentTapNorm(ttlMs: Long = 30_000L): Pair<Float, Float>? {
        val ts = lastTapAtMs
        if (ts <= 0L || lastTapX01 < 0f || lastTapY01 < 0f) return null
        if (SystemClock.uptimeMillis() - ts > ttlMs) return null
        return lastTapX01 to lastTapY01
    }

    private fun tapRectCenter(r: Rect, longPress: Boolean = false, durationMs: Long = 60L): Boolean {
        val (sw, sh) = realScreenSize()
        val cx = r.exactCenterX().coerceIn(2f, (sw - 2).toFloat())
        val cy = r.exactCenterY().coerceIn(2f, (sh - 2).toFloat())
        val p = Path().apply { moveTo(cx, cy) }
        val ok = dispatchGestureVerified(p, if (longPress) durationMs.coerceIn(550L, 1800L) else 65L)
        if (ok) recordTapNorm(cx / sw.coerceAtLeast(1), cy / sh.coerceAtLeast(1))
        return ok
    }

    /** Hard Android HANDS_OFF + payment/checkout safety guard (never bypassed by LLM or remote PC). */
    fun safetyBlockReason(targetText: String? = null): String? {
        val info = currentAppInfo()
        val pkg = info["packageName"].orEmpty()
        val label = info["appLabel"].orEmpty()
        if (JarvisLogic.isHandsOffApp(pkg, label)) {
            return "Blocked by Jarvis Safety Guard: ${label.ifBlank { pkg }} is a banking/UPI/wallet/credential app — complete this manually."
        }
        if (!targetText.isNullOrBlank() && JarvisLogic.isRiskyPaymentAction(targetText)) {
            return "Blocked by Jarvis Safety Guard: \"$targetText\" looks like a final payment/checkout/transfer button — confirm and tap manually."
        }
        return null
    }

    /** Smart tap by index: re-resolves live node first (semantic ACTION_CLICK), falls back to refreshed center gesture. */
    fun tapByIndexSmart(index: Int): ActionResult {
        val target = indexedNodes[index] ?: return ActionResult(false, "No control #$index — call phone_read_screen first.")
        safetyBlockReason(target.label.ifEmpty { target.hint })?.let { return ActionResult(false, it) }
        val beforeAt = lastUiChangeAt
        val beforeSig = currentSignature()

        // Re-resolve live node by label/viewId + closest center so scrolled/shifted screens still tap the exact item!
        val query = target.label.ifEmpty { target.hint }.ifEmpty { JarvisLogic.cleanViewIdLabel(target.viewId).orEmpty() }
        if (query.isNotEmpty()) {
            val matches = findScoredNodes(query, wantedRole = target.role, includeIme = true, preferClickable = true)
            try {
                val best = matches.minByOrNull { m ->
                    val dist = hypot((m.rect.exactCenterX() - target.rect.exactCenterX()).toDouble(), (m.rect.exactCenterY() - target.rect.exactCenterY()).toDouble())
                    dist - m.score * 6.0
                }
                if (best != null && best.score >= 55) {
                    var semantic = performClickWithAncestor(best.node)
                    var gestured = false
                    var settled = false
                    var changed = false
                    if (semantic) {
                        settled = waitForUiSettled(beforeAt, quietMs = 150L, maxWaitMs = 450L)
                        changed = settled || currentSignature() != beforeSig
                        // Evidence-based check (NOCA pattern): Compose/WebView can return true without acting.
                        if (!changed) {
                            gestured = tapRectCenter(best.rect)
                            if (gestured) {
                                settled = waitForUiSettled(beforeAt, quietMs = 150L, maxWaitMs = 450L)
                                changed = settled || currentSignature() != beforeSig
                            }
                        }
                    } else {
                        gestured = tapRectCenter(best.rect)
                        if (gestured) {
                            settled = waitForUiSettled(beforeAt)
                            changed = settled || currentSignature() != beforeSig
                        }
                    }
                    if (semantic || gestured) {
                        val way = if (semantic && gestured) "semantic+gesture" else if (semantic) "semantic" else "gesture"
                        return ActionResult(true, "Tapped #$index \"${best.label.take(40)}\" ($way)", changed)
                    }
                }
            } finally {
                releaseCandidates(matches)
            }
        }
        // Stale-screen guard (NOCA pattern): refuse blindly tapping an old cached Rect if the UI changed.
        if (snapshotGen.get() != indexedAtGen) {
            return ActionResult(false, "Screen changed since phone_read_screen (#$index is stale) — call phone_read_screen again.")
        }
        // Fallback: tap the recorded bounds center directly with verified callback.
        val ok = tapRectCenter(target.rect)
        val settled = if (ok) waitForUiSettled(beforeAt) else false
        val changed = settled || (ok && currentSignature() != beforeSig)
        return ActionResult(ok, if (ok) "Tapped #$index (coords)" else "Tap #$index gesture cancelled", changed)
    }

    /** Smart tap by text with fuzzy matching, occurrence, optional role, semantic click + gesture fallback, and optional scroll-to-find. */
    fun tapSmart(
        query: String,
        role: String? = null,
        occurrence: Int = 1,
        scrollToFind: Boolean = false,
        maxScrolls: Int = 5
    ): ActionResult {
        val q = query.trim()
        if (q.isEmpty()) return ActionResult(false, "tapSmart needs text")
        safetyBlockReason(q)?.let { return ActionResult(false, it) }
        val occ = occurrence.coerceIn(1, 10)
        val maxS = if (scrollToFind) maxScrolls.coerceIn(1, 10) else 0
        var settledOnce = false

        var attempt = 0
        while (attempt <= maxS) {
            val matches = findScoredNodes(q, wantedRole = role, includeIme = true, preferClickable = true)
            try {
                if (matches.isNotEmpty()) {
                    // When multiple nodes match the same top score tier, pick by screen reading order & occurrence.
                    val topScore = matches.first().score
                    val tier = matches.filter { it.score >= topScore - 10 }
                        .sortedWith(compareBy({ it.rect.top / 40 }, { it.rect.left }))
                    val pick = tier.getOrNull(occ - 1) ?: matches.first()
                    safetyBlockReason(pick.label)?.let { return ActionResult(false, it) }
                    val beforeAt = lastUiChangeAt
                    val beforeSig = currentSignature()

                    val semantic = performClickWithAncestor(pick.node)
                    var gestured = false
                    var settled = false
                    var changed = false
                    if (semantic) {
                        settled = waitForUiSettled(beforeAt, quietMs = 150L, maxWaitMs = 450L)
                        changed = settled || currentSignature() != beforeSig
                        // Evidence-based check (NOCA pattern): retry once with real gesture when ACTION_CLICK had zero effect.
                        if (!changed) {
                            gestured = tapRectCenter(pick.rect)
                            if (gestured) {
                                settled = waitForUiSettled(beforeAt, quietMs = 150L, maxWaitMs = 450L)
                                changed = settled || currentSignature() != beforeSig
                            }
                        }
                    } else {
                        gestured = tapRectCenter(pick.rect)
                        if (gestured) {
                            settled = waitForUiSettled(beforeAt)
                            changed = settled || currentSignature() != beforeSig
                        }
                    }
                    if (semantic || gestured) {
                        recordAction("tap(${pick.label.take(20)})")
                        val way = if (semantic && gestured) "semantic+gesture" else if (semantic) "semantic" else "gesture"
                        val suffix = if (attempt > 0) " after $attempt scroll(s)" else ""
                        return ActionResult(true, "Tapped \"${pick.label.take(45)}\" ($way$suffix)", changed)
                    }
                    // Last-ditch: if node wasn't clickable and semantic failed, still try direct gesture once.
                    return ActionResult(false, "Matched \"${pick.label.take(40)}\" but click & gesture both failed.${diagnoseFailure(q, role)}")
                }
            } finally {
                releaseCandidates(matches)
            }
            if (!settledOnce && maxS == 0) {
                settledOnce = true
                waitForUiSettled(lastUiChangeAt - 1, quietMs = 180L, maxWaitMs = 350L)
                continue
            }
            if (attempt < maxS) {
                val prevSig = currentSignature()
                val scrolled = scroll("down")
                if (!scrolled) break
                waitForUiSettled(lastUiChangeAt - 1, quietMs = 200L, maxWaitMs = 900L)
                if (currentSignature() == prevSig) break // Reached bottom of list
            }
            attempt++
        }
        return ActionResult(false, "No control matching \"$q\" on screen${if (scrollToFind) " after scrolling" else ""}.${diagnoseFailure(q, role)}")
    }

    fun hasText(query: String): Boolean {
        val matches = findScoredNodes(query, includeIme = false, preferClickable = false)
        return try { matches.isNotEmpty() } finally { releaseCandidates(matches) }
    }

    fun waitForText(query: String, gone: Boolean = false, timeoutMs: Long = 6000L): Boolean {
        val limit = timeoutMs.coerceIn(500L, 15_000L)
        val deadline = SystemClock.uptimeMillis() + limit
        while (SystemClock.uptimeMillis() < deadline) {
            val present = hasText(query)
            if (if (gone) !present else present) return true
            if (Looper.myLooper() == Looper.getMainLooper()) return false
            try { Thread.sleep(220L) } catch (_: InterruptedException) { break }
        }
        val finalPresent = hasText(query)
        return if (gone) !finalPresent else finalPresent
    }

    fun tapByIndex(index: Int): Boolean = tapByIndexSmart(index).ok
    fun tapByText(query: String): Boolean = tapSmart(query).ok
    fun longPressByText(query: String, durationMs: Long = 650L): Boolean {
        val matches = findScoredNodes(query, includeIme = true, preferClickable = true)
        return try {
            val best = matches.firstOrNull() ?: return false
            performClickWithAncestor(best.node, longPress = true) || tapRectCenter(best.rect, longPress = true, durationMs = durationMs)
        } finally {
            releaseCandidates(matches)
        }
    }

    /** Finds a specific editable field (by index, label/hint/viewId, focused, or first visible), types, verifies, and falls back to paste. */
    fun typeSmart(
        text: String,
        target: String? = null,
        index: Int? = null,
        clearFirst: Boolean = false,
        pressEnterAfter: Boolean = false
    ): ActionResult {
        safetyBlockReason()?.let { return ActionResult(false, it) }
        var field: AccessibilityNodeInfo? = null
        val roots = activeRoots(includeIme = false)
        try {
            if (index != null) {
                val t = indexedNodes[index]
                if (t != null) {
                    tapRectCenter(t.rect)
                    waitForUiSettled(lastUiChangeAt - 1, quietMs = 120L, maxWaitMs = 450L)
                }
            } else if (!target.isNullOrBlank()) {
                val matches = findScoredNodes(target, wantedRole = "field", includeIme = false, preferClickable = true)
                try {
                    val bestField = matches.firstOrNull { it.node.isEditable && it.node.isEnabled }
                    if (bestField != null) {
                        field = obtainCompat(bestField.node)
                    } else if (matches.isNotEmpty()) {
                        // Often tapping a search icon or label opens/focuses the editable field.
                        val m = matches.first()
                        if (!performClickWithAncestor(m.node)) tapRectCenter(m.rect)
                        waitForUiSettled(lastUiChangeAt - 1, quietMs = 150L, maxWaitMs = 700L)
                    }
                } finally {
                    releaseCandidates(matches)
                }
            }
            if (field == null) {
                val freshRoots = activeRoots(includeIme = false)
                try {
                    for ((r, _) in freshRoots) {
                        val focused = try { r.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) } catch (_: Exception) { null }
                        if (focused != null && focused.isEditable && focused.isEnabled) {
                            field = focused; break
                        }
                        recycleCompat(focused)
                    }
                    if (field == null && target.isNullOrBlank()) {
                        for ((r, _) in freshRoots) {
                            val found = findEditable(r, 0, intArrayOf(0))
                            if (found != null) { field = found; break }
                        }
                    }
                } finally {
                    releaseRoots(freshRoots)
                }
            }
            val f = field ?: return ActionResult(false, "No editable field found on screen.${diagnoseFailure(target.orEmpty(), "field")}")
            val isPw = f.isPassword
            try { f.performAction(AccessibilityNodeInfo.ACTION_FOCUS) } catch (_: Exception) {}
            if (!f.isFocused) {
                val fr = Rect(); f.getBoundsInScreen(fr)
                if (!performClickWithAncestor(f)) tapRectCenter(fr)
                try { Thread.sleep(100L) } catch (_: InterruptedException) {}
            }

            if (clearFirst) {
                val clearArgs = Bundle().apply {
                    putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "")
                }
                try { f.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, clearArgs) } catch (_: Exception) {}
            }

            var typedOk = false
            var method = "set_text"
            val args = Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
            }
            typedOk = try { f.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args) } catch (_: Exception) { false }

            // Verify for non-password fields (poll 3x up to ~270 ms for Compose/WebView); fall back to paste only if still missing.
            if (!isPw && text.isNotEmpty()) {
                var landed = false
                for (i in 0..2) {
                    try { Thread.sleep(90L); f.refresh() } catch (_: Exception) {}
                    val after = f.text?.toString().orEmpty()
                    if (typedOk && (after == text || after.contains(text.take(24)))) {
                        landed = true
                        break
                    }
                    if (i == 0 && !typedOk) break
                }
                if (!landed) {
                    val pasted = pasteViaClipboard(f, text, clearFirst)
                    if (pasted) { typedOk = true; method = "paste" }
                }
            }
            if (!typedOk) return ActionResult(false, "Field refused text input.")

            var enterDetail = ""
            if (pressEnterAfter) {
                try { Thread.sleep(90L) } catch (_: InterruptedException) {}
                enterDetail = if (pressEnterSmart(f)) " + enter" else " (enter unavailable)"
            }
            return ActionResult(true, "Typed via $method$enterDetail", true)
        } finally {
            recycleCompat(field)
            releaseRoots(roots)
        }
    }

    private fun pasteViaClipboard(node: AccessibilityNodeInfo, text: String, selectAllFirst: Boolean): Boolean {
        val cm = getSystemService(ClipboardManager::class.java) ?: return false
        var prevClip: ClipData? = null
        val latched = CountDownLatch(1)
        val ok = AtomicBoolean(false)
        mainHandler.post {
            try {
                prevClip = cm.primaryClip
                cm.setPrimaryClip(ClipData.newPlainText("jarvis_tmp", text))
                if (selectAllFirst && node.text?.isNotEmpty() == true) {
                    val sel = Bundle().apply {
                        putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
                        putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, node.text.length)
                    }
                    try { node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, sel) } catch (_: Exception) {}
                }
                ok.set(node.performAction(AccessibilityNodeInfo.ACTION_PASTE))
            } catch (_: Exception) {
                ok.set(false)
            } finally {
                latched.countDown()
            }
        }
        try { latched.await(1000L, TimeUnit.MILLISECONDS) } catch (_: InterruptedException) {}
        mainHandler.postDelayed({
            try {
                if (prevClip != null) cm.setPrimaryClip(prevClip!!)
            } catch (_: Exception) {}
        }, 250L)
        return ok.get()
    }

    fun typeText(text: String, clearOnly: Boolean = false): Boolean =
        typeSmart(if (clearOnly) "" else text, clearFirst = clearOnly).ok

    private fun pressEnterSmart(fieldNode: AccessibilityNodeInfo?): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && fieldNode != null) {
            val imeOk = try {
                fieldNode.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
            } catch (_: Exception) { false }
            if (imeOk) return true
        }
        // Fallback: tap an explicit IME/app submit button if visible.
        val (_, sh) = realScreenSize()
        for (kw in listOf("send", "search", "go", "done", "submit", "enter", "next")) {
            val matches = findScoredNodes(kw, wantedRole = "button", includeIme = true, preferClickable = true)
            try {
                val pick = matches.firstOrNull { m ->
                    m.score >= 85 && (m.fromIme || m.rect.centerY() > sh / 3 || kw == "send" || kw == "search")
                }
                if (pick != null) {
                    if (performClickWithAncestor(pick.node) || tapRectCenter(pick.rect)) return true
                }
            } finally {
                releaseCandidates(matches)
            }
        }
        return false
    }

    fun pressEnter(): Boolean {
        if (safetyBlockReason() != null) return false
        val roots = activeRoots(includeIme = false)
        var target: AccessibilityNodeInfo? = null
        return try {
            for ((r, _) in roots) {
                val focused = try { r.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) } catch (_: Exception) { null }
                if (focused != null && focused.isEditable) { target = focused; break }
                recycleCompat(focused)
            }
            if (target == null) {
                for ((r, _) in roots) {
                    val found = findEditable(r, 0, intArrayOf(0))
                    if (found != null) { target = found; break }
                }
            }
            pressEnterSmart(target)
        } finally {
            recycleCompat(target)
            releaseRoots(roots)
        }
    }

    /** Native container scroll (ACTION_SCROLL_FORWARD/BACKWARD) with verified gesture swipe fallback. */
    fun scroll(direction: String): Boolean {
        if (safetyBlockReason() != null) return false
        val dir = direction.trim().lowercase()
        if (dir !in setOf("down", "up", "left", "right")) return false
        recordAction("scroll($dir)")
        val beforeSig = currentSignature()

        if (dir == "down" || dir == "up") {
            val action = if (dir == "down") AccessibilityNodeInfo.ACTION_SCROLL_FORWARD else AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
            val scroller = findLargestScrollable()
            if (scroller != null) {
                try {
                    if (scroller.performAction(action)) {
                        waitForUiSettled(lastUiChangeAt - 1, quietMs = 150L, maxWaitMs = 500L)
                        if (currentSignature() != beforeSig) return true
                    }
                } finally {
                    recycleCompat(scroller)
                }
            }
        }
        return when (dir) {
            "down" -> swipeRelative(0.5f, 0.78f, 0.5f, 0.24f, 320L)
            "up" -> swipeRelative(0.5f, 0.28f, 0.5f, 0.80f, 320L)
            "left" -> swipeRelative(0.82f, 0.5f, 0.18f, 0.5f, 280L)
            "right" -> swipeRelative(0.18f, 0.5f, 0.82f, 0.5f, 280L)
            else -> false
        }
    }

    private fun findLargestScrollable(): AccessibilityNodeInfo? {
        val roots = activeRoots(includeIme = false)
        var best: AccessibilityNodeInfo? = null
        var bestArea = 0L
        var visited = 0
        fun walk(n: AccessibilityNodeInfo?, depth: Int) {
            if (n == null || depth > 24 || visited >= MAX_NODES) return
            visited++
            if (!n.isVisibleToUser) return
            if (n.isScrollable) {
                val r = Rect(); n.getBoundsInScreen(r)
                val area = r.width().toLong().coerceAtLeast(0L) * r.height().toLong().coerceAtLeast(0L)
                if (area > bestArea) {
                    recycleCompat(best)
                    best = obtainCompat(n)
                    bestArea = area
                }
            }
            val count = n.childCount
            for (i in 0 until count) {
                if (visited >= MAX_NODES) break
                val child = try { n.getChild(i) } catch (_: Exception) { null } ?: continue
                try { walk(child, depth + 1) } finally { recycleCompat(child) }
            }
        }
        try {
            for ((r, _) in roots) walk(r, 0)
        } finally {
            releaseRoots(roots)
        }
        return best
    }

    private fun findEditable(n: AccessibilityNodeInfo?, depth: Int, visited: IntArray): AccessibilityNodeInfo? {
        if (n == null || depth > MAX_DEPTH || visited[0] >= MAX_NODES) return null
        visited[0]++
        if (n.isVisibleToUser && n.isEditable && n.isEnabled) return obtainCompat(n)
        val count = n.childCount
        for (i in 0 until count) {
            if (visited[0] >= MAX_NODES) break
            val child = try { n.getChild(i) } catch (_: Exception) { null } ?: continue
            val hit = try { findEditable(child, depth + 1, visited) } finally { recycleCompat(child) }
            if (hit != null) return hit
        }
        return null
    }

    fun tapRelative(x01: Float, y01: Float): Boolean {
        if (safetyBlockReason() != null) return false
        if (!x01.isFinite() || !y01.isFinite()) return false
        val (w, h) = realScreenSize()
        val nx = x01.coerceIn(0f, 1f)
        val ny = y01.coerceIn(0f, 1f)
        val p = Path().apply { moveTo(nx * w, ny * h) }
        val ok = dispatchGestureVerified(p, 65L)
        if (ok) recordTapNorm(nx, ny)
        return ok
    }

    fun doubleTapRelative(x01: Float, y01: Float): Boolean {
        if (safetyBlockReason() != null) return false
        if (!x01.isFinite() || !y01.isFinite()) return false
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return false
        val (w, h) = realScreenSize()
        val nx = x01.coerceIn(0f, 1f)
        val ny = y01.coerceIn(0f, 1f)
        val p = Path().apply { moveTo(nx * w, ny * h) }
        val gd = try {
            GestureDescription.Builder()
                .addStroke(GestureDescription.StrokeDescription(p, 0L, 55L))
                .addStroke(GestureDescription.StrokeDescription(p, 110L, 55L))
                .build()
        } catch (_: Exception) { return false }
        val latch = CountDownLatch(1)
        val completed = AtomicBoolean(false)
        val dispatched = try {
            dispatchGesture(gd, object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) { completed.set(true); latch.countDown() }
                override fun onCancelled(gestureDescription: GestureDescription?) { completed.set(false); latch.countDown() }
            }, mainHandler)
        } catch (_: Exception) { false }
        if (!dispatched) return false
        try { latch.await(1100L, TimeUnit.MILLISECONDS) } catch (_: InterruptedException) {}
        val ok = completed.get()
        if (ok) recordTapNorm(nx, ny)
        return ok
    }

    fun longPressRelative(x01: Float, y01: Float, durationMs: Long = 650L): Boolean {
        if (safetyBlockReason() != null) return false
        if (!x01.isFinite() || !y01.isFinite()) return false
        val (w, h) = realScreenSize()
        val nx = x01.coerceIn(0f, 1f)
        val ny = y01.coerceIn(0f, 1f)
        val p = Path().apply { moveTo(nx * w, ny * h) }
        val ok = dispatchGestureVerified(p, durationMs.coerceIn(450L, 1800L))
        if (ok) recordTapNorm(nx, ny)
        return ok
    }

    fun swipeRelative(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long): Boolean {
        if (!x1.isFinite() || !y1.isFinite() || !x2.isFinite() || !y2.isFinite()) return false
        val (w, h) = realScreenSize()
        val nx2 = x2.coerceIn(0f, 1f)
        val ny2 = y2.coerceIn(0f, 1f)
        val p = Path().apply {
            moveTo(x1.coerceIn(0f, 1f) * w, y1.coerceIn(0f, 1f) * h)
            lineTo(nx2 * w, ny2 * h)
        }
        val ok = dispatchGestureVerified(p, durationMs)
        if (ok) recordTapNorm(nx2, ny2)
        return ok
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
