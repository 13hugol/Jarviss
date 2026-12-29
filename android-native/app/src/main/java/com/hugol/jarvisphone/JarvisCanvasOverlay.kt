package com.hugol.jarvisphone

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import com.hugol.jarvisphone.ui.JarvisTheme
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.sin

/**
 * Pure-Kotlin, zero-WebView interactive screen layer (PC `screenpen.js`, `aipointer.js`, `ink.js` twin):
 * 1) Non-blocking AI annotations (rect, circle, spotlight, arrow, label) with auto-clear
 * 2) Touchable freehand pen mode (draw/circle/highlight on any app -> Undo, Clear, Ask AI)
 * 3) Interactive draggable PC-style LED visual cards (answer, note, code, table, bars, flow, checklist, quiz, timeline, sources)
 */
object JarvisCanvasOverlay {
    private val main = Handler(Looper.getMainLooper())
    private var wm: WindowManager? = null
    private var annoView: AnnotationView? = null
    private var penRoot: LinearLayout? = null
    private var cardRoot: LinearLayout? = null
    private var cardLp: WindowManager.LayoutParams? = null
    private var autoClearRunnable: Runnable? = null

    data class Shape(
        val type: String, // rect | circle | spotlight | arrow | label
        val x: Float, val y: Float,
        val w: Float, val h: Float,
        val x2: Float, val y2: Float,
        val r: Float,
        val label: String,
        val color: Int,
    )

    private val shapes = mutableListOf<Shape>()

