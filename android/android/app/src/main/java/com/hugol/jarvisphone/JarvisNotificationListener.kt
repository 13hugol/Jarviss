package com.hugol.jarvisphone

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

/** Current notifications, so Jarvis can read and mention them (needs the user's Notification access grant). */
class JarvisNotificationListener : NotificationListenerService() {
    companion object {
        @Volatile var instance: JarvisNotificationListener? = null
        val items = mutableListOf<Map<String, Any>>()
    }

    override fun onListenerConnected() { instance = this; refresh() }
    override fun onListenerDisconnected() { if (instance === this) instance = null }
    override fun onNotificationPosted(sbn: StatusBarNotification?) { refresh() }
    override fun onNotificationRemoved(sbn: StatusBarNotification?) { refresh() }

    fun refresh() {
        try {
            val list = (activeNotifications ?: emptyArray<StatusBarNotification>()).map { sbn ->
                val ex = sbn.notification.extras
                mapOf<String, Any>(
                    "app" to sbn.packageName,
                    "title" to (ex.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""),
                    "text" to (ex.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: ""),
                    "time" to sbn.postTime
                )
            }
            synchronized(items) { items.clear(); items.addAll(list) }
        } catch (_: Exception) {}
    }

    fun snapshot(): List<Map<String, Any>> { refresh(); return synchronized(items) { items.toList() } }
}
