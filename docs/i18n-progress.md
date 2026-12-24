# i18n Progress and Rollout Plan

This document tracks the lightweight i18n rollout for the ChisaBot web app (`app/`). The source dictionary is Simplified Chinese (`zh-CN`); English (`en`) is typed against it so missing keys fail typecheck, and `bun run check:i18n` verifies dictionary parity plus static `t("...")` / `pageHeadKey("...")` references.

## Infrastructure (done)

- `app/src/lib/i18n/index.ts`: `t(key, params)`, `useT()`, `useLocale()`, `getLocale()`, `setLocale()`, `detectLocale()`, `installLocale()`, `formatNumber()`.
- `app/src/lib/i18n/messages/zh-CN.ts` and `en.ts`: flat dot-namespaced dictionaries (476 keys each at the time of writing).
- Locale detection order: saved preference (`localStorage["chisabot.locale"]`) → browser languages (`en*` → `en`, `zh*` → `zh-CN`) → `zh-CN`.
- Persistence and `<html lang>`: `setLocale()` writes the preference and updates `document.documentElement.lang`; `installLocale()` runs at boot and syncs across tabs via `storage` events; `app/index.html` applies the saved locale before first paint.
- Settings switch: Settings → General → Language (`LanguagePreference`), registered in the settings registry and searchable in both languages.
- Intl formatting: `relative-time.ts` (`formatMessageTime`, `relativeTime`, `formatDateTime`, `formatAbsoluteTime`) and `formatNumber()` follow the active locale.
- Page titles: `pageHeadKey()` + `RouteAnnouncer` translate route titles and update `document.title` on locale change.
- Check gate: `bun run check:i18n` (part of `bun run check`) checks missing/extra/empty dictionary keys and unknown static source keys.

## Core screens covered (English)

| Area | Files |
| --- | --- |
| Sign-in | `app/src/routes/sign.tsx`, `app/src/lib/auth/client.ts` (OAuth callback errors), `sign.avatar.*` labels |
| Onboarding | `app/src/routes/_authed/onboarding.tsx`, `app/src/lib/i18n/starter-templates.ts` (starter templates and prompts) |
| Settings navigation | `app/src/components/settings/settings-sidebar.tsx`, `settings-search.tsx`, `app/src/lib/settings/i18n.ts`, `app/src/lib/settings/search.ts` (all 32 page titles/subtitles and group labels) |
| Common settings pages | General (`app/src/routes/_authed/settings/index.tsx`, `language-preference.tsx`, `busy-send-mode-preference.tsx`, `show-thinking-preference.tsx`, `privacy-mask-preference.tsx`, `standing-instructions.tsx`) and Account & data (`app/src/routes/_authed/settings/account.tsx`) |
| Chat main surface | `app/src/components/channels/conversation-view.tsx`, `app/src/routes/_authed/_app/channel/new.tsx`, composer placeholder/action/upload/dictation/template strings under `app/src/components/channels/composer/` |
| Error prompts | `app/src/lib/user-error.ts`, `ErrorCard`/`SaveBar` in `app/src/components/ui/skyglass.tsx`, not-found page, attachment upload errors |
| Shared shell | `app/src/lib/relative-time.ts`, `app/src/lib/page-title.ts`, `RouteAnnouncer`, `app/src/main.tsx` root error |

## Remaining screens (Chinese fallback for now)

These surfaces still render Chinese copy when the locale is `en`; they are the follow-up batches:

1. **Appearance settings**: `app/src/components/settings/appearance-preferences.tsx` (theme, palette, sky, wallpaper, material, optics, reading typography) and the corresponding registry items.
2. **Settings sub-pages**: help/updates/quota/notifications/devices/connected-accounts/permissions/schedules/memory/skills/composer/tasks/pages/import-history/connection/im/agent-providers/media/models/plugins/computers/workflows/share/audit/boundaries/admin pages.
3. **Chat chrome and transcript**: left rail/sidebar, account menu, channel list, transcript cards, tool/approval cards, quota warning strip, model picker, attachment strip, rejected-file reasons (`DROPPED_REASON`, `UNACCEPTED_DROP_REASON`, `tooManyStagedReason`), and remaining composer helper copy.
4. **Other routes/components**: bots roster, approvals, tasks, workflows, admin console, devices, computer panel, plugins, skills, memory, schedules, sharing, onboarding model preset picker, shortcuts dialog, startup/boot skeleton copy in `app/index.html`.
5. **Non-app surfaces**: server-side error messages (`server/src/**`), gateway login page (`deploy/public/auth-web/login.html`), PWA manifest `lang`, desktop/Android native strings.

## Adding translations

1. Add the key to `app/src/lib/i18n/messages/zh-CN.ts` (source of truth) and the matching English value to `en.ts`.
2. In React components use `const t = useT()` and `t("namespace.key", { param })`; in module-level helpers use `t("...")` (reads the active locale at call time).
3. For route titles use `pageHeadKey("page.key")`; for settings registry metadata add `settings.page.<id>.*` or `settings.item.<pageId>.<itemId>.*` keys in `app/src/lib/settings/i18n.ts` conventions.
4. Run `bun run check:i18n` (or `bun run check`) and add/extend tests in `app/tests/i18n.test.ts` / `app/tests/i18n-ui.test.tsx`.
