# Fork Maintenance

This fork is upstream Learn Harness plus the additions below.
Use this page to check that each addition survives an upstream merge, or to apply it again.

- Upstream: <https://github.com/amosblomqvist/learnharness>, as the `upstream` remote.
- Last merged upstream: `v0.9.2` at `99b94760`, merged in `d0d71ffa`.
- Notes on earlier merges and validation runs are in this file's history, up to `c1ec94b3`.

## Our Additions

To list the commits behind an addition, pass its paths to `git log --oneline --no-merges upstream/main..main -- <paths>`.

| Addition | What to keep | Main paths | Commits |
| --- | --- | --- | --- |
| Headless hosting | Standalone Linux image. State, auth and sources stay in separate folders. Health route. The exact `LH_PUBLIC_ORIGIN` and `LH_ALLOWED_HOSTS` checks. ChatGPT sign-in finishes from a remote browser. | `Dockerfile`, `.dockerignore`, `next.config.ts`, `scripts/build-server.mjs`, `docs/headless.md`, `src/server/desktop-access.ts`, `app/api/health/`, `tests/headless-origin.test.ts` | `2a646533`, `6ae01bd1`, `a89260b1` |
| Study folder confinement | On a headless server, file tools and PDF figures stay inside the study folder and never fall back to home. Session search and SQL read only the site's own `LH_DATA_DIR/chats`. | `src/agent/tools/fs-shared.ts`, `src/agent/tools/pdf-figure.ts`, `src/store/chats.ts`, `src/server/session-query/`, `tests/headless-sources.test.ts`, `tests/session-query-store.test.ts`, `tests/provider-service.test.ts` | `2a646533`, `6ae01bd1`, `c31c888f`, `e65f3ff2` |
| Shutdown | Cleanup is registered before the catalogue and plugins. It closes notification streams and cancels provider requests, and stops Antigravity sessions, Parakeet workers, downloads and session queries. | `instrumentation.ts`, `src/server/shutdown.ts`, `src/server/session-query/runtime.ts`, `tests/session-query-runtime.test.ts`, `src/agent/antigravity/shutdown.ts`, `scripts/smoke-shutdown-runtime.mjs`, `electron/chatgpt.cjs`, `tests/shutdown-resources.test.ts`, `tests/acp-client-shutdown.test.ts` | `bc1206d9`, `b6fc385b`, `c1ec94b3`, `f4b8695f` |
| Shared provider service | One container holds the subscription sign-ins and the Claude Code sign-in for both sites. The secondary reads the primary's keys, models, Claude Code and Antigravity switches, custom endpoints and dictation settings, and refuses changes to them. Only the dictation language is per site. | `src/provider-service/`, `src/server/provider-service-client.ts`, `src/server/shared-providers.ts`, `src/core/provider-role.ts`, `src/agent/claude-code/remote.ts`, `src/store/settings.ts`, `components/dictation.tsx`, `src/server/batch-stt.ts`, `tests/batch-stt.test.ts`, `scripts/build-provider-service.mjs`, `tests/provider-service.test.ts` | `9a375702`, `bbffcad8`, `a8273cf1`, `a883b57b`, `171ab180`, `a86c2828`, `e65f3ff2` |
| Prompt caching and compaction | Session Stats shows cold cache turns and their cost. Idle cache warming and idle compaction. Optional size-triggered compaction that reuses the cached prefix. A failed reply is never warmed. | `src/server/cache-idle.ts`, `src/server/last-request.ts`, `src/server/compaction.ts`, `src/core/compaction.ts`, `src/server/chat-handler.ts`, `components/stats-bar.tsx`, `docs/compaction-accounting.md`, `tests/cache-idle.test.ts`, `tests/compaction-prefix.test.ts` | `816e02c4`, `659835cf`, `41221c5d`, `79f3a954` and earlier ones the command above lists |
| Keyboard | Browser defaults: Close Right Panel Tab `alt+w` (desktop `mod+w`), New Session `mod+shift+o`, Toggle All Your Thinking `alt+t`, Toggle All Why `alt+y` (`mod+y` stays redo). A saved override beats another action's default. Ctrl, ⌘ and Alt chords are claimed after the typing guard. Close Right Panel Tab requires tab focus. AltGr typing is left alone. Settings refuses clashes and the editing chords. | `src/core/keyboard.ts`, `components/keyboard-shortcuts.tsx`, `components/settings/keyboard-section.tsx`, `docs/keyboard.md`, `tests/keyboard-layout.test.ts`, `tests/keyboard-interaction-routing.test.tsx` | `3d2f9b23`, `8f83c888`, `7c3eeab6`, `66deee07`, `a5cd996d`, `f6a46462` |
| Phone layout | Browser sidebar is a drawer below 928 px; panels go full screen below 640 px. Enter adds a new line on touch keyboards. Cite and Ask appear after touch selection. Long-press graph menus. Pinch zoom on plans, diagrams and images. Home screen install. `.lh-electron` is set in the server HTML so Electron never gets phone CSS. | `app/layout.tsx`, `app/manifest.ts`, `app/globals.css`, `public/icons/`, `components/sidebar.tsx`, `components/field-enter.ts`, `components/composer.tsx`, `components/side-thread.tsx`, `components/plan-block.tsx`, `components/selection-actions.ts`, `components/use-pan-zoom.ts`, `components/anchored-popup-placement.ts`, `tests/phone-layout.test.ts`, `scripts/smoke-right-panel.mjs` | `753730fb` to `01fbdddd`, `3a17dc5f` |
| Writing and wording | Shared writing guidance at the model boundary for every agent request: Australian English, ordinary phrasing, APA hyphenation. APA Title Case for titles, labels, buttons and Settings rows. Owner wordmark beside the logo. Reduced motion. | `src/agent/writing-guidance.ts`, `src/agent/models.ts`, `src/agent/app-agent.ts`, `src/agent/teacher-agent.ts`, `components/owner-wordmark.tsx`, `components/settings/`, built-in prompts, `tests/writing-guidance.test.ts`, `scripts/smoke-opening-prompt.mjs` | `2a646533`, `14a61eb8`, `f1baed77`, `d7c81198`, `13f000f7` |

## Updating From Upstream

1. Start from a clean `main` and fetch: `git fetch upstream --tags`.
2. Review what's new: `git log --oneline main..upstream/main` and `git diff --stat main...upstream/main`.
3. Merge on a branch with `git merge --no-ff --no-commit upstream/main`, or merge a release tag.
4. Resolve conflicts by landmark, not by taking a whole file from either side. Keep upstream behaviour and apply our additions around it.
5. Work through the table: each addition's tests should still pass. Check new upstream model paths, prompts and file reads for the writing guidance and study folder confinement, and new text for our casing.
6. Keep the merge commit separate from later fixes, then update the last merged commit at the top of this page.

Qualify on Linux before deploying: archive the source with `git -c core.autocrlf=false archive`, then run the full suite, the build and the image checks in [Headless Docker Server](headless.md#build-and-run).
Some Antigravity, file-mode and symlink tests fail only on Windows.
