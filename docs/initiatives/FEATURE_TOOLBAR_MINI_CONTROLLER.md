# Feature: Cross-Platform Toolbar Mini Controller

**Status:** Planned initiative — proposed **Phase 1 in v0.6.x** (native tray quick-controls & device picker) and **Phase 2 in v0.7** (anchored toolbar popover & pinnable Mini-HUD). Leaves `v0.5.1` and `v0.6` Audio Centre release gates unchanged.

## Problem statement

Today, starting or stopping a recording, muting a source, or switching microphones/loopback devices requires bringing the full AvaNevis window to the foreground. The system tray (`src/main/recording-presence-service.js`) already reflects authoritative capture state (elapsed time, mute status, macOS menu-bar `REC` badge, Windows taskbar overlay, Linux SNI icon), but its menu is passive: it only offers **Show AvaNevis** and **Quit AvaNevis**.

When a user is already in a call, screen-sharing, or taking notes in another app, pulling up a full Electron window just to switch headsets, mute desktop audio, drop a timestamp marker, or hit **Record** / **Stop** breaks focus—and risks exposing their recording History during a screen share.

## Goals & user experience

1. **Zero-window-focus recording control** across **macOS** (menu bar), **Windows** (system tray / taskbar overflow), and **Linux** (StatusNotifierItem panel + Wayland-friendly Mini-HUD).
2. **Fast device & mode switching** without opening the main window: select Microphone, Desktop Audio source, and Capture Mode (`Mic + Desktop`, `Mic only`, `Desktop only`), staying 100% synchronized with the main window.
3. **Live session controls**: Start, Stop, Discard (with confirmation), independent Mic / Desktop live mute (reusing `H-17` `set-recording-source-mute`), and a one-click **Mark moment** button once `v0.6` timestamp markers land.
4. **Screen-share friendly**: Keep History, transcripts, and Chat out of sight while controlling capture.
5. **Honest platform ergonomics**: Embrace each OS's native toolbar model instead of fighting Wayland or SNI limitations with broken popovers.

## Architecture constraints & codebase grounding

- **Single source of truth for capture state:** `src/main/recorder-service.js` remains the sole owner of capture lifecycle (`idle` / `starting` / `recording` / `stopping` / `cancelling`), session IDs, mute state, power-save blocking, and stop/discard mutual exclusion (see [recording contract](../development/contracts/recording.md)).
- **Main-owned capture preferences (prerequisite):** Today, selected mic/desktop devices, capture mode, and default language are largely held in renderer `localStorage` (`src/renderer/app.js`) and passed into `start-recording`. To let the toolbar start a recording while the main window is closed to tray or minimized, introduce a small main-owned preferences store (e.g., `src/main/capture-prefs-store.js`, persisted atomically in `userData`) synced bidirectionally with the renderer.
- **Linux device IDs are opaque strings:** Never `parseInt()` device IDs from `src/main/device-ipc.js`; preserve exact Pulse/PipeWire source names and unplugged-port filtering.
- **Linux SNI & Wayland reality:**
  - `probeLinuxStatusNotifierWatcher()` already skips `Tray` creation when `org.kde.StatusNotifierWatcher` is absent (avoiding invisible trays).
  - Under native **Wayland** (Hyprland on Omarchy/CachyOS, GNOME, KDE), `tray.getBounds()` returns `{ x: 0, y: 0, width: 0, height: 0 }` and `BrowserWindow.setPosition()` is a no-op because compositors control window placement.
  - Therefore, a macOS/Windows-style pixel-anchored tray popover **cannot** be assumed on Linux Wayland.
- **macOS tray icon rule:** Preserve `setTemplateImage(false)` *before* `setImage()` for saturated recording icons (see [packaging contract](../development/contracts/packaging.md)).
- **Zero-network & Store parity:** Must work identically in Direct builds (NSIS, DMG, AppImage, pacman, deb) and Store/sandboxed builds (Microsoft Store MSIX, Flathub Flatpak, future MAS) with zero new native dependencies and zero outbound network calls.

## Recommended two-tier design

Rather than forcing one fragile window pattern onto three different desktop shells, use a **two-tier architecture** where Tier 1 works reliably everywhere and Tier 2 adds a rich visual controller cleanly per platform:

### Tier 1 — Native Toolbar / Tray Quick-Controls (macOS, Windows, Linux SNI)

