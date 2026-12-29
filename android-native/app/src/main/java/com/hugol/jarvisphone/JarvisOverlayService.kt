package com.hugol.jarvisphone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Floating on-screen Jarvis orb (SYSTEM_ALERT_WINDOW) matching the PC LED-panel Wave Sphere look.
 * Draggable over any app, expandable into a compact PC-style HUD quick-action bar, and shows live captions.
 */
class JarvisOverlayService : Service() {
    companion object {
        const val ACTION_START = "com.hugol.jarvisphone.OVERLAY_START"
        const val ACTION_STOP = "com.hugol.jarvisphone.OVERLAY_STOP"
        private const val CHANNEL_ID = "jarvis_overlay"
        private const val NOTIFICATION_ID = 2
        private const val PREFS = "jarvis_overlay_prefs"

        @Volatile var isRunning = false
        @Volatile var orbState = "idle" // idle | listening | thinking | speaking | error
        @Volatile var captionText = ""
        @Volatile private var activeInstance: JarvisOverlayService? = null

        fun update(state: String?, caption: String?) {
            if (!state.isNullOrBlank()) orbState = state.lowercase()
            if (caption != null) captionText = caption.take(2000)
            activeInstance?.refreshUi()
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var wm: WindowManager? = null
    private var root: LinearLayout? = null
    private var orbView: JarvisOrbView? = null
    private var hudBar: LinearLayout? = null
    private var captionView: TextView? = null
    private var lp: WindowManager.LayoutParams? = null
    private var hudOpen = false
    private var animTick: Runnable? = null
    private var hideCapTick: Runnable? = null
    private var screenInteractive = true
    private var screenReceiverRegistered = false
    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    screenInteractive = false
                    animTick?.let { main.removeCallbacks(it) }
                }
                Intent.ACTION_SCREEN_ON, Intent.ACTION_USER_PRESENT -> {
                    screenInteractive = true
                    animTick?.let { main.removeCallbacks(it); main.post(it) }
                }
            }
        }
    }

    private fun dp(v: Int): Int = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics
    ).toInt()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            removeOverlay()
            stopSelf()
            return START_NOT_STICKY
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        val notif = buildNotification()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                ServiceCompat.startForeground(this, NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(NOTIFICATION_ID, notif)
            }
        } catch (_: Exception) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (root == null) showOverlay()
        isRunning = true
        activeInstance = this
        refreshUi()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        removeOverlay()
        if (activeInstance === this) activeInstance = null
        isRunning = false
        super.onDestroy()
    }

    private fun buildNotification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm?.getNotificationChannel(CHANNEL_ID) == null) {
            nm?.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Jarvis floating overlay", NotificationManager.IMPORTANCE_LOW)
            )
        }
        val openPi = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopPi = PendingIntent.getService(
            this, 1, Intent(this, JarvisOverlayService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Jarvis overlay ready")
            .setContentText("Orb hidden during captions · tap edge pill for Draw/HUD")
            .setContentIntent(openPi)
            .addAction(0, "Hide", stopPi)
            .setOngoing(true)
            .build()
    }

    private fun chipBg(strokeHex: String = "#2f7c74", fillHex: String = "#E6051214"): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(6).toFloat()
            setColor(Color.parseColor(fillHex))
            setStroke(dp(1), Color.parseColor(strokeHex))
        }

    private fun makeHudButton(label: String, onClick: () -> Unit): TextView = TextView(this).apply {
        text = label
        setTextColor(Color.parseColor("#e8fffa"))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
        typeface = Typeface.MONOSPACE
        setPadding(dp(9), dp(6), dp(9), dp(6))
        background = chipBg("#2f7c74", "#F0071a1c")
        setOnClickListener { onClick() }
    }

    private fun openApp() {
        val i = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        try { startActivity(i) } catch (_: Exception) {}
    }

    private fun showOverlay() {
        wm = getSystemService(WindowManager::class.java)
        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val startX = prefs.getInt("x", dp(16))
        val startY = prefs.getInt("y", dp(180))

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = startX
            y = startY
        }
        lp = params

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.START
        }

        val topRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }

        val orb = JarvisOrbView(this)
        val orbLp = LinearLayout.LayoutParams(dp(44), dp(44))
        orbView = orb
        topRow.addView(orb, orbLp)

        val cap = TextView(this).apply {
            setTextColor(Color.parseColor("#e8fffa"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.MONOSPACE
            setPadding(dp(12), dp(9), dp(12), dp(9))
            maxWidth = (resources.displayMetrics.widthPixels - dp(28)).coerceAtLeast(dp(240))
            maxLines = 20
            background = chipBg("#78ffe2", "#F2061518")
            visibility = View.GONE
            setOnClickListener {
                captionText = ""
                refreshUi()
            }
        }
        val capLp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        captionView = cap
        topRow.addView(cap, capLp)

        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            visibility = View.GONE
            setPadding(0, dp(6), 0, 0)
        }
        val gap = { dp(5) }
        val addBtn = { label: String, fn: () -> Unit ->
            val b = makeHudButton(label, fn)
            val blp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                marginEnd = gap()
            }
            bar.addView(b, blp)
        }
        addBtn("LISTEN") {
            hudOpen = false
            captionText = "Listening…"
            orbState = "listening"
            refreshUi()
            val i = Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra("jarvis_action", "live")
            try { startActivity(i) } catch (_: Exception) {}
        }
        addBtn("DRAW") {
            hudOpen = false
            refreshUi()
            runCatching { JarvisCanvasOverlay.openPen(this) }
        }
        addBtn("OPEN") { hudOpen = false; refreshUi(); openApp() }
        addBtn("READ") {
            val svc = JarvisAccessibilityService.instance
            captionText = if (svc == null) "Enable Accessibility" else svc.currentAppInfo()["appLabel"].orEmpty().ifBlank { "Screen read" } +
                ": " + svc.readScreenText().replace('\n', ' ').take(400)
            refreshUi()
        }
        addBtn("SHOT") {
            val svc = JarvisAccessibilityService.instance
            val ok = svc?.global("screenshot") == true
            captionText = if (ok) "Screenshot saved." else if (svc == null) "Enable Accessibility" else "Shot needs Android 9+"
            refreshUi()
        }
        addBtn("CLR") {
            JarvisCanvasOverlay.clearAll()
            captionText = ""
            hudOpen = false
            refreshUi()
        }
        addBtn("HIDE") {
            removeOverlay()
            stopSelf()
        }
        hudBar = bar

        container.addView(topRow)
        container.addView(bar)

        // Drag orb anywhere + tap toggles HUD bar.
        orb.setOnTouchListener(object : View.OnTouchListener {
            private var downX = 0f
            private var downY = 0f
            private var origX = 0
            private var origY = 0
            private var moved = false
            override fun onTouch(v: View, e: MotionEvent): Boolean {
                val p = lp ?: return false
                when (e.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        downX = e.rawX; downY = e.rawY
                        origX = p.x; origY = p.y
                        moved = false
                        return true
                    }
                    MotionEvent.ACTION_MOVE -> {
                        val dx = (e.rawX - downX).toInt()
                        val dy = (e.rawY - downY).toInt()
                        if (abs(dx) > dp(6) || abs(dy) > dp(6)) moved = true
                        if (moved) {
                            p.x = origX + dx
                            p.y = origY + dy
                            try { wm?.updateViewLayout(container, p) } catch (_: Exception) {}
                        }
                        return true
                    }
                    MotionEvent.ACTION_UP -> {
                        if (!moved) {
                            hudOpen = !hudOpen
                            refreshUi()
                        } else {
                            prefs.edit().putInt("x", p.x).putInt("y", p.y).apply()
                        }
                        return true
                    }
                }
                return false
            }
        })

        try {
            wm?.addView(container, params)
            root = container
        } catch (_: Exception) {
            stopSelf()
            return
        }

        val pm = getSystemService(PowerManager::class.java)
        screenInteractive = pm?.isInteractive ?: true
        if (!screenReceiverRegistered) {
            val f = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_USER_PRESENT)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(screenReceiver, f, Context.RECEIVER_NOT_EXPORTED)
            } else {
                registerReceiver(screenReceiver, f)
            }
            screenReceiverRegistered = true
        }

        val r = object : Runnable {
            override fun run() {
                if (root == null || !screenInteractive) return
                orbView?.advance()
                // Adaptive battery-friendly frame rate: 10 FPS idle, 20 FPS while active.
                val delayMs = when (orbState) {
                    "thinking", "speaking", "listening" -> 50L
                    else -> 100L
                }
                main.postDelayed(this, delayMs)
            }
        }
        animTick = r
        if (screenInteractive) main.post(r)
    }

    private fun refreshUi() {
        main.post {
            val hasCaption = captionText.isNotBlank()
            hudBar?.visibility = if (hudOpen) View.VISIBLE else View.GONE
            // Orb vanishes whenever a full caption is visible (or when idle with HUD closed, leaving a compact translucent dot).
            orbView?.visibility = if (hasCaption) View.GONE else View.VISIBLE
            orbView?.alpha = if (hudOpen || orbState == "listening" || orbState == "thinking") 1f else 0.42f
            val cap = captionView ?: return@post
            hideCapTick?.let { main.removeCallbacks(it) }
            hideCapTick = null
            if (hasCaption) {
                cap.text = captionText
                cap.visibility = View.VISIBLE
                // Reading-time auto-dismiss (4.5s..14s), then cleanly clears caption.
                val delayMs = (2800L + captionText.length * 45L).coerceIn(4500L, 14_000L)
                val hide = Runnable {
                    if (root == null) return@Runnable
                    captionText = ""
                    refreshUi()
                }
                hideCapTick = hide
                main.postDelayed(hide, delayMs)
            } else {
                cap.visibility = View.GONE
            }
            orbView?.invalidate()
        }
    }

    private fun removeOverlay() {
        JarvisCanvasOverlay.clearAll()
        animTick?.let { main.removeCallbacks(it) }
        animTick = null
        hideCapTick?.let { main.removeCallbacks(it) }
        hideCapTick = null
        if (screenReceiverRegistered) {
            try { unregisterReceiver(screenReceiver) } catch (_: Exception) {}
            screenReceiverRegistered = false
        }
        root?.let { try { wm?.removeView(it) } catch (_: Exception) {} }
        root = null
        orbView = null
        hudBar = null
        captionView = null
    }

    /** LED dot-matrix rotating Wave Sphere matching PC's showcase/jarvis/jarvis.js aesthetic. */
    private class JarvisOrbView(ctx: Context) : View(ctx) {
        private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#D9051214") }
        private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 3f
            color = Color.parseColor("#78ffe2")
        }
        private val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val arcPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 3.5f
            strokeCap = Paint.Cap.ROUND
            color = Color.parseColor("#78ffe2")
        }
        private val dots: List<FloatArray> = List(96) { i ->
            val y = 1f - (2f * (i + 0.5f)) / 96f
            val r = sqrt((1f - y * y).coerceAtLeast(0f))
            val a = i * 2.39996f
            floatArrayOf(cos(a) * r, y, sin(a) * r)
        }
        private var t = 0f
        private var spin = 0f
        private val rect = RectF()

        fun advance() {
            val st = orbState
            t += 0.042f
            spin += when (st) {
                "thinking" -> 0.10f
                "speaking" -> 0.055f
                else -> 0.022f
            }
            invalidate()
        }

        override fun onDraw(canvas: Canvas) {
            val st = orbState
            val cx = width / 2f
            val cy = height / 2f
            val rad = min(width, height) * 0.36f
            val accent = if (st == "error") Color.parseColor("#ffb4a8") else Color.parseColor("#78ffe2")
            borderPaint.color = accent
            arcPaint.color = accent

            canvas.drawCircle(cx, cy, min(width, height) * 0.46f, bgPaint)
            canvas.drawCircle(cx, cy, min(width, height) * 0.46f, borderPaint)

            val cyw = cos(spin); val syw = sin(spin)
            val cp = cos(-0.42f); val sp = sin(-0.42f)
            // Keep overlay orb calm (listening / subtle breathing, no distracting speaking wave).
            val wave = if (st == "listening") 0.08f else 0.03f
            for (p in dots) {
                val band = sin(p[1] * 6f - t * 3f)
                val r = rad * (1f + wave * band)
                val x = p[0] * cyw + p[2] * syw
                val z0 = -p[0] * syw + p[2] * cyw
                val y = p[1] * cp - z0 * sp
                val z = p[1] * sp + z0 * cp
                val alpha = ((0.35f + (z + 1f) * 0.32f) * 255).toInt().coerceIn(55, 255)
                dotPaint.color = accent
                dotPaint.alpha = alpha
                val size = if (z > 0.35f) 2.6f else 1.7f
                canvas.drawCircle(cx + x * r, cy + y * r, size, dotPaint)
            }
            // Bright heart core
            val coreR = max(4f, rad * 0.21f)
            dotPaint.color = if (st == "error") accent else Color.parseColor("#e8fffa")
            dotPaint.alpha = 255
            canvas.drawCircle(cx, cy, coreR, dotPaint)

            if (st == "thinking" || st == "listening") {
                val rr = min(width, height) * 0.41f
                rect.set(cx - rr, cy - rr, cx + rr, cy + rr)
                val sweep = if (st == "thinking") 75f else 60f
                val start = ((t * 150f) % 360f)
                canvas.drawArc(rect, start, sweep, false, arcPaint)
            }
        }

        private fun min(a: Int, b: Int) = if (a < b) a else b
    }
}
