# Keep Capacitor plugin class and annotated methods if minification/R8 is enabled.
-keep class com.hugol.jarvisphone.JarvisDevicePlugin {
    @com.getcapacitor.PluginMethod public *;
    @com.getcapacitor.annotation.ActivityCallback public *;
    @com.getcapacitor.annotation.PermissionCallback public *;
}
