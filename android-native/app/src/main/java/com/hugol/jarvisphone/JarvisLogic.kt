package com.hugol.jarvisphone

import kotlin.math.roundToInt

/** Pure helpers for phone control, smart matching, and workflows (JVM-unit-testable). */
object JarvisLogic {
    private val NOISE_VIEW_IDS = setOf(
        "content", "container", "root", "layout", "wrapper", "frame", "parent",
        "view", "group", "list", "recycler", "scroll", "scrollview", "body",
        "main", "inner", "outer", "holder", "item", "row", "col", "column",
        "header", "footer", "bar", "toolbar", "text", "text1", "text2", "label",
        "title", "subtitle", "summary", "desc", "description", "icon", "image",
        "img", "button", "btn", "divider", "space", "spacer", "background", "bg",
        "overlay", "scrim", "stub", "fragment", "decor", "action_bar_root"
    )
    private val NON_ALNUM = Regex("""[^a-z0-9\s]+""")
    private val MULTI_SPACE = Regex("""\s+""")
    private val CAMEL_BOUNDARY = Regex("""([a-z])([A-Z])""")
    private val HANDS_OFF_TOKENS = listOf(
        "bitwarden", "1password", "agilebits", "keepass", "lastpass", "dashlane",
        "authenticator", "authy", "aegis", "credentialmanager", "biometricprompt",
        "com.google.android.gms.auth",
        "esewa", "khalti", "imepay", "ime.pay", "fonepay", "connectips",
        "nabil", "nic.asia", "globalime", "siddhartha", "everestbank",
        "nbu.paisa", "gpay", "phonepe", "paytm", "bhim", "upi",
        "paypal", "venmo", "cashapp", "revolut", "wise", "stripe", "razorpay",
        "chase", "bankofamerica", "wellsfargo", "citibank", "hdfc", "icici", "sbi",
        "axisbank", "kotak", "netbanking", "mbanking", "bank", "wallet",
    )
    private val RISKY_PAYMENT_PHRASES = listOf(
        "pay now", "place order", "complete purchase", "confirm payment",
        "authorize payment", "proceed to pay", "send money", "transfer now",
        "confirm transfer", "buy now", "confirm pin", "enter upi pin",
        "enter mpin", "verify pin", "submit payment", "make payment",
    )
    private val RISKY_PAYMENT_PREFIX = Regex("""\bpay\s+(?:₹|rs\.?|npr|usd|\$|€|£)\s*\d""", RegexOption.IGNORE_CASE)
    private val OTP_CONTEXT = Regex("""\b(?:otp|one[\s-]?time|verification|verify|passcode|security\s+code|login\s+code|2fa|auth(?:entication)?\s+code|secret\s+code|code\s+is|is\s+your\s+code|use\s+code|pin\s+is)\b""", RegexOption.IGNORE_CASE)
    private val OTP_DIGITS = Regex("""\b(\d{4,8})\b""")
    private val SENSITIVE_AUTOREPLY_CONTEXT = Regex("""\b(?:otp|one[\s-]?time|verification\s+code|passcode|security\s+code|debited|credited|upi|transaction|bank|account\s+balance|card\s+ending)\b""", RegexOption.IGNORE_CASE)

    /** True for banking, UPI, wallets, password managers, authenticators, and credential dialogs. */
    fun isHandsOffApp(pkg: String?, appLabel: String? = null): Boolean {
        val hay = "${pkg.orEmpty()} ${appLabel.orEmpty()}".lowercase()
        if (hay.isBlank()) return false
        return HANDS_OFF_TOKENS.any { hay.contains(it) }
    }

    /** True for final payment, checkout, money transfer, or PIN authorization controls (allows cart/browse). */
    fun isRiskyPaymentAction(text: String?): Boolean {
        val s = text?.trim()?.lowercase()?.replace(MULTI_SPACE, " ").orEmpty()
        if (s.isEmpty()) return false
        return RISKY_PAYMENT_PHRASES.any { s.contains(it) } || RISKY_PAYMENT_PREFIX.containsMatchIn(s)
    }

