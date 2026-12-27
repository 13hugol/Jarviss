<div align="center">

<img src="docs/art/jarvis-orb.gif" width="180" alt="JARVIS, a glowing orb of light that ripples as it speaks">

<h1>Jarvis</h1>

<p><strong>Talk to your computer like Jarvis.</strong></p>

<p>By <a href="https://github.com/13hugol">Bhugol Gautam</a> — a desktop companion that sees your screen, points, draws, clicks and calls tools, all grounded in your second brain. This fork goes much further: deep <strong>Gemini 4 Live</strong> integration, <strong>proactive video</strong>, a <strong>stealth mode</strong>, an <strong>OpenCode parent</strong> for big jobs, a <strong>self-improving harness</strong>, speaker-verified wake word, and a <strong>standalone Android app</strong>.</p>

<p>
<img alt="Platforms" src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux%20%C2%B7%20Android-desktop-1f883d?style=flat-square">
<img alt="Models" src="https://img.shields.io/badge/Gemini%20%C2%B7%20Claude%20%C2%B7%20ChatGPT%20%C2%B7%20local-models-d97757?style=flat-square">
<img alt="License" src="https://img.shields.io/badge/license-AGPL--3.0-0969da?style=flat-square">
</p>

<p>Built on <a href="https://github.com/EricTechPro/jarvis">Eric Tech's Jarvis</a>, itself based on <a href="https://github.com/KenKaiii/Roamies">Roamies</a> by Ken Kai. Maintained by Bhugol Gautam at <a href="https://github.com/13hugol/Jarviss">13hugol/Jarviss</a>.</p>

<p><a href="#install">Install</a> · <a href="#android-standalone-phone-edition">Android</a> · <a href="#whats-in-this-fork">What's new here</a> · <a href="#how-it-works">How it works</a> · <a href="#second-brain">Second brain</a> · <a href="#models">Models</a> · <a href="#safety">Safety</a></p>

</div>

## Install

The one-line installers below install the latest **upstream** release (EricTechPro/jarvis). For this fork's additions — Android, stealth mode, the OpenCode parent, the self-improving harness — build from source:

