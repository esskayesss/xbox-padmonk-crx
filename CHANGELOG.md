# Changelog

All notable changes to padmonk are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - Unreleased

### v2 extension shell

The extension shell (everything around the virtual gamepad engine) was rebuilt.
The gamepad/aim engine, default bindings, translations, and every stored
setting, Sync backup, and import/export format are unchanged and load as-is.

#### Security & privacy

- The in-page HUD, binds overlay, and toast now live in the extension's isolated
  content-script world. Page scripts can no longer toggle padmonk, change your
  default profiles, switch profiles, or open the options page by posting
  messages: shortcuts only react to real (trusted) key presses.
- `chrome.storage.session` is no longer opened to content scripts. The per-tab
  profile you pick in the overlay is kept in that tab's memory and the popup
  asks the tab directly.
- Removed the hidden background tabs that used to refresh game names and cover
  art. Names and covers are now captured passively while you visit a game page.
- Disabled toolbar icons are no longer exposed to web pages.

#### Changed

- The page-facing script is now a small input/gamepad driver (~21 kB instead of
  ~106 kB) with no UI code, and it pauses its frame loop while padmonk is off.
- When a game takes its own pointer lock (native mouse & keyboard titles such as
  Fortnite), padmonk steps aside instead of aiming twice through the virtual pad.
- The three in-page UI surfaces share one stylesheet instead of three copies.
- Settings saves, structural profile edits, and imports apply the worker's
  committed result directly (one round trip instead of two).
- Cloud Sync backups are written as one batched chunk write plus one index
  write, abandoned chunk generations are cleaned up, and a backup interrupted by
  a service-worker shutdown is resumed on the next start.
- Mapping links keep localized (percent-encoded) game slugs.

#### Added

- Delete Profile confirmation dialog; every Options dialog now traps and
  restores keyboard focus.
- Mouse4 (forward) is handled by the back/forward guard alongside Mouse3.
- The binds overlay shows the mouse → left-stick activation input.
- Diagnostics report when padmonk is yielding to the site's own mouse & keyboard.

#### Fixed

- Reloading or updating the extension now cleanly removes the in-page UI and
  restores the page's native gamepad API instead of leaving a stale pad behind.
- macOS/Linux cursor-warp spikes no longer jerk the right stick.
- Long frame hitches (GC, tab resume) no longer stall aim; out-of-range
  sensitivity is clamped in the mapper.
- No-op edits no longer bump the stored revision; duplicated profiles get fresh
  timestamps.
- Unclassified cover art can no longer replace a known poster.
- Future-version single-profile exports report "needs a newer version" instead
  of "invalid"; combos that name their own modifier (e.g. Shift on ShiftLeft)
  are repaired on load.
- Toolbar icon and Options no longer freeze if local storage is reset.
- The options page opened from the overlay always acknowledges the request.

### Earlier unreleased work

Full rewrite of the runtime from a flat, framework-free, no-build extension into
a bundled, modular, type-safe codebase. No behavioral regressions intended — the
gamepad layout, default bindings, mapping math, and storage protocol are
preserved, including legacy per-axis diagonal behavior.

### Added

- Vitest coverage for core logic and extension-boundary contracts, including
  profiles, worker mutations, runtime transitions, and storage recovery.
- GitHub Actions checks formatting, types, tests, build output, transitive
  `dist/` verification, and unpacked Chromium smoke; built `dist/` uploads for
  failure diagnostics.
- File import/export of profiles (download/upload `.json`) in the options page,
  alongside the existing copy/paste textarea.
- Configurable toggle and show-binds combos (defaults `F8` / `F9`) replacing the
  former hardcoded keys.
- Shadow-DOM HUD and binds overlay so injected UI styles are isolated from the
  host page (and dodge page CSP for inline styles).
- Bahnschrift styling with installed/system fallback stack.
- Multiple named control profiles: each profile carries its own bindings plus
  sensitivity, smoothing, aim min/curve, invert-Y, and lock-pointer settings.
- Per-game default profiles: padmonk resolves the right profile per frame/document,
  keyed by MS Store product id.
- In-overlay profile switcher with a "save as default for this game" action and
  a navigation-triggered auto-load toast.
- Game → profile mapping table in the options page, with reset to the global
  default per game.
- Two-page Advanced Settings (Settings + Mapping) with staged saves (binds, aim,
  and globals are drafted and saved explicitly).
- Conflict-safe rebinding: every control is rebindable (including the left stick /
  WASD); reusing an input already bound in the same profile asks to confirm, and a
  collision with a global shortcut is hard-blocked.
- Multi-profile import/export bundles (export all / import all) alongside the
  existing single-profile export.
- What's-new page shown on meaningful (minor/major) version updates.

### Changed

- Full migration to TypeScript (strict) + Vite with `@crxjs/vite-plugin`, Svelte 5
  for all UI, and Tailwind v4 with a shared theme palette (no inline hex).
- Modular architecture: pure `src/core/`, isolated/MAIN-world `src/content/`,
  Svelte `src/popup/` and `src/options/`, plus shadow-DOM HUD and overlay in
  `src/ui/`.
- Registry-driven configuration: a single control registry
  (`src/core/controller-actions.ts`) is the source of truth for default
  bindings, the options page sections, the binds overlay, and the README table.
- Install from source now requires a build step; load the `dist/` build output
  as an unpacked extension rather than the repo root.
- Packaging moved from `scripts/pack.sh` to `npm run zip` (builds, then zips the
  `dist/` output to `padmonk-<version>.zip`).
- Storage source-of-truth moved from the flat `config` key to a `profiles` store;
  an existing `config` install auto-migrates into a "Default" profile on first
  read, after which the legacy `config` key is removed.
- Per-frame/document profile resolution, so each injected document resolves
  independently.
- Popup is now tab-aware.
- Left-stick diagonals retain legacy per-axis clamp: each axis reaches full
  deflection, so diagonal vector magnitude is ~1.41× cardinal magnitude.
- Overlay renamed to "padmonk Controls"; the old "Configure" entry is now
  "Advanced".

### Fixed

- `prettyInput` drift: the MAIN-world side lacked `Mouse3`/`Mouse4` labels that
  the options page had; unified into a single `labels.ts`.
- Removed the dead/unreachable toggle-capture branch (`commitCapture`); toggle and
  show-binds are captured only as combos.
- Font fallback stack keeps UI readable when a preferred Bahnschrift face is unavailable.
- Left-stick directions (WASD) are now rebindable; they were previously locked by
  a fixed-group guard.

## [1.0.0]

- Initial release: virtual Xbox controller for Xbox Cloud Gaming via the Gamepad
  API, WASD → left stick, mouse → right stick aim, remapping, sensitivity /
  smoothing / aim-curve tuning, and local-only settings.
