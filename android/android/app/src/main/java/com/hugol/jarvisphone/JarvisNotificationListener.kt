package com.hugol.jarvisphone

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

/** Current notifications, so Jarvis can read and mention them (needs the user's Notification access grant). */
class JarvisNotificationListener : NotificationListenerService() {
    companion object {
        private const val MAX_ITEMS = 30
        @Volatile var instance: JarvisNotificationListener? = null
        val items = mutableListOf<Map<String, Any>>()
    }

    override fun onListenerConnected() { instance = this; refresh() }
    override fun onListenerDisconnected() {
        if (instance === this) {
            instance = null
            synchronized(items) { items.clear() }
        }
    }
    override fun onDestroy() {
        if (instance === this) {
            instance = null
            synchronized(items) { items.clear() }
        }
        super.onDestroy()
    }
    override fun onNotificationPosted(sbn: StatusBarNotification?) { refresh() }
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

    fun refresh() {
        try {
            val labelCache = mutableMapOf<String, String>()
            val list = (activeNotifications ?: emptyArray<StatusBarNotification>())
                .filterNot { it.packageName == packageName && it.isOngoing }
                .sortedByDescending { it.postTime }
                .mapNotNull { sbn ->
                    val ex = sbn.notification?.extras ?: return@mapNotNull null
                    val title = ex.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
                    val text = JarvisLogic.pickNotificationText(
                        ex.getCharSequence(Notification.EXTRA_TEXT)?.toString(),
                        ex.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
                    )
                    if (title.isEmpty() && text.isEmpty()) return@mapNotNull null
                    mapOf<String, Any>(
                        "app" to appLabel(sbn.packageName, labelCache),
                        "title" to title,
                        "text" to text,
                        "time" to sbn.postTime
                    )
                }
                .take(MAX_ITEMS)
            synchronized(items) { items.clear(); items.addAll(list) }
        } catch (_: Exception) {}
    }

    fun snapshot(): List<Map<String, Any>> { refresh(); return synchronized(items) { items.toList() } }
}
