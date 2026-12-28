package com.hugol.jarvisphone

import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat

/** Samsung / Android Quick Settings tile: one tap from any app toggles the floating Jarvis orb. */
@RequiresApi(Build.VERSION_CODES.N)
class JarvisTileService : TileService() {
    override fun onStartListening() {
        super.onStartListening()
        syncTile()
    }

    override fun onClick() {
        super.onClick()
        if (!Settings.canDrawOverlays(this)) {
            val i = Intent(this, MainActivity::class.java)
                .putExtra("jarvis_action", "abilities")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startActivityAndCollapse(android.app.PendingIntent.getActivity(this, 0, i, android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE))
            } else {
                @Suppress("DEPRECATION")
                startActivityAndCollapse(i)
            }
            return
        }
        if (JarvisOverlayService.isRunning) {
            stopService(Intent(this, JarvisOverlayService::class.java))
            JarvisOverlayService.isRunning = false
        } else {
            val start = Intent(this, JarvisOverlayService::class.java).setAction(JarvisOverlayService.ACTION_START)
            ContextCompat.startForegroundService(this, start)
        }
        syncTile()
    }

    private fun syncTile() {
        val tile = qsTile ?: return
        tile.state = if (JarvisOverlayService.isRunning) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        tile.label = "Jarvis"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tile.subtitle = if (JarvisOverlayService.isRunning) "On screen" else "Tap to float"
        }
        tile.updateTile()
    }
}
