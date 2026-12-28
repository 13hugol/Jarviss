package com.hugol.jarvisphone.ui

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.util.TypedValue
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.Switch
import android.widget.TextView

/** Exact Jarvis LED-panel dark palette & zero-XML UI builders. */
object JarvisTheme {
    val BG = Color.parseColor("#051214")
    val PANEL = Color.parseColor("#0C1E22")
    val LINE = Color.parseColor("#1B3A40")
    val ACCENT = Color.parseColor("#5CE1B8")
    val INK = Color.parseColor("#E6F5F0")
    val DIM = Color.parseColor("#7B9A94")
    val ERR = Color.parseColor("#FF6B6B")

    fun dp(ctx: Context, v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), ctx.resources.displayMetrics).toInt()

    fun card(ctx: Context, pad: Int = 14): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        val p = dp(ctx, pad)
        setPadding(p, p, p, p)
        background = GradientDrawable().apply {
            setColor(PANEL)
            cornerRadius = dp(ctx, 12).toFloat()
            setStroke(dp(ctx, 1), LINE)
        }
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
            bottomMargin = dp(ctx, 10)
        }
    }

    fun heading(ctx: Context, title: String, sub: String = ""): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(0, 0, 0, dp(ctx, 8))
        addView(TextView(ctx).apply {
            text = title.uppercase()
            setTextColor(ACCENT)
            typeface = Typeface.MONOSPACE
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        })
        if (sub.isNotBlank()) {
            addView(TextView(ctx).apply {
                text = sub
                setTextColor(DIM)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            })
        }
    }

    fun pillButton(ctx: Context, label: String, active: Boolean = false, onClick: () -> Unit): Button = Button(ctx).apply {
        text = label
        isAllCaps = false
        typeface = Typeface.MONOSPACE
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        setTextColor(if (active) BG else INK)
        background = GradientDrawable().apply {
            setColor(if (active) ACCENT else PANEL)
            cornerRadius = dp(ctx, 8).toFloat()
            setStroke(dp(ctx, 1), if (active) ACCENT else LINE)
        }
        setPadding(dp(ctx, 12), dp(ctx, 6), dp(ctx, 12), dp(ctx, 6))
        minHeight = dp(ctx, 36)
        minimumHeight = dp(ctx, 36)
        setOnClickListener { onClick() }
    }

    fun toggleRow(ctx: Context, label: String, hint: String, checked: Boolean, onChange: (Boolean) -> Unit): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(0, dp(ctx, 6), 0, dp(ctx, 6))
        val textCol = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            addView(TextView(ctx).apply { text = label; setTextColor(INK); setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f) })
            if (hint.isNotBlank()) addView(TextView(ctx).apply { text = hint; setTextColor(DIM); setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f) })
        }
        val sw = Switch(ctx).apply {
            isChecked = checked
            setOnCheckedChangeListener { _, v -> onChange(v) }
        }
        addView(textCol); addView(sw)
    }

    fun monoText(ctx: Context, text: String, color: Int = INK, sp: Float = 12f): TextView = TextView(ctx).apply {
        this.text = text
        setTextColor(color)
        typeface = Typeface.MONOSPACE
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
    }
}
