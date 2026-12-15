# Feature: Chromium Browser Extension (Optional Companion)

**Status:** Planned initiative — proposed for **v0.9 (Local Integrations)** as an opt-in experimental companion (sharing the pairing, visibility, and revocation model with Local MCP), with full Chrome Web Store publication able to ship independently in **v0.9–v1.1** without blocking **v1.0**.

## Problem statement

AvaNevis's native desktop capture records *all* desktop output (Windows WASAPI loopback, macOS CoreAudio process tap, Linux PipeWire monitor). That works reliably for whole-system capture, but many users run meetings, webinars, podcasts, or lectures inside Chromium browsers (Chrome, Brave, Edge, Vivaldi, Arc, Ungoogled Chromium) and want:

1. **Clean single-tab audio isolation:** Record *only* a Google Meet, Zoom Web, Teams Web, or YouTube tab without capturing Slack pings, notification chimes, or audio from other tabs—solving per-app audio isolation across Windows, macOS, and Linux without OS-specific kernel/audio-routing hacks.
2. **Optional whole-browser or whole-desktop capture from the browser toolbar:** Start a capture straight from the browser when living in browser tabs, with an option to include the microphone or capture the whole desktop.
3. **Seamless handoff to local AvaNevis:** Stream captured audio directly into AvaNevis's local History, durable capture spools, Parakeet v3 transcription, Speakrs speaker ID, and Summaries & Chat—100% locally, with zero cloud servers.

## Capture scopes & honest Chromium API realities

Chromium's Manifest V3 (MV3) APIs have very specific capabilities and boundaries. Designing around them honestly prevents broken promises:

| Requested scope | Chromium mechanism | Capabilities & real-world limits | Recommended UX |
| --- | --- | --- | --- |
| **Specific tab** (hero feature) | `chrome.tabCapture.getMediaStreamId({ targetTabId })` + `chrome.offscreen` document | One-click capture of the active tab with **no OS screen-picker dialog**. Continues capturing cleanly even if the user switches to another tab. **Gotcha:** `tabCapture` mutes the tab by default—the offscreen document *must* pipe the stream through `AudioContext` → `destination` so the user still hears it. | Default primary mode: **"Record this tab"** (+ optional Mic toggle). |
| **Multiple tabs / "Whole browser"** | Multi-tab `tabCapture` (per-tab user invocation) **or** `getDisplayMedia` window picker | Chromium has **no single API** that cleanly isolates "all tabs in this browser process only" without capturing OS system audio. Window-level audio in `getDisplayMedia` is OS-dependent (often unavailable on macOS/Linux). Multi-tab `tabCapture` requires an explicit user gesture per tab added. | Offer **"Add another tab to session"** (combining explicitly chosen tabs in `AudioContext`) for true browser-only multi-tab capture, and label window/screen pickers honestly by OS capability. |
| **Whole desktop (optional)** | **Paired mode:** delegate to AvaNevis native desktop recorder (`recorder-service.js`).<br>**Standalone mode:** `navigator.mediaDevices.getDisplayMedia({ video: true, audio: true, systemAudio: 'include' })` (immediately discarding video track). | Browser `getDisplayMedia` requires requesting a video track to open the picker, displays a persistent Chrome "sharing your screen" banner, and has inconsistent system-audio support on macOS/Linux. Delegating to AvaNevis desktop preserves 48 kHz dual-track spools, mute gates, and recovery! | When paired with AvaNevis desktop, **"Whole desktop"** triggers AvaNevis's native recorder directly (best quality, no screen-share banner). In standalone mode, fall back to `getDisplayMedia`. |

## Architecture: Manifest V3 + Offscreen Audio + Dual Operating Modes

### 1. Extension structure (`extensions/chromium/` or companion package)

- **Minimal permissions (privacy-first & Chrome Web Store friendly):**
  - `activeTab` (never `<all_urls>` or broad host permissions—the extension cannot read page DOMs or browse history).
  - `tabCapture` (scoped to the user-invoked tab).
  - `offscreen` (required in MV3 because service workers have no DOM / `MediaRecorder` / `AudioContext`).
  - `storage` (local pairing metadata and user preferences only).
  - *No* `webRequest`, *no* `<all_urls>`, *no* remote scripts, *no* analytics.
- **Popup (`popup.html`):** Obsidian dark UI matching AvaNevis:
  - Scope selector: **This Tab** (default) · **Add Tab** · **Whole Desktop**.
  - Optional **Include Microphone** toggle (captured as a separate track when paired so AvaNevis preserves post-stop mixing and live mute!).
  - Connection badge: **Paired with AvaNevis** vs **Standalone (local file)**.
  - Live elapsed timer, mini level indicator, **Mark Moment**, **Mute Mic / Mute Tab**, **Stop & Save**, and **Discard**.
