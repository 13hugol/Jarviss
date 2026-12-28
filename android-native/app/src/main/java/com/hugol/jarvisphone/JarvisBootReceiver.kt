package com.hugol.jarvisphone

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat

/** Restarts paired PC Bridge & screen-on "Hey Jarvis" wake listener automatically after phone reboot. */
class JarvisBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != Intent.ACTION_BOOT_COMPLETED && intent?.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        JarvisCoreBridge.ensureInit(context)
        val cfg = JarvisCoreBridge.snapshot().optJSONObject("config") ?: return

        val base = cfg.optString("pc_bridge_url", "").trim()
        val tok = SecretStore.get(context, "pc_bridge_token").trim()
        if (base.isNotEmpty() && tok.isNotEmpty()) {
            runCatching {
                ContextCompat.startForegroundService(
                    context,
                    Intent(context, JarvisBridgeService::class.java).setAction(JarvisBridgeService.ACTION_START),
                )
            }
        }
        val wakeOn = cfg.optBoolean("background_wake", false)
        val micOk = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (wakeOn && micOk) {
            val name = cfg.optString("wake_name", "Jarvis").ifBlank { "Jarvis" }
            runCatching {
                ContextCompat.startForegroundService(
                    context,
                    Intent(context, JarvisWakeService::class.java)
                        .setAction(JarvisWakeService.ACTION_START)
                        .putExtra(JarvisWakeService.EXTRA_WAKE_NAME, name),
                )
            }
        }
    }
}
