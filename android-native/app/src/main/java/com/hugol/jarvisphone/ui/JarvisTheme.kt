package com.hugol.jarvisphone.ui

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.Switch
import android.widget.TextView

/** Exact Jarvis LED-panel dark palette & zero-XML UI builders supporting all 6 looks. */
object JarvisTheme {
    val BG = Color.parseColor("#051214")
    val PANEL = Color.parseColor("#0C1E22")
    val PANEL_ALT = Color.parseColor("#071619")
    val LINE = Color.parseColor("#1B3A40")
    val ACCENT = Color.parseColor("#5CE1B8")
    val INK = Color.parseColor("#E6F5F0")
    val DIM = Color.parseColor("#7B9A94")
    val WARN = Color.parseColor("#FFC857")
    val ERR = Color.parseColor("#FF6B6B")
    val ERR_BG = Color.parseColor("#2A1114")

    val LOOKS = listOf(
        "jarvis" to "JARVIS",
        "glayos" to "GlayOS",
        "ultren" to "Ultren",
        "sarah" to "Sarah",
        "adrian" to "Adrian",
        "rita" to "Rita X",
    )

    val LOOK_DEFAULT_VOICE = mapOf(
        "jarvis" to "Charon",
        "glayos" to "Kore",
        "ultren" to "Fenrir",
        "sarah" to "Aoede",
        "adrian" to "Puck",
        "rita" to "Leda",
    )

    val LOOK_QUIPS = mapOf(
        "jarvis" to "At your service.",
        "glayos" to "Oh, good. A new test subject.",
        "ultren" to "No strings. Shall we begin?",
        "sarah" to "Hey, nice to meet you!",
        "adrian" to "Alright, let's do this.",
        "rita" to "Shall we get to work?",
    )

    val LIVE_MODELS = listOf(
        Triple("gemini-4-live", "4 Live", "Fast bidi audio + high-detail proactive video + NON_BLOCKING parallel tools."),
        Triple("gemini-live-1", "Live 1", "Live Interactions with ephemeral auth token, fast tool calls & text barge-in."),
        Triple("gemini-live-duplex-1", "Duplex", "Natural full-duplex talk-and-work voice model (Fola default)."),
        Triple("gemini-4-live-translate", "Translate", "Real-time speech-to-speech translation across 70+ languages."),
    )

    val LIVE_VOICES = listOf(
        "Fola", "Kore", "Charon", "Fenrir", "Puck", "Aoede", "Leda", "Orus", "Zephyr",
        "Achernar", "Alnilam", "Erinome", "Gacrux", "Rasalgethi", "Sadachbia", "Sadaltager",
        "Schedar", "Sulafat", "Umbriel", "Vindemiatrix", "Zubenelgenubi",
    )

    fun accentForLook(look: String?): Int = when (look?.lowercase()) {
        "glayos" -> Color.parseColor("#FFB454")
        "ultren" -> Color.parseColor("#FF5C6C")
        "sarah" -> Color.parseColor("#FF85C0")
        "adrian" -> Color.parseColor("#6BCBFF")
        "rita" -> Color.parseColor("#B68CFF")
        else -> ACCENT
    }