macOS and Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/EricTechPro/jarvis/main/get.sh | bash
```

Windows (PowerShell):

```powershell
curl.exe -fsSL https://raw.githubusercontent.com/EricTechPro/jarvis/main/get.ps1 | powershell -NoProfile -ExecutionPolicy Bypass -Command -
```

Build from source instead (this fork):

```bash
git clone https://github.com/13hugol/Jarviss.git
cd Jarviss/showcase/tauri
(cd sidecar && npm ci && npm test)
./build.sh
```

- Needs Rust, Node.js 22+, [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)
- Windows: run `build.sh` in Git Bash (not PowerShell); in PowerShell use `npm.cmd`/`npx.cmd` instead of `npm`/`npx`. The WebView2 runtime must be installed.
- Android APK only: JDK 21 + Android SDK 35 - see [`android/`](android/README.md)

### Unsigned Mac builds

Release DMGs for macOS are ad-hoc signed, not notarized, so the first launch is
blocked with "Jarvis can't be opened because Apple cannot check it for
malicious software". Open **System Settings → Privacy & Security**, scroll to
the Security section and click **Open Anyway**, then launch Jarvis again and
confirm. macOS remembers the choice per app. Builds from source signed with
your own Developer ID in the keychain are not affected.

Note: the Nus v0.2.7 Mac beta skips auto-updates and local voice; Jarvis on
Mac has both (in-app updater and the bundled Parakeet voice helper), so those
two limitations do not apply here.

### Arch Linux (pacman package)

Releases carry a native Arch package, `Jarvis-linux-x64.pkg.tar.zst`:

```bash
sudo pacman -U Jarvis-linux-x64.pkg.tar.zst
```

Or build it from source with [`packaging/arch/PKGBUILD`](packaging/arch/PKGBUILD) (`cd packaging/arch && makepkg -si`). Runtime deps: `webkit2gtk-4.1`, `gtk3`, `libappindicator-gtk3`, `alsa-lib`, `xdg-utils`, `libsecret`. For screenshots on Wayland, add `xdg-desktop-portal` plus a backend; bind `jarvis --talk` to a shortcut since Wayland has no global hotkeys. The one-line installer above detects Arch and prefers this package.

### Android (standalone phone edition)

[`android/`](android/README.md) is a standalone Jarvis for Android — Gemini Live voice on the phone itself, no PC needed: talk, hear replies, captions, camera vision, phone-screen sharing, and on-phone control (open apps, read the screen, tap, type) when you switch control on in Android Settings. Build the debug APK from that folder, or use the same web app from Chrome as an installable web app.

## What's in this fork

Everything below was added by Bhugol Gautam on top of upstream Jarvis. Upstream's core (the shell, second brain, Classic voice, background agents) is credited at the bottom.

### Gemini 4 Live, fully wired

`gemini-4-live` is the default Live model, with explicit turn coverage, session resumption with automatic reconnect, context-window compression, mid-session instruction/tool updates, input/output/interim transcription, barge-in, tool cancellation, thought summaries (never spoken), and configurable reasoning depth: **Minimal** (fast default), **Low**, **Medium**, **High**. The full 2,000+ voice catalog works, including replicated voices. Live Translate (`gemini-4-live-translate`) is built in too.

### Proactive video

With **Continuous proactive screen feed** on, Jarvis streams screen frames (up to 1 fps, high media resolution) during a Live call and may speak up, unprompted, when a meaningful screen change needs attention — Gemini 4 Live watchfulness, handled safely: background speech never gets an answer, and a direct "stay quiet" always wins. On Windows, screenshots capture the full virtual desktop (every monitor in one frame, on ask and in the feed).

### Stealth mode

Settings → Speaking → **Stealth mode**: everything on screen, the panel, the tray icon and all sound hide at once, and the pointer is the only feedback (spinning while a task runs, a listening animation while it waits for typed input, a brief tick when done). Press the stealth shortcut (Ctrl+Shift+T on Windows, Ctrl+Alt+T elsewhere) and type an instruction invisibly; it runs as a silent text turn in a Gemini 4 Live call. The mic is never used, and the hidden capture hook reads only what you type while armed. Actions are taken automatically with no approval windows, hard safety blocks (secrets, read-only `_raw`, dangerous commands) still refuse, and every tool decision leaves a tiny `stealth` trace line in the log. The proactive screen feed stays its own setting and is not forced on by stealth.

### OpenCode parent

Hand big, long-running coding jobs to a headless OpenCode parent (`delegate_opencode`), only when you switch it on — Jarvis only calls it for large multi-step work. Any model, agent or variant; attached files; session continue/fork; git worktrees; custom timeouts; persistent defaults. Results come back as news, and subagents get the same tools. The panel's **Parent jobs** section shows live cards (status, activity, result), cancel/clear/follow-up controls, and a complete new-job form.

### Animated overlay cards (`show_ui`)

Jarvis can put anything on screen beside itself in an animated card — a plan, a checklist, progress, a result — with springs, a progress bar, and tone colors, using the same live system as the agent trail cards. Parent jobs drive it automatically; `show_ui` lets Jarvis show arbitrary content whenever a visual beats only speaking.

### Self-improving harness (Hermes-style)

An opt-in learning loop after Nous Research's Hermes Agent: episodes are recorded per turn, a background reflection every few turns distils lessons into memory facts and reusable skills (through the same safety-checked stores), proposals can be gated behind approval, and a weekly curator archives stale agent-taught skills. Off by default; toggle it in Settings → Speaking.

### Voice that behaves

- **Quiet wake word**: a ~5 dB margin and AGC on wake segments, so a soft "Hey Jarvis" across the room is heard. Inside a call, addressing still requires your wake name.
- **Voice match only** (speaker-verified wake): the first few successful wakes enroll your voice (WeSpeaker embeddings, hash-checked model download), then wake phrases from other voices are ignored. Fails open on any error.
- **Mute / hold**: say "mute" or "hold" and Jarvis goes completely silent — no audio, no acknowledgement — until you say "Jarvis" again. Native Gemini Live guidance plus a local guard; no extra TTS or voice detection.
- **Extremely detailed, super obedient**: full, thorough answers by default in Classic, lite and Live, and a standing directive to follow your instructions fully and promptly — do over describe, closest allowed alternative when a safety rule blocks.

## How it works

```md
# how-it-works.md

1. Hold ⌃ + ⌥ and talk
2. Jarvis reads your notes
3. It answers out loud
4. It points, draws or clicks
```

<p align="center"><img src="docs/art/jarvis-shows-you-how.gif" width="49%" alt="Jarvis rings the button to click"> <img src="docs/art/jarvis-explains.gif" width="49%" alt="Jarvis sketches an answer on screen"></p>

## Second brain

Your notes folder is the memory.

```
your-notes/
├── AGENTS.md
├── _context/
│   └── index.md
├── _raw/
├── _research/
├── projects/
│   └── index.md
└── .agents/
```

```md
# AGENTS.md

