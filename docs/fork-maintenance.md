# Fork Maintenance

This fork retains the upstream application and adds headless hosting and the owner's interface and writing preferences.
Keep upstream merges separate from local feature and repair commits.
Do not replace a conflicted file wholesale with either side without checking the responsibilities below.

## Source References

- Previous upstream baseline: `3dd52110bbcbcba81645453ce0a8fdc230594c47` (0.3.9).
- Saved local changes before the 0.4.0 merge: `2a64653`.
- Upstream 0.4.0: `dc4c398d5167865b84b0ccb3ec809eb88bf8f65f`.
- Fork before the 0.6.1 merge: `14a61eb8d57946ff17ca6b26634fae6ee2012225`.
- Upstream 0.6.1: `cb25c8e49b85eed9e78315584731cad73a0118a6`.
- Fork before the 0.7.0 merge: `0ccbbab8149318fc755ec10d048afa6a9a46ec07`.
- Upstream 0.7.0: `0292b85bcce080cc685f85d174a8cb2cc553a0ad`, the commit tagged `v0.7.0`.
- Fork before the upstream main merge: `4ff0bf94deabbbfc978fe55fb32710ba3080fb09`.
- Upstream main: `91ebc9ff1aadf5cef6881384fb18c98a513d0a2f`, which contains `v0.8.0` (`0aecb368fd47d4ad679949664c581cff74f9cce2`).
- Upstream repository: <https://github.com/amosblomqvist/learnharness>.

The local `upstream` remote points to that repository.
Runtime credentials, learning data, private hostnames and deployment inventories belong outside this public repository.

## Intentional Differences

