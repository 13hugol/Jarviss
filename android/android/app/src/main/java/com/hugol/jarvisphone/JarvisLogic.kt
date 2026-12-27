package com.hugol.jarvisphone

import kotlin.math.roundToInt

/** Pure helpers for phone control logic, kept Android-free so JUnit tests run directly on the JVM. */
object JarvisLogic {
    /** Exact match against Android's colon-separated ENABLED_ACCESSIBILITY_SERVICES setting. */
    fun isAccessibilityServiceEnabled(enabledSetting: String?, packageName: String, className: String): Boolean {
        if (enabledSetting.isNullOrBlank() || packageName.isBlank() || className.isBlank()) return false
        val full = "$packageName/$className"
        val short = if (className.startsWith("$packageName.")) {
            "$packageName/${className.removePrefix(packageName)}"
        } else null
        return enabledSetting.split(':').any { raw ->
            val entry = raw.trim()
            entry.equals(full, ignoreCase = false) || (short != null && entry.equals(short, ignoreCase = false))
        }
    }

    /** Converts a 0..1000 tool coordinate to a clamped 0f..1f screen ratio; null if non-finite. */
    fun normalizeCoord(value: Double?, fallback: Double): Float? {
        val v = value ?: fallback
        if (!v.isFinite()) return null
        return (v / 1000.0).toFloat().coerceIn(0f, 1f)
    }

    /** Formats a node's visible text/contentDescription, redacting password fields and avoiding duplicates. */
    fun formatNodeLabel(text: String?, contentDescription: String?, isPassword: Boolean): String? {
        if (isPassword) return "[password field]"
        val t = text?.trim()?.ifEmpty { null }
        val d = contentDescription?.trim()?.ifEmpty { null }
        return when {
            t != null && d != null -> if (t.equals(d, ignoreCase = true)) t else "$t $d"
            t != null -> t
            d != null -> d
            else -> null
        }
    }

    /** Safe battery percentage computation for sticky ACTION_BATTERY_CHANGED extras. */
    fun clampBatteryPercent(level: Int, scale: Int): Int {
        if (level < 0 || scale <= 0) return -1
        return ((level * 100.0) / scale).roundToInt().coerceIn(0, 100)
    }

    /** Picks the most informative notification body between EXTRA_TEXT and EXTRA_BIG_TEXT. */
    fun pickNotificationText(text: String?, bigText: String?): String {
        val t = text?.trim().orEmpty()
        val b = bigText?.trim().orEmpty()
        return if (b.length > t.length) b else t
    }
}