Extend `src/main/recording-presence-service.js` so the native tray menu (`Menu.buildFromTemplate` / `DBusMenu` on Linux) becomes a complete, low-friction controller:

- **Idle state:**
  - `Start Recording` (primary action using saved capture mode & devices)
  - `Capture Mode` submenu (`Mic + Desktop`, `Mic only`, `Desktop only` — radio items)
  - `Microphone` submenu (radio list from `device-ipc.js` + `Refresh Devices`)
  - `Desktop Audio` submenu (radio list from `device-ipc.js`, disabled/annotated when `Mic only` or on macOS CoreAudio tap where system audio is tap-based)
  - Separator → `Open Mini Controller` (Phase 2), `Show AvaNevis`, `Quit AvaNevis`
- **Recording state:**
  - Live status header (`Recording · 14:22` — disabled info row)
  - `Stop & Save Recording`
  - `Mark Moment` (added with `v0.6` markers)
  - `Mute Microphone` / `Unmute Microphone` (checkbox/toggle, calls `recorder-service` live mute)
  - `Mute Desktop Audio` / `Unmute Desktop Audio` (checkbox/toggle, hidden/disabled if mic-only or degraded)
  - `Discard Recording…` (routes through safe confirmation so a misclick never silently destroys a long session)
  - Separator → `Open Mini Controller` (Phase 2), `Show AvaNevis`, `Quit AvaNevis`
- **Device refresh discipline:** Never block menu opening on a slow Python audio probe. Cache the last known device list in main, refresh asynchronously on `menu-will-show` (macOS/Windows) or on explicit `Refresh Devices` / main-window device refresh (Linux `DBusMenu` rebuilds cleanly when the cached list updates).

### Tier 2 — Rich Toolbar Popover & Pinnable Mini-HUD

Add a lightweight secondary `BrowserWindow` (`src/renderer/mini-controller.html` + `mini-controller.js`, sharing the obsidian dark theme and `preload.js` scoped IPC surface):

