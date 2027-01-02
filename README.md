# pi-antigravity

[![npm version](https://img.shields.io/npm/v/pi-antigravity?logo=npm)](https://www.npmjs.com/package/pi-antigravity)
[![npm downloads](https://img.shields.io/npm/dm/pi-antigravity?logo=npm)](https://www.npmjs.com/package/pi-antigravity)
[![license](https://img.shields.io/npm/l/pi-antigravity)](LICENSE)
[![Sponsor](https://img.shields.io/badge/Sponsor-GitHub-ea4aaa?logo=github)](https://github.com/sponsors/Rahularya01)
[![omp status](https://omppackages.com/badge/pi-antigravity.svg)](https://omppackages.com/packages/pi-antigravity)

**pi-antigravity** is a [Pi Coding Agent](https://pi.dev) provider for Google Antigravity that talks **strictly through the official Antigravity CLI (`agy acp`)** over the Agent Client Protocol (ACP) — while keeping Pi's native experience intact.

- **Official CLI transport (strictly ACP-only):** Never uses third-party OAuth clients, never spoofs Antigravity wire headers, and never sends direct requests to `cloudcode-pa` endpoints. All authentication, model access, and quota handling go exclusively through your installed official `agy` CLI. Note: Google's Antigravity terms/FAQ still restrict third-party coding harnesses with consumer logins — see [#154](https://github.com/Rahularya01/pi-antigravity/issues/154); if strict compliance is required, use `agy` directly or a Google AI Studio / Vertex AI API key.
- **Works like native Pi:** Bridges Pi's active tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, `read_url_content`, and custom Pi extensions) to `agy acp` over a local bearer-authenticated loopback MCP server so **Pi itself executes and renders every coding tool** with Pi's diffs, hooks, and permissions.
- **Live thinking & session continuity:** Syncs Pi's thinking level (`Shift+Tab`) to `agy acp` `thought_level`, streams `agent_thought_chunk` into Pi's collapsible thinking blocks, forwards Pi's registered MCP servers, persists discovered models across restarts, and resumes ACP sessions via `session/load`.
- **Quota-friendly:** Reuses the persistent ACP session for prompt caching, lets `agy acp` use its built-in `search_web` and `image-generator` directly during Antigravity chats (zero nested session overhead), and reuses a warm idle-reaped helper session for slash commands and non-Antigravity tool calls.

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [Commands](#commands)
- [Tools](#tools)
- [Configuration](#configuration)
- [Upgrading from 0.16.x](#upgrading-from-016x)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Requirements

- Node **22.19.0 or later**
- Pi Coding Agent and Pi AI version **0.80.0 or later**
- Official **Antigravity CLI (`agy`)** installed and signed in (`agy login`)

## Install

Install from npm:

```bash
pi install npm:pi-antigravity
```

Or install the latest repository version:

```bash
pi install git:github.com/Rahularya01/pi-antigravity
```

On Oh My Pi, install the same package with `omp plugin install npm:pi-antigravity`.

Restart Pi (or run `/reload`) after installation. To update later, run `pi update npm:pi-antigravity`.

## Quick start

1. Install the official Antigravity CLI (`agy`) and sign in with `agy login` (or run `/login antigravity` / `/antigravity.acp login` inside Pi, which delegates to `agy acp --login`).
2. Start Pi and pick a model (use `/antigravity.models` to see all models advertised by your account):

   ```text
   /model antigravity/gemini-4-neon
   ```

3. Use `Shift+Tab` in Pi to adjust thinking level (`low`, `medium`, `high`, `xhigh`).
4. Start working:
   - Pi's coding tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, `read_url_content`, and custom extensions) run natively inside Pi with Pi's diffs, hooks, and permissions.
   - Antigravity's built-in `search_web` and `image-generator` work directly inside your Antigravity session without extra nested session overhead.
   - Native Antigravity tool permissions prompt in Pi's UI (or can be configured with `/antigravity.acp mode <default|accept-edits|auto|plan>`).
   - Native Antigravity slash commands and skills (`/plan`, `/boost`, `/browser`, `/teamwork`, `/goal`, etc.) are available via `/antigravity.acp commands` and `/antigravity.acp run /<command> [args]`.

## Commands

<!-- prettier-ignore -->
| Command | Description |
| --- | --- |
| `/login antigravity` | Run the official `agy acp --login` authentication flow. |
| `/model antigravity/<model-id>` | Choose an Antigravity model discovered from `agy`. |
| `/antigravity.acp` | Show ACP server status, active profile, host stats, version, tier, session ID, mode, bridged Pi tools count, and last turn timing metrics. |
| `/antigravity.acp profile` | List and interactively switch between official `agy` CLI profiles (`default` and `~/.agy-profiles/*`, shared with `opencode-antigravity-agent`). |
| `/antigravity.acp profile use <name>` | Switch the active Antigravity CLI profile (recycles ACP host and refreshes models). |
| `/antigravity.acp profile add [name]` | Sign into a new isolated Google account under `~/.agy-profiles/` via official `agy login` (Linux). |
| `/antigravity.acp profile remove <name>` | Log out and delete an isolated profile under `~/.agy-profiles/`. |
| `/antigravity.acp mode <default\|accept-edits\|auto\|plan>` | Switch the active ACP permission/execution mode. |
| `/antigravity.acp auto-approve <on\|off>` | Toggle automatic approval of native ACP permission requests. |
| `/antigravity.acp commands` | List all Antigravity native slash commands & skills (`/plan`, `/boost`, `/browser`, `/teamwork`, `/goal`, etc.). |
| `/antigravity.acp run /<command> [args]` | Forward any native Antigravity slash command or skill directly to `agy acp`. |
| `/antigravity.acp restart` | Gracefully recycle the shared `agy acp` host (draining active turns) and warm a fresh process. |
| `/antigravity.acp clean` | Permanently delete the current idle session's saved Antigravity conversation copy (`agy conversations clean --yes`) while keeping Pi's transcript. |
| `/antigravity.acp debug [on\|off]` | Toggle local timing and tool-count logs (excluding prompts, arguments, and secrets). |
| `/antigravity.acp reset` | Close the current ACP session so the next turn starts fresh. |
| `/antigravity.acp login` | Launch `agy acp --login`. |
| `/antigravity.usage` | Show quota pools and reset timers via `agy usage`, highlighting low quotas. |
| `/antigravity.models` | List available models and thinking levels via `agy models`. |
| `/antigravity.credits [on\|off]` | Check or toggle `useG1Credits` in official `~/.gemini/antigravity-cli/settings.json`. |
| `/antigravity.refresh` | Force refresh and persist the model catalog from `agy`. |
| `/antigravity.image <prompt>` | Generate an image via official `agy acp` and save it under `.pi/generated-images/`. Supports `--ratio 16:9` and `--path file.png`. |
| `/antigravity.search <query>` | Search the web via official `agy acp` (`search_web`). Supports `--thinking` and `--url <url>`. |
| `/antigravity.fetch <url>` | Read a public web page as Markdown (direct public HTTP fetch, no Google API calls). Supports `--raw`. |
| `/antigravity.doctor` | Actively probe CLI executable, sign-in status, ACP initialization, and authenticated loopback MCP ping. |

## Tools

The package registers three optional model-facing tools alongside the provider extension (disable individually via `pi config`, `ANTIGRAVITY_NO_EXTRA_TOOLS=1`, `ANTIGRAVITY_NO_SEARCH_TOOL=1`, `ANTIGRAVITY_NO_IMAGE_TOOL=1`, or `ANTIGRAVITY_NO_FETCH_TOOL=1`):

- **`google_search`** — Web search routed strictly through a least-privilege warm `agy acp` helper session (`search_web` permission only). Available to non-Antigravity Pi models (while Antigravity chats use `agy`'s built-in `search_web` directly).
- **`generate_image`** — Image generation routed strictly through a least-privilege warm `agy acp` helper session (`image-generator` subagent, saved inside the project under `.pi/generated-images/` or project-relative `path`, with optional project-relative `referenceImages`). Available to non-Antigravity Pi models (while Antigravity chats use `agy`'s built-in `image-generator` directly).
- **`read_url_content`** — Public `http(s)` page reader converting HTML to GitHub-Flavored Markdown locally (SSRF-guarded against local/private IPs and DNS rebinding, oversized pages saved to a private `0600` temp file, zero Google API calls). See [docs/reader-guarantees.md](docs/reader-guarantees.md).

## Configuration

All environment variables start with `ANTIGRAVITY_` (the legacy `NOAGY_` prefix is also accepted).

<!-- prettier-ignore -->
| Variable | Purpose |
| --- | --- |
| `ANTIGRAVITY_ACP_BIN` | Explicit path or command name for the official `agy` CLI executable. Defaults to `agy` on `PATH` (or `~/.local/bin/agy`). |
| `ANTIGRAVITY_ACP_PROFILE` | Override the active Antigravity CLI profile (`default` or a profile name under `~/.agy-profiles/` on Linux; shared with `opencode-antigravity-agent`). |
| `ANTIGRAVITY_ACP_MODE` | Initial ACP mode: `default` (ask per permissions), `accept-edits`, `auto`, or `plan`. |
| `ANTIGRAVITY_ACP_AUTO_APPROVE` | Set to `1` to automatically approve native ACP permission requests (useful for headless / `pi -p` runs). Also honors `ANTIGRAVITY_ACP_DANGEROUSLY_SKIP_PERMISSIONS=1`. |
| `ANTIGRAVITY_ACP_SANDBOX` | Set to `1` to pass `--sandbox` when launching `agy acp`. |
| `ANTIGRAVITY_ACP_ADD_DIRS` | Path-delimiter-separated extra workspace directories passed via `--add-dir` to `agy acp`. |
| `ANTIGRAVITY_ACP_IDLE_TIMEOUT_MS` | Maximum silence in ms while awaiting an ACP prompt update before cancelling the stalled turn and returning an error (default `300000`; set `0` to disable). Paused while Pi executes bridged tool calls or awaits interactive permission prompts. |
| `ANTIGRAVITY_ACP_TOOL_PARK_MS` | Duration in ms before a long-running bridged Pi tool cleanly splits the ACP turn (default `165000`, ahead of `agy`'s hard 180s MCP timeout; set `0` to disable). Finished tool results resume on the same ACP session. |
| `ANTIGRAVITY_ACP_WARMUP` | Pre-sign-in warmup policy for the shared `agy acp` host: `adaptive` (default; warms on `model_select` or when active at startup), `always`, or `off`. |
| `ANTIGRAVITY_ACP_HOST_IDLE_MS` | Idle timeout in ms before reaping an unused shared `agy acp` process (default `3600000` / 60 min; set `0` to disable). |
| `ANTIGRAVITY_QUOTA_WARNING_PERCENT` | Threshold percentage at or below which `/antigravity.usage` highlights pools with `[LOW QUOTA]` (default `10`; set `0` to disable). |
| `ANTIGRAVITY_FORWARD_PI_RULES` | Opt-in forwarding of Pi instructions to `_meta.antigravity.systemPrompt.append`: `1`/`global` forwards `~/.pi/agent/AGENTS.md` (or `$PI_CODING_AGENT_DIR/AGENTS.md`) only when present in Pi's `context.systemPrompt` (keeping isolated subagents scoped), and `system`/`all` forwards Pi's `context.systemPrompt` minus project `AGENTS.md`/`GEMINI.md` files auto-discovered by `agy`. |
| `ANTIGRAVITY_WEB_FETCH_MAX_CHARS` | Character budget for `read_url_content` / `/antigravity.fetch` before spilling to a temp file (default `60000`). |
| `ANTIGRAVITY_CONTEXT_GUARD_TOKENS` | Token threshold for compacting Pi's Antigravity transcript after a settled run (default: 80% of the active model's context window; set `0` to disable). Needed because ACP session usage tracks `agy`'s conversation, not the growing Pi transcript. |
| `ANTIGRAVITY_NO_EXTRA_TOOLS` | Set to `1` to disable registering `google_search`, `generate_image`, and `read_url_content` tools (slash commands stay available). |
| `ANTIGRAVITY_NO_SEARCH_TOOL` | Set to `1` to disable only `google_search`. |
| `ANTIGRAVITY_NO_FETCH_TOOL` | Set to `1` to disable only `read_url_content`. |
| `ANTIGRAVITY_NO_IMAGE_TOOL` | Set to `1` to disable only `generate_image`. |
| `ANTIGRAVITY_DEFER_TOOLS` | Set to `1` to register extra tools with `exposure: "deferred"`. |

## Upgrading from 0.16.x

Starting in **0.17.0**, `pi-antigravity` is strictly ACP-only:

1. Install the official `agy` CLI and run `agy login` (instead of the old third-party OAuth callback flow).
2. Legacy direct-HTTP variables (`ANTIGRAVITY_BASE_URL`, `ANTIGRAVITY_PROXY`, `ANTIGRAVITY_CLIENT_ID`, `ANTIGRAVITY_ENTERPRISE`, etc.) and Pi-side multi-account rotation (`/antigravity.accounts`) have been removed. Manage accounts and enterprise/API-key auth directly through `agy`.
3. Update your selected model if needed (for example `/model antigravity/gemini-4-neon` or run `/antigravity.refresh`).

## Troubleshooting

- **`Official agy CLI not found on PATH`:** Install the official Antigravity CLI (`agy`) and ensure it is on your `PATH`, or set `ANTIGRAVITY_ACP_BIN=/path/to/agy`.
- **Not signed in / auth error:** Run `agy login` in your terminal or `/antigravity.acp login` in Pi.
- **Model missing or outdated:** Run `/antigravity.refresh` (or `/antigravity.models` to inspect what `agy models` advertises).
- **Video input:** ACP `session/prompt` currently supports `text` and `image` blocks only (matching Pi core's message content types; tracked in [#164](https://github.com/Rahularya01/pi-antigravity/issues/164)).
- **Check diagnostics:** Run `/antigravity.doctor` or `/antigravity.acp` for sanitized runtime details.

## Development

This repo uses [Yarn 4](https://yarnpkg.com/) via Corepack for install, scripts, and CI:

```bash
corepack enable
yarn install --immutable
yarn check
```

To run the live 7-feature ACP smoke test against your local `agy` binary:

```bash
yarn smoke:acp
```

## Support the project

If `pi-antigravity` is useful to you, consider [sponsoring the project on GitHub](https://github.com/sponsors/Rahularya01).

## License

[MIT](LICENSE)
