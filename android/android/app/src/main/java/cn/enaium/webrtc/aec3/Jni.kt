package cn.enaium.webrtc.aec3

/**
 * Pure Kotlin 1.9-compatible JNI bindings matching libwebrtc_aec3_jni.so
 * (extracted from cn.enaium.webrtc.aec3:webrtc-aec3-kmp-android:1.0.3 at Gradle build time).
 */
object Jni {
    val loaded: Boolean = try {
        System.loadLibrary("webrtc_aec3_jni")
        true
    } catch (_: UnsatisfiedLinkError) {
        false
    } catch (_: SecurityException) {
        false
    }

    external fun configCreateDefault(): Long
    external fun configDestroy(ptr: Long)
    external fun configSetDelayDefaultDelay(ptr: Long, value: Int)
    external fun configSetFilterInitialStateSeconds(ptr: Long, value: Float)
    external fun configSetFilterConservativeInitialPhase(ptr: Long, value: Boolean)
    external fun configValidate(ptr: Long): Boolean
    external fun configToJson(ptr: Long): String
    external fun configFromJson(json: String): Long

    external fun environmentCreate(): Long
    external fun environmentDestroy(ptr: Long)

    external fun factoryCreate(): Long
    external fun factoryCreateWithConfig(configPtr: Long): Long
    external fun factoryDestroy(ptr: Long)

    external fun echoControlCreate(
        factoryPtr: Long,
        envPtr: Long,
        sampleRate: Int,
        renderChannels: Int,
        captureChannels: Int
    ): Long
    external fun echoControlDestroy(ptr: Long)
    external fun echoControlAnalyzeRender(ecPtr: Long, bufferPtr: Long)
    external fun echoControlAnalyzeCapture(ecPtr: Long, bufferPtr: Long)
    external fun echoControlProcessCapture(ecPtr: Long, bufferPtr: Long, levelChange: Boolean)
    external fun echoControlGetMetrics(ecPtr: Long): DoubleArray
    external fun echoControlSetAudioBufferDelay(ecPtr: Long, delayMs: Int)

    external fun audioBufferCreate(sampleRate: Int, channels: Int): Long
    external fun audioBufferDestroy(ptr: Long)
    external fun audioBufferWriteChannel(ptr: Long, channel: Int, data: FloatArray)
    external fun audioBufferReadChannel(ptr: Long, channel: Int): FloatArray
    external fun audioBufferNumChannels(ptr: Long): Int
    external fun audioBufferSamplesPerChannel(ptr: Long): Int

    external fun version(): String
}
