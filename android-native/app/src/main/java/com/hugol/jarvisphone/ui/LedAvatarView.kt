package com.hugol.jarvisphone.ui

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.view.View
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sin

/** Pure Canvas LED dot-matrix orb (pauses automatically when detached/hidden; 24 FPS max). */
class LedAvatarView(ctx: Context) : View(ctx) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private var state = "idle"
    private var energy = 0f
    private var phase = 0f
    private var running = false
    private val ticker = object : Runnable {
        override fun run() {
            if (!running) return
            phase += when (state) {
                "speaking" -> 0.22f
                "thinking" -> 0.16f
                "listening" -> 0.10f
                else -> 0.04f
            }
            invalidate()
            postDelayed(this, 42L) // ~24 FPS capped for battery
        }
    }

    fun setState(s: String) {
        state = s.lowercase()
        invalidate()
    }

    fun setEnergy(rms: Float) {
        energy = (rms * 5f).coerceIn(0f, 1f)
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        running = true
        post(ticker)
    }

    override fun onDetachedFromWindow() {
        running = false
        removeCallbacks(ticker)
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        val cx = w / 2f
        val cy = h / 2f
        val rMax = min(w, h) * 0.42f
        val baseColor = if (state == "error") JarvisTheme.ERR else JarvisTheme.ACCENT
        paint.color = baseColor

        // Subtle outer pulse ring
        val pulse = 1f + sin(phase) * (if (state == "speaking") 0.10f + energy * 0.12f else 0.04f)
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = 2.5f
        paint.alpha = if (state == "idle") 90 else 190
        canvas.drawCircle(cx, cy, rMax * pulse, paint)

        // Concentric LED wave-sphere dots
        paint.style = Paint.Style.FILL
        val rings = 3
        for (rg in 0..rings) {
            val count = if (rg == 0) 1 else rg * 8
            val rad = (rg.toFloat() / rings) * rMax * 0.85f * pulse
            for (i in 0 until count) {
                val ang = (i.toFloat() / count) * (Math.PI * 2.0) + phase * (if (rg % 2 == 0) 0.35 else -0.35)
                val wobble = sin(ang * 3.0 + phase * 1.8).toFloat() * (if (state == "speaking") 4f + energy * 6f else 1.5f)
                val x = cx + cos(ang).toFloat() * (rad + wobble)
                val y = cy + sin(ang).toFloat() * (rad + wobble)
                val alpha = (110 + (140 * (0.5f + 0.5f * sin(phase + i * 0.7f)))).toInt().coerceIn(60, 255)
                paint.alpha = alpha
                canvas.drawCircle(x, y, if (rg == 0) 6f else 3.8f, paint)
            }
        }
    }
}
