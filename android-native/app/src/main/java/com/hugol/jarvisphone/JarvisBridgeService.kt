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
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Lightweight Doze-resilient foreground service running Rust's PC -> Phone long-poll.
 * Receives PC Jarvis alarms, timers, taps, workflows, and notifications even when the screen is off.
 */
class JarvisBridgeService : Service() {
    companion object {
        const val ACTION_START = "com.hugol.jarvisphone.BRIDGE_START"
        const val ACTION_STOP = "com.hugol.jarvisphone.BRIDGE_STOP"
        private const val CHANNEL_ID = "jarvis_pc_bridge"
        private const val NOTIF_ID = 7
        @Volatile var isRunning = false
    }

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
                        try { Thread.sleep(1000L) } catch (_: InterruptedException) { break }
                    }
                }
                isRunning = false
            }.apply { isDaemon = true; name = "JarvisBridgePoll"; start() }
        }
        return START_STICKY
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