    /** Extracts a 4–8 digit OTP only when clear verification/OTP context is present (never random numbers or years). */
    fun extractOtp(title: String?, text: String?): String? {
        val body = "${title.orEmpty()} ${text.orEmpty()}".trim()
        if (body.isEmpty() || !OTP_CONTEXT.containsMatchIn(body)) return null
        val candidates = OTP_DIGITS.findAll(body).map { it.groupValues[1] }.toList()
        // Prefer 6-digit codes first, then 4/5/7/8, ignoring obvious calendar years unless sole candidate.
        val filtered = candidates.filterNot { it.length == 4 && it.startsWith("20") && candidates.size > 1 }
        return filtered.firstOrNull { it.length == 6 } ?: filtered.firstOrNull()
    }

    /** Checks whether an incoming notification matches an explicit user-added auto-reply rule safely. */
    fun matchesAutoReplyRule(
        ruleTarget: String,
        ruleApp: String,
        notifTitle: String,
        notifApp: String,
        notifPkg: String,
        notifText: String,
    ): Boolean {
        val t = ruleTarget.trim().lowercase()
        if (t.isEmpty() || isHandsOffApp(notifPkg, notifApp)) return false
        if (SENSITIVE_AUTOREPLY_CONTEXT.containsMatchIn("$notifTitle $notifText")) return false
        val titleLow = notifTitle.trim().lowercase()
        if (titleLow.isEmpty() || !titleLow.contains(t)) return false
        val appFilter = ruleApp.trim().lowercase()
        if (appFilter.isNotEmpty() && !notifApp.lowercase().contains(appFilter) && !notifPkg.lowercase().contains(appFilter)) {
            return false
        }
        return true
    }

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

    /** Turns a resource id like "com.whatsapp:id/send_btn" into "send btn", or null if noisy/generic. */
    fun cleanViewIdLabel(viewId: String?): String? {
        if (viewId.isNullOrBlank()) return null
        val tail = viewId.substringAfter(":id/", "").ifEmpty { viewId.substringAfterLast('/') }.trim()
        if (tail.length < 3 || tail.all { it.isDigit() }) return null
        val low = tail.lowercase()
        if (low in NOISE_VIEW_IDS) return null
        val spaced = CAMEL_BOUNDARY.replace(tail, "$1 $2")
            .replace('_', ' ')
            .replace('-', ' ')
            .replace('.', ' ')
            .lowercase()
        val cleaned = MULTI_SPACE.replace(spaced, " ").trim()
        if (cleaned.length < 3 || cleaned in NOISE_VIEW_IDS) return null
        return cleaned
    }

    /** Composes the richest human-readable label for a node across text, desc, hint, state, tooltip, and id tail. */
    fun composeNodeLabel(
        text: String?,
        contentDescription: String?,
        hint: String?,
        stateDescription: String?,
        tooltip: String?,
        isPassword: Boolean
    ): String? {
        if (isPassword) return "[password field]"
        val parts = mutableListOf<String>()
        fun addUnique(raw: String?) {
            val s = raw?.trim()?.replace('\n', ' ')?.let { MULTI_SPACE.replace(it, " ") }?.ifEmpty { null } ?: return
            if (parts.none { it.equals(s, ignoreCase = true) }) parts.add(s)
        }
        addUnique(text)
        addUnique(contentDescription)
        addUnique(hint)
        addUnique(tooltip)
        if (parts.isEmpty()) addUnique(stateDescription)
        return parts.ifEmpty { null }?.joinToString(" ")?.take(140)
    }

    /** Lowercases and folds punctuation/hyphens/underscores so "Wi-Fi" matches "wifi" and "send_msg" matches "send msg". */
    fun normalizeForMatch(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val folded = raw.lowercase()
            .replace("-", "")
            .replace("_", " ")
            .replace("'", "")
            .replace("\u2019", "")
        val stripped = NON_ALNUM.replace(folded, " ")
        return MULTI_SPACE.replace(stripped, " ").trim()
    }