- **Offscreen Document (`offscreen.html` / `offscreen.js`):**
  - Acquires tab `MediaStream` via `getUserMedia({ audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId } } })`.
  - Immediately wires `AudioContext` passthrough (`createMediaStreamSource(stream).connect(audioCtx.destination)`) so the user never loses tab audio.
  - Streams audio chunks (e.g., 48 kHz Opus/WebM via `MediaRecorder` or PCM via `AudioWorklet`) every ~1 second so multi-hour meetings never accumulate unbounded blobs in browser RAM.
  - Closes the offscreen document cleanly (`chrome.offscreen.closeDocument()`) when capture ends.

### 2. Two operating modes

1. **Paired Mode (with local AvaNevis desktop running):**
   - Streams chunks directly into AvaNevis's durable `{stem}.capture/` spool architecture via the local bridge.
   - If the browser crashes or the tab closes mid-meeting, already-spooled audio survives on disk and flows through AvaNevis's existing `capture_recovery` flow.
   - On Stop, AvaNevis finalizes to 48 kHz Opus, saves to History, and queues local Parakeet v3 transcription just like a native recording.
2. **Standalone Fallback Mode (zero bridge required):**
   - Works even if AvaNevis desktop is closed or the user prefers not to enable the local bridge.
   - Records locally in the browser (`audio/webm;codecs=opus`) and saves a local file via `chrome.downloads` for one-click import into AvaNevis History (`audio-import-service.js`).

## Transport bridge & store-sandbox analysis (critical design decision)

How should the Chromium extension talk to the local AvaNevis desktop app across **Direct** (NSIS, DMG, AppImage, pacman, deb) and **Store/Sandboxed** (Microsoft Store MSIX, Flathub Flatpak, potential Mac App Store) builds?

### Why Chrome Native Messaging (`connectNative`) alone is not enough

- **Microsoft Store MSIX:** Virtualizes `HKCU` registry writes, so a standard Chrome installation cannot discover a Native Messaging host registered inside an MSIX container.
- **Flathub Flatpak:** Bubblewrap blocks a Flatpak browser (or Flatpak AvaNevis) from executing host binaries across sandbox boundaries without fragile `flatpak-spawn --host` overrides.
- **macOS App Sandbox:** Blocks writing Native Messaging manifest JSONs into `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/` and restricts spawning external helper binaries.
- **Payload overhead:** Native Messaging enforces a **1 MB JSON message cap**, forcing base64 encoding overhead for binary audio streams.

### Recommended transport: Opt-in Authenticated `127.0.0.1` Local WebSocket Bridge

- **Disabled by default:** Preserves AvaNevis's zero-open-port, zero-idle-network invariant. Only starts when the user explicitly toggles **Settings → Integrations → Browser Extension Bridge**.
- **Loopback-only:** Binds strictly to `127.0.0.1` (never `0.0.0.0` or LAN interfaces), using an explicit or user-configurable local port.
- **Explicit one-time pairing (shared UX with `v0.9` Local MCP):**
  1. User clicks **Pair Browser Extension** in AvaNevis Settings, which displays a short-lived 6-digit pairing code (60-second TTL).
  2. User enters the code in the extension popup; AvaNevis verifies the code and issues a random 256-bit per-extension bearer token stored in Electron `safeStorage` on desktop and `chrome.storage.local` in the extension.
  3. **Strict `Origin` enforcement:** The local WebSocket server rejects any handshake whose `Origin` header does not match `chrome-extension://<pinned-extension-id>` (plus an explicit developer-mode allowlist toggle for unpacked local builds), blocking CSRF and DNS-rebinding attacks from arbitrary websites.
  4. **One-click revocation:** Settings lists paired browser extensions with last-active timestamp and a **Revoke** button; closing or disabling the bridge immediately tears down the loopback listener.
- **Binary framing:** Streams raw binary audio frames with lightweight JSON control messages (`start`, `mute`, `marker`, `stop`, `cancel`), avoiding base64 inflation and working identically across Direct, MSIX, Flatpak, and macOS builds.
- *Optional future enhancement (Direct builds only):* A tiny Native Messaging launcher stub can optionally wake AvaNevis if closed, while keeping the authenticated loopback bridge as the universal cross-store transport.

## Creative & exploratory ideas