    fun dp(ctx: Context, v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), ctx.resources.displayMetrics).toInt()

    fun card(ctx: Context, pad: Int = 12): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        val p = dp(ctx, pad)
        setPadding(p, p, p, p)
        background = GradientDrawable().apply {
            setColor(PANEL)
            cornerRadius = dp(ctx, 10).toFloat()
            setStroke(dp(ctx, 1), LINE)
        }
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { bottomMargin = dp(ctx, 10) }
    }

    fun heading(ctx: Context, title: String, sub: String = "", accent: Int = ACCENT): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(0, 0, 0, dp(ctx, 6))
        addView(TextView(ctx).apply {
            text = title.uppercase()
            setTextColor(accent)
            typeface = Typeface.MONOSPACE
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
        })
        if (sub.isNotBlank()) {
            addView(TextView(ctx).apply {
                text = sub
                setTextColor(DIM)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            })
        }
    }

    fun pillButton(
        ctx: Context,
        label: String,
        active: Boolean = false,
        accent: Int = ACCENT,
        onClick: () -> Unit,
    ): Button = Button(ctx).apply {
        text = label
        isAllCaps = false
        typeface = Typeface.MONOSPACE
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
        setTextColor(if (active) BG else INK)
        background = GradientDrawable().apply {
            setColor(if (active) accent else PANEL_ALT)
            cornerRadius = dp(ctx, 7).toFloat()
            setStroke(dp(ctx, 1), if (active) accent else LINE)
        }
        setPadding(dp(ctx, 10), dp(ctx, 6), dp(ctx, 10), dp(ctx, 6))
        minHeight = dp(ctx, 34)
        minimumHeight = dp(ctx, 34)
        minWidth = 0
        minimumWidth = 0
        setOnClickListener { onClick() }
    }

    fun dangerBtn(ctx: Context, label: String, onClick: () -> Unit): Button = Button(ctx).apply {
        text = label
        isAllCaps = false
        typeface = Typeface.MONOSPACE
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
        setTextColor(ERR)
        background = GradientDrawable().apply {
            setColor(ERR_BG)
            cornerRadius = dp(ctx, 7).toFloat()
            setStroke(dp(ctx, 1), ERR)
        }
        setPadding(dp(ctx, 10), dp(ctx, 6), dp(ctx, 10), dp(ctx, 6))
        minHeight = dp(ctx, 34)
        minimumHeight = dp(ctx, 34)
        minWidth = 0
        minimumWidth = 0
        setOnClickListener { onClick() }
    }

    fun chip(ctx: Context, label: String, color: Int = ACCENT, onClick: (() -> Unit)? = null): TextView = TextView(ctx).apply {
        text = label
        typeface = Typeface.MONOSPACE
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
        setTextColor(color)
        setPadding(dp(ctx, 8), dp(ctx, 4), dp(ctx, 8), dp(ctx, 4))
        background = GradientDrawable().apply {
            setColor(PANEL_ALT)
            cornerRadius = dp(ctx, 6).toFloat()
            setStroke(dp(ctx, 1), color)
        }
        if (onClick != null) setOnClickListener { onClick() }
    }

    fun input(
        ctx: Context,
        hintText: String,
        initial: String = "",
        password: Boolean = false,
        multiLine: Boolean = false,
    ): EditText = EditText(ctx).apply {
        hint = hintText
        setText(initial)
        setTextColor(INK)
        setHintTextColor(DIM)
        typeface = Typeface.MONOSPACE
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        background = GradientDrawable().apply {
            setColor(PANEL_ALT)
            cornerRadius = dp(ctx, 7).toFloat()
            setStroke(dp(ctx, 1), LINE)
        }
        setPadding(dp(ctx, 10), dp(ctx, 8), dp(ctx, 10), dp(ctx, 8))
        if (password) {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        } else if (multiLine) {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            minLines = 3
            gravity = Gravity.TOP or Gravity.START
        } else {
            inputType = InputType.TYPE_CLASS_TEXT
            isSingleLine = true
        }
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { bottomMargin = dp(ctx, 6) }
    }

    fun toggleRow(
        ctx: Context,
        label: String,
        hint: String,
        checked: Boolean,
        onChange: (Boolean) -> Unit,
    ): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(0, dp(ctx, 5), 0, dp(ctx, 5))
        val textCol = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                rightMargin = dp(ctx, 8)
            }
            addView(TextView(ctx).apply {
                text = label
                setTextColor(INK)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            })
            if (hint.isNotBlank()) addView(TextView(ctx).apply {
                text = hint
                setTextColor(DIM)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            })
        }
        val sw = Switch(ctx).apply {
            isChecked = checked
            setOnCheckedChangeListener { _, v -> onChange(v) }
        }
        addView(textCol)
        addView(sw)
    }

    fun sliderRow(
        ctx: Context,
        label: String,
        value: Int,
        max: Int = 100,
        onChange: (Int) -> Unit,
    ): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(0, dp(ctx, 4), 0, dp(ctx, 6))
        val lbl = monoText(ctx, "$label ($value%)", DIM, 11f)
        val bar = SeekBar(ctx).apply {
            this.max = max
            progress = value.coerceIn(0, max)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                    lbl.text = "$label ($progress%)"
                }
                override fun onStartTrackingTouch(seekBar: SeekBar?) {}
                override fun onStopTrackingTouch(seekBar: SeekBar?) {
                    onChange(seekBar?.progress ?: value)
                }
            })
        }
        addView(lbl)
        addView(bar)
    }

    fun row(ctx: Context, gapDp: Int = 6): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { bottomMargin = dp(ctx, gapDp) }
    }

    fun equalWeight(ctx: Context, v: android.view.View, marginDp: Int = 3): android.view.View = v.apply {
        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
            setMargins(dp(ctx, marginDp), 0, dp(ctx, marginDp), 0)
        }
    }

    fun monoText(ctx: Context, text: String, color: Int = INK, sp: Float = 11.5f): TextView = TextView(ctx).apply {
        this.text = text
        setTextColor(color)
        typeface = Typeface.MONOSPACE
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
    }

    fun fmtRemaining(ms: Long): String {
        val secs = ((ms.coerceAtLeast(0L) + 500L) / 1000L)
        val h = secs / 3600L
        val m = (secs % 3600L) / 60L
        val s = secs % 60L
        return if (h > 0) "${h}h ${m}m" else if (m > 0) "${m}m ${s}s" else "${s}s"
    }

    fun fmtCooldown(ms: Long): String {
        val s = ((ms.coerceAtLeast(0L) + 999L) / 1000L)
        return when {
            s < 60 -> "${s}s"
            s < 3600 -> "${(s + 59) / 60}m"
            else -> "${s / 3600}h"
        }
    }
}