    /**
     * Scores how well a UI node matches a query (higher is better, 0 = no match).
     * Handles exact label, startsWith, word-boundary, contains, all-tokens (order-free), hint, tooltip, and viewId.
     */
    fun matchScore(
        query: String,
        label: String?,
        hint: String? = null,
        viewId: String? = null,
        role: String? = null,
        wantedRole: String? = null
    ): Int {
        val qRaw = query.trim().lowercase()
        val qNorm = normalizeForMatch(query)
        if (qNorm.isEmpty()) return 0
        val qTokens = qNorm.split(' ').filter { it.isNotEmpty() }
        val qCompact = qNorm.replace(" ", "")

        fun fieldScore(raw: String?, weight: Int): Int {
            if (raw.isNullOrBlank()) return 0
            val rRaw = raw.trim().lowercase()
            val rNorm = normalizeForMatch(raw)
            if (rNorm.isEmpty()) return 0
            val rCompact = rNorm.replace(" ", "")
            var s = when {
                rRaw == qRaw -> 100
                rNorm == qNorm -> 95
                rCompact == qCompact && qCompact.length >= 2 -> 90
                rNorm.startsWith("$qNorm ") -> 80
                rNorm.startsWith(qNorm) -> 74
                " $rNorm ".contains(" $qNorm ") -> 70
                rNorm.contains(qNorm) -> 60
                rCompact.contains(qCompact) && qCompact.length >= 3 -> 55
                qTokens.size >= 2 && qTokens.all { tok -> rNorm.contains(tok) } -> {
                    val ratio = qNorm.length.toFloat() / rNorm.length.coerceAtLeast(1)
                    (40 + (ratio * 15).roundToInt()).coerceAtMost(54)
                }
                qTokens.size >= 2 -> {
                    val hits = qTokens.count { tok -> tok.length >= 2 && rNorm.contains(tok) }
                    if (hits > 0 && hits * 2 >= qTokens.size && hits == qTokens.size - 1) 25 else 0
                }
                else -> 0
            }
            if (s == 0) return 0
            // Slight preference for tighter labels over giant paragraphs containing the query word.
            val lenPenalty = ((rNorm.length - qNorm.length).coerceAtLeast(0) / 25).coerceAtMost(10)
            s = (s - lenPenalty).coerceAtLeast(10)
            return (s * weight) / 100
        }

        val idLabel = cleanViewIdLabel(viewId)
        val best = maxOf(
            fieldScore(label, 100),
            fieldScore(hint, 92),
            fieldScore(idLabel, 78)
        )
        if (best == 0) return 0
        val roleBonus = when {
            !wantedRole.isNullOrBlank() && role.equals(wantedRole, ignoreCase = true) -> 20
            !wantedRole.isNullOrBlank() -> -12
            role == "button" || role == "toggle" || role == "field" -> 5
            else -> 0
        }
        return (best + roleBonus).coerceAtLeast(1)
    }

    /** Lightweight fingerprint of visible screen labels to detect whether scroll/tap changed the UI. */
    fun screenSignature(labels: List<String>): Long {
        var h = -0x340d631b7bdddcdbL // FNV-1a 64-bit offset basis
        val prime = 0x100000001b3L
        val limit = minOf(labels.size, 80)
        for (i in 0 until limit) {
            val s = labels[i]
            for (c in s) {
                h = h xor c.code.toLong()
                h *= prime
            }
            h = h xor 0x0AL
            h *= prime
        }
        return h
    }

    /** Safe battery percentage computation for sticky ACTION_BATTERY_CHANGED extras. */
    fun clampBatteryPercent(level: Int, scale: Int): Int {
        if (level < 0 || scale <= 0) return -1
        return ((level * 100.0) / scale).roundToInt().coerceIn(0, 100)
    }

