package com.hugol.jarvisphone

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.SystemClock
import android.util.DisplayMetrics
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

/** Screen capture via MediaProjection: a foreground service holding the virtual display and the latest JPEG frame. */
class CaptureService : Service() {
    companion object {
        const val ACTION_START = "com.hugol.jarvisphone.CAPTURE_START"
        const val ACTION_STOP = "com.hugol.jarvisphone.CAPTURE_STOP"
        const val EXTRA_RESULT_CODE = "resultCode"
        const val EXTRA_DATA = "data"
        private const val CHANNEL_ID = "capture"
        private const val NOTIFICATION_ID = 1
        private const val MIN_FRAME_INTERVAL_MS = 450L

        @Volatile var projection: MediaProjection? = null
        @Volatile var latestJpeg: ByteArray? = null
        @Volatile var latestW = 0
        @Volatile var latestH = 0
        @Volatile var isRunning = false
        @Volatile var lastError: String? = null

        fun clearState() {
            isRunning = false
            latestJpeg = null
            latestW = 0
            latestH = 0
        }

        fun release() {
            try { projection?.stop() } catch (_: Exception) {}
            projection = null
            clearState()
        }
    }

    private var vd: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var captureThread: HandlerThread? = null
    private var captureHandler: Handler? = null
    private var callback: MediaProjection.Callback? = null
    private var ownedProjection: MediaProjection? = null
    private var lastFrameAtMs = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopAndRelease()
            stopSelf()
            return START_NOT_STICKY
        }

        val notif = buildNotification()
        try {
            val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            } else {
                0
            }
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notif, fgsType)
        } catch (e: Exception) {
            lastError = "Could not start screen sharing service: ${e.message ?: e.javaClass.simpleName}"
            clearState()
            stopSelf()
            return START_NOT_STICKY
        }

        // Android 14+ requires startForeground() with mediaProjection BEFORE calling getMediaProjection().
        val resultCode = intent?.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED) ?: Activity.RESULT_CANCELED
        val data = extractResultIntent(intent)
        if (resultCode == Activity.RESULT_OK && data != null) {
            lastError = null
            releaseCaptureObjects()
            try {
                val mpm = getSystemService(MediaProjectionManager::class.java)
                val mp = mpm?.getMediaProjection(resultCode, data)
                if (mp == null) {
                    lastError = "Screen sharing session could not be created."
                    stopSelf()
                    return START_NOT_STICKY
                }
                ownedProjection = mp
                projection = mp
                if (!startCapture(mp)) {
                    stopAndRelease()
                    stopSelf()
                    return START_NOT_STICKY
                }
                isRunning = true
            } catch (e: Exception) {
                lastError = "Screen sharing failed: ${e.message ?: e.javaClass.simpleName}"
                stopAndRelease()
                stopSelf()
                return START_NOT_STICKY
            }
        } else if (ownedProjection == null) {
            lastError = "Screen sharing permission token is missing — please start sharing again."
            clearState()
            stopSelf()
        }

        return START_NOT_STICKY
    }

    private fun extractResultIntent(intent: Intent?): Intent? {
        if (intent == null) return null
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(EXTRA_DATA, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(EXTRA_DATA)
        }
    }

    private fun buildNotification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm != null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Screen sharing", NotificationManager.IMPORTANCE_LOW)
            )
        }
        val stopIntent = Intent(this, CaptureService::class.java).apply { action = ACTION_STOP }
        val stopPending = PendingIntent.getService(
            this,
            0,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Jarvis is sharing the screen")
            .setContentText("Tap Stop to end screen sharing")
            .setSmallIcon(android.R.drawable.ic_menu_camera)
            .setOngoing(true)
            .setSilent(true)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopPending)
            .build()
    }

    private fun realDisplaySize(): Triple<Int, Int, Int> {
        val dm = resources.displayMetrics
        val wm = getSystemService(WindowManager::class.java)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && wm != null) {
            val bounds = wm.currentWindowMetrics.bounds
            Triple(bounds.width().coerceAtLeast(16), bounds.height().coerceAtLeast(16), dm.densityDpi)
        } else {
            val real = DisplayMetrics()
            @Suppress("DEPRECATION")
            val display = wm?.defaultDisplay
            if (display != null) {
                @Suppress("DEPRECATION")
                display.getRealMetrics(real)
                Triple(real.widthPixels.coerceAtLeast(16), real.heightPixels.coerceAtLeast(16), real.densityDpi)
            } else {
                Triple(dm.widthPixels.coerceAtLeast(16), dm.heightPixels.coerceAtLeast(16), dm.densityDpi)
            }
        }
    }

    private fun startCapture(mp: MediaProjection): Boolean {
        val (fullW, fullH, densityDpi) = realDisplaySize()
        val scale = minOf(1.0, 1280.0 / max(fullW, fullH))
        val w = (fullW * scale).roundToInt().coerceAtLeast(16)
        val h = (fullH * scale).roundToInt().coerceAtLeast(16)
        latestW = w
        latestH = h
        lastFrameAtMs = 0L

        val thread = HandlerThread("jarvis-capture").apply { start() }
        val handler = Handler(thread.looper)
        captureThread = thread
        captureHandler = handler

        // Android 14+ requires registering a callback before createVirtualDisplay().
        val cb = object : MediaProjection.Callback() {
            override fun onStop() {
                stopAndRelease()
                stopSelf()
            }
        }
        callback = cb
        mp.registerCallback(cb, handler)

        val r = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2)
        reader = r
        r.setOnImageAvailableListener({ imgReader ->
            val img = try { imgReader.acquireLatestImage() } catch (_: Exception) { null } ?: return@setOnImageAvailableListener
            var bmp: Bitmap? = null
            var cropped: Bitmap? = null
            try {
                val now = SystemClock.elapsedRealtime()
                if (now - lastFrameAtMs < MIN_FRAME_INTERVAL_MS && latestJpeg != null) return@setOnImageAvailableListener
                val plane = img.planes.getOrNull(0) ?: return@setOnImageAvailableListener
                if (plane.pixelStride != 4 || plane.rowStride < img.width * 4) return@setOnImageAvailableListener
                val bmpW = plane.rowStride / 4
                val bmpH = img.height
                if (bmpW <= 0 || bmpH <= 0) return@setOnImageAvailableListener
                bmp = Bitmap.createBitmap(bmpW, bmpH, Bitmap.Config.ARGB_8888)
                bmp.copyPixelsFromBuffer(plane.buffer)
                val cropW = minOf(w, img.width, bmp.width)
                val cropH = minOf(h, img.height, bmp.height)
                cropped = if (bmp.width != cropW || bmp.height != cropH) Bitmap.createBitmap(bmp, 0, 0, cropW, cropH) else bmp
                val baos = ByteArrayOutputStream()
                if (cropped.compress(Bitmap.CompressFormat.JPEG, 70, baos)) {
                    latestJpeg = baos.toByteArray()
                    latestW = cropW
                    latestH = cropH
                    lastFrameAtMs = now
                }
            } catch (_: Exception) {
            } finally {
                if (cropped != null && cropped !== bmp) cropped.recycle()
                bmp?.recycle()
                img.close()
            }
        }, handler)

        return try {
            vd = mp.createVirtualDisplay(
                "jarvis-screen",
                w,
                h,
                densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                r.surface,
                null,
                handler
            )
            vd != null
        } catch (e: Exception) {
            lastError = "Could not create virtual display: ${e.message ?: e.javaClass.simpleName}"
            false
        }
    }

    private fun releaseCaptureObjects() {
        try { vd?.release() } catch (_: Exception) {}
        vd = null
        try { reader?.close() } catch (_: Exception) {}
        reader = null
        val cb = callback
        callback = null
        val mp = ownedProjection
        ownedProjection = null
        if (mp != null) {
            if (cb != null) {
                try { mp.unregisterCallback(cb) } catch (_: Exception) {}
            }
            try { mp.stop() } catch (_: Exception) {}
            if (projection === mp) projection = null
        }
        val thread = captureThread
        captureThread = null
        captureHandler = null
        try { thread?.quitSafely() } catch (_: Exception) {}
    }

    private fun stopAndRelease() {
        releaseCaptureObjects()
        clearState()
    }

    override fun onDestroy() {
        stopAndRelease()
        super.onDestroy()
    }
}
