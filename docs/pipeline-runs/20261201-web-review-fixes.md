# Pipeline run: 2026-12-01 web review fixes

- Date: 2026-12-01 (Asia/Shanghai)
- Repo: https://github.com/ChisaAlter/ChisaBot
- Baseline: main `413d56c` / the live web chat on v0.1.207
- Source: read-only review evidence kept outside this public repository.
- Rule: one backlog item per PR. Do not merge or deploy without explicit owner approval.

## Requirement ids

| ID | Title | Status | PR |
|----|-------|--------|-----|
| CB-149 | Restore 1:1 assistant bubbles; composer and back-to-bottom must not cover messages; load-earlier control must be clickable | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/641 · merge `f25e5bb` |
| CB-150 | Stopped empty reply must not leave only「已停止」with no body | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/642 · merge `8bc0a11` |
| CB-151 | Sidebar unread must open the unread thread, not `/channel/new` | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/643 · merge `7b0027b` |
| CB-152 | Assistant should answer the asked question first: no misread, no arguing first, no re-asking for a key already provided | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/644 · merge `df77255a` |
| CB-153 | A detected local CLI must not be presented as a configured / authorized agent-provider instance | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/645 · merge `88d8ac26` (+ https://github.com/ChisaAlter/ChisaBot/pull/655 · merge `a9f524d2`) |
| CB-154 | Codex custom-gateway setup must be reliable on first try: HTTPS, key, model, stdin | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/646 · merge `6e8429be` (+ https://github.com/ChisaAlter/ChisaBot/pull/655 · merge `a9f524d2`) |
| CB-155 | Tool failure recovery must explain why the step failed and give a concrete next step | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/647 · merge `0d226dcf` |
| CB-156 | Install-app / PWA banner must not long-term cover the conversation | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/648 · merge `1262a77c` |
| CB-157 | Sidebar search UI trust: keyboard highlight, visible-role filter, group chat search & deep-link anchor, off-page avatars, bot group & metadata search, debounce + AbortSignal | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/651 · merge `1b6bef24` |
| CB-158 | Unified image placeholder and degraded state machine across chat rich-previews, json-render, image tools, and attachments | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/653 · merge `4e545cdf` |
| CB-159 | Prompt starters and non-editable quote-chip trust cleanup (no raw tool names, editable prefill, no 200-char truncation) | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/652 · merge `cd0d5d35` |
| CB-160 | 1:1 DM message timestamps, zero-migration exact backfill & zero-jump footer metadata bar | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/654 · merge `6377206e` |

## Plan

1. CB-149 first, own PR, from worktree `/workspace/cb-149-bubbles` on branch `fix/cb-149-chat-bubbles-composer`.
2. After CB-149 has a PR, summarize for the owner. No merge, no deploy.
3. CB-150, CB-151, CB-152 stay queued until the owner approves the previous step or explicitly asks for parallel work.

## Status log

- 2026-12-01: Captured CB-149–CB-152 from the web review. Started CB-149 development on current main.
- 2026-12-01: Opened PR #641 for CB-149 (`fix/cb-149-chat-bubbles-composer`). Status `pr_open`. No merge, no deploy.
- 2026-12-01: CB-149 merged as `f25e5bb` via PR #641; not deployed. Started CB-150 on branch `fix/cb-150-stopped-empty-replies`; PR pending.
- 2026-12-01: Opened PR #642 for CB-150 (`fix/cb-150-stopped-empty-replies`). Status `pr_open`. No merge, no deploy.
- 2026-12-01: CB-150 merged as `8bc0a11` via PR #642; not deployed. CB-151 implementation is in progress on branch `fix/cb-151-sidebar-unread-opens-new`; PR pending.
- 2026-12-01: Opened PR #643 for CB-151 (`fix/cb-151-sidebar-unread-opens-new`). Status `pr_open`. No merge, no deploy.
- 2026-12-01: CB-151 merged as `7b0027b` via PR #643 (head `1161e4d1`); not deployed. CB-152 implementation is in progress on branch `fix/cb-152-answer-the-question`; PR pending.
- 2026-12-01: CB-152 merged as `df77255a` via PR #644 (head `7d4a5321`); not deployed. CB-153 implementation is in progress on branch `fix/cb-153-local-cli-not-configured`; PR pending.
- 2026-12-01: Opened PR #645 for CB-153 (`fix/cb-153-local-cli-not-configured`). Status `pr_open`. No merge, no deploy.

- 2026-12-01: CB-153 merged as `88d8ac26` via PR #645 (head `6a2f672`); not deployed. CB-154 implementation is in progress on branch `fix/cb-154-codex-setup`; PR #646.
- 2026-12-01: Opened PR #646 for CB-154 (`fix/cb-154-codex-setup`). Status `pr_open`. No merge, no deploy.
- 2026-12-01: CB-154 merged as `6e8429be` via PR #646 (head `ae783934`); not deployed. CB-155 implementation is in progress on branch `fix/cb-155-tool-failure-recovery`; PR #647.
- 2026-12-01: Opened PR #647 for CB-155 (`fix/cb-155-tool-failure-recovery`). Status `pr_open`. No merge, no deploy.
- 2026-12-01: CB-155 merged as `0d226dcf` via PR #647; not deployed. Opened PR #648 for CB-156 (`fix/install-app-banner-regression`). Status `pr_open`. No merge, no deploy.
- 2026-12-01: CB-156 root cause confirmed. The failed premise was that a `position: fixed` capsule plus an out-of-band `body[data-install-hint]` attribute and hand-maintained padding on `.glass-body` / sidebars would keep chat clear. A real-layout check showed the padding can work when the attribute is present, so the first wrong decision was the coupling itself: visibility, reserved space, and the banner element were three separate things, with a hard-coded gap later invalidated by the 56px top-bar layout. The fix puts the capsule in the main column's normal flow so the element that draws it is the element that reserves space. PRs #641–#647 are merge-committed and not deployed. Deploy + GitHub Release wait until all five UI-trust items are in main (owner decision 2026-12-01: no half-finished version).
- 2026-12-01: CB-156 merged as `1262a77c` via PR #648; not deployed. Opened and merged PR #651 for CB-157 (`1b6bef24`); not deployed.
- 2026-12-01: CB-158 implemented on branch `fix/cb-158-image-placeholder-state` (rebased onto `1b6bef24`, DESIGN.md §161): unified five-state image model (`image-state.ts` + `useImageLoadState`), non-dropping external Markdown image resolving skeleton & fallback cards with shared `PREVIEW_PENDING_POLL_MAX = 12` convergence cap, `img.complete` cache-hit/pre-failure race guard with resource timing check, `ImagePile` filename preservation and partial-failure note, Lightbox dragging transition fix, `json-render` `RenderImage` fallback disallowing empty Lightbox, `ImageToolCard`/`FileToolCard` `ToolTurnEndedContext` static interrupted state (`image_generate_multi`/`video_generate` added to `UNFINISHED`), and `SentAttachmentTile`/`LightboxPicture` loading skeleton & race guards. Local checks green; awaiting independent re-review before PR.
- 2026-12-02: CB-158 merged as `4e545cdf` via PR #653; not deployed. CB-159 merged as `cd0d5d35` via PR #652 (`fix/cb-159-prompt-starters-trust`); not deployed. PR #655 (`test/cb-153-154-browser-evidence`) merged as `a9f524d2`; not deployed. Opened PR #654 for CB-160 (`fix/cb-160-dm-message-timestamps`, rebased onto `a9f524d2`, DESIGN.md §162) covering shared `metadata.createdAt`, server authoritative stamping & zero-migration exact backfill, frontend sync alignment, single-clock leaf `<MessageTimestamp>`, and zero-jump `.chat-msg-footer` (`footerAnchors`). Status `pr_open`. No merge, no deploy.
- 2026-12-02: CB-160 merged as `6377206e` via PR #654; not deployed. All 12 review items (CB-149–CB-160, PRs #641–#648 / #651–#654) plus CB-153/154 narrow-viewport fix & 3-viewport browser screenshot evidence (PR #655, merge `a9f524d2`) and the macOS dual cross-arch runner pool pipeline (PR #649, merge `867be639`) are now merged into `main` (`6377206e`). Release branch `release/v0.1.208` prepared for full-stack release (Android `versionCode 388`, shell fingerprint `7314f9105596bec5`, client hash `387958bacbc218e6`, zero DB migrations), awaiting independent audit, serial host deploy, and release tag.