    private fun dp(ctx: Context, v: Int): Int = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), ctx.resources.displayMetrics
    ).toInt()

    private fun overlayType(): Int = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
    } else {
        @Suppress("DEPRECATION")
        WindowManager.LayoutParams.TYPE_PHONE
    }

    private fun parseColor(raw: String?, fallback: Int): Int = when (raw?.trim()?.lowercase()) {
        "amber", "warn", "yellow" -> Color.parseColor("#ffc46b")
        "coral", "red", "error" -> Color.parseColor("#ff7b6b")
        "green", "ok" -> Color.parseColor("#5cf2a5")
        "white" -> Color.parseColor("#eefcfa")
        "cyan", "accent" -> Color.parseColor("#78ffe2")
        else -> runCatching { if (!raw.isNullOrBlank() && raw.startsWith("#")) Color.parseColor(raw) else fallback }.getOrDefault(fallback)
    }

    fun hasOverlayPerm(ctx: Context): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(ctx)

    fun drawShapes(ctx: Context, items: List<Shape>, clearFirst: Boolean, durationSec: Int): String {
        if (!hasOverlayPerm(ctx)) error("Allow Display over other apps first (Controls -> Floating Overlay).")
        main.post {
            val mgr = ctx.getSystemService(WindowManager::class.java) ?: return@post
            wm = mgr
            if (clearFirst) shapes.clear()
            shapes.addAll(items)
            ensureAnnoView(ctx, mgr)
            annoView?.invalidate()
            autoClearRunnable?.let { main.removeCallbacks(it) }
            autoClearRunnable = null
            if (durationSec > 0) {
                val r = Runnable { clearAnnotations() }
                autoClearRunnable = r
                main.postDelayed(r, (durationSec.coerceIn(2, 120) * 1000L))
            }
        }
        return "Drew ${items.size} annotation(s) on screen${if (durationSec > 0) " (${durationSec}s)" else ""}."
    }

    fun clearAnnotations() {
        main.post {
            autoClearRunnable?.let { main.removeCallbacks(it) }
            autoClearRunnable = null
            shapes.clear()
            annoView?.let { runCatching { wm?.removeView(it) } }
            annoView = null
        }
    }

    fun openPen(ctx: Context, accentHex: String = "#78ffe2"): String {
        if (!hasOverlayPerm(ctx)) error("Allow Display over other apps first (Controls -> Floating Overlay).")
        main.post {
            val mgr = ctx.getSystemService(WindowManager::class.java) ?: return@post
            wm = mgr
            closePen()
            val accent = parseColor(accentHex, Color.parseColor("#78ffe2"))
            val canvasView = FreehandPenView(ctx, accent)

            val root = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
            val bar = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(ctx, 10), dp(ctx, 8), dp(ctx, 10), dp(ctx, 8))
                setBackgroundColor(Color.parseColor("#E6061518"))
            }
            val colors = listOf("#78ffe2" to "●", "#ffc46b" to "●", "#ff7b6b" to "●", "#eefcfa" to "●")
            for ((hex, dot) in colors) {
                val c = Color.parseColor(hex)
                bar.addView(TextView(ctx).apply {
                    text = dot
                    setTextColor(c)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
                    setPadding(dp(ctx, 8), dp(ctx, 2), dp(ctx, 8), dp(ctx, 2))
                    setOnClickListener { canvasView.setStrokeColor(c) }
                })
            }
            val spacer = View(ctx).apply { layoutParams = LinearLayout.LayoutParams(0, 1, 1f) }
            bar.addView(spacer)
            val addBarBtn = { label: String, color: Int, onClick: () -> Unit ->
                bar.addView(JarvisTheme.chip(ctx, label, color, onClick).apply {
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                        marginStart = dp(ctx, 5)
                    }
                })
            }
            addBarBtn("UNDO", JarvisTheme.INK) { canvasView.undo() }
            addBarBtn("CLEAR", JarvisTheme.WARN) { canvasView.clear() }
            addBarBtn("ASK", accent) {
                val summary = canvasView.describeAnnotatedRegions()
                CaptureService.latestJpeg?.let { JarvisCoreBridge.pushFrame(it) }
                val prompt = if (summary.isNotBlank()) "Look at what I circled/annotated on my screen: $summary" else "Look at my screen and help me with what I highlighted."
                closePen()
                val i = Intent(ctx, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    .putExtra("jarvis_action", "live")
                    .putExtra("jarvis_utterance", prompt)
                runCatching { ctx.startActivity(i) }
            }
            addBarBtn("DONE", JarvisTheme.DIM) { closePen() }

            root.addView(bar)
            root.addView(canvasView, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))

            val params = WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT,
            )
            runCatching { mgr.addView(root, params); penRoot = root }
        }
        return "Annotation pen opened — draw directly on screen, tap ASK to send to Jarvis or DONE to close."
    }

    fun closePen() {
        main.post {
            penRoot?.let { runCatching { wm?.removeView(it) } }
            penRoot = null
        }
    }

    fun showCard(ctx: Context, spec: JSONObject): String {
        if (!hasOverlayPerm(ctx)) error("Allow Display over other apps first (Controls -> Floating Overlay).")
        val kind = spec.optString("kind", "answer").lowercase()
        if (kind == "clear" || kind == "hide") {
            clearCard()
            return "Card closed."
        }
        val title = spec.optString("title").ifBlank { kind.uppercase() }
        main.post {
            val mgr = ctx.getSystemService(WindowManager::class.java) ?: return@post
            wm = mgr
            clearCard()
            val accent = parseColor(spec.optString("color"), JarvisTheme.ACCENT)

            val container = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dp(ctx, 14), dp(ctx, 12), dp(ctx, 14), dp(ctx, 12))
                background = GradientDrawable().apply {
                    setColor(Color.parseColor("#F5061518"))
                    cornerRadius = dp(ctx, 16).toFloat()
                    setStroke(dp(ctx, 1), accent)
                }
            }

            // Draggable header bar
            val head = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(0, 0, 0, dp(ctx, 8))
            }
            head.addView(JarvisTheme.monoText(ctx, title.uppercase(), accent, 12f).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            val copyContent = buildCopyText(spec)
            if (copyContent.isNotBlank()) {
                head.addView(JarvisTheme.chip(ctx, "COPY", JarvisTheme.INK) {
                    ctx.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("jarvis", copyContent))
                    Toast.makeText(ctx, "Copied.", Toast.LENGTH_SHORT).show()
                }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginEnd = dp(ctx, 5) } })
            }
            head.addView(JarvisTheme.chip(ctx, "✕", JarvisTheme.DIM) { clearCard() })
            container.addView(head)

            val scroll = ScrollView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    // Cap height cleanly at ~55% screen height for readability
                }
            }
            val body = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
            populateCardBody(ctx, body, kind, spec, accent)
            scroll.addView(body)
            container.addView(scroll, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).also {
                val maxH = (ctx.resources.displayMetrics.heightPixels * 0.56f).toInt()
                container.post { if (scroll.height > maxH) { scroll.layoutParams.height = maxH; scroll.requestLayout() } }
            })

            val params = WindowManager.LayoutParams(
                (ctx.resources.displayMetrics.widthPixels * 0.90f).toInt(),
                WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT,
            ).apply {
                gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
                y = dp(ctx, 92)
            }
            cardLp = params

            // Drag card by header
            head.setOnTouchListener(object : View.OnTouchListener {
                private var downY = 0f; private var downX = 0f; private var origY = 0; private var origX = 0
                override fun onTouch(v: View, e: MotionEvent): Boolean {
                    val p = cardLp ?: return false
                    when (e.actionMasked) {
                        MotionEvent.ACTION_DOWN -> { downX = e.rawX; downY = e.rawY; origX = p.x; origY = p.y; return true }
                        MotionEvent.ACTION_MOVE -> {
                            p.x = origX + (e.rawX - downX).toInt()
                            p.y = (origY + (e.rawY - downY).toInt()).coerceAtLeast(dp(ctx, 24))
                            runCatching { mgr.updateViewLayout(container, p) }
                            return true
                        }
                    }
                    return false
                }
            })

            runCatching { mgr.addView(container, params); cardRoot = container }
        }
        return "Displayed $kind card \"$title\" on screen."
    }

    fun clearCard() {
        main.post {
            cardRoot?.let { runCatching { wm?.removeView(it) } }
            cardRoot = null
            cardLp = null
        }
    }

    fun clearAll() {
        clearAnnotations()
        closePen()
        clearCard()
    }

    private fun buildCopyText(spec: JSONObject): String {
        val text = spec.optString("text").ifEmpty { spec.optString("body") }
        if (text.isNotBlank()) return text
        val items = spec.optJSONArray("items") ?: spec.optJSONArray("steps") ?: return ""
        return (0 until items.length()).joinToString("\n") { i ->
            val it = items.opt(i)
            when (it) {
                is JSONObject -> "${it.optString("title").ifEmpty { it.optString("label") }} ${it.optString("value")}${it.optString("url")}".trim()
                else -> it?.toString().orEmpty()
            }
        }
    }

    private fun populateCardBody(ctx: Context, body: LinearLayout, kind: String, spec: JSONObject, accent: Int) {
        when (kind) {
            "table" -> {
                val headers = spec.optJSONArray("headers") ?: JSONArray()
                val rows = spec.optJSONArray("rows") ?: JSONArray()
                if (headers.length() > 0) body.addView(makeTableRow(ctx, headers, accent, true, false))
                for (i in 0 until minOf(rows.length(), 18)) {
                    val r = rows.optJSONArray(i) ?: continue
                    body.addView(makeTableRow(ctx, r, JarvisTheme.INK, false, i % 2 == 1))
                }
            }
            "bars", "chart" -> {
                val items = spec.optJSONArray("items") ?: JSONArray()
                val maxVal = (0 until items.length()).maxOfOrNull { items.optJSONObject(it)?.optDouble("value", 0.0) ?: 0.0 }?.coerceAtLeast(1.0) ?: 1.0
                for (i in 0 until minOf(items.length(), 12)) {
                    val it = items.optJSONObject(i) ?: continue
                    val v = it.optDouble("value", 0.0)
                    val unit = it.optString("unit")
                    val frac = (v / maxVal).toFloat().coerceIn(0.03f, 1f)
                    body.addView(JarvisTheme.monoText(ctx, "${it.optString("label")} — ${if (v % 1.0 == 0.0) v.toInt() else v}$unit", JarvisTheme.INK, 11f))
                    val track = LinearLayout(ctx).apply {
                        setBackgroundColor(Color.parseColor("#1a3538"))
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(ctx, 10)).apply {
                            topMargin = dp(ctx, 2); bottomMargin = dp(ctx, 8)
                        }
                    }
                    val fill = View(ctx).apply {
                        setBackgroundColor(accent)
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, frac)
                    }
                    val rest = View(ctx).apply {
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, (1f - frac).coerceAtLeast(0.01f))
                    }
                    track.addView(fill); track.addView(rest)
                    body.addView(track)
                }
            }
            "flow" -> {
                val steps = spec.optJSONArray("steps") ?: spec.optJSONArray("items") ?: JSONArray()
                for (i in 0 until minOf(steps.length(), 14)) {
                    val raw = steps.opt(i)
                    val txt = if (raw is JSONObject) raw.optString("text").ifEmpty { raw.optString("title") } else raw?.toString().orEmpty()
                    if (txt.isBlank()) continue
                    body.addView(JarvisTheme.monoText(ctx, "${i + 1}. $txt", JarvisTheme.INK, 11.5f).apply {
                        setPadding(dp(ctx, 10), dp(ctx, 8), dp(ctx, 10), dp(ctx, 8))
                        background = GradientDrawable().apply {
                            setColor(Color.parseColor("#14272b"))
                            cornerRadius = dp(ctx, 8).toFloat()
                            setStroke(dp(ctx, 1), accent)
                        }
                    })
                    if (i < steps.length() - 1) {
                        body.addView(JarvisTheme.monoText(ctx, "   ↓", accent, 13f).apply { setPadding(0, dp(ctx, 2), 0, dp(ctx, 2)) })
                    }
                }
            }
            "checklist", "list" -> {
                val items = spec.optJSONArray("items") ?: spec.optJSONArray("steps") ?: JSONArray()
                for (i in 0 until minOf(items.length(), 20)) {
                    val raw = items.opt(i)
                    val txt = if (raw is JSONObject) raw.optString("text").ifEmpty { raw.optString("title") } else raw?.toString().orEmpty()
                    val checked = raw is JSONObject && raw.optBoolean("done", false)
                    body.addView(CheckBox(ctx).apply {
                        text = txt
                        isChecked = checked
                        setTextColor(JarvisTheme.INK)
                        typeface = Typeface.MONOSPACE
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                        buttonTintList = android.content.res.ColorStateList.valueOf(accent)
                    })
                }
            }
            "quiz" -> {
                val q = spec.optString("question").ifEmpty { spec.optString("text") }
                val opts = spec.optJSONArray("options") ?: JSONArray()
                val ansIdx = spec.optInt("answerIndex", -1)
                val expl = spec.optString("explanation")
                body.addView(JarvisTheme.monoText(ctx, q, JarvisTheme.INK, 12.5f).apply { setPadding(0, 0, 0, dp(ctx, 8)) })
                val feedbackTv = JarvisTheme.monoText(ctx, "", JarvisTheme.DIM, 11f).apply { setPadding(0, dp(ctx, 6), 0, 0) }
                for (i in 0 until minOf(opts.length(), 6)) {
                    val optText = opts.optString(i)
                    body.addView(JarvisTheme.pillButton(ctx, optText, false, accent) {
                        val right = ansIdx < 0 || i == ansIdx
                        feedbackTv.setTextColor(if (right) Color.parseColor("#5cf2a5") else Color.parseColor("#ff7b6b"))
                        feedbackTv.text = (if (right) "✓ Correct" else "✕ Answer: ${opts.optString(ansIdx)}") + if (expl.isNotBlank()) " — $expl" else ""
                    }.apply {
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(ctx, 5) }
                    })
                }
                body.addView(feedbackTv)
            }
            "timeline" -> {
                val items = spec.optJSONArray("items") ?: JSONArray()
                for (i in 0 until minOf(items.length(), 16)) {
                    val it = items.optJSONObject(i) ?: continue
                    val line = "${it.optString("time")} · ${it.optString("title")}"
                    body.addView(JarvisTheme.monoText(ctx, "● $line", accent, 11.5f))
                    val note = it.optString("note")
                    if (note.isNotBlank()) body.addView(JarvisTheme.monoText(ctx, "   $note", JarvisTheme.DIM, 10.5f).apply { setPadding(0, 0, 0, dp(ctx, 6)) })
                }
            }
            "sources" -> {
                val items = spec.optJSONArray("items") ?: JSONArray()
                for (i in 0 until minOf(items.length(), 12)) {
                    val it = items.optJSONObject(i) ?: continue
                    val url = it.optString("url")
                    val lbl = it.optString("title").ifEmpty { url }
                    body.addView(JarvisTheme.monoText(ctx, "${i + 1}. $lbl\n   $url", accent, 11f).apply {
                        setPadding(dp(ctx, 6), dp(ctx, 5), dp(ctx, 6), dp(ctx, 5))
                        setOnClickListener {
                            if (url.startsWith("https://") || url.startsWith("http://")) {
                                runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                            }
                        }
                    })
                }
            }
            else -> {
                val txt = spec.optString("text").ifEmpty { spec.optString("body") }
                body.addView(JarvisTheme.monoText(ctx, txt, JarvisTheme.INK, if (kind == "code") 10.5f else 12f))
            }
        }
    }

    private fun makeTableRow(ctx: Context, cells: JSONArray, color: Int, isHeader: Boolean, shaded: Boolean): LinearLayout =
        LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(dp(ctx, 4), dp(ctx, 5), dp(ctx, 4), dp(ctx, 5))
            if (isHeader) setBackgroundColor(Color.parseColor("#16383b"))
            else if (shaded) setBackgroundColor(Color.parseColor("#0c1f22"))
            for (c in 0 until minOf(cells.length(), 5)) {
                addView(JarvisTheme.monoText(ctx, cells.optString(c), color, if (isHeader) 10.5f else 10f).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(ctx, 4) }
                })
            }
        }

    private fun ensureAnnoView(ctx: Context, mgr: WindowManager) {
        if (annoView != null) return
        val v = AnnotationView(ctx)
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
            overlayType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        )
        runCatching { mgr.addView(v, params); annoView = v }
    }

    private class AnnotationView(ctx: Context) : View(ctx) {
        private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = 6f; strokeCap = Paint.Cap.ROUND; strokeJoin = Paint.Join.ROUND }
        private val dimPaint = Paint().apply { color = Color.parseColor("#8C000000") }
        private val clearPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.CLEAR) }
        private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { typeface = Typeface.MONOSPACE; textSize = dp(ctx, 12).toFloat(); color = Color.parseColor("#061518") }
        private val pillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
        private val rectF = RectF()

        override fun onDraw(canvas: Canvas) {
            if (shapes.isEmpty()) return
            val w = width.toFloat().coerceAtLeast(1f)
            val h = height.toFloat().coerceAtLeast(1f)
            val hasSpot = shapes.any { it.type == "spotlight" }
            val layer = if (hasSpot) canvas.saveLayer(0f, 0f, w, h, null) else -1
            if (hasSpot) {
                canvas.drawRect(0f, 0f, w, h, dimPaint)
                for (s in shapes) if (s.type == "spotlight") {
                    val cx = s.x * w; val cy = s.y * h
                    if (s.w > 0f && s.h > 0f) {
                        rectF.set(cx - (s.w * w) / 2f, cy - (s.h * h) / 2f, cx + (s.w * w) / 2f, cy + (s.h * h) / 2f)
                        canvas.drawRoundRect(rectF, 18f, 18f, clearPaint)
                    } else {
                        canvas.drawCircle(cx, cy, max(44f, s.r * minOf(w, h)), clearPaint)
                    }
                }
            }
            for (s in shapes) {
                strokePaint.color = s.color
                pillPaint.color = s.color
                when (s.type) {
                    "rect" -> {
                        rectF.set(s.x * w, s.y * h, (s.x + s.w) * w, (s.y + s.h) * h)
                        canvas.drawRoundRect(rectF, 16f, 16f, strokePaint)
                        if (s.label.isNotBlank()) drawBadge(canvas, s.label, rectF.left, max(42f, rectF.top - 14f))
                    }
                    "circle", "spotlight" -> {
                        val cx = s.x * w; val cy = s.y * h
                        val rad = max(36f, s.r * minOf(w, h))
                        if (s.type == "spotlight" && s.w > 0f && s.h > 0f) {
                            rectF.set(cx - (s.w * w) / 2f, cy - (s.h * h) / 2f, cx + (s.w * w) / 2f, cy + (s.h * h) / 2f)
                            canvas.drawRoundRect(rectF, 18f, 18f, strokePaint)
                            if (s.label.isNotBlank()) drawBadge(canvas, s.label, rectF.left, max(42f, rectF.top - 14f))
                        } else {
                            canvas.drawCircle(cx, cy, rad, strokePaint)
                            if (s.label.isNotBlank()) drawBadge(canvas, s.label, cx - rad * 0.5f, max(42f, cy - rad - 14f))
                        }
                    }
                    "arrow" -> {
                        val sx = s.x * w; val sy = s.y * h; val ex = s.x2 * w; val ey = s.y2 * h
                        canvas.drawLine(sx, sy, ex, ey, strokePaint)
                        val ang = atan2((ey - sy).toDouble(), (ex - sx).toDouble())
                        val headLen = 28.0
                        val p = Path().apply {
                            moveTo(ex, ey)
                            lineTo((ex - headLen * cos(ang - 0.5)).toFloat(), (ey - headLen * sin(ang - 0.5)).toFloat())
                            moveTo(ex, ey)
                            lineTo((ex - headLen * cos(ang + 0.5)).toFloat(), (ey - headLen * sin(ang + 0.5)).toFloat())
                        }
                        canvas.drawPath(p, strokePaint)
                        if (s.label.isNotBlank()) drawBadge(canvas, s.label, sx, sy - 14f)
                    }
                    "label" -> drawBadge(canvas, s.label, s.x * w, s.y * h)
                }
            }
            if (layer >= 0) canvas.restoreToCount(layer)
        }

        private fun drawBadge(canvas: Canvas, txt: String, x: Float, y: Float) {
            val clean = txt.take(48)
            val tw = textPaint.measureText(clean)
            val padH = 16f; val padV = 10f
            val bx = x.coerceIn(8f, (width - tw - padH * 2f - 8f).coerceAtLeast(8f))
            val by = y.coerceIn(48f, height - 30f)
            rectF.set(bx, by - 30f - padV, bx + tw + padH * 2f, by + padV * 0.4f)
            canvas.drawRoundRect(rectF, 10f, 10f, pillPaint)
            canvas.drawText(clean, bx + padH, by - 4f, textPaint)
        }
    }

    private class FreehandPenView(ctx: Context, initColor: Int) : View(ctx) {
        private val strokes = mutableListOf<Triple<Path, Int, RectF>>()
        private var currentPath: Path? = null
        private var currentBounds: RectF? = null
        private var color = initColor
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 10f
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }

        fun setStrokeColor(c: Int) { color = c }
        fun undo() { if (strokes.isNotEmpty()) { strokes.removeAt(strokes.lastIndex); invalidate() } }
        fun clear() { strokes.clear(); invalidate() }

        fun describeAnnotatedRegions(): String {
            if (strokes.isEmpty() || width <= 0 || height <= 0) return ""
            return strokes.takeLast(4).mapIndexed { i, (_, _, r) ->
                val cx = ((r.centerX() / width) * 1000f).toInt().coerceIn(0, 1000)
                val cy = ((r.centerY() / height) * 1000f).toInt().coerceIn(0, 1000)
                val rw = ((r.width() / width) * 1000f).toInt().coerceIn(0, 1000)
                val rh = ((r.height() / height) * 1000f).toInt().coerceIn(0, 1000)
                "mark ${i + 1} near [${cx},${cy}] size ${rw}x${rh}"
            }.joinToString("; ")
        }

        override fun onTouchEvent(event: MotionEvent): Boolean {
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    val p = Path().apply { moveTo(event.x, event.y) }
                    val b = RectF(event.x, event.y, event.x, event.y)
                    currentPath = p; currentBounds = b
                    strokes.add(Triple(p, color, b))
                    invalidate()
                    return true
                }
                MotionEvent.ACTION_MOVE -> {
                    currentPath?.lineTo(event.x, event.y)
                    currentBounds?.union(event.x, event.y)
                    invalidate()
                    return true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    currentPath = null; currentBounds = null
                    return true
                }
            }
            return false
        }

        override fun onDraw(canvas: Canvas) {
            canvas.drawColor(Color.parseColor("#1A051214"))
            for ((p, c, _) in strokes) {
                paint.color = c
                canvas.drawPath(p, paint)
            }
        }
    }
}