| Area | Preserve | Main References |
| --- | --- | --- |
| Writing | Australian English, APA Title Case for titles and short labels, shared unslop guidance for every agent request; preserve schemas and quotations | `src/agent/writing-guidance.ts`, `src/agent/models.ts`, built-in prompts, `tests/writing-guidance.test.ts` |
| Interface | Clearer copy, natural empty-state wrapping, aligned composer controls, owner wordmark beside the logo and reduced-motion support | `app/globals.css`, `components/composer-actions.tsx`, `components/owner-wordmark.tsx`, `components/sidebar.tsx`, render tests |
| Phone Layout | Keep the browser drawer below 928 px, full-screen panels below 640 px, touch editing, selection, menus and pinch zoom, and standalone installation | `app/globals.css`, `app/layout.tsx`, `app/manifest.ts`, `components/sidebar.tsx`, `components/field-enter.ts`, `components/use-pan-zoom.ts` |
| Headless Hosting | Standalone Linux image, persistent state/auth/sources separation, health route and remote ChatGPT callback completion | `Dockerfile`, `.dockerignore`, `docs/headless.md`, web-subscription modules and tests |
| Study Files | Headless source-root confinement; retain upstream file/PDF/image handling within that boundary | `src/agent/tools/fs-shared.ts`, `tests/headless-sources.test.ts` |
| Shutdown | Initialise cleanup before the model catalogue, plugins and requests; close notification streams and cancel web provider transports on signals; let Next drain and exit | `instrumentation.ts`, `src/server/shutdown.ts`, `scripts/smoke-shutdown-runtime.mjs` |
| Shared Provider Service | One service container owns subscription credentials and the Claude Code sign-in for both sites. The secondary refuses changes to keys, model choices, the Claude Code and Antigravity switches and custom endpoints. Each site runs its own Antigravity CLI. Dictation follows the primary except for each site's language. The image includes the separately bundled service. | `src/provider-service/`, `src/server/provider-service-client.ts`, `src/server/shared-providers.ts`, `src/core/provider-role.ts`, `src/agent/claude-code/remote.ts`, `scripts/build-provider-service.mjs`, `Dockerfile`, `docs/headless.md`, `tests/provider-service.test.ts` |
| Keyboard | Toggle all Why defaults to `alt+y` in both runtimes. `mod+y` stays available for redo. Every resolved Ctrl, ⌘ or Alt chord calls `preventDefault` after the typing-surface guard; `find` and `toggle-question-thread` keep their own earlier claim as well. A keystroke typed with AltGr is not dispatched. Without `window.lh`, `new-session` defaults to `mod+shift+o` and `toggle-user-thinking` to `alt+t` through `browserBinding`, and every default is read through `defaultBinding`. The key map puts defaults in first and overrides second (`keymapFor`), so a saved override wins over another action's default. Settings → Keyboard refuses a core rebind to a key the dispatcher fires for another core or active plugin action, refuses the editing chords in `EDITING_BINDINGS`, and shows a browser note. At the next merge, check that new readers of an action's default call `defaultBinding`, that new dispatch branches keep the claim, and whether upstream changed the browser defaults, the chord claim or the clash rule itself | `src/core/keyboard.ts`, `components/keyboard-shortcuts.tsx`, `components/plugin-shortcuts.tsx`, `components/settings/keyboard-section.tsx`, `docs/keyboard.md`, `tests/keyboard-layout.test.ts`, `tests/keyboard-layout-rebind.test.tsx`, `tests/keyboard-interaction-routing.test.tsx`, `tests/keyboard-section-ownership.test.tsx`, `tests/plugin-shortcut-integration.test.tsx` |
| Settings Text and Layout | APA Title Case for Settings row labels, headings, section entries, buttons and sentence-case accessible names; hints are sentences, including the search engine reasons; row hints use `text-balance`; the three prompt cache switches carry hints. Below `sm` the section list is a scrolling row above full-width content, rows wrap their control under the label and the colour overrides use one column. At the next merge, apply the casing to new or reworded Settings text, keep lower-case `aria-label` test hooks, and recheck the dialog at 390 by 844 when upstream changes the dialog frame, `SettingsRow` or a section's controls | `components/settings/`, `src/server/search.ts`, `tests/render-settings.test.tsx`, `tests/search.test.ts` and the Settings UI tests that match labels |
| Caching and Compaction | Session Stats shows cold cache turns and their extra cost. Cache refresh and `compaction-attempt` entries count toward the session total only. The text compaction summary sends cache retention `none`. The `compaction.prefixSummary` setting (default off) lets size-triggered compaction reuse the cached prefix; idle compaction ignores it. The request capture keeps only the direct Anthropic Messages route, narrowed structured-clone options and replies with cache evidence. Each capture has a generation number, a SHA-256 fingerprint of the credential Pi resolved, a fixed conversation request time and a monotonic lifetime. The prefix request has eleven send conditions, including the block count, the image rule and an unchanged credential. The summary reply is validated with the Markdown parser. The prefix request has a 180-second deadline and a 90% partial miss warning. A reply another model served is unusable and is recorded as its own attempt. Zero-token calls are not steps. The idle cache policy warms or compacts an idle session. Its window runs from the conversation request. A refresh that reads under 90%, that another model served or whose credential changed ends warming. The credential check and the provider's own credential lookup are separate steps, so a key replaced between them is not caught. A turn's input holds the policy until the turn is admitted or refused, so no refresh or idle compaction starts beside the turn's preflight or compaction gate. A refresh has a 60-second deadline, and a turn waits for a refresh in flight before it sends anything, at most 5 seconds after that refresh is aborted. Idle compaction sends one request at most, and nothing once the server drains. When the messages after the capture add its first image, a size-triggered compaction sends the text request and idle compaction sends nothing. The policy has four settings | `src/core/prices.ts`, `components/stats-bar.tsx`, `src/core/contracts/chat.ts`, `src/server/compaction.ts`, `src/server/last-request.ts`, `src/server/cache-idle.ts`, `src/server/chat-handler.ts`, `src/core/settings.ts`, `src/core/settings-resolution.ts`, `src/server/settings-body.ts`, `components/settings/agent-section.tsx`, `docs/compaction-accounting.md`, `tests/session-cache-stats.test.ts`, `tests/session-cache-hit-rate.test.ts`, `tests/stats-cache-interaction.test.tsx`, `tests/compaction-prefix.test.ts`, `tests/cache-retention.test.ts`, `tests/cache-idle.test.ts`, `tests/settings-store.test.ts`, `tests/render-settings.test.tsx` |

