package com.hugol.jarvisphone

import android.app.Notification
import android.app.RemoteInput
import android.content.Intent
import android.os.Bundle
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONArray
import org.json.JSONObject

/**
 * Current notifications, direct RemoteInput replies, on-demand OTP extraction, and strictly
 * allowlisted per-chat auto-reply rules (needs the user's Notification access grant).
 */
class JarvisNotificationListener : NotificationListenerService() {
    data class ReplyEntry(
        val key: String,
        val pkg: String,
        val app: String,
        val title: String,
        val text: String,
        val time: Long,
        val action: Notification.Action?,
        val remoteInput: RemoteInput?,
    )

    companion object {
        private const val MAX_ITEMS = 30
        private const val OTP_MAX_AGE_MS = 10 * 60_000L
        private const val RULE_COOLDOWN_MS = 60_000L
        private const val PREFS_NAME = "jarvis_autoreply"
        private const val KEY_RULES = "rules_json"
        private const val KEY_PAUSED = "paused"

        @Volatile var instance: JarvisNotificationListener? = null
        val items = mutableListOf<Map<String, Any>>()
        private val replyEntries = mutableListOf<ReplyEntry>()
    }

    override fun onListenerConnected() { instance = this; refresh() }
    override fun onListenerDisconnected() {
        if (instance === this) {
            instance = null
            synchronized(items) { items.clear(); replyEntries.clear() }
        }
    }
    override fun onDestroy() {
        if (instance === this) {
            instance = null
            synchronized(items) { items.clear(); replyEntries.clear() }
        }
        super.onDestroy()
    }
    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        refresh()
        if (sbn != null) maybeAutoReply(sbn)
    }
    override fun onNotificationRemoved(sbn: StatusBarNotification?) { refresh() }

    private fun appLabel(pkg: String, cache: MutableMap<String, String>): String {
        cache[pkg]?.let { return it }
        val label = try {
            val info = packageManager.getApplicationInfo(pkg, 0)
            packageManager.getApplicationLabel(info).toString().ifBlank { pkg }
        } catch (_: Exception) {
            pkg
        }
        cache[pkg] = label
        return label
    }

    private fun findReplyInput(n: Notification): Pair<Notification.Action, RemoteInput>? {
        val actions = n.actions ?: return null
        for (a in actions) {
            val inputs = a.remoteInputs ?: continue
            val ri = inputs.firstOrNull { it.allowFreeFormInput } ?: continue
            if (a.actionIntent != null) return a to ri
        }
        return null
    }

    fun refresh() {
        try {
            val labelCache = mutableMapOf<String, String>()
            val newItems = mutableListOf<Map<String, Any>>()
            val newReplies = mutableListOf<ReplyEntry>()
            val sorted = (activeNotifications ?: emptyArray<StatusBarNotification>())
                .filterNot { it.packageName == packageName && it.isOngoing }
                .sortedByDescending { it.postTime }
            for (sbn in sorted) {
                val n = sbn.notification ?: continue
                val ex = n.extras ?: continue
                val title = ex.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
                val text = JarvisLogic.pickNotificationText(
                    ex.getCharSequence(Notification.EXTRA_TEXT)?.toString(),
                    ex.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
                )
                if (title.isEmpty() && text.isEmpty()) continue
                val label = appLabel(sbn.packageName, labelCache)
                val pair = findReplyInput(n)
                newItems.add(
                    mapOf<String, Any>(
                        "app" to label,
                        "title" to title,
                        "text" to text,
                        "time" to sbn.postTime,
                        "canReply" to (pair != null),
                    )
                )
                newReplies.add(
                    ReplyEntry(sbn.key, sbn.packageName, label, title, text, sbn.postTime, pair?.first, pair?.second)
                )
                if (newItems.size >= MAX_ITEMS) break
            }
            synchronized(items) {
                items.clear(); items.addAll(newItems)
                replyEntries.clear(); replyEntries.addAll(newReplies)
            }
        } catch (_: Exception) {}
    }

    fun snapshot(): List<Map<String, Any>> { refresh(); return synchronized(items) { items.toList() } }

    /** Sends a direct notification reply via RemoteInput (refuses banking/UPI/wallet/credential apps). */
    fun replyToNotification(target: String, appFilter: String, replyText: String): String {
        val msg = replyText.trim()
        if (msg.isEmpty()) error("Reply text cannot be empty.")
        val q = target.trim().lowercase()
        val aLow = appFilter.trim().lowercase()
        if (q.isEmpty() && aLow.isEmpty()) error("Give a sender/title or app to reply to.")
        refresh()
        val entry = synchronized(items) {
            replyEntries.firstOrNull { e ->
                e.action != null && e.remoteInput != null &&
                    (q.isEmpty() || e.title.lowercase().contains(q) || e.text.lowercase().contains(q)) &&
                    (aLow.isEmpty() || e.app.lowercase().contains(aLow) || e.pkg.lowercase().contains(aLow))
            }
        } ?: error("No replyable notification matching \"${target.ifEmpty { appFilter }}\".")
        if (JarvisLogic.isHandsOffApp(entry.pkg, entry.app)) {
            error("Blocked by Jarvis Safety Guard: ${entry.app} is a banking/UPI/credential app — reply manually.")
        }
        sendRemoteInput(entry.action!!, entry.remoteInput!!, msg)
        return "Replied to ${entry.title.ifEmpty { entry.app }} (${entry.app}): \"${msg.take(60)}\"."
    }

    private fun sendRemoteInput(action: Notification.Action, ri: RemoteInput, text: String) {
        val intent = Intent()
        val bundle = Bundle().apply { putCharSequence(ri.resultKey, text) }
        RemoteInput.addResultsToIntent(arrayOf(ri), intent, bundle)
        action.actionIntent.send(this, 0, intent)
    }

    /** On-demand OTP extractor across the last 10 minutes of notifications (never logged or saved). */
    fun readRecentOtp(query: String): String {
        refresh()
        val q = query.trim().lowercase()
        val cutoff = System.currentTimeMillis() - OTP_MAX_AGE_MS
        val hits = synchronized(items) {
            replyEntries.filter { e ->
                e.time >= cutoff && (q.isEmpty() || e.app.lowercase().contains(q) || e.title.lowercase().contains(q) || e.pkg.lowercase().contains(q))
            }
        }
        for (e in hits) {
            val code = JarvisLogic.extractOtp(e.title, e.text) ?: continue
            val ageSec = ((System.currentTimeMillis() - e.time) / 1000L).coerceAtLeast(0L)
            return "OTP from ${e.app} (${e.title.ifEmpty { "message" }}, ${ageSec}s ago): $code — do NOT save or log this code."
        }
        return "No recent OTP found in notifications from the last 10 minutes."
    }

    // --- Strictly allowlisted per-chat auto-reply rules ---
    private fun prefs() = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)

    private fun loadRules(): JSONArray = runCatching {
        JSONArray(prefs().getString(KEY_RULES, "[]") ?: "[]")
    }.getOrDefault(JSONArray())

    private fun saveRules(arr: JSONArray) {
        prefs().edit().putString(KEY_RULES, arr.toString()).apply()
    }

    fun isAutoReplyPaused(): Boolean = prefs().getBoolean(KEY_PAUSED, false)

    fun setAutoReplyPaused(paused: Boolean): String {
        prefs().edit().putBoolean(KEY_PAUSED, paused).apply()
        return if (paused) "Auto-reply rules paused." else "Auto-reply rules resumed."
    }

    fun addAutoReplyRule(target: String, app: String, reply: String, maxRepliesRaw: Int): String {
        val t = target.trim()
        val r = reply.trim()
        if (t.isEmpty() || r.isEmpty()) error("auto_reply add needs target (chat/contact) and text (reply).")
        if (app.isNotBlank() && JarvisLogic.isHandsOffApp(app, app)) {
            error("Blocked by Jarvis Safety Guard: auto-reply is disabled for banking/UPI/credential apps.")
        }
        val cap = maxRepliesRaw.coerceIn(1, 20)
        val arr = loadRules()
        val out = JSONArray()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (!o.optString("target").equals(t, ignoreCase = true) || !o.optString("app").equals(app.trim(), ignoreCase = true)) {
                out.put(o)
            }
        }
        out.put(
            JSONObject()
                .put("target", t)
                .put("app", app.trim())
                .put("text", r.take(300))
                .put("sent", 0)
                .put("max", cap)
                .put("lastAt", 0L)
        )
        saveRules(out)
        setAutoReplyPaused(false)
        return "Auto-reply active for \"$t\"${if (app.isNotBlank()) " in $app" else ""} (max $cap replies, 60s cooldown)."
    }

    fun listAutoReplyRules(): String {
        val arr = loadRules()
        if (arr.length() == 0) return "No auto-reply rules configured."
        val header = if (isAutoReplyPaused()) "Auto-reply rules (PAUSED):" else "Auto-reply rules (ACTIVE):"
        val lines = (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            "- \"${o.optString("target")}\"${if (o.optString("app").isNotBlank()) " [${o.optString("app")}]" else ""} (${o.optInt("sent")}/${o.optInt("max")}) -> \"${o.optString("text")}\""
        }
        return "$header\n${lines.joinToString("\n")}"
    }

    fun removeAutoReplyRule(target: String): String {
        val q = target.trim().lowercase()
        if (q.isEmpty()) error("Specify target chat name to remove.")
        val arr = loadRules()
        val out = JSONArray()
        var removed = 0
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (o.optString("target").lowercase().contains(q)) removed++ else out.put(o)
        }
        saveRules(out)
        return if (removed > 0) "Removed $removed auto-reply rule(s) matching \"$target\"." else "No rule matched \"$target\"."
    }

    fun clearAutoReplyRules(): String {
        saveRules(JSONArray())
        return "Cleared all auto-reply rules."
    }

    private fun maybeAutoReply(sbn: StatusBarNotification) {
        if (isAutoReplyPaused()) return
        if (sbn.packageName == packageName || sbn.isOngoing) return
        val n = sbn.notification ?: return
        if ((n.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return
        val ex = n.extras ?: return
        val title = ex.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
        val text = JarvisLogic.pickNotificationText(
            ex.getCharSequence(Notification.EXTRA_TEXT)?.toString(),
            ex.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
        )
        if (title.isEmpty() || text.isEmpty() || title.equals("You", ignoreCase = true)) return
        val label = appLabel(sbn.packageName, mutableMapOf())
        if (JarvisLogic.isHandsOffApp(sbn.packageName, label)) return
        val pair = findReplyInput(n) ?: return

        val arr = loadRules()
        if (arr.length() == 0) return
        val now = System.currentTimeMillis()
        var changed = false
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val sent = o.optInt("sent", 0)
            val max = o.optInt("max", 5)
            val lastAt = o.optLong("lastAt", 0L)
            if (sent >= max || now - lastAt < RULE_COOLDOWN_MS) continue
            if (!JarvisLogic.matchesAutoReplyRule(o.optString("target"), o.optString("app"), title, label, sbn.packageName, text)) continue
            runCatching {
                sendRemoteInput(pair.first, pair.second, o.optString("text"))
                o.put("sent", sent + 1).put("lastAt", now)
                changed = true
            }
            break // reply at most once per notification
        }
        if (changed) saveRules(arr)
    }
}
