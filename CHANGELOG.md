# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.21.1] - 2027-01-02

### Fixed

- **Fast `/new`, `/resume`, and `/fork` session switching (`src/acp/host.ts`, `src/index.ts`):** Persisted the shared `AcpHost` registry on `globalThis` (`Symbol.for("pi-antigravity.sharedAcpHosts.v1")`) so Pi's extension reload (`jiti` with `moduleCache: false`) reuses the existing warm `agy acp` process instead of leaking or cold-restarting it. Updated `session_shutdown` to skip `shutdownAllSharedAcpHosts()` on session-replacement reasons (`new`, `resume`, `fork`) while still tearing down cleanly on `quit` and `reload`.
- **Throttled redundant `agy` subprocess refreshes on session replacement (`src/index.ts`):** Cached process-wide catalog refresh (5m TTL) and account identity (60s TTL) across `/new`, `/resume`, and `/fork` (invalidated on `/reload` and profile switches) so switching sessions no longer re-spawns `agy models` and `agy status` every time.

## [0.21.0] - 2027-01-02

### Added

- **Native `/login antigravity` multi-account selector (`src/index.ts`):** Moved Antigravity CLI profile management into Pi's native OAuth `callbacks.onSelect` picker inside `/login antigravity` on Linux — list `default` and `~/.agy-profiles/*` accounts with live sign-in status, switch signed-in accounts immediately (recycling the shared ACP host, updating account isolation, and warming the host), sign into a new isolated Google account (`+ Sign in with Google (new account)`), re-authenticate signed-out profiles, and remove non-default profiles (`Remove an account…`).

### Changed

- **OAuth-only provider registration:** Removed the sentinel `apiKey` property from `providerConfig` so Pi no longer fabricates a second `"API key"` / `"Enter API key"` login method alongside `oauth`. Users run `/login antigravity` once in Pi to store the OAuth marker in `auth.json` (`oauth.getApiKey` still returns `ACP_AUTH_SENTINEL`).
- **Native Pi working/thinking UI & cleaner footer (`src/acp/ui.ts`, `src/acp/session.ts`):** Stopped overriding `ctx.ui.setWorkingMessage(...)` (`"Antigravity ACP thinking…"`, `"Antigravity ACP working…"`), removed the `agy-acp` footer status badge, and simplified widget/permission headers to `Plan:`, `Tools:`, and `Antigravity permission: ...`.
- **Hyphenated slash command names:** Renamed all remaining commands from dotted to hyphenated form: `/antigravity-acp`, `/antigravity-usage`, `/antigravity-credits`, `/antigravity-doctor`, `/antigravity-image`, `/antigravity-search`, and `/antigravity-fetch`, along with matching error hints and docs.

### Removed

- **Redundant slash commands & subcommands:** Removed `/antigravity.acp profile`, `/antigravity.acp login` (replaced by `/login antigravity`), `/antigravity.models` (use `/model`), and `/antigravity.refresh` (handled by `/login antigravity` and `/reload`).

## [0.20.0] - 2027-01-02

### Added

- **Isolated multi-account Antigravity CLI profiles (`src/acp/profiles.ts`):** Added Linux-only `~/.agy-profiles/<name>` profiles that isolate `HOME` for `agy` child processes so each profile keeps separate credentials, settings, conversations, and brain folders (shared with `opencode-antigravity-agent`), with persisted active-profile state (`~/.pi/agent/antigravity-profile.json`), an `ANTIGRAVITY_ACP_PROFILE` override, profile-scoped account hashes and brain/settings paths, and `loginAgyProfile` / `removeAgyProfile` helpers that surface the Google sign-in URL, clean up new profile directories on failure, and run `agy logout` before deletion.
- **Profile management slash commands:** `/antigravity.acp profile` lists profiles with live sign-in status and offers an interactive switcher when UI is available, `/antigravity.acp profile use <name>` switches the active profile (recycling the shared ACP host, updating account isolation, refreshing models, and warming the new host), `/antigravity.acp profile add [name]` signs into a new isolated Google account, and `/antigravity.acp profile remove <name>` logs out and deletes an isolated profile. Status and `/antigravity.doctor` report the active profile, and `loginViaAgy` routes interactive login through the active isolated profile.

### Changed

- **Profile-aware ACP host, CLI commands, and cleanup:** Shared `AcpHost` instances are keyed by profile and receive the profile's `HOME`; `agy models`, `usage`, `login`, `login --status`, `conversations clean`, and fallback ACP model probes run against the snapped active profile; image generation reads brain outputs from the profile home; and ephemeral/helper conversation cleanup targets the profile that created the session even if the user switches profiles mid-turn.

## [0.19.0] - 2027-01-02

### Added

- **Single shared warm multiplexed `AcpHost` (`src/acp/host.ts`):** Main chat sessions, out-of-band helpers, `/antigravity.search`, and `/antigravity.image` now share one workspace `agy acp` process routed by `sessionId` (cutting idle memory from ~780 MB across 3 processes to ~260 MB), with adaptive pre-sign-in warmup (`ANTIGRAVITY_ACP_WARMUP`), 60-minute idle reaping (`ANTIGRAVITY_ACP_HOST_IDLE_MS`), and graceful `recycle()` draining.
- **Eager first-class Pi MCP tools (`_meta["antigravity/alwaysLoad"]: true`):** Advertise bridged Pi tools with `antigravity/alwaysLoad` and deterministic 64-char safe short names, strip undeclared synthetic `toolSummary` arguments, rotate server names deterministically (`pi_<hash8>`) on toolset changes to avoid stale tool caches, recognize `mcp_<server>_*` calls in internal permission checks, and block cross-origin requests (`Origin` header -> HTTP 403).
- **165-second tool-park turn splitting (`ANTIGRAVITY_ACP_TOOL_PARK_MS`):** Cleanly cancels parked ACP prompts before `agy`'s hard 180s MCP timeout when long-running Pi tools execute, then resumes seamlessly on the same ACP `sessionId` with the finished `toolResult`s.
- **Native `session/resume` & `session/fork` with per-turn checkpoints (`src/acp/checkpoints.ts`):** Prefer `session/resume` when advertised, persist canonical SHA-256 turn checkpoints paired with `agent_message_chunk.messageId`, and fork natively via `session/fork` (`_meta.jetbrains.air.fork.messageId`) on Pi `session_before_fork` and `session_tree` instead of discarding the conversation.
- **Native ACP mid-turn steering:** When supported by `agy`, dispatch queued user steering messages as a second `session/prompt` and await handover acknowledgement before resolving parked MCP tool calls, falling back to `<user_steering_message>` injection on legacy servers.
- **Active `/antigravity.doctor`, turn metrics, account isolation & cleanup commands (`src/acp/metrics.ts`):** `/antigravity.doctor` now runs live CLI, `agy login --status`, ACP initialization, and authenticated loopback MCP `ping` probes; added `/antigravity.acp restart`, `/antigravity.acp clean`, `/antigravity.acp debug [on|off]`, per-turn TTFT/tool-wait/native-tool metrics, SHA-256 account-hash session isolation, and `[LOW QUOTA]` highlights in `/antigravity.usage` (`ANTIGRAVITY_QUOTA_WARNING_PERCENT`).

