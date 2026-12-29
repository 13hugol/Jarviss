package com.hugol.jarvisphone

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.BatteryManager
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Lightweight Doze-resilient foreground service running Rust's PC -> Phone long-poll.
 * Receives PC Jarvis alarms, timers, taps, workflows, and notifications even when the screen is off.
 * Also watches long-duration PC agents ONLY when one is active (zero extra polling when idle).
 */
class JarvisBridgeService : Service() {
    companion object {
        const val ACTION_START = "com.hugol.jarvisphone.BRIDGE_START"
        const val ACTION_STOP = "com.hugol.jarvisphone.BRIDGE_STOP"
        private const val CHANNEL_ID = "jarvis_pc_bridge"
        private const val ALERT_CHANNEL_ID = "jarvis_agent_alerts"
        private const val NOTIF_ID = 7
        @Volatile var isRunning = false
        private val watchedAgents = ConcurrentHashMap<String, String>() // id -> last notified state

        fun watchAgent(id: String) {
            if (id.isNotBlank()) watchedAgents.putIfAbsent(id.trim(), "working")
        }
    }

    private var lastAgentCheckAt = 0L

    private val alive = AtomicBoolean(false)
    private var worker: Thread? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            alive.set(false); isRunning = false; stopSelf(); return START_NOT_STICKY
        }
        JarvisCoreBridge.ensureInit(this)
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm?.getNotificationChannel(CHANNEL_ID) == null) {
            nm?.createNotificationChannel(NotificationChannel(CHANNEL_ID, "PC Bridge", NotificationManager.IMPORTANCE_MIN).apply {
                setShowBadge(false); enableVibration(false); enableLights(false); setSound(null, null)
            })
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm?.getNotificationChannel(ALERT_CHANNEL_ID) == null) {
            nm?.createNotificationChannel(NotificationChannel(ALERT_CHANNEL_ID, "Background Tasks", NotificationManager.IMPORTANCE_DEFAULT))
        }
        val pi = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notif = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle("Jarvis PC link ready")
            .setContentText("Receiving commands from PC Jarvis")
            .setContentIntent(pi)
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceCompat.startForeground(this, NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIF_ID, notif)
        }

        if (!alive.getAndSet(true)) {
            isRunning = true
            worker = Thread {
                while (alive.get()) {
                    val base = JarvisCoreBridge.snapshot().optJSONObject("config")?.optString("pc_bridge_url", "").orEmpty().trim()
                    val tok = SecretStore.get(this, "pc_bridge_token").trim()
                    if (base.isEmpty() || tok.isEmpty()) {
                        try { Thread.sleep(5000L) } catch (_: InterruptedException) { break }
                        continue
                    }
                    val bat = batteryPct()
                    val raw = JarvisCoreBridge.pollBridge(base, tok, 15_000, bat)
                    val arr = runCatching { JSONArray(raw) }.getOrNull() ?: JSONArray()
                    for (i in 0 until arr.length()) {
                        val cmd = arr.optJSONObject(i) ?: continue
                        val id = cmd.optString("id")
                        val act = cmd.optString("action")
                        val args = cmd.optJSONObject("args") ?: JSONObject()
                        val (ok, out) = runCatching {
                            true to (JarvisCoreBridge.deviceHands?.executePcAction(act, args) ?: "Hands unavailable")
                        }.getOrElse { e -> false to (e.message ?: e.javaClass.simpleName) }
                        JarvisCoreBridge.sendBridgeResult(base, tok, id, ok, out)
                    }
                    if (arr.length() == 0) {
                        checkWatchedAgents(base, tok)
                        try { Thread.sleep(1000L) } catch (_: InterruptedException) { break }
                    }
                }
                isRunning = false
            }.apply { isDaemon = true; name = "JarvisBridgePoll"; start() }
        }
        return START_STICKY
    }

    /** Zero-idle-cost check: runs only while a long-duration PC agent is actively watched, then removes it on finish. */
    private fun checkWatchedAgents(base: String, tok: String) {
        if (watchedAgents.isEmpty()) return
        val now = System.currentTimeMillis()
        if (now - lastAgentCheckAt < 18_000L) return
        lastAgentCheckAt = now
        val res = JarvisCoreBridge.bridgeSync(base, tok)
        if (!res.optBoolean("ok")) return
        val arr = JarvisCoreBridge.snapshot().optJSONArray("pc_agents") ?: return
        for (i in 0 until arr.length()) {
            val a = arr.optJSONObject(i) ?: continue
            val id = a.optString("id")
            val prev = watchedAgents[id] ?: continue
            val st = a.optString("state").lowercase()
            if (st != prev && st in setOf("waiting", "done", "error", "stopped")) {
                val title = a.optString("title").ifEmpty { "PC Agent $id" }
                val outcome = a.optString("outcome").ifEmpty { "Status: $st" }
                postAgentAlert(id.hashCode(), if (st == "waiting") "PC Agent needs answer" else "PC Agent $st", "$title — ${outcome.take(120)}")
                if (st != "waiting") watchedAgents.remove(id) else watchedAgents[id] = st
            }
        }
    }

    private fun postAgentAlert(notifId: Int, title: String, body: String) {
        val nm = getSystemService(NotificationManager::class.java) ?: return
        val pi = PendingIntent.getActivity(
            this, notifId,
            Intent(this, MainActivity::class.java).putExtra("jarvis_action", "abilities"),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val n = NotificationCompat.Builder(this, ALERT_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        runCatching { nm.notify(1000 + (notifId and 0x7fff), n) }
    }

    private fun batteryPct(): Int {
        val st = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return -1
        val lvl = st.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val sc = st.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
        return JarvisLogic.clampBatteryPercent(lvl, sc)
    }

    override fun onDestroy() {
        alive.set(false); isRunning = false
        super.onDestroy()
    }
}
