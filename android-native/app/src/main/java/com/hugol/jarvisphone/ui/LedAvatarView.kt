package com.hugol.jarvisphone.ui

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.view.View
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sin

/**
 * Pure Canvas LED dot-matrix avatar supporting all 6 looks (jarvis, glayos, ultren, sarah, adrian, rita),
 * Eco 12/24 FPS cap, live audio energy pulse, and tap-to-call callback.
 */
class LedAvatarView(ctx: Context) : View(ctx) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rect = RectF()
    private var state = "idle"
    private var look = "jarvis"
    private var eco = true
    private var energy = 0f
    private var phase = 0f
    private var running = false

    private val ticker = object : Runnable {
        override fun run() {
            if (!running) return
            phase += when (state) {
                "speaking" -> 0.24f
                "thinking" -> 0.17f
                "listening" -> 0.10f
                else -> 0.045f
            }
            invalidate()
            val delay = when {
                eco && state == "idle" -> 84L // ~12 FPS idle
                eco -> 50L // ~20 FPS active
                else -> 42L // ~24 FPS capped
            }
            postDelayed(this, delay)
        }
    }

    fun setState(s: String) {
        state = s.lowercase()
        invalidate()
    }

    fun setLook(id: String) {
        look = id.lowercase()
        invalidate()
    }

    fun setEco(enabled: Boolean) {
        eco = enabled
    }

    fun setEnergy(rms: Float) {
        energy = (rms * 5.5f).coerceIn(0f, 1f)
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
        val baseColor = if (state == "error") JarvisTheme.ERR else JarvisTheme.accentForLook(look)
        val pulse = 1f + sin(phase) * (if (state == "speaking") 0.09f + energy * 0.14f else if (state == "listening") 0.05f else 0.025f)

        paint.color = baseColor
        when (look) {
            "glayos" -> drawAperture(canvas, cx, cy, rMax * pulse, baseColor)
            "ultren" -> drawVisor(canvas, cx, cy, rMax * pulse, baseColor)
            "sarah" -> drawHalo(canvas, cx, cy, rMax * pulse, baseColor)
            "adrian" -> drawGridFace(canvas, cx, cy, rMax * pulse, baseColor)
            "rita" -> drawDiamond(canvas, cx, cy, rMax * pulse, baseColor)
            else -> drawWaveSphere(canvas, cx, cy, rMax * pulse, baseColor)
        }
    }

    private fun drawWaveSphere(canvas: Canvas, cx: Float, cy: Float, rMax: Float, color: Int) {
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = 2.5f
        paint.color = color
        paint.alpha = if (state == "idle") 85 else 190
        canvas.drawCircle(cx, cy, rMax, paint)

        paint.style = Paint.Style.FILL
        val rings = 3
        for (rg in 0..rings) {
            val count = if (rg == 0) 1 else rg * 8
            val rad = (rg.toFloat() / rings) * rMax * 0.85f
            for (i in 0 until count) {
                val ang = (i.toFloat() / count) * (Math.PI * 2.0) + phase * (if (rg % 2 == 0) 0.35 else -0.35)
                val wobble = sin(ang * 3.0 + phase * 1.8).toFloat() * (if (state == "speaking") 3.5f + energy * 6f else 1.2f)
                val x = cx + cos(ang).toFloat() * (rad + wobble)
                val y = cy + sin(ang).toFloat() * (rad + wobble)
                paint.color = if (rg == 0 && state != "error") Color.WHITE else color
                paint.alpha = (110 + (140 * (0.5f + 0.5f * sin(phase + i * 0.7f)))).toInt().coerceIn(60, 255)
                canvas.drawCircle(x, y, if (rg == 0) rMax * 0.14f else rMax * 0.085f, paint)
            }
        }
    }

    private fun drawAperture(canvas: Canvas, cx: Float, cy: Float, rMax: Float, color: Int) {
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = 3f
        paint.color = color
        paint.alpha = 200
        canvas.drawCircle(cx, cy, rMax * 0.9f, paint)
        paint.style = Paint.Style.FILL
        val eyeR = rMax * (0.30f + if (state == "speaking") energy * 0.12f else 0f)
        paint.color = color
        paint.alpha = 240
        canvas.drawCircle(cx, cy, eyeR, paint)
        paint.color = Color.WHITE
        canvas.drawCircle(cx, cy, eyeR * 0.42f, paint)
        for (i in 0 until 6) {
            val a = phase * 0.5f + i * (Math.PI.toFloat() / 3f)
            paint.color = color
            paint.alpha = 180
            canvas.drawCircle(cx + cos(a) * rMax * 0.62f, cy + sin(a) * rMax * 0.62f, rMax * 0.08f, paint)
        }
    }

    private fun drawVisor(canvas: Canvas, cx: Float, cy: Float, rMax: Float, color: Int) {
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = 2.5f
        paint.color = color
        paint.alpha = 160
        rect.set(cx - rMax, cy - rMax * 0.72f, cx + rMax, cy + rMax * 0.72f)
        canvas.drawRoundRect(rect, rMax * 0.25f, rMax * 0.25f, paint)
        paint.style = Paint.Style.FILL
        val cols = 7
        val span = rMax * 1.4f
        for (i in 0 until cols) {
            val x = cx - span / 2f + (i.toFloat() / (cols - 1)) * span
            val wave = sin(phase * 2.1f + i * 0.7f)
            val bh = rMax * (0.14f + (if (state == "speaking") 0.30f + energy * 0.2f else 0.14f) * (0.5f + 0.5f * wave))
            paint.alpha = (130 + 120 * (0.5f + 0.5f * wave)).toInt().coerceIn(80, 255)
            canvas.drawRoundRect(x - rMax * 0.07f, cy - bh, x + rMax * 0.07f, cy + bh, 4f, 4f, paint)
        }
    }

    private fun drawHalo(canvas: Canvas, cx: Float, cy: Float, rMax: Float, color: Int) {
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = 3f
        paint.color = color
        for (k in 0..2) {
            val rr = rMax * (0.45f + k * 0.25f)
            paint.alpha = (220 - k * 55).coerceIn(70, 240)
            rect.set(cx - rr, cy - rr, cx + rr, cy + rr)
            val start = ((phase * 80f) + k * 90f) % 360f
            canvas.drawArc(rect, start, 210f, false, paint)
        }
        paint.style = Paint.Style.FILL
        paint.alpha = 255
        canvas.drawCircle(cx, cy, rMax * 0.18f, paint)
    }

    private fun drawGridFace(canvas: Canvas, cx: Float, cy: Float, rMax: Float, color: Int) {
        paint.style = Paint.Style.FILL
        paint.color = color
        val step = rMax * 0.38f
        for (gy in -1..1) {
            for (gx in -2..2) {
                val lit = (gy == -1 && (gx == -1 || gx == 1)) ||
                    (gy == 1 && gx in -1..1) ||
                    (gy == 0 && (state == "speaking" && energy > 0.2f))
                paint.alpha = if (lit) 245 else 55
                val r = if (lit) rMax * 0.105f else rMax * 0.06f
                canvas.drawCircle(cx + gx * step, cy + gy * step, r, paint)
            }
        }
    }

    private fun drawDiamond(canvas: Canvas, cx: Float, cy: Float, rMax: Float, color: Int) {
        paint.style = Paint.Style.FILL
        paint.color = color
        val steps = 12
        for (i in 0 until steps) {
            val t = i.toFloat() / steps * 4f
            val (px, py) = when {
                t < 1f -> (t) to (1f - t)
                t < 2f -> (2f - t) to (-(t - 1f))
                t < 3f -> (-(t - 2f)) to (-(3f - t))
                else -> (-(4f - t)) to (t - 3f)
            }
            val s = 0.85f + 0.12f * sin(phase * 1.6f + i * 0.6f)
            paint.alpha = (115 + 135 * (0.5f + 0.5f * sin(phase + i * 0.9f))).toInt().coerceIn(70, 255)
            canvas.drawCircle(cx + px * rMax * s, cy + py * rMax * s, rMax * 0.08f, paint)
        }
        paint.color = Color.WHITE
        paint.alpha = 235
        canvas.drawCircle(cx, cy, rMax * 0.16f, paint)
    }
}
