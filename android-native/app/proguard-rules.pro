-keep class com.hugol.jarvisphone.JarvisCoreBridge { *; }
-keepclassmembers class com.hugol.jarvisphone.JarvisCoreBridge {
    void onCoreEvent(java.lang.String, java.lang.String);
    void onCoreAudio(byte[], int);
}
