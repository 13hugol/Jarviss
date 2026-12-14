<div align="center">

<img src="docs/art/jarvis-orb.gif" width="180" alt="JARVIS, a glowing orb of light that ripples as it speaks">

<h1>Jarvis</h1>

<p><strong>Talk to your computer like Jarvis.</strong></p>

<p>It sees your screen, points, draws, clicks and calls tools, all grounded in your second brain. Also now on Android as a standalone phone edition.</p>

<p>
<img alt="Platforms" src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-desktop-1f883d?style=flat-square">
<img alt="Models" src="https://img.shields.io/badge/Gemini%20%C2%B7%20Claude%20%C2%B7%20ChatGPT%20%C2%B7%20local-models-d97757?style=flat-square">
<img alt="License" src="https://img.shields.io/badge/license-AGPL--3.0-0969da?style=flat-square">
</p>

<p>⭐ Star it · <a href="https://www.skool.com/erictech">Join the community →</a></p>

<p>🎤 DevFest Vancouver 2026 talk: <a href="slides/Gemini%20Live%20Agents.pdf"><strong>Gemini Live Agents slides (PDF)</strong></a> · <a href="slides/">deck folder</a></p>

<p><a href="#install">Install</a> · <a href="#android-standalone-phone-edition">Android</a> · <a href="#how-it-works">How it works</a> · <a href="#second-brain">Second brain</a> · <a href="#models">Models</a> · <a href="#safety">Safety</a></p>

</div>

## Install

The one-liners below install the latest **upstream** release (EricTechPro/jarvis). For this fork's additions (Android, stealth mode, OpenCode parent), build from source below.

macOS and Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/EricTechPro/jarvis/main/get.sh | bash
```

Windows (PowerShell):

```powershell
curl.exe -fsSL https://raw.githubusercontent.com/EricTechPro/jarvis/main/get.ps1 | powershell -NoProfile -ExecutionPolicy Bypass -Command -
```

Build from source instead:

```bash
git clone https://github.com/13hugol/Jarviss.git
cd Jarviss/showcase/tauri
(cd sidecar && npm ci && npm test)
./build.sh
```

- Needs Rust, Node.js 22+, [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)
- Windows: run `build.sh` in Git Bash (not PowerShell); in PowerShell use `npm.cmd`/`npx.cmd` instead of `npm`/`npx` (execution policy blocks the `.ps1` shims). The WebView2 runtime must be installed
- Android APK only: JDK 21 + Android SDK 35 — see [`android/`](android/README.md)

### Arch Linux (pacman package)

Releases carry a native Arch package, `Jarvis-linux-x64.pkg.tar.zst`:

```bash
sudo pacman -U Jarvis-linux-x64.pkg.tar.zst  # from the release assets, or via get.sh below
```

Or build it from source with [`packaging/arch/PKGBUILD`](packaging/arch/PKGBUILD) (`cd packaging/arch && makepkg -si`; needs `dpkg`, Rust, Node, `webkit2gtk-4.1`). Runtime deps: `webkit2gtk-4.1`, `gtk3`, `libappindicator-gtk3`, `alsa-lib`, `xdg-utils`, `libsecret`. For screenshots on Wayland, add `xdg-desktop-portal` plus a backend (`-gtk`, `-gnome`, `-kde` or `-wlr`); on Wayland there are no global hotkeys, so bind your compositor shortcut to `jarvis --talk`. The one-line installer above detects Arch and prefers this package.

### Android (standalone phone edition)

[`android/`](android/README.md) is a standalone Jarvis for Android — Gemini Live voice on the phone itself (no PC needed): talk, hear replies, captions, camera vision, phone-screen sharing, and on-phone control (open apps, read the screen, tap, type) when you switch control on in Android Settings. Build the debug APK from that folder (needs JDK 21 + Android SDK 35); the same web app also installs from Chrome as a web app.

### What this fork adds

- **Gemini 4 Live, fully wired**: `gemini-4-live` is the default Live model, with explicit turn coverage, thinking levels (Minimal/Low/Medium/High), VAD tuning (`liveVad`), session resumption, and a mic gate that silences speaker bleed and steady room noise while keeping barge-in.
- **Proactive video**: the opt-in continuous screen feed (1 fps, high media resolution) with proactivity enabled on Gemini 4 Live; Windows screenshots now capture the full virtual desktop (every monitor in one frame).
- **Stealth mode** (Settings → Speaking): proactive feed forced on, actions auto-approved with no prompts — hard safety blocks still refuse, and every tool decision leaves a tiny trace in the log.
- **OpenCode parent**: hand big jobs to a headless OpenCode parent (`delegate_opencode`, off unless you switch it on): any model/agent/variant, attached files, session follow-ups and forks, git worktrees, status/cancel, results back as news.
- **Windows fixes**: the safety suite no longer aborts on symlink-less Windows, and a from-source build gets working Live screen capture on Windows.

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

## Shortcuts

```md
# shortcuts.md

talk       ⌃ + ⌥        Ctrl + Alt
highlight  ⌃ + ⌘        (Mac: hold and circle)
type       ⌥ + ⌘        Ctrl + Shift
show       ⌃ + ⌥ + S    Ctrl + Shift + S
```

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

## Safety

Risky things start off. Defaults:

```jsonc
// Change them in the panel. Fixed rules can't be turned off.
{
  "allowActions": false, // file edits, commands, app control
  "skipAllow":    false, // risky steps ask you first
  "rawReadOnly":  true,  // fixed: _raw is never written
  "telemetry":    false  // fixed: nothing goes to the developer
}
```

- Data goes only to the model you pick ([PRIVACY.md](PRIVACY.md))
- Stealth mode skips the ask-first step only: Block-level safety rules (secrets, read-only `_raw`, dangerous commands) still stop actions, and each acted tool call is traced in the log
- The OpenCode parent runs with full OpenCode permissions (`--auto`) in its chosen folder; it only starts when the parent toggle and Allow actions are both on

## Settings

- Starters to copy into `~/Jarvis/Data/settings.json` (keys stay in the keychain): [Classic](docs/settings.classic.example.json), [Live](docs/settings.live.example.json)

---

## Credits

- Based on [Roamies](https://github.com/KenKaiii/Roamies) by Ken Kai
- Agent: Ken Kai's [gg-framework](https://github.com/KenKaiii/gg-framework)
- Modified by Eric Tech, 2026-11-22: renamed, second brain, updater off
- Fork additions by **Bhugol Gautam ([@13hugol](https://github.com/13hugol))**, 2026: Gemini 4 Live thinking levels, turn coverage and VAD tuning, proactive video end to end on Windows, stealth mode with decision tracing, the OpenCode parent delegate, full-virtual-desktop screenshots, the PC mic echo/noise gate, and the standalone Android app with on-phone control
- Maintained as [13hugol/Jarviss](https://github.com/13hugol/Jarviss)
- License: [AGPL-3.0](LICENSE). Share source if you ship changes
- Other licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

<sub>Art by Ken Kai. Not affiliated with Marvel, Disney or Valve. [Takedown request](https://github.com/EricTechPro/jarvis/issues)</sub>

<p align="center"><sub>Made by Eric Tech · Fork additions by Bhugol Gautam</sub></p>
