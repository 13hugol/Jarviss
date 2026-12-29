package com.hugol.jarvisphone

import android.content.Intent
import android.speech.RecognitionService
import android.speech.SpeechRecognizer

/**
 * Minimal RecognitionService required by Android's VoiceInteractionServiceInfo so that
 * AssistantRoleBehavior qualifies JarvisVoiceInteractionService as the active Digital Assistant
 * (otherwise Android logs "unqualified voice interaction service" and settings show "None").
 *
 * Jarvis streams audio directly to Gemini Live inside JarvisVoiceInteractionSession; external
 * SpeechRecognizer callers receive an immediate error instead of hanging on an unused recognizer.
 */
class JarvisRecognitionService : RecognitionService() {
    override fun onStartListening(recognizerIntent: Intent?, listener: Callback?) {
        runCatching { listener?.error(SpeechRecognizer.ERROR_CLIENT) }
    }

    override fun onCancel(listener: Callback?) {
        // Stateless: nothing running to cancel.
    }

    override fun onStopListening(listener: Callback?) {
        // Stateless: nothing running to stop.
    }
}