- Read _context first
- Cite _raw, never edit it
- Put outputs in _research
```

- Every chat starts with your `AGENTS.md`
- Past conversations are searchable too (`search_chats`)

## Shortcuts

```md
# shortcuts.md

talk       ⌃ + ⌥        Ctrl + Alt
highlight  ⌃ + ⌘        (Mac: hold and circle)
type       ⌥ + ⌘        Ctrl + Shift
show       ⌃ + ⌥ + S    Ctrl + Shift + S
```

On Wayland there are no global hotkeys: bind `jarvis --talk` to a shortcut instead.

## Models

```md
# models.md

- Gemini    free key, AI Studio
- Claude    subscription
- ChatGPT   subscription
- Local     Ollama, LM Studio
```

- Free Gemini key: [AI Studio](https://aistudio.google.com/apikey)
- Local models need vision, tool calls, **32k+ context**
- Gemini 4 Live reasoning above Minimal (Low/Medium/High) needs a billing-enabled key for tool calls; on free keys they may never fire above Minimal — Minimal always works
- Live Translate uses its own model (`gemini-4-live-translate`)
- The OpenCode parent can run any model you have configured in OpenCode

## Safety

Risky things start off. Defaults:

```jsonc
// Change them in the panel. Fixed rules can't be turned off.
{
  "allowActions": false, // file edits, commands, app control
  "skipAllow":    false, // risky steps ask you first
  "rawReadOnly":  true,  // fixed: _raw is never written
  "telemetry":    false  // fixed: your files, words and keys never go to the developer
}
```

- Data goes only to the model you pick ([PRIVACY.md](PRIVACY.md))
- Anonymous usage stats (which features get used, never your files or what you type) are off unless a stats endpoint is configured (`JARVIS_STATS_URL` or `statsUrl`), and can be switched off in Settings or on the first screen of the setup guide - see [docs/stats.md](docs/stats.md)
- Stealth mode hides all UI, sound, the panel and the tray icon and skips the ask-first step; typed instructions run as silent Live text turns (no mic), hard safety blocks (secrets, read-only `_raw`, dangerous commands) still stop actions, and each tool decision leaves a `stealth` trace line in the log
- The OpenCode parent runs with full OpenCode permissions (`--auto`) in its chosen folder; it only starts when the parent toggle and Allow actions are both on
- On Android, control (accessibility) and screen sharing need your explicit Android grants; screen sharing asks permission each time

## Settings

- Starters to copy into `~/Jarvis/Data/settings.json` (keys stay in the keychain): [Classic](docs/settings.classic.example.json), [Live](docs/settings.live.example.json)

---

## Credits

- **This fork — Bhugol Gautam ([@13hugol](https://github.com/13hugol)), 2026**: Gemini 4 Live thinking levels, turn coverage and VAD tuning; proactive video end to end on Windows (including rebuilding the Windows voice helper); stealth mode with decision tracing; the OpenCode parent (any model/agent/variant, files, sessions, worktrees) with its panel UI; animated overlay cards and `show_ui`; the Hermes-style self-improving harness; full-virtual-desktop screenshots; quiet-wake sensitivity with AGC; speaker-verified wake gating; mute/hold; extremely detailed, obedient replies; the standalone Android app with on-phone control; the Arch pacman package and PKGBUILD; and the Windows build fixes that make Live work at all on this platform.
- Based on [Eric Tech's Jarvis](https://github.com/EricTechPro/jarvis) (2026-11-22): renamed from Roamies, second brain, updater off
- Based on [Roamies](https://github.com/KenKaiii/Roamies) by Ken Kai; agent framework: Ken Kai's [gg-framework](https://github.com/KenKaiii/gg-framework)
- License: [AGPL-3.0](LICENSE). Share source if you ship changes
- Other licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- Maintained as [13hugol/Jarviss](https://github.com/13hugol/Jarviss)

<sub>Art by Ken Kai. Not affiliated with Marvel, Disney or Valve. [Takedown request](https://github.com/EricTechPro/jarvis/issues)</sub>

<p align="center"><sub>Built and extended by Bhugol Gautam · Based on Jarvis by Eric Tech · Roamies by Ken Kai</sub></p>
