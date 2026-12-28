package com.hugol.jarvisphone

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.Image
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import java.io.ByteArrayOutputStream

/**
 * Lightweight Camera2 JPEG streamer (max 1 FPS / 0.5 FPS in Eco mode, deduped signature)
 * feeding live frames directly to Rust without Chromium or CameraX bloat.
 */
class CameraStreamer(private val ctx: Context) {
    companion object {
        private const val TAG = "JarvisCam"
    }

    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var reader: ImageReader? = null
    private var lastSentAt = 0L
    private var lastSig = ""

    @Volatile var isRunning = false
        private set

    @SuppressLint("MissingPermission")
    fun start(eco: Boolean = true, onFrame: (ByteArray) -> Unit): Boolean {
        if (isRunning) return true
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            return false
        }
        val cm = ctx.getSystemService(CameraManager::class.java) ?: return false
        val camId = cm.cameraIdList.firstOrNull { id ->
            runCatching {
                cm.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
            }.getOrDefault(false)
        } ?: cm.cameraIdList.firstOrNull() ?: return false

        val minIntervalMs = if (eco) 2000L else 1000L
        val quality = if (eco) 62 else 72
        val t = HandlerThread("JarvisCamera").apply { start() }
        val h = Handler(t.looper)
        thread = t
        handler = h
        lastSentAt = 0L
        lastSig = ""

        val ir = ImageReader.newInstance(640, 480, ImageFormat.YUV_420_888, 2)
        reader = ir
        ir.setOnImageAvailableListener({ imgReader ->
            val img = try { imgReader.acquireLatestImage() } catch (_: Exception) { null } ?: return@setOnImageAvailableListener
            try {
                val now = SystemClock.elapsedRealtime()
                if (now - lastSentAt < minIntervalMs) return@setOnImageAvailableListener
                val jpg = yuvToJpeg(img, quality) ?: return@setOnImageAvailableListener
                val head = jpg.take(16).joinToString(",")
                val tail = jpg.takeLast(16).joinToString(",")
                val sig = "${jpg.size}:$head:$tail"
                if (sig == lastSig) return@setOnImageAvailableListener
                lastSig = sig
                lastSentAt = now
                onFrame(jpg)
            } catch (e: Exception) {
                Log.w(TAG, "Frame err: ${e.message}")
            } finally {
                img.close()
            }
        }, h)

        return try {
            cm.openCamera(camId, object : CameraDevice.StateCallback() {
                override fun onOpened(cam: CameraDevice) {
                    device = cam
                    val surface = ir.surface
                    val req = runCatching {
                        cam.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                            addTarget(surface)
                            set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
                        }
                    }.getOrNull() ?: run { stop(); return }
                    runCatching {
                        @Suppress("DEPRECATION")
                        cam.createCaptureSession(listOf(surface), object : CameraCaptureSession.StateCallback() {
                            override fun onConfigured(s: CameraCaptureSession) {
                                session = s
                                runCatching { s.setRepeatingRequest(req.build(), null, h) }
                                isRunning = true
                            }
                            override fun onConfigureFailed(s: CameraCaptureSession) {
                                Log.e(TAG, "Camera session config failed")
                                stop()
                            }
                        }, h)
                    }.onFailure { stop() }
                }
                override fun onDisconnected(cam: CameraDevice) { stop() }
                override fun onError(cam: CameraDevice, error: Int) { Log.e(TAG, "Camera error $error"); stop() }
            }, h)
            isRunning = true
            true
        } catch (e: Exception) {
            Log.e(TAG, "openCamera failed: ${e.message}")
            stop()
            false
        }
    }

    fun stop() {
        isRunning = false
        runCatching { session?.close() }
        session = null
        runCatching { device?.close() }
        device = null
        runCatching { reader?.close() }
        reader = null
        runCatching { thread?.quitSafely() }
        thread = null
        handler = null
    }

    private fun yuvToJpeg(image: Image, quality: Int): ByteArray? {
        val w = image.width
        val h = image.height
        val yPlane = image.planes[0]
        val uPlane = image.planes[1]
        val vPlane = image.planes[2]
        val yBuf = yPlane.buffer
        val uBuf = uPlane.buffer
        val vBuf = vPlane.buffer

        val nv21 = ByteArray(w * h + (w * h) / 2)
        var pos = 0
        val yRowStride = yPlane.rowStride
        val yPixStride = yPlane.pixelStride
        for (row in 0 until h) {
            val rowStart = row * yRowStride
            if (yPixStride == 1) {
                yBuf.position(rowStart)
                yBuf.get(nv21, pos, w)
                pos += w
            } else {
                for (col in 0 until w) {
                    nv21[pos++] = yBuf.get(rowStart + col * yPixStride)
                }
            }
        }
        val chromaH = h / 2
        val chromaW = w / 2
        val uRowStride = uPlane.rowStride
        val vRowStride = vPlane.rowStride
        val uPixStride = uPlane.pixelStride
        val vPixStride = vPlane.pixelStride
        for (row in 0 until chromaH) {
            for (col in 0 until chromaW) {
                nv21[pos++] = vBuf.get(row * vRowStride + col * vPixStride)
                nv21[pos++] = uBuf.get(row * uRowStride + col * uPixStride)
            }
        }
        val out = ByteArrayOutputStream()
        return if (YuvImage(nv21, ImageFormat.NV21, w, h, null).compressToJpeg(Rect(0, 0, w, h), quality, out)) {
            out.toByteArray()
        } else null
    }
}
