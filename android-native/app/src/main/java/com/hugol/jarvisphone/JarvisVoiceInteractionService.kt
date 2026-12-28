package com.hugol.jarvisphone

import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import com.hugol.jarvisphone.ui.LedAvatarView
import org.json.JSONObject

/** True Android Default Digital Assistant service: instant translucent popup sheet over any app (<120 ms). */
class JarvisVoiceInteractionService : VoiceInteractionService()

class JarvisVoiceInteractionSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle?): VoiceInteractionSession = JarvisVoiceInteractionSession(this)
}

class JarvisVoiceInteractionSession(private val ctx: Context) : VoiceInteractionSession(ctx), JarvisCoreBridge.Listener {
    private var orb: LedAvatarView? = null
    private var statusTv: TextView? = null
    private var captionTv: TextView? = null

    override fun onCreateContentView(): View {
        val dp = { v: Int -> TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), ctx.resources.displayMetrics).toInt() }
        val card = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(20), dp(18), dp(20), dp(22))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#EE08171A"))
                cornerRadius = dp(24).toFloat()
                setStroke(dp(1), Color.parseColor("#5CE1B8"))
            }
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                setMargins(dp(12), dp(8), dp(12), dp(16))
            }
        }
        orb = LedAvatarView(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(dp(72), dp(72))
        }
        statusTv = TextView(ctx).apply {
            text = "Listening…"
            setTextColor(Color.parseColor("#5CE1B8"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(0, dp(6), 0, dp(4))
        }
        captionTv = TextView(ctx).apply {
            text = ""
            setTextColor(Color.parseColor("#E6F5F0"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            gravity = Gravity.CENTER
        }
        card.addView(orb)
        card.addView(statusTv)
        card.addView(captionTv)
        return LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.BOTTOM
            addView(card)
        }
    }

    override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        JarvisCoreBridge.ensureInit(ctx)
        JarvisCoreBridge.addListener(this)
        val key = SecretStore.get(ctx, "gemini_api_key")
        if (key.isNotBlank()) JarvisCoreBridge.startLive(ctx, key)
        else statusTv?.text = "Add Gemini key in Jarvis first"
    }

    override fun onHide() {
        JarvisCoreBridge.removeListener(this)
        if (JarvisCoreBridge.isLiveActive) JarvisCoreBridge.hangUp()
        super.onHide()
    }

    override fun onEvent(kind: String, payload: JSONObject) {
        when (kind) {
            "status" -> { statusTv?.text = payload.optString("text", "Listening…"); orb?.setState(payload.optString("state", "listening")) }
            "caption" -> captionTv?.text = payload.optString("text")
            "error" -> { statusTv?.text = payload.optString("message"); orb?.setState("error") }
            "closed" -> hide()
        }
    }
}