    /** Parses weekday names/abbreviations (e.g. "mon,wed,fri" or "weekdays") into Calendar.SUNDAY..SATURDAY ints. */
    fun parseAlarmDays(raw: String?): List<Int> {
        if (raw.isNullOrBlank()) return emptyList()
        val low = raw.lowercase()
        val out = linkedSetOf<Int>()
        for (token in low.split(',', ';', ' ', '/')) {
            when (token.trim()) {
                "sun", "sunday", "1" -> out.add(1)       // Calendar.SUNDAY
                "mon", "monday", "2" -> out.add(2)       // Calendar.MONDAY
                "tue", "tues", "tuesday", "3" -> out.add(3)
                "wed", "wednesday", "4" -> out.add(4)
                "thu", "thur", "thurs", "thursday", "5" -> out.add(5)
                "fri", "friday", "6" -> out.add(6)
                "sat", "saturday", "7" -> out.add(7)
                "weekdays", "weekday" -> out.addAll(listOf(2, 3, 4, 5, 6))
                "weekend", "weekends" -> out.addAll(listOf(1, 7))
                "daily", "everyday" -> out.addAll(listOf(1, 2, 3, 4, 5, 6, 7))
            }
        }
        return out.toList()
    }

    /** Formats a compact general failure diagnostic snapshot so the AI can analyze WHY any UI step failed. */
    fun formatFailureContext(
        appLabel: String,
        pkg: String,
        priorActions: List<String>,
        closest: List<String>,
        visible: List<String>,
    ): String {
        val parts = mutableListOf<String>()
        if (appLabel.isNotBlank() || pkg.isNotBlank()) parts.add("where: ${appLabel.ifBlank { pkg }} ($pkg)")
        if (priorActions.isNotEmpty()) parts.add("prior: ${priorActions.takeLast(4).joinToString(" -> ")}")
        if (closest.isNotEmpty()) parts.add("closest: ${closest.take(4).joinToString(", ")}")
        if (visible.isNotEmpty()) parts.add("visible: ${visible.take(10).joinToString(", ")}")
        return if (parts.isEmpty()) "" else " [${parts.joinToString(" | ")}]"
    }

    /** Picks the most informative notification body between EXTRA_TEXT and EXTRA_BIG_TEXT. */
    fun pickNotificationText(text: String?, bigText: String?): String {
        val t = text?.trim().orEmpty()
        val b = bigText?.trim().orEmpty()
        return if (b.length > t.length) b else t
    }

    /** Resamples little-endian PCM16 mono bytes from [srcRate] to 16 kHz floats in int16 range (-32768f..32767f) for WebRTC AEC3. */
    fun resamplePcm16To16kFloats(pcm: ByteArray, offset: Int, length: Int, srcRate: Int): FloatArray {
        val safeLen = length.coerceAtMost((pcm.size - offset).coerceAtLeast(0))
        val inSamples = safeLen / 2
        if (inSamples <= 0 || srcRate <= 0) return FloatArray(0)
        fun sampleAt(idx: Int): Float {
            val i = idx.coerceIn(0, inSamples - 1)
            val bi = offset + i * 2
            val lo = pcm[bi].toInt() and 0xff
            val hi = pcm[bi + 1].toInt()
            return ((hi shl 8) or lo).toShort().toFloat()
        }
        if (srcRate == 16_000) {
            return FloatArray(inSamples) { sampleAt(it) }
        }
        val ratio = srcRate.toDouble() / 16_000.0
        val outLen = maxOf(1, (inSamples / ratio).toInt())
        return FloatArray(outLen) { o ->
            val pos = o * ratio
            val i0 = pos.toInt()
            val frac = (pos - i0).toFloat()
            val s0 = sampleAt(i0)
            val s1 = sampleAt(i0 + 1)
            s0 + (s1 - s0) * frac
        }
    }
}