### Changed

- **Hardened ACP image generation & ephemeral cleanup:** `generateAcpImage` runs on an ephemeral session in the shared warm host, sends up to 16 project-relative reference images as real ACP `image` content blocks, discovers outputs from `brain/<sessionId>/` top-level by mtime with magic-byte sniffing, classifies 503/quota/policy/auth failures cleanly, and cleans up ephemeral Antigravity conversations (`agy conversations clean --yes <id>`) and brain folders after completion (including out-of-band helper sessions).
- **Prompt, plan, usage, error & shutdown hardening:** Escape leading `/` on ordinary user prompts (bypassed for `/antigravity.acp run /...`), enforce Antigravity's 20 MiB/file and 30 MiB total attachment caps, inline plan-mode `UserFacing: true` artifacts directly into assistant text, persist observed `usage_update.size` context windows, attach actionable next-step hints to ACP errors, rethrow fatal auth/quota errors during resume/fork instead of masking them, and close `stdin` with a 1.5s flush grace window before `SIGTERM`.
- **Maintenance & dependencies:** Removed dead pre-0.17.0 code and unused exports (#194), and bumped the `ws` resolution to `8.23.4` to clear high-severity WebSocket advisories in dev dependencies.

## [0.18.0] - 2026-12-27

### Added

- **ACP `onPayload` hook:** Await `options.onPayload(undefined, model)` before dispatching ACP prompts (for both fresh and suspended continuation turns), aborting cleanly if `options.signal` fires while waiting and suppressing late rejections so Pi extensions (`before_provider_request`) can observe or gate Antigravity ACP turns (#183).
- **Opt-in Pi rules forwarding (`ANTIGRAVITY_FORWARD_PI_RULES`):** Forward global `~/.pi/agent/AGENTS.md` (when present in Pi's `context.systemPrompt`, keeping isolated subagent workers scoped) with `1`/`global`, or Pi's custom `context.systemPrompt` minus auto-discovered project `AGENTS.md`/`GEMINI.md` files with `system`/`all`, via `_meta.antigravity.systemPrompt.append` (#192).
- **Side-turn cache capability (`sideTurnCache: "never"`):** Declare `sideTurnCache: "never"` on static, discovered, cached, and refreshed models so hosts such as Oh My Pi stop forking side turns (`title-fork`, recaps, predictions) onto the shared stateful ACP session (#187).

### Changed

- **Faster extension loading:** Import local TypeScript modules under `src/` with explicit `.ts` suffixes and enable `allowImportingTsExtensions` so Pi's `jiti` loader resolves them directly without slow `.js` -> `.ts` fallback probing (#190).
- **Documentation & dependencies:** Updated `actions/setup-node` to `v7.2.0` (#177), `@mixmark-io/domino` to `2.3.0` (#186), and dev dependencies (`@earendil-works/pi-ai` / `pi-coding-agent` `^1.8.0`, `@types/node` `^26.6.11`, `eslint` `^10.16.0`, `eslint-config-prettier` `^10.1.9`, `globals` `^17.15.0`, `prettier` `^3.10.2`, `typebox` `^1.4.8`, `typescript-eslint` `^8.74.0`) (#174). Clarified Google Antigravity ToS wording (#154) and noted current `text`/`image` ACP prompt support (#164) in `README.md`.

### Fixed

- **ACP context usage reporting:** Handle `usage_update` frames and normalize cumulative multi-round `session/prompt` token totals (including built-in tool rounds) to live context occupancy while preserving raw per-turn cost calculation and genuine context-overflow signaling (#178, #179).
- **ACP mid-turn steering and cancellation race:** Resume suspended Pi MCP tool calls even when steered `user` messages (text and/or images) follow `toolResult`, await `session/cancel` settlement with bounded retry on transient cancellation errors, and forward all consecutive trailing `user` messages on fresh turns (#175, #180).
- **ACP out-of-band helper isolation & shutdown safety:** Route background extension calls (such as session namers or post-turn classifiers) onto an isolated tool-bridge-free ACP session, guard turn cleanup by ownership, clear the bridge handler before releasing ownership, add `shutdownGeneration` guards across session setup, and wait for SIGKILL exit confirmation on concurrent `stop()` calls (#181).
- **ACP tool bridge IDs, inline schemas, and spill-file hiding:** Use UUID-based `pi_acp_<uuid>` tool call IDs, embed compact Pi tool parameter schemas in the ACP system prompt append (preferring Pi's `web_search` tool when bridged), pass `_meta` on `session/load`, emit `start` immediately with `setImmediate` tool-batch coalescing, reject `..` path traversal in internal MCP approval checks, and hide internal `agy` spill-file reads from the widget without bypassing approval (#182).
- **ACP compaction reset and handoff limits:** Skip resuming stale persisted ACP sessions across newer `compaction` or `branch_summary` entries, hook `session_compact` and invoke a reset callback inside `resetSession()`, suppress stale resume after explicit resets or tree navigation, record first-message fingerprints on dispatch without inflating completed turn counts, and pin `prior[0]` (compaction summary) within raised `buildPriorContextHandoff` limits (`48k` total / `24k` per message) (#184, #185).
- **Stalled ACP prompt watchdog:** Cancel a stuck `agy acp` prompt and return a provider error when no ACP update arrives for `ANTIGRAVITY_ACP_IDLE_TIMEOUT_MS` (default `300000` ms; `0` disables; clamped to Node's max timer delay). Pauses while Pi runs bridged tool calls or awaits interactive permission prompts, and resets on activity during resumed turns (#188).
- **Long-session context-size guard:** Trigger Pi compaction after `agent_settled` when the active Antigravity transcript reaches 80% of the model context window (override with `ANTIGRAVITY_CONTEXT_GUARD_TOKENS`; `0` disables), resetting the consecutive failure counter after a successful compaction (#189).
- **Headless native-tool permission denial recovery:** When `agy acp` ends a headless turn silently (`end_turn` with empty text) after a built-in tool permission request was auto-cancelled while Pi tools are bridged, retry in-session on the same `sessionId` (up to 2 attempts, preserving prompt cache and recommending only tools in the current turn's allowlist) and surface an explicit error with preserved accumulated usage if denials persist (#191).

## [0.17.0] - 2026-12-11

### Added

- **Official Antigravity ACP (`agy acp`) transport:** All model inference, authentication, model discovery, and quota reporting now route strictly through the official Antigravity CLI (`agy acp --stdio`, `agy models`, `agy usage`, `agy acp --login`), eliminating third-party OAuth and direct consumer `cloudcode-pa` requests (#154).
- **Native Pi tool execution bridge (`PiMcpToolBridge`):** Exposes Pi's active coding, URL, and custom extension tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, `read_url_content`, etc.) to `agy acp` over a per-session bearer-authenticated loopback (`127.0.0.1`) HTTP MCP server, suspending MCP tool calls so Pi executes and renders every tool natively with Pi's diffs, hooks, and permissions.
- **Native thinking & session lifecycle integration:** Syncs Pi's thinking level (`Shift+Tab`) to `agy acp` `thought_level`, streams `agent_thought_chunk` into Pi's collapsible thinking blocks, forwards Pi's registered MCP servers to `agy acp`, persists ACP session IDs for `/resume` via `session/load`, and persists discovered model catalogs via `context.publish()`.
- **ACP management & native command forwarding (`/antigravity.acp`):** Inspect status, switch execution/permission modes (`default`, `accept-edits`, `auto`, `plan`), toggle `auto-approve`, list native Antigravity commands & skills (`/antigravity.acp commands`), forward native Antigravity slash commands (`/antigravity.acp run /<command> [args]`), reset sessions, or launch `agy acp --login`.
- **ACP-backed tools & warm helper session:** Rebuilt `/antigravity.search` / `google_search` and `/antigravity.image` / `generate_image` on top of a least-privilege warm helper `agy acp` session (reused for prompt caching with 5-minute idle cleanup, while main Antigravity chats use `agy`'s built-in `search_web` and `image-generator` directly to avoid nested session overhead). Rebuilt `/antigravity.fetch` / `read_url_content` as a direct, SSRF-guarded public HTTP-to-Markdown reader with zero Google API calls, and wired `/antigravity.credits` directly to `useG1Credits` in official `~/.gemini/antigravity-cli/settings.json`.
- **ACP configuration & smoke test:** Added `ANTIGRAVITY_ACP_BIN`, `ANTIGRAVITY_ACP_MODE`, `ANTIGRAVITY_ACP_AUTO_APPROVE`, `ANTIGRAVITY_ACP_SANDBOX`, `ANTIGRAVITY_ACP_ADD_DIRS`, unit tests (`test-acp-protocol.ts`, `test-acp-stream.ts`, `test-acp-features.ts`), and `yarn smoke:acp`.

### Changed

- **Breaking — strict ACP-only architecture:** Removed the legacy third-party OAuth PKCE client, multi-account token store (`/antigravity.accounts`), and direct `cloudcode-pa` / `businessaicode` HTTP client code. Requires the official `agy` CLI installed and signed in (`agy login` or `/login antigravity`).
- **Dependencies & security:** Removed unused runtime dependency `undici` and updated transitive devDependency resolutions (`cross-spawn` `7.1.2`, `minimatch` `11.0.11`, `ws` `8.23.1`) to clear audit advisories.

## [0.16.0] - 2026-11-27

### Added

- **Provider proxy:** Set `ANTIGRAVITY_PROXY` to route OAuth exchanges and Antigravity API calls through a dedicated proxy (#167).

### Changed

- **Model display names:** Removed the redundant ` (Antigravity)` suffix from static, discovered, cached, and native image models. Model IDs are unchanged (#165).

### Fixed

- **Google account suspensions:** Stop stream endpoint fallback on a Terms of Service refusal and show appeal guidance (#154).

## [0.15.0] - 2026-11-21

### Added

- **New Antigravity model cold-start & metadata support:** Resolve grouped public model IDs (such as `gemini-4-neon`, `gemini-4-argon`, `gemini-4-hydrogen`, `claude-opus-5-5`, and `claude-sonnet-5-5`) to their effort-matched runtime tier during cold-start dynamic lookup before catalog discovery hydrates, allow `gemini-4-neon` beyond `agentModelSorts`, and add output token limits and `model_enum` entries for Gemini 4 Neon/Argon and Claude 5.5.
- **Automatic system prompt folding over consumer cap:** Consumer endpoints that reject `systemInstruction` exceeding 126 characters with a generic 429 `RESOURCE_EXHAUSTED` now work out of the box — assembled system parts (including Skill blocks) exceeding 126 total characters are folded into the first user turn and `systemInstruction` is omitted. `ANTIGRAVITY_INLINE_SYSTEM=1|true|on` forces folding, `0|false|off` (or `ANTIGRAVITY_PROMPT_GUARD=off`) keeps wire-native `systemInstruction`, and unset decides automatically (#148, #152, #153, #160, #161).
- **Live capacity route cache:** Remembers the responding `(runtimeModel, endpoint)` per account for 10 minutes (bounded to 64 entries) after a successful fallback stream so subsequent turns skip dead-tier hops and preserve prompt cache, with single-probe eviction on error and automatic bypass under enterprise or env overrides (#146).

### Changed

- **Default endpoint fallbacks:** Removed the dead `daily-cloudcode-pa.sandbox.googleapis.com` fallback so failed consumer requests move directly from `daily-cloudcode-pa.googleapis.com` to `cloudcode-pa.googleapis.com` (#146).
- **Documentation & dependencies:** Added a prominent Google Antigravity Additional ToS Section 6 account-suspension warning to `README.md` (#154); updated `undici` to `8.12.4` (fixing 6 CVEs, #150), `turndown` to `7.2.5` (#151), and compatible dev dependencies (`@types/node`, `eslint`, `globals`, `prettier`, `typebox`, `typescript-eslint`) while holding `typescript` on `6.x` until `typescript-eslint` supports TS 7 (#149).

### Fixed

- **Claude / GPT-OSS tool-result ordering & interrupted tool calls:** Keep all `functionResponse` parts contiguous ahead of `inlineData`/text parts in user turns following a `functionCall` turn, and synthesize an interrupted-execution error response for historical `functionCall` turns missing a recorded result, preventing HTTP 400 `tool_use ids were found without tool_result blocks` errors (#156, #157).
- **Capacity retry ladder:** Load-shaped refusals (generic `429 RESOURCE_EXHAUSTED`, `503 No capacity available`) now retry across an abort-aware backoff ladder (`3s, 8s, 15s, 25s` by default; `ANTIGRAVITY_CAPACITY_BACKOFF_MS`, `ANTIGRAVITY_CAPACITY_ATTEMPTS`) walking all endpoints and sibling tiers on every pass, kept independent from empty-response retries (#158, #159).
- **Pi / Pi-Bolt system prompt sanitization:** Neutralize stock Pi, already-sanitized Pi, and Pi-Bolt default preamble openers wholesale as well as Pi 1.5.2's `codemode scripts and non-LLM models` `<docs>` phrase while preserving `- codemode:`, `CodeModel`, `docs/codemode.md`, and `pi-bolt.js` when wire-native `systemInstruction` is used (#145, #147, #155).

## [0.14.0] - 2026-11-14

### Added

- **Gemini 4 Hydrogen & Oxygen support:** Added dynamic discovery allowlist for selectable Hydrogen and Oxygen variants beyond `agentModelSorts` (#134), `xhigh` thinking level grouping (`-xhigh`, `(XHigh)`, `(X-High)`), fallback routing, list pricing ($1.50/M input, $7.50/M output, $0.075/M cache read), 262,144 output token limit, and `-xhigh` sibling capacity fallback (#132, #133, #136).

### Changed

- **Development dependencies & security:** Updated `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` to `^1.5.0` (#128) and resolved `minimatch` to `11.0.3` to remediate GHSA-g3hv-75wg-m249 (`<11.0.1`).

### Fixed

- **Disabled model filtering:** Exclude backend entries flagged `disabled: true` or suffixed `-disabled` from model discovery even when listed in `agentModelSorts` (#132, #136).
- **Cross-provider tool observation mimicry:** Keep unsigned tool-call turn boundaries separated, track degraded observations accurately without false triggers on quoted markers, handle reused/colliding tool call IDs, and append a recency history note (#118).
- **Pi 1.5.x compatibility:** Import `Type` from `typebox` in `read_url_content` instead of `@earendil-works/pi-ai` and narrow `ProviderModelConfig` types for text models.
- **False 429 on default Pi prompt:** Sanitize Pi harness prompt fingerprints (`"running inside pi, a coding agent harness"`, `"coding assistant running inside pi"`, `"coding agent inside pi"`) and `"practical, and tool-aware."` in `systemInstruction` (including the default `ANTIGRAVITY_SYSTEM_INSTRUCTION` fallback) to prevent proxy-level `429 RESOURCE_EXHAUSTED` rejections (#137, #139, #142).

## [0.13.0] - 2026-11-12

### Added

- **Gemini Enterprise routing:** `ANTIGRAVITY_LOCATION=eu|us` (or `ANTIGRAVITY_ENTERPRISE=1`) sends inference only to the documented Business AI Code host for that location. Consumer `cloudcode-pa` fallback is not used, so a regional license is not retried on the endpoint that returns error #3501. Image prompts and reference images are not uploaded while enterprise routing is active. Requires `ANTIGRAVITY_ENTERPRISE_PROJECT` and `ANTIGRAVITY_USER_TIER` (#106).
- **`read_url_content` tool:** Reads public pages through Google's Antigravity fetch service and converts HTML to Markdown. Inadequate cached copies retry live, with useful cached content retained on recovery failure. The tool inspects metadata and article-matched JSON-LD before cleanup, and can recover through one advertised same-origin Markdown or supported article-JSON representation. Results distinguish source completeness, suspected content problems, and output truncation, and report retrieval attempts and provenance. Pages too long for one answer are saved whole to a private temp file named in the answer. `/antigravity.fetch [--raw] <url>` exposes interactive fetching; raw mode preserves the crawled source. Disable with `ANTIGRAVITY_NO_FETCH_TOOL=1`, `ANTIGRAVITY_NO_EXTRA_TOOLS=1`, or the `read-url-content` resource in `pi config` (#102).
- **Google One credit overages:** `/antigravity.credits` checks the reported balance and toggles `enabledCreditTypes: ["GOOGLE_ONE_AI"]`. Overages stay off unless enabled by `ANTIGRAVITY_USE_CREDITS`, Pi settings, or the official CLI settings (#112).
- **Reference images:** `generate_image` accepts up to four project-relative PNG, JPEG, WebP, or GIF references, 10 MB each. Paths must stay inside the working directory after `realpath` (#104).

### Changed

- **Client fingerprint:** Default User-Agent is `antigravity/cli/1.5.5`, matching the current official `agy` CLI.
- **Model prices:** Each Gemini and Claude model uses its own published per-million-token rate instead of one shared Flash or Pro placeholder (#103).

### Fixed

- Declare `typebox` as a `"*"` peer dependency instead of a runtime dependency, as Pi requires for host-provided packages. This clears Pi's "Host-provided extension packages must be declared in peerDependencies" extension warning and avoids installing a duplicate TypeBox copy (#116, #119).
- **Thinking-off and capacity 429s:** A generic `RESOURCE_EXHAUSTED` response now tries the other endpoints and one same-generation sibling tier, so `gemini-3.8-flash` with reasoning off is not stuck on a dead `-low` runtime and `gemini-4-argon-high` can step down while quota remains (#125, #122). Hard quota walls with a reset time are unchanged.
- **`before_provider_request`:** `streamAntigravity` applies `onPayload` to the final request body before it is sent (#126).
- **Staggered model rollouts:** Merging `fetchAvailableModels` across endpoints now unions the curated `agentModelSorts` recommendation lists instead of letting the last endpoint overwrite them. Models that launch on the daily/sandbox endpoints before production (e.g. Gemini 4 Carbon) stay selectable after `/antigravity.refresh` (#123).
- **Reader recovery and reporting:** One shared ten-second deadline and a ten-request ceiling bound Google retrieval. Useful cache content survives failed live recovery. Source completeness, heuristic content assessment, publisher metadata, omitted sections, and output truncation are reported separately. Failed and degraded reads leave sanitized diagnostics.
- **Page conversion:** HTML conversion has size, depth, and element limits. Independent blocks avoid repeated prefix scans. Content-root selection skips empty placeholders, status reference articles are not mistaken for access walls from their headings alone, and XML/SVG documents remain intact. Unicode repair preserves body structure. Class names such as `has-sidebar`, `menu-open`, or `lg:grid-cols-sidebar-content` no longer remove a wrapper that holds the article, tag names the DOM cannot clone no longer fail a read, relative links honor `<base href>`, and a cut-off copy holding only its title is reported as empty.
- **URL and credential safety:** Reader and search share a conservative public-URL policy. Explicit unsafe redirects fail closed. Recognized credentials are redacted from rendered URLs, progress, metadata, and errors without corrupting ordinary diagnostics or JSON. Credential parse failures do not quote their input.
- **Output:** Provenance and the saved-page footer count toward the complete output cap. Consumers own footer space. A budget too small to answer leaves no saved file, and a failed save is reported without losing the page.
- **MDN article recovery:** Inadequate page copies can use same-origin, identity-matched article JSON. Supported prose and specification sections survive unknown section types, with omissions noted. Incomplete article data is never reconstructed. Cut-off or unavailable Wikipedia articles and raw GitHub files recover through identity-checked publisher copies. Raw mode returns the crawled source whatever its size.

## [0.12.0] - 2026-11-06

### Security

- Require Undici 8.12.3 and pin the development dependency tree to the patched version.
- Compare parsed hosts in search title enrichment and escape Markdown link-label backslashes.
- Reject image output paths through symlinks and open output files without following symlinks.
- Raise the minimum Node.js version to 22.19.0 to match Undici's supported runtime.

### Fixed

- Import schemas from a direct TypeBox dependency so both older supported Pi and current Pi releases load the tools.
- Respect the refreshed catalog for stale selections and compatibility fallbacks (#101).
- Refresh models in the background for interactive startup; preserve awaited headless refresh (#107).
- Mark header and stream-stall timeouts retryable, try alternate endpoints after transport errors, and use fresh upstream identities on retries (#114, #113).
- Increase the default stream silence timeout to five minutes and document both timeout controls (#98).

### Added

- Optional deferred tool exposure on compatible Pi versions (#105).
- Oh My Pi community compatibility badge (#111).
- CI coverage for Node 22.19.0, 24, and 26; updated pinned setup-node action (#99).

### Added

- **Served model tracking:** Assistant messages record the backend `modelVersion` as `responseModel` and the backend `responseId`, so session files show which model actually served a request when it differs from the requested runtime model.

## [0.11.0] - 2026-10-16

### Added

- **Per-claim search citations:** Google Search results follow grounding redirects and page titles, then cite each claim with a real label and URL. Enrichment is bounded, skips private and non-HTTP destinations, and can be disabled with `ANTIGRAVITY_NO_SOURCE_ENRICH=1` (#86).

### Changed

- **Live catalogs:** A successful discovery replaces the selectable catalog with advertised models, capabilities, and token limits instead of re-inserting missing static entries. Lookup is exact. Older caches and account changes refresh on the next network-enabled run (#90, #92, #93).
- **Client fingerprint:** Default User-Agent is aligned with official CLI `1.4.0` (`antigravity/cli/1.4.0`), ensuring capability gating exposes Gemini 4 Argon and newest agent routes (#93, #94, #95, #96, #97).
- **Active model curation:** Prioritize Google's curated `agentModelSorts` during model discovery and `/antigravity.models`, matching official `agy` CLI behavior and filtering out deprecated/retired routes like `gemini-pro-agent` and historical 2.5/3.1 Pro models that fail or loop in retries (#89, #97).

### Fixed

- **Default Google Search:** Lite searches no longer send `thinkingBudget: 0`, which the backend rejects with HTTP 400. Model-specific invalid-argument responses try the remaining search fallbacks (#84, #85, #88).
- **Unavailable models:** A generic 429 `RESOURCE_EXHAUSTED` without a reset hint fails immediately, keeps the backend message, and suggests a Flash model instead of looking like a quota wall that Pi retries (#89).
- **Headless catalogs:** Session start refreshes the persisted catalog outside the interactive picker, so a later `pi -p` run can resolve newly entitled models (#93).
- **Static diagnostics:** Requests that skip dynamic discovery still record the matched runtime and known catalog instead of `matched=none, available=unknown` (#89).

## [0.10.0] - 2026-10-08

### Added

- **Native image API:** Pi `generateImages` / codemode can call `gemini-3.1-flash-image` without saving files (#82).
- **Per-feature toggles:** `pi config` can disable `src/features/google-search.ts` or `src/features/generate-image.ts` while keeping the provider and slash commands. Environment variables still force a loaded tool off (#79).

### Changed

- **Google Search default:** Interactive search uses `gemini-3.5-flash-lite` with a compact evidence brief and no default thinking budget. `--thinking` and `--model` still override it. Fallbacks are `gemini-3.1-flash-lite` and `gemini-3-flash` (#80).
- **Image requests:** Default image model is `gemini-3.1-flash-image`, using the direct image endpoint and `image_gen` request type, with the legacy stream endpoint only on HTTP 404 (#81).

### Fixed

- **Subscription marker:** The OAuth registration now sets `isSubscription`, so Pi classifies Antigravity models as subscription-backed (footer `(sub)` marker) instead of metered (#74).
- **Search citations:** Inline Google Search citations use UTF-8 byte offsets and keep original source indexes (#78).
- **Session IDs:** Explicit and fallback session IDs are stable signed-int64 values instead of a new random ID on every omitted-ID request (#76, #77).
- **Mid-stream errors:** A trailing 500/503 body, or a stream that ends without `finishReason`, is reported as an error instead of a successful stop (#72).
- **Account verification:** A 403 `VALIDATION_REQUIRED` response includes the `accounts.google.com` verification link. `/antigravity.doctor` still redacts that link (#73).

## [0.9.0] - 2026-09-30

### Added

- **Extra tool toggles:** `ANTIGRAVITY_NO_EXTRA_TOOLS`, `ANTIGRAVITY_NO_SEARCH_TOOL`, and `ANTIGRAVITY_NO_IMAGE_TOOL` stop the `google_search` / `generate_image` tools from being registered so they do not clash with other search providers (#65).

### Changed

- **Dependencies:** Bump undici to 8.11.2 and dev tooling to pi 0.86.1, which clears the high-severity undici advisories (GHSA-rfgv-xxqx-mfg5, GHSA-w293-vg96-wgc3) reported by `yarn audit`.

### Fixed

- **Emoji corruption:** `sanitizeText` now only replaces unpaired surrogates, so valid emoji and other astral characters are no longer turned into U+FFFD (#66, #67, thanks @sobh).
- **OAuth response decompression:** Use the existing Undici fetch for Google OAuth requests so SDK hosts do not parse raw gzip bytes as JSON with Node 26 built-in fetch (#69, thanks @Nyarlathoteppppp).

## [0.8.1] - 2026-09-28

### Added

- **Google Search grounding:** `google_search` and `/antigravity.search` run an isolated Cloud Code Assist search request through the signed-in session (#62).

### Fixed

- **Oh My Pi install:** Load `registerApiProvider` from a namespace import so `omp plugin install npm:pi-antigravity` does not fail when the bundled Pi runtime omits that export (#61).
- **Wire fingerprint:** Match Antigravity CLI 1.2.4 user-agent labels and keep multi-turn `last_execution_id` off the first step, with separate trajectory ids per session (#63).

## [0.8.0] - 2026-09-20

### Added

- **Linked Google accounts:** `/login antigravity` keeps previous accounts in `~/.pi/agent/antigravity-accounts.json`. `/antigravity.accounts` lists, switches, and removes them. A hard quota wall automatically fails over to the next linked account (#47, #58).

### Changed

- **Yarn 4 toolchain:** Development, CI, and publish use Corepack-pinned Yarn 4 instead of Bun. Installs run with lifecycle scripts disabled, lockfile checksum verification, a 3-day npm publish age gate, and `yarn npm audit`. Releases publish with npm provenance.

### Fixed

- **Pi 0.86 tools and system prompt:** Read prompt and tool declarations from normalized transcript system messages (`getCurrentSystemPrompt` / `getCurrentTools`, with a local replay fallback) so requests are not sent without tools (#51, #52, #53, #54, #55, #57).
- **Startup freeze:** TLS pre-warm runs on the first Antigravity request instead of at extension load, so Pi startup is not blocked for ~10s on Node 24 (#50).

## [0.7.1] - 2026-09-03

### Added

- **Dynamic model discovery:** Refresh the selectable catalog from authenticated `fetchAvailableModels`, group runtime thinking variants into public Pi model IDs, and retain a last-known-good cache with conservative static fallback models.

### Fixed

- **Tool schema references:** Resolve local JSON Schema `$ref` pointers, including nested, escaped, repeated, cyclic, and array-index references, while isolating invalid tool declarations and reporting diagnostics.
- **Gemini reasoning:** Respect reasoning-off selections for dynamically discovered Gemini models.

## [0.7.0] - 2026-09-02

### Added

- **Gemini 3.8 Flash:** Added public model `gemini-3.8-flash` with Low, Medium, and High thinking-effort routing to `gemini-3.8-flash-low|medium|high`. Falls back to Gemini 3.7 Flash if the runtime is not yet advertised on an endpoint.

## [0.6.0] - 2026-09-02

### Added

- **Live cost tracking:** Model catalog now includes standard API-equivalent rates, and streams report calculated usage cost so Pi's statusline is no longer stuck at `$0.00` (#30).
- **Image generation:** `/antigravity.image` and the `generate_image` tool create images through Cloud Code Assist using the signed-in Antigravity account (#21).

### Changed

- **System prompt:** When Pi provides `context.systemPrompt`, it is sent as `systemInstruction` without the hardcoded Antigravity persona prefix (#27).

## [0.5.2] - 2026-08-30

### Fixed

- **Node Pi CLI:** The extension no longer uses `Bun.*` APIs at load time. `pi` (Node) can load it again; OAuth, hashing, env, and HTTP go through Node/`fetch`/`undici`.

## [0.5.1] - 2026-08-30

### Fixed

- **CI / publish:** Install Bun from the official script instead of `oven-sh/setup-bun`, which this repository's GitHub Actions allowlist rejects.

## [0.5.0] - 2026-08-30

### Changed

- **Bun runtime:** The extension is Bun-only. OAuth uses `Bun.serve`, hashing uses `Bun.CryptoHasher`, HTTP uses Bun's `fetch` pool (no `undici`), and the toolchain is Bun. This works when Pi itself is running on Bun (the compiled `pi` binary). The npm-installed Node `pi` CLI will not load Bun APIs.
- **Antigravity request shape:** Gemini 3.6/3.7 Flash use per-effort runtime IDs and `thinkingLevel`; 3.5 Flash and 3.1 Pro send `thinkingBudget`. Requests use the `antigravity/hub` user-agent, `daily-cloudcode-pa` first, default `VALIDATED` tool mode, and the `agent/<id>/<ts>/<trajectory>/<step>` request envelope.

### Fixed

- **Cross-provider tool history:** Unsigned Gemini 3+ function calls from other providers are replayed as text observations instead of triggering a `thought_signature` 400 (#22).
- **Error stops:** Stream errors now keep the provider `finishReason` and skip aborted/errored assistant turns on replay (#23).
- **Foreign thinking:** Thinking blocks from other models are dropped from Gemini history so they are not copied into the visible answer (#24).
- **Tool images:** Image blocks on `toolResult` messages are sent as `inlineData` (#25).
- **Prompt cache:** Fallback tool-call IDs no longer include `Date.now()`, so history stays byte-stable across turns (#26).
- **Compat registry:** Register `antigravity-api` with `@earendil-works/pi-ai/compat` so plugins like `pi-condense` can stream Antigravity models (#29).

## [0.4.1] - 2026-08-22

### Fixed

- **Proxy-aware requests:** When `HTTP_PROXY`, `HTTPS_PROXY`, or `ALL_PROXY` is set, skip the private keep-alive dispatcher so requests use Pi's proxy-aware global dispatcher instead of connecting around the proxy (#20).
- **Command display:** `/antigravity.usage`, `/antigravity.models`, and `/antigravity.doctor` no longer `console.log` into the interactive TUI (which overwrote the editor and status chrome). Reports go through Pi's chat `notify` in interactive mode and stdout only in headless mode (#19).

## [0.4.0] - 2026-08-22

### Performance

- **Keep-alive connection pool:** Provider requests now go through a long-lived `undici` dispatcher (60s idle keep-alive, 5 min max) so consecutive turns reuse one socket. Node's built-in fetch drops an idle socket after 4 seconds unless the server advertises a longer `Keep-Alive: timeout=`, and the Cloud Code Assist endpoint sends no such header, so every turn previously paid a fresh DNS + TCP + TLS handshake. Measured against the production endpoint with a 6 second gap between turns, median request-initiation time dropped from 97 ms to 30 ms. The dispatcher is scoped to this provider's own requests rather than installed globally, so it does not change HTTP behaviour for the rest of the host process. Disable with `ANTIGRAVITY_NO_KEEPALIVE=1`; opt into HTTP/2 with `ANTIGRAVITY_HTTP2=1`.
- **Connection pre-warm:** The TLS connection to the primary endpoint is opened when the extension loads, so the first message of a session skips the handshake as well. Disable with `ANTIGRAVITY_NO_PREWARM=1`.
- **Smaller request prefill:** Removed a duplicated copy of the Antigravity system instruction that was sent inside an `[ignore]` wrapper on every request, trimming 228 characters from every request body.

### Changed

- **SSE read buffer:** The streaming reader now advances a read offset and compacts its buffer once per network chunk instead of re-slicing it for every parsed line. This is a readability change, not a performance one: V8 represents the old `slice` as a sliced string rather than a copy, and benchmarking the two loops over a 1.6 MB response showed no meaningful difference.

### Tests

- Added `scripts/test-stream-sse.ts`, which replays a fixed SSE body at nine different chunk sizes (down to 1 byte) and asserts the parsed text, thinking, tool calls, usage, and emitted event sequence are identical for every chunk boundary.

## [0.3.1] - 2026-08-19

### Performance

- **Fast Time-to-First-Token (TTFT):** Bypassed pre-flight model discovery round-trips for known static models (`gemini-3.7-flash`, `claude-sonnet-4-6`, etc.), immediately sending streaming requests with verified runtime IDs and falling back to dynamic lookup only when needed.
- **Fast-path endpoint discovery:** Updated model discovery to prioritize the primary production endpoint and return immediately upon match, eliminating latency stalls from slower sandbox endpoints.
- **Parallelized usage & quota fetch:** `fetchAccountUsage()` now runs `loadCodeAssist`, `retrieveUserQuotaSummary`, and `fetchMergedAvailableModels` concurrently in a single `Promise.all()`, roughly halving `/antigravity.usage` execution time.

### Fixed

- **Turn alternation & message merge:** Automatically merge consecutive same-role messages (`user` or `model`) and guarantee initial user turn in `convertMessages()`, preventing 400 Bad Request multi-turn errors from Google Cloud Code Assist.
- **Base64 image Data URLs:** Sanitize image data by stripping `data:...;base64,` prefixes and auto-detecting MIME types in `asTextParts()` to prevent image payload rejection by Gemini.
- **Tool schema `$ref` dereferencing:** Inlined local `$defs` / `definitions` in tool schemas before meta keyword stripping, preventing dangling `$ref` schema errors on complex custom tools.
- **OAuth server socket cleanup:** Added friendly `EADDRINUSE` messaging for port 51121 and called `server.closeAllConnections()` for immediate socket teardown upon sign-in completion.

### Diagnostics

- **Latency & Doctor enhancements:** Added `lastLatencyMs` to `/antigravity.doctor` and introduced a safe `maskEmail` utility.

## [0.3.0] - 2026-08-16

### Performance

- **Parallelized model discovery:** `fetchAvailableRuntimeModel` probed 2 endpoints × 3 request-body variants sequentially (up to 6 awaited round-trips) on every cache miss before a generation request could even start. Fired concurrently instead, and removed two variants that were provably dead weight — one always returned a 400 (`cloudaicompanionProject` isn't a real field on this endpoint) and one was byte-identical to another. Measured against the live backend: cold model discovery down from ~3.6s to ~1.4s (2.5x), and the full cold-start setup path (token refresh + discovery) down from ~5.8s to ~1.1s (5.2x).
- **Skip redundant project discovery on token refresh:** `refreshAntigravityToken` always called `loadCodeAssist` even though its cache is keyed by token and a refresh always mints a new one, guaranteeing a wasted round-trip. Now skipped whenever the credentials already carry a `projectId` (the normal case).
- **Longer caches:** model-discovery and project-id caches extended from 10/5 minutes to 30 minutes, so the (now much cheaper) cold path is hit a third as often.
- **Parallelized `/antigravity.usage` and `/antigravity.models`:** merged model-catalog fetch across endpoints concurrently instead of sequentially, and dropped the same dead request-body variant.

## [0.2.10] - 2026-08-15

### Documentation

- **README & Security Polish:** Reorganized documentation with a table of contents, clear onboarding structure, detailed breakdown of required OAuth scopes in a reference table, and updated security policy.

## [0.2.9] - 2026-08-15

### Fixed

- **Gemini 3.7 Flash runtime routing:** Route every displayed effort through the live `gemini-3.7-flash-tiered` runtime and send Low, Medium, or High via `generationConfig.thinkingConfig`. Add the `aicode` OAuth scope used by the current Antigravity CLI so future logins receive the complete model catalog.

## [0.2.8] - 2026-08-14

### Added

- **Gemini 3.7 Flash Support:** Added public model `gemini-3.7-flash` with Low, Medium, and High thinking-effort routing to `gemini-3.7-flash-low|medium|high` and 65,536 output token budget.
- **Graceful Runtime Fallback:** Added automatic runtime candidate fallback (e.g. falling back to Gemini 3.6 Flash when 3.7 Flash is requested before backend deployment/activation) to prevent 404 stream rejections during server-side model rollouts.

## [0.2.7] - 2026-08-14

### Added

- **Gemini 3.7 Flash Support:** Added public model `gemini-3.7-flash` with Low, Medium, and High thinking-effort routing to `gemini-3.7-flash-low|medium|high` and 65,536 output token budget.

## [0.2.6] - 2026-08-04

### Fixed

- **Claude/GPT tool schema 400s:** Normalize custom-tool bridge schemas with an allowlist (`type`, `description`, `properties`, `required`, `items`, `enum`) instead of a denylist, so keywords like `nullable` and JSON Schema type unions (`["string","null"]`) no longer trigger `Unknown name` / Invalid JSON payload rejections from Cloud Code Assist.
- **Request-format error diagnostics:** Include the backend rejection message in friendly 400 errors so the unknown field is visible without digging through raw API responses.

## [0.2.5] - 2026-07-27

### Fixed

- **Maximum Output Token Limit (#6):** Default `maxOutputTokens` request budget now uses the model's full verified maximum output capacity instead of an arbitrary 8192-token fallback limit, preventing premature completion cut-offs on long responses. Added request-side token clamping matching exact backend per-runtime limits (65,536 for Gemini 3.6/3.5 Flash, 65,535 for Gemini 3.1 Pro, 64,000 for Claude Opus/Sonnet, 32,768 for GPT-OSS 120B) to prevent 400 Bad Request errors when caller options exceed model ceilings.
- **Thinking Model Accessibility & Routing (#7):** Added unit regression tests ensuring all public model IDs and thinking levels expose backend-supported routing and hiding unavailable levels. Recorded live model map keys and display labels across all advertised efforts.

## [0.2.4] - 2026-07-23

### Performance

- Skip redundant `loadCodeAssist` HTTP call per inference when credentials already carry a project ID.
- Cache `fetchAvailableRuntimeModel` results for 10 minutes, eliminating 2–6 repeated HTTP calls on every stream request.
- Rewrite SSE stream parser to use index-based scanning instead of `split('\n')`, removing per-chunk array allocations.
- Consolidate `loadCodeAssist` in `/antigravity.usage`: reuse a single response for both project ID resolution and tier info, and run quota summary fetch in parallel.
- Replace O(n) `projectCache` eviction with O(1) LRU (insertion-order delete).

## [0.2.3] - 2026-07-23

### Fixed

- Show only the thinking levels supported by each Antigravity model instead of every Pi level.

## [0.2.2] - 2026-07-21

### Added

- Gemini 3.6 Flash (`gemini-3.6-flash`) with Low/Medium/High thinking-effort routing to `gemini-3.6-flash-low|medium|high`.

### Changed

- Runtime model discovery keeps searching endpoint candidates so daily/sandbox-only models (currently 3.6 Flash) resolve correctly.

## [0.2.0] - 2026-07-21

### Added

- Isolated per-request diagnostics and the `/antigravity.doctor` command for sanitized provider troubleshooting.
- Coverage for model routing, tool-schema normalization, stable project IDs, and Claude tool-call conversion.

### Changed

- Split the provider into focused auth, client, diagnostics, models, streaming, types, usage, and utility modules.
- Made project-ID fallback stable per authenticated account instead of depending on the local working directory.
- Clarified OAuth client behavior and how to use a custom Google Cloud OAuth client.
- Bumped the package version to 0.2.0.

### Security

- Centralized API endpoint validation, callback loopback enforcement, and diagnostic secret redaction.