- **Compact card (~310 × 360 px, collapsible to a ~260 × 52 px "Recording Pill"):**
  - Live dual-channel mini level bars (throttled rAF from existing `recording-levels` events; zero extra Python overhead).
  - Elapsed clock + state pill + primary **Start / Stop** button.
  - One-click **Mic Mute**, **Desktop Mute**, and **Mark Moment** buttons.
  - Compact **Capture Mode** segmented toggle + **Microphone** and **Desktop Audio** dropdowns (locked while recording, matching the main window's invariant that devices do not hot-swap mid-spool).
  - **Pin / Tear-off toggle** (converts the popover into an always-on-top compact floating pill during a call) and **Open Full App** button.
- **Per-platform presentation:**
  - **macOS (Menu Bar):** Left-click tray icon toggles the anchored popover directly below `tray.getBounds()`, clamped to `screen.getDisplayMatching(bounds).workArea`, with `blur` auto-hide (unless pinned). Right-click opens the Tier 1 native menu.
  - **Windows (Taskbar Tray):** Left-click tray icon toggles the anchored flyout above/beside the taskbar (handling bottom/top/left/right taskbar edges and per-monitor DPI scaling via `screen.getDisplayMatching()`), with `blur` auto-hide (unless pinned). Right-click opens the Tier 1 native menu.
  - **Linux (Wayland / Hyprland / X11):**
    - Left/right-click on the SNI icon continues to drive the reliable **Tier 1 `DBusMenu`** (never broken by Wayland zero-bounds).
    - Clicking **Open Mini Controller** in the tray menu—or pressing an optional user-configured **global/compositor shortcut**—opens the **Pinnable Mini-HUD** as a compact floating window with a distinct WM class/title (`AvaNevis Mini Controller`) so Hyprland/Omarchy/CachyOS users can float, pin, or corner-snap it cleanly via compositor rules.
    - Works even on Linux sessions *without* an SNI tray watcher!

## Creative & exploratory ideas (optional follow-ups)

- **Smart "Compact Pill" auto-collapse:** When you click Start inside the 310 × 360 px popover and pin it, it smoothly shrinks to a tiny unobtrusive `● 04:12 | Mic | Desk | Bookmark | Stop` bar that stays out of the way of slides or code.
- **Pre-flight Mic Signal Dot in the Mini Controller:** A tiny 2-second passive signal indicator (or reusing `Test mic` from `v0.5.0`) so you can verify your headset isn't hardware-muted before hitting Record from the toolbar.
- **Linux Waybar / status-bar local integration (opt-in):** For Omarchy and CachyOS Hyprland users, optionally write a tiny atomic status JSON file in `$XDG_RUNTIME_DIR/avanevis/status.json` (or expose a read-only CLI flag `avanevis --status-json`) containing only `{ state, elapsedSec, micMuted, desktopMuted }` (never titles or transcript text). Users can drop a 5-line `custom/avanevis` Waybar module to see live recording status right in their top bar and click to toggle!
- **Global Push-to-Bookmark / Toggle-Record shortcut:** Opt-in, disabled by default (to avoid grabbing keys globally or colliding with Wayland global-shortcut portals).

## Complexity & risk assessment

| Dimension | Phase 1 (Tier 1 Native Tray) | Phase 2 (Tier 2 Popover + Mini-HUD) |
| --- | --- | --- |
| **Engineering complexity** | **Low–Medium** (main-owned capture prefs sync + dynamic tray menu) | **Medium** (secondary `BrowserWindow`, multi-monitor/DPI anchoring, blur/pin lifecycle, Wayland floating HUD) |
| **Platform risk** | Low — uses existing Electron `Tray` + `Menu` across all 3 OSes | Medium — macOS Spaces/fullscreen behavior, Windows taskbar overflow/DPI, Linux Wayland focus/pin rules |
| **Store / Sandbox impact** | None — 100% compatible with MSIX, Flatpak, DMG, AppImage | None — standard Electron `BrowserWindow`, zero new entitlements or network ports |
| **Privacy / Security impact** | None — local IPC only; no new disk or network surfaces | Low — ensure `mini-controller` uses the same `contextIsolation: true`, `sandbox: true`, `spellcheck: false`, and strict preload surface |

## Phased delivery plan & roadmap placement

- **Why `v0.6.x` → `v0.7` (not `v0.5.1`):** `v0.5.1` is focused on onboarding, UX polish, store submissions, and runtime/CUDA maintenance. `v0.6` is focused on Audio Centre (waveform editing, splitting, and live timestamp markers).
- **Phase 1 (`v0.6.x` — fast-follow or late `v0.6` slice if Audio Centre finishes ahead of schedule):**
  1. Introduce main-owned `src/main/capture-prefs-store.js` synced with `src/renderer/app.js` via `src/preload.js`.
  2. Extend `src/main/recording-presence-service.js` with Start/Stop/Discard, live Mic/Desktop mute toggles, Capture Mode submenu, and cached Microphone/Desktop device radio submenus (preserving opaque Linux device IDs).
  3. Add unit/contract tests (`tests/js/recording-presence-service.test.js`, `tests/js/capture-prefs-store.test.js`).
- **Phase 2 (`v0.7` — alongside reversible edits & cleanup):**
  1. Build `src/renderer/mini-controller.html` / `src/renderer/mini-controller.js` and `src/main/mini-controller-window.js`.
  2. Implement macOS/Windows `tray.getBounds()` + multi-monitor DPI anchoring, blur-to-hide, and tear-off pin mode; implement Linux Wayland floating Mini-HUD with explicit WM title/class.
  3. Wire live mini level bars, device pickers, mute buttons, and `v0.6` **Mark Moment** button.
  4. Verify on macOS Apple Silicon (notched & multi-monitor), Windows 11 (Direct + MSIX, HiDPI 125%/150%), and Linux Omarchy/CachyOS Hyprland + Waybar.

## Acceptance criteria

- Starting, muting, bookmarking, stopping, and discarding a recording from the toolbar produces identical spools, metadata, recovery handoffs, and History entries to starting from the main window.
- Switching Mic, Desktop Audio, or Capture Mode in the toolbar immediately updates the main window (and vice versa), including across restarts.
- Linux opaque Pulse/PipeWire device IDs round-trip untouched; sessions without `StatusNotifierWatcher` degrade cleanly without invisible trays.
- Popover never renders off-screen on multi-monitor or high-DPI macOS/Windows setups, and never steals focus or breaks screen-sharing unexpectedly when pinned.
- Zero new outbound network connections in idle or active capture.

---

**Last Updated:** December 15, 2026
