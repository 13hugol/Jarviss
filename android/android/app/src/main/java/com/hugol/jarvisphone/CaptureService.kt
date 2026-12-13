package com.hugol.jarvisphone

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

/** Screen capture via MediaProjection: a foreground service holding the virtual display and the latest JPEG frame. */
class CaptureService : Service() {
    companion object {
        @Volatile var projection: MediaProjection? = null
        @Volatile var latestJpeg: ByteArray? = null
        @Volatile var latestW = 0
        @Volatile var latestH = 0

        fun release() {
            try { projection?.stop() } catch (_: Exception) {}
            projection = null; latestJpeg = null
        }
    }

    private var vd: VirtualDisplay? = null
    private var reader: ImageReader? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel("capture", "Screen sharing", NotificationManager.IMPORTANCE_LOW))
        val notif = NotificationCompat.Builder(this, "capture")
            .setContentTitle("Jarvis is sharing the screen")
            .setSmallIcon(android.R.drawable.ic_menu_camera)
            .build()
        if (Build.VERSION.SDK_INT >= 29) startForeground(1, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION) else startForeground(1, notif)
        startCapture()
        return START_STICKY
    }

    private fun startCapture() {
        val mp = projection ?: return
        val m = resources.displayMetrics
        val scale = minOf(1.0, 1280.0 / max(m.widthPixels, m.heightPixels))
        val w = (m.widthPixels * scale).roundToInt().coerceAtLeast(16)
        val h = (m.heightPixels * scale).roundToInt().coerceAtLeast(16)
        latestW = w; latestH = h
        val r = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2)
        reader = r
        r.setOnImageAvailableListener({ reader ->
            val img = reader.acquireLatestImage() ?: return@setOnImageAvailableListener
            try {
                val plane = img.planes[0]
                val bmp = Bitmap.createBitmap(plane.rowStride / 4, img.height, Bitmap.Config.ARGB_8888)
                bmp.copyPixelsFromBuffer(plane.buffer)
                val cropped = if (bmp.width >= w && bmp.height >= h) Bitmap.createBitmap(bmp, 0, 0, w, h) else bmp
                val baos = ByteArrayOutputStream()
                cropped.compress(Bitmap.CompressFormat.JPEG, 70, baos)
                latestJpeg = baos.toByteArray()
                if (cropped !== bmp) cropped.recycle()
                bmp.recycle()
            } catch (_: Exception) {
            } finally { img.close() }
        }, Handler(Looper.getMainLooper()))
        vd = mp.createVirtualDisplay("jarvis-screen", w, h, m.densityDpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, r.surface, null, null)
    }

    override fun onDestroy() {
        try { vd?.release(); reader?.close() } catch (_: Exception) {}
        release()
        super.onDestroy()
    }
}
