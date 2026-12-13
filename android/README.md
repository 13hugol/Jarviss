# Jarvis for Android (standalone phone edition)

The phone-only Jarvis: talk to Gemini Live straight from the phone — no PC needed. Mic in (16 kHz PCM), Jarvis's voice out (24 kHz), barge-in interruption, live captions, session resumption, and optional camera vision (~1 fps frames; with Proactive video on, Gemini 4 Live may speak up unprompted about what the camera sees).

This is a standalone edition: it has no desktop screen control, background agents, or OpenCode parent — those live in the desktop app. On the phone itself it has **control**: with Jarvis turned on in Android Settings → Accessibility, it can read the current screen's text, tap controls by label, type, swipe, press Back/Home, open apps, use the clipboard, check battery and notifications (with Notification access granted), and share the phone screen via MediaProjection — all as Gemini Live tools during a call. Notes saved in the app act as its on-phone second brain.

It is a Capacitor (WebView) wrapper around `www/` (built from `src/main.js`), so the same `www/` also works as an installable web app in Chrome (voice/camera only; control and screen sharing need the Android app).

## Use it

1. Install `Jarvis-phone-debug.apk` (sideload: allow installs from your browser/files app), or serve `www/` over HTTPS and use it in Chrome → Add to Home Screen.
2. Paste a Gemini API key (Google AI Studio → API keys). Tick *Remember on this phone* only if you want it saved in the app's local storage.
3. Allow microphone (and camera, only if you turn Camera vision on).
4. Tap **Connect** and talk. Type instead any time via the text box.

Settings: model (Gemini 4 Live / 3.8 Live / Live Translate), voice (preset list, or a replicated `voice_...`/`voicekey_...` id), reasoning depth, translate target language, camera + proactive video toggles.

Notes: voice/camera go to Google's Gemini Live API over the internet (data use; camera frames cost tokens). Reasoning above Minimal needs a billing-enabled Gemini key for reliable tool-style turns; Minimal is the safe default. The key is only stored on this phone.

## Build the APK

Requires JDK 21 and the Android SDK (platform 35, build-tools 35) — on this machine: `C:\Users\bhugo\Android\jdk-21`, `C:\Users\bhugo\Android\Sdk`.

```powershell
cd android
npm install
npm run build        # esbuild src/main.js -> www/app.js
npx cap sync android
$env:JAVA_HOME='C:\Users\bhugo\Android\jdk-21'
$env:ANDROID_HOME='C:\Users\bhugo\Android\Sdk'
cd android; .\gradlew.bat assembleDebug
# APK: android/app/build/outputs/apk/debug/app-debug.apk
```

`npm run sync` runs the build + `cap sync` in one step.
