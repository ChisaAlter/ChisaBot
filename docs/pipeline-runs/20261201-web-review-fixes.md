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
| CB-153 | A detected local CLI must not be presented as a configured / authorized agent-provider instance | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/645 · merge `88d8ac26` |
| CB-154 | Codex custom-gateway setup must be reliable on first try: HTTPS, key, model, stdin | merged_no_deploy | https://github.com/ChisaAlter/ChisaBot/pull/646 · merge `6e8429be` |
| CB-155 | Tool failure recovery must explain why the step failed and give a concrete next step | pr_open | https://github.com/ChisaAlter/ChisaBot/pull/647 |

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