Prefer upstream behaviour for model admission, billing disclosure, question authority, persistence and rendering.
Apply our wording and presentation preferences around those behaviours.
Keep shared writing guidance at the production model boundary so new provider paths receive it without duplicating prompts.
Use hyphens only for established spellings, APA convention or to prevent misreading.
Rewrite invented compound labels as ordinary phrases, and retain the wording changes in built-in prompts when merging upstream.
For example, use "situations that suggest the wrong method" and "targets least recently active" rather than joining each phrase with hyphens.
Retain correct forms such as "sign-in" and "self-assessment", and preserve code, identifiers, filenames and quotations exactly.
The [APA hyphenation principles](https://apastyle.apa.org/style-grammar-guidelines/spelling-hyphenation/hyphenation) explain the distinction between dictionary spellings and temporary compounds.
Retain shutdown cancellation for discovery and queued credential refreshes; closing providers only on process exit can leave Next waiting for their HTTP requests.

## Intentional Conflict Resolutions: 0.4.0

| File and Landmark | Conflict | Resolution and Future Comparison |
| --- | --- | --- |
| `src/agent/models.ts`, `piEngineForSpec().streamFn` | Upstream added per-operation custom-provider resolution; our branch added shared writing guidance | Keep upstream resolution, thinking and billing behaviour. Prepare the request context once with `withWritingContext` before either provider branch. Pass that context through both custom and built-in streams. Verify helper, custom-provider and conversation prompt tests. |
| `components/settings/model-menu.tsx`, `ModelMenuList` billing caption | Upstream added Claude CLI billing and unavailable-price handling; our branch changed label casing | Keep every upstream billing branch. Retain `Subscription Connection`, `Price Unavailable` and `CLI Billing`, and use Learn Harness in authored explanatory copy. Verify model-menu and Claude CLI billing tests. |
| `tests/chatgpt-connection-ui.test.tsx`, Providers section order | Upstream added the fifth External CLI section; our branch expected four sections with title-cased Model API Keys | Keep five sections and the CLI assertion. Preserve `Model API Keys`. The test must reflect both the added capability and our copy. |

The upstream `tests/claude-code-usage.test.tsx` caption assertion also deliberately uses `CLI Billing` to match our title casing.
`tests/custom-provider-lifecycle.test.ts` verifies that the shared writing policy reaches the native custom-provider transport once.

An automatic merge is not evidence that local behaviour survived.
Review the upstream diff for new production model paths, prompt composition, source-file reads and replacement UI components.
Check the intentional differences above even when Git reports no conflict.

## Intentional Conflict Resolutions: 0.6.1

| File and Landmark | Resolution and Validation |
| --- | --- |
| `src/agent/models.ts`, `piEngineForSpec().streamFn` | Keep per-operation cache retention and custom-provider revalidation. Prepare writing context once and pass it through every provider branch. Verify writing guidance, custom-provider lifecycle and cache-retention tests. |
| `instrumentation.ts`, `register` | Register shutdown cleanup before initialising plugins. Retain upstream plugin failure reporting and basic application access. |
| `src/agent/tools/fs-shared.ts`, `resolveSourcePath` and `sourceSearchRoots`; `file-access.ts`, `guardSourcePath`; `ls.ts` | Compose mandatory study-folder confinement, sensitive-location denials and optional allowed folders. Intersect roots for restricted searches; never fall back to home on a headless server. Check every listed entry before `stat`, independently of the optional restriction. Verify headless-source and upstream file-access tests. |
| `src/server/desktop-access.ts`, `subscriptionRequestOrigin` and `browserAPIRefusal` | Keep the shared upstream request guard, including streamed plugin documents. Validate the exact configured HTTPS origin and preserved host, require explicit host admission and ignore forwarded headers. Verify headless-origin, browser API and plugin-document access tests. |
| `components/settings/chatgpt-connection.tsx`, `finishSignIn` and `AccountDialog` | Retain remote callback completion, generation ownership and consent handling alongside upstream interaction layers and dialog focus. Verify connection UI and authentication tests. |
| `components/`, `app/layout.tsx`, `src/core/keyboard.ts` | Keep upstream component owners, image/plugin support, themes, focus and source organisation. Apply the fork's copy and label casing to the resulting controls. Keep the owner wordmark and reduced motion. Render tests follow current component behaviour. |
| `scripts/smoke-server.mjs`, `main` | Retain upstream plugin and relocated-payload probes. Run shutdown verification against the selected standalone directory, including isolated mode. Windows cannot establish POSIX shutdown. |

The fork requires SDK metadata and account advertisement for every ChatGPT model.
There is no release-lag Terra metadata entry.
Side-conversation delivery accepts current append-only update entries; the obsolete snapshot reader and field are removed.
These changes do not migrate old records.

The Docker build uses Node 26, prepares upstream source plugins and includes the explicit SDK/authoring inputs.
Tracked example `dist/` inputs remain available to the authoring bundle; generated local plugin outputs and dependencies stay outside the build context.
The final image contains a bounded renderer check and the existing shutdown check, documented in [Headless Docker Server](headless.md#build-and-run).
`esbuild` is a declared development dependency for bundling the renderer check; its version matches the existing lockfile entry.

## Intentional Conflict Resolutions: 0.7.0

The merge commit resolved 17 conflicted files.
Upstream rewrote the probing, confidence, planning and teaching guidance, the question dock and the prompt editor; the fork's wording and label casing are applied to the new text.

| File and Landmark | Resolution and Validation |
| --- | --- |
| `instrumentation.ts`, `register` | Register shutdown cleanup, then restore the saved model catalogue, then initialise plugins. Catalogue initialisation reads only the local snapshot; only the manual refresh request contacts pi.dev. |
| `src/agent/models.ts`, `piEngineForSpec().streamFn` | Keep upstream's Anthropic message-thread replay change and pass the prepared writing context to every provider branch. Verify writing guidance, custom-provider lifecycle and cache-retention tests. |
| `tests/chatgpt-catalog.test.ts` | Keep upstream's bundled Terra test beside the fork's tests that require both account advertisement and SDK metadata. ChatGPT trusts only the bundled OpenAI catalogue, never the pi.dev overlay. |
| `src/agent/prompts/prober/10-probe-doctrine.md`, `shared/20-question-tools.md`, `shared/25-confidence.md`, `teacher/10-planning.md`, `teacher/20-teaching.md` | Take upstream's evidence-led guidance. Apply Australian spelling and ordinary phrasing, for example "does not need probing again", "near miss", "taught again" and "localised". Retain the fork's sentence-case prompt headings. |
| `components/question-dock.tsx`, `answered-card.tsx`, `activity-dock.tsx`, `md-blocks.tsx`, `delete-session-dialog.tsx` | Keep upstream's adaptive layout, option letters, folder deletion and TeX copy. Remove the uppercase transform from question labels and use Title Case for labels, titles and buttons. |
| `components/settings/agent-section.tsx`, `appearance-section.tsx`, `prompt-segment-row.tsx`, `prompt-segment-dialog.tsx` | Keep the segmented controls, prompt editor dialog, catalogue refresh, transcript width and compact session list. Name prompt segments in APA Title Case. |
| `app/globals.css`, `scripts/smoke-plan-labels.mjs` | Upstream's plan label rule and smoke selectors match `aria-label="Plan Diagram"`, the fork's label. Attribute values are case sensitive. |
| `tests/claude-code-usage.test.tsx`, `practice-agents.test.ts` and new render tests | Keep upstream's added Claude Code alias and prompt assertions; expect `CLI Billing` and the fork's label casing. |

`src/agent/tools/pdf-figure.ts` resolves every PDF path through `resolveSourcePath` at dispatch and again at job time.
`tests/headless-sources.test.ts` checks that both reject absolute, traversal and symlinked paths outside the study folder.
Folder deletion keeps upstream's reviewed scope and its fresh check before deleting sessions; `tests/folder-deletion-route.test.ts` verifies it with fixtures.
Startup announcements remain desktop-only because they depend on the Electron bridge.

## Intentional Conflict Resolutions: Upstream Main 91ebc9ff

The owner chose all of upstream `main` rather than the `v0.8.0` tag.
Before merging, the fork's Local Server dictation was removed, so the merge conflicted in 66 files rather than 80.

| File and Landmark | Resolution and Validation |
| --- | --- |
| Dictation: `components/dictation.tsx`, `components/settings/keys-section.tsx`, `src/core/settings.ts`, the settings and `/api/stt` routes | Take upstream's engines, batch transcription, Custom and Parakeet engines unchanged. The Local Server service, its `/api/stt/transcribe` route, `src/server/stt.ts`, `components/dictation-service.tsx`, `LH_STT_URL`, `LH_STT_MODEL`, `LH_STT_API_KEY`, the `dictation.service`, `dictation.url` and `dictation.model` fields, its tests and its documentation are deleted without a migration. The dictation buttons keep the fork's labels. On a secondary instance the dictation and search key rows sit in the read-only fieldset, and `PUT` or `DELETE /api/stt/custom-key` answers 403. |
| `src/store/settings.ts`, `readSettingsSnapshot` | Upstream's snapshot reads this instance's file and checks the dictation engine. With shared providers it takes the provider sections from the primary, as `readSettings` did before. |
| `package.json`, `package-lock.json`, plugin lockfiles | Pi 1.10.0 and upstream's plugin lockfiles. Keep the `esbuild` development dependency and `headless:build-check`. `npm install` regenerated the root lockfile. |
| `src/agent/models.ts`, `piEngineForSpec().streamFn` | Keep upstream's Google signature guard and pass the prepared writing context to both provider branches. Antigravity returns before `streamFn` and runs through its own ACP agent. |
| `instrumentation.ts`, `register` | Register shutdown cleanup, then set upstream's connection attempt timeout, then start shared providers, the model catalogue and plugins. |
| `src/server/chat-handler.ts`, `settleCompactionDeps` and the compaction engines; `src/server/compaction.ts`, `compact` | An Antigravity conversation uses its conversation engine for compaction and the text summary, and the settle and idle paths build no dependencies for it. Keep upstream's guarded prompt build; the prefix request still reads `planTreeText`. |
| `src/core/compaction.ts`, `serializeForSummary` | Upstream's `userContentToSummaryText` replaces the fork's image handling with the same output; the fork's test stays. |
| `src/agent/chatgpt-bridge.ts`, `src/core/contracts/chatgpt.ts` | Keep upstream's catalogue refresh coalescing and `notifyCatalogReaders`, the web service's `lost` packet reset and the remote sign-in callback. |
| `src/store/auth.ts`, `writeMap`; `app/api/keys/[id]/route.ts` | Refuse writes on a secondary before upstream's `AuthStorageError` handling. |
| `src/agent/claude-code/stream.ts` and the cherry-picked tests | Upstream's later code contains both cherry-picked fixes; keep the remote launcher import. |
| `src/core/keyboard.ts`, `docs/keyboard.md` | Keep the fork's labels and browser defaults. Add upstream's `toggle-why` (`mod+y`), `toggle-agent-thinking` and `question-pick-number` with upstream's wording. `keymapFor` skips an empty default, as upstream does, so the unbound `toggle-agent-thinking` matches no event. |
| Components and their tests | Take upstream's shared frames, `ThinSelect`, `ConfidenceControl`, `HostCloseButton`, `GraphEmptyState` and the Start expanded setting. Apply the fork's wording where both sides changed the same text, and remove the uppercase transform from the plan chip and the confidence label. New upstream text is unchanged. |
| Tests | New upstream tests that check text the fork retitled use the fork's wording. The cache statistics tests use Claude Sonnet 4.6 because Pi 1.10 drops Sonnet 4.5; the prices are the same. The stats panel tests look for it in the document because upstream renders it in a portal. |
| `src/agent/subagents/`, `src/agent/tools/` | Take upstream's demo colour scheme rule and `send_to_user` self-reference; keep "messages to the learner", the visual maker's error wording and the headless descriptions of `find` and `ls`. |

## Validation: 0.6.1

Source checked on 15 November 2026: `6ae01bd12e6d994d597cc4491fd14d5e977d1c2f`.
The native Linux copy matched all 1,272 indexed source files and the source tree `4952dcbfa01350068c877cf9824ab7ab05f7ea88`.
Linux checks used Node 26.8.2 and npm 11.19.1 from the existing managed environment's lockfile.

| Check | Result |
| --- | --- |
| Full Linux Suite | 5,350 passed, four skipped, zero failures. The skips cover Windows semantics and case-insensitive filesystem fixtures. |
| Final Source, Origin and Read Checks | 111 passed, three filesystem/platform skips, zero failures. |
| Separate Plugin Suites | 388 passed across coding questions, drawing pad, flashcards, rich code blocks and UI Showcase. |
| Type Checking and Lint | Passed. Lint retains the upstream `source-name-ui.test.tsx` fixture warning about its synthetic `<head>` element. |
| Linux Production Build | Passed, including TypeScript and static page generation. |
| Provider and Image Payloads | Native provider initialisation and Photon resizing in process and in the worker passed offline, with zero external network attempts. |
| Isolated Standalone Server | Passed outside the source checkout, including core-plugin activation/assets/storage and external-plugin lifecycle checks. |
| Shutdown | Open notification streams and queued provider requests both settled without a forced kill. |
| Native PDF/SVG Rendering | Passed in the Linux test suite. |
| Final Docker Image and Chromium | Prepared, but unexecuted because no Docker CLI/builder was available. Run the image checks in the headless guide before deployment qualification. |

Turbopack emitted two broad-trace warnings in existing browser-helper/PDF paths.
The curated standalone payload excluded Git metadata, private root state and source-plugin projects, and passed the isolated import/runtime checks.
Windows full-suite qualification remains open: its initial run exposed POSIX/path/line-ending assumptions and synthetic file-replacement failures.
The Linux results do not establish Windows runtime acceptance.

The pinned dependency tree's audit reported 22 vulnerable dependency entries: three critical, eight high and 11 moderate.
Those dependency advisories remain unresolved by this merge.
These source and offline runtime checks do not establish real sign-in, provider entitlement, Docker signal handling or live deployment acceptance.

## Validation: 0.7.0

Source checked on 22 November 2026: `c31c888fbae570234db026e781ccfd566bb323cc`.
Linux checks used Node 26.8.2 and npm 11.19.1 from the managed `soft-eng` pixi lock.
Archive the source with `git -c core.autocrlf=false archive`; with `core.autocrlf=true`, `git archive` writes CRLF line endings, and the reference and selector tests then fail.

| Check | Result |
| --- | --- |
| Full Linux Suite | 5,574 passed, four skipped, zero failures. The skips cover Windows semantics and case-insensitive filesystem fixtures. |
| Separate Plugin Suites | 410 passed across coding questions, drawing pad, flashcards, rich code blocks and UI Showcase. |
| Type Checking and Lint | Passed. Lint retains the upstream `source-name-ui.test.tsx` `<head>` fixture warning. |
| Linux Production Build | Passed, including the in-image native PDF/SVG tests, provider and image runtime checks, isolated standalone server and shutdown fixtures. |
| Final Image | Native PDF/SVG rendering, Chromium demo execution and local-file refusal passed with networking disabled. Both shutdown fixtures exited without a forced kill. Health returned 200 for the configured host and 403 for a foreign host. |
| Provider Settings in the Image | Saved API keys, a keyless custom endpoint, the Claude Code opt-in and model slots persisted across a restart. ChatGPT, GitHub Copilot and Grok controls started and cancelled sign-in without connecting an account. A custom endpoint fixture answered a turn, and its request carried the shared writing guidance. |
| Claude Code Provider | With a synthetic CLI on `PATH`, a turn completed through the MCP bridge. The CLI did not receive a key saved in Learn Harness. Aborting the turn ended the CLI process, and stopping the container during a held CLI turn exited with code 143. |

The full dependency audit reported 16 vulnerable entries: two critical, four high and 10 moderate.
Production dependencies alone reported five: three high and two moderate.
These checks use synthetic credentials, fixture endpoints and a synthetic CLI.
They do not establish real sign-in, provider entitlement, Claude account use or live deployment acceptance.

## Cherry-Picked Fixes

The fork cherry-picked `8b38deb5` as `f4e2e067` and `e3cfff6e` as `e8ff6823` before this merge.
Upstream `main` at `91ebc9ff` contains both, and the merge takes upstream's later versions of those files.

## Future Updates

Start with a clean working tree and retain the deployed source commit and image reference in private operation records.
For a new clone, first add the remote once with `git remote add upstream https://github.com/amosblomqvist/learnharness.git`.

Merge the next release tag rather than `main`. Set `TAG` to that release, confirm its commit and inspect its changes before merging:

```sh
TAG=v0.7.0
git fetch upstream --tags
git rev-parse "$TAG^{commit}"
git log --oneline "HEAD..$TAG"
git diff --stat "HEAD...$TAG"
git merge --no-ff --no-commit "$TAG"
```

Compare conflicts with the latest local feature commit and the previous upstream baseline.
Record new intentional resolutions in this document using function/component landmarks, the competing behaviours, the selected result and relevant validation.
Do not use file-wide `ours` or `theirs` resolution for mixed behaviour and presentation changes.

Run the deterministic tests, lint, type checking, production build, standalone curation and runtime smoke checks.
Run `node scripts/smoke-image-runtime.mjs --standalone .next/standalone` to check the traced image-processing core, worker and Photon WASM assets.
Qualify native dependencies and shutdown in the Linux image before deployment.
Keep the merge commit separate from any subsequent local repair so future comparisons can distinguish imported code from our changes.
Publish only source and documentation; retain live operation evidence in the private infrastructure repository.