- **Opt-in local tab-title prefill:** When recording a specific tab, offer a visible editable title field pre-populated with the tab's title (e.g., `"Design Review — Meet"`), using only the `activeTab` metadata already granted at click time. Never scrape page DOMs, participant lists, or URLs silently; users can clear or disable title prefill in one toggle.
- **Tab-switch badge & audio-lost warning:** Show a live red `REC` badge on the extension icon with elapsed minutes, and alert the user immediately if the captured tab is closed or crashes so they know the spool was safely finalized/recovered.
- **Dual-track "Tab + Native Mic" hybrid capture:** Instead of fighting Chrome's microphone permission prompts inside an offscreen document (which can conflict with OS headset profiles), allow **Tab Audio from Extension + Microphone from AvaNevis Native Recorder** synchronized on the local spool clock—giving crisp native mic enhancement + clean isolated tab audio!
- **Browser-agnostic packaging:** Ship the exact same MV3 bundle to the **Chrome Web Store** (covers Chrome, Brave, Vivaldi, Arc, Opera), **Microsoft Edge Add-ons**, and as a signed/checksummed **unpacked `.zip` release asset** on GitHub Releases for Ungoogled Chromium / privacy-first sideloaders.

## Complexity, security & risk assessment

| Dimension | Assessment |
| --- | --- |
| **Engineering complexity** | **High** — New MV3 extension codebase + offscreen audio pipeline + binary WebSocket spool ingestion in `recorder-service.js` + pairing/revocation UI + cross-browser CI & store packaging. |
| **Security surface** | **High (must be threat-modeled before coding)** — Introduces a local `127.0.0.1` listener when enabled. Mitigated by opt-in default-off state, `127.0.0.1`-only bind, strict `Origin: chrome-extension://` pinning, one-time pairing challenge, `safeStorage` token storage, per-session size/rate bounds, and zero access to existing History/transcripts (write-only capture ingestion). |
| **Store & review risk** | **Medium–High** — Chrome Web Store scrutinizes `tabCapture` and `offscreen` permissions carefully and requires a clear privacy policy and screencast justification. Review timelines are external and unpredictable. |
| **Privacy invariant** | **Preserved** — Zero cloud processing, zero telemetry, zero `<all_urls>` host permissions, zero background listeners unless explicitly opted in. |

## Phased delivery plan & roadmap placement

- **Why `v0.9` (optional) / `v1.1` (not earlier):**
  - `v0.6`–`v0.8` focus on core local editing, cleanup, and review workflows that benefit *every* user without external store dependencies.
  - `v0.9` ("Local Integrations") is already where AvaNevis designs its explicit pairing, visible active-session indicators, and one-click revocation UI in Settings (for Local MCP). Placing the Chromium extension here lets both integrations share consistent trust and consent ergonomics.
  - Because Chrome Web Store review and browser-specific audio quirks are external risks, the extension is explicitly **non-blocking for `v1.0`**: it can ship as an opt-in companion in `v0.9` (unpacked/preview) or graduate to full Chrome Web Store distribution in `v1.1` without delaying `v1.0`.
- **Phase 1 — Standalone MV3 Prototype & Spool Format Spike:**
  1. Build `extensions/chromium/` MV3 extension supporting **Specific Tab** (`tabCapture` + `offscreen` + `AudioContext` passthrough) and standalone local `.webm`/`.opus` save.
  2. Validate long-recording stability (60+ min), tab switching, tab close handling, and zero-mute audio playback across Chrome, Brave, and Edge on Windows, macOS, and Linux.
- **Phase 2 — Authenticated Local Bridge & AvaNevis Spool Ingestion (`v0.9`):**
  1. Threat-model and implement `src/main/browser-bridge-service.js` (opt-in `127.0.0.1` WebSocket, `Origin` pinning, 6-digit pairing, `safeStorage` revocation).
  2. Ingest streamed tab audio (plus optional native mic or extension mic) directly into AvaNevis's `{stem}.capture/` spool + recovery pipeline.
  3. Add **"Whole Desktop"** delegation to AvaNevis native recorder and optional multi-tab capture.
  4. Add adversarial security tests (forged `Origin`, unauthenticated WebSocket, oversized frames, revoked token mid-stream, bridge disabled by default).
- **Phase 3 — Distribution & Store Qualification (`v0.9`–`v1.1`):**
  1. Publish privacy disclosure + permission justification and submit to Chrome Web Store (and optionally Edge Add-ons), alongside reproducible GitHub Release `.zip` assets.
  2. Qualify paired workflows against Windows Direct + MSIX, macOS notarized DMG, and Linux AppImage/Flatpak.

## Entry criteria before implementation

1. Complete a dedicated security threat model for the opt-in `127.0.0.1` bridge (CSRF, DNS rebinding, rogue local process, token revocation, DoS/disk-exhaustion bounds).
2. Confirm that enabling the bridge never violates Microsoft Store, Flathub, or macOS notarization policies and that disabling it leaves zero listening sockets.
3. Verify write-only scope: a paired browser extension can *create* a new capture session and send markers/mute/stop for *that* session only—it can never read, search, export, or delete existing History or transcripts.

---

**Last Updated:** December 15, 2026
