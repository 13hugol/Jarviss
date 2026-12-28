package com.hugol.jarvisphone.ui

import android.content.Context
import android.widget.LinearLayout
import com.hugol.jarvisphone.JarvisCoreBridge
import org.json.JSONArray
import org.json.JSONObject

/** Action Timeline screen showing recent PC & Phone tool calls with elapsed ms + Clear button. */
object TimelineScreen {
    fun build(ctx: Context, onRefresh: () -> Unit): LinearLayout {
        val snap = JarvisCoreBridge.snapshot()
        val accent = JarvisTheme.accentForLook(snap.optJSONObject("config")?.optString("look"))
        val arr = snap.optJSONArray("timeline") ?: JSONArray()

        return LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            addView(JarvisTheme.card(ctx).apply {
                val head = JarvisTheme.row(ctx, 6)
                head.addView(JarvisTheme.heading(ctx, "Action Timeline (${arr.length()})", "Recent Rust, Android & PC bridge actions", accent).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                })
                if (arr.length() > 0) {
                    head.addView(JarvisTheme.dangerBtn(ctx, "CLEAR") {
                        JarvisCoreBridge.clearTimeline()
                        onRefresh()
                    })
                }
                addView(head)
                val body = if (arr.length() == 0) {
                    "No tool actions recorded yet."
                } else {
                    (0 until minOf(arr.length(), 80)).joinToString("\n\n") { i ->
                        val o = arr.optJSONObject(i) ?: JSONObject()
                        val mark = if (o.optBoolean("ok")) "✓" else "✕"
                        val dev = o.optString("device", "phone").uppercase()
                        val act = o.optString("action")
                        val ms = o.optInt("ms")
                        val detail = o.optString("detail").take(140)
                        "$mark [$dev] $act (${ms}ms)\n  $detail"
                    }
                }
                addView(JarvisTheme.monoText(ctx, body, JarvisTheme.INK, 11f))
            })
        }
    }
}
