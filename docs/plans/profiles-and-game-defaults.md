# Profiles and game defaults

Current behavior:

- `chrome.storage.local` is live durable authority. Chrome Sync backs up profiles,
  globals, and global/game defaults only.
- Complete `seenGames` registry data — product names, images, and history — stays
  local and never enters Sync.
- Sync backup is best-effort and capped at 24 KiB decoded payload so index-last
  publishing can hold both old and new generations under Chrome's total quota.
  Larger configurations remain local-only.
- Service worker serializes validated durable mutations. UI and content callers
  receive acknowledgement, then reread worker authority.
- Profile resolution is per injected frame/document. Explicit overlay selection
  survives same-document navigation and resets on a full reload.
- `chrome.storage.session` records tab/frame resolution only; it is not durable.
- Settings keep explicit staged saves. Popup aim sliders update local UI at once
  and coalesce high-frequency worker mutations by profile and field.
- Runtime-native controller suppression is document-local. Cross-frame runtime
  ownership remains deferred.
- Bahnschrift prefers live Xbox-hosted font data with installed/system fallback.

Verification plan: [`../../.rpiv/artifacts/plans/profiles-hardening-and-maintainability.md`](../../.rpiv/artifacts/plans/profiles-hardening-and-maintainability.md).
