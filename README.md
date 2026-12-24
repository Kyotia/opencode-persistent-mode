# Persistent Mode (∞) for OpenCode Desktop

[![License: No Paid Resale](https://img.shields.io/badge/License-No--Paid--Resale-red.svg)](LICENSE)

[Русская версия](README.ru.md)

An OpenCode Desktop plugin that adds an autonomous goal-driven loop: the agent keeps taking verified steps after a turn ends, tracks its goal, plan and progress, can rest without spending tokens, and stops when the goal is done or a limit is reached.

> **Note:** OpenCode already has a built-in persistent mode for ChatGPT models. Persistent Mode (∞) is a community-built analog of that feature that works with **all models and providers** — not only ChatGPT — with shared Go/Console budgets, provider rate-limit detection, local limits, and self-review.

Repository: [github.com/Kyotia/opencode-persistent-mode](https://github.com/Kyotia/opencode-persistent-mode) · Author: [drize (Kyotia)](https://github.com/Kyotia)

## Screenshots

Composer button — left click toggles Persistent mode, right click opens **Limits & stop**:

![Persistent mode composer button](docs/screenshots/composer-button.jpg)

**Limits & stop** panel:

![Limits & stop panel](docs/screenshots/limits-panel-en.png)

## Features

- **∞ Persistent** button in the composer:
  - **left click** is a plain toggle: off → enable for this chat (the button turns purple), on → turn off immediately, with no goal card or confirmation dialogs;
  - **right click** opens **Limits & stop**: OpenCode Go percentages, Console budgets, auto-detected provider rate-limit windows, reset times and stop thresholds.
- **Language:** the GUI follows OpenCode's interface language (by default the system language). English is the default and fallback for any other language; Russian is shown when OpenCode uses the Russian interface. The plugin ships `locales/en.json` and `locales/ru.json`. Set `locale: "en"` in options to force the panel to English regardless of the OpenCode interface language.
- The right-click panel includes an **“Auto-approve access to other folders”** switch: while ∞ is active, OpenCode `external_directory` permission requests are allowed automatically for that session and its subagents so the loop is not blocked waiting for a click. Explicit `deny` rules and all other permissions (edit/bash/read, etc.) are unchanged. Off by default.
- **Universal provider limits (not only OpenCode Go):** the plugin reads model HTTP response headers (`x-ratelimit-*`, `ratelimit-*`, `anthropic-ratelimit-*`, unified 5h/7d) and HTTP 429 responses, shows used/remaining percentage meters, and **stops the agent when a provider reports a real limit** — HTTP 429 or 100% used. There is no artificial "providers" percentage threshold: a 90% window does not stop the agent by itself; only a hard limit or local/Go/Console limit stops the loop. Expired provider windows are ignored after their reset time. Local budgets (steps, time, cost, stalled steps, failures) apply to every provider and work without OpenCode Go. The friendly-name catalog covers 61 providers and plans (OpenAI, Anthropic, Google, OpenRouter, DeepSeek, xAI, Mistral, Groq, GitHub Copilot and more); a provider appears in the panel after its first response carrying such headers or a 429.
- Persistent mode applies only to the chat where it was enabled. Enabling it while a turn is already running adopts the current prompt as the goal and steers the Persistent mode instruction into the in-flight turn.
- Turning the mode off does not interrupt the current reply: it finishes as a normal turn and no auto-continuation runs. Use the composer's stop button to abort the reply itself.
- The model receives a `## Persistent mode (active)` system prompt (goal, criteria, plan, progress, budget) and the `persistent` tool (`plan`, `progress`, `rest`, `wait`, `done`, `continue`). A plain-text “done” or “ready” in chat does not finish the mode.
- **Mandatory self-review before completion:** by default (`reviewRounds: 1`) the first `done` does not end the goal. Persistent mode starts a self-review step where the agent must re-check every completion criterion against the real workspace, run tests/build/checks, look for bugs, edge cases, regressions and rough edges, fix what needs fixing and record it with `progress`. Only the next verified `done` with concrete evidence moves the state to `completed` and stops the loop. If the review finds issues, fixing them and calling `done` again completes the goal. Set `reviewRounds: 0` in options to disable the gate, or a higher number to require several review rounds.
- Limits are enforced on the server before every step and by a 30-second monitor, so stopping works even when the desktop window is closed.

## Compatibility

- Tested with **OpenCode Desktop 2.6.7**, plugin contract **1.22**, `gui-experimental` GUI API and the `server-rpc` capability.
- **Resilient to OpenCode updates:** optional hooks, services, storage and event APIs are feature-detected with safe fallbacks, malformed hook payloads are ignored instead of crashing, and a throwing storage method falls back to an in-memory copy. If the `experimental.idle` hook is unavailable, idle continuation falls back to session events; if typed event subscription is rejected, it retries without filters; duplicate idle signals are deduplicated. The GUI works with missing optional services and uses the embedded English catalog if `I18n` is unavailable. Provider limits from response headers and local budgets keep working even if OpenCode changes or removes its Go/Console API.
- The plugin still relies on experimental OpenCode plugin APIs, which may change between releases. Keep `@opencode/plugin` and `contract` in sync with OpenCode.

## Security & privacy

- **No telemetry.** The plugin does not collect analytics, usage statistics, or personal data and does not send anything to the author.
- **What it reads.** OpenCode Go limits (5-hour, week, month) and OpenCode Console budgets are read only from the official OpenCode endpoints using the credential of the active OpenCode integration; the plugin does not store tokens or credentials. Provider rate-limit meters are parsed locally from model HTTP response headers and HTTP 429 statuses. Goals, plans, cached limits and settings live only in OpenCode's local plugin storage.
- **Auto-approve external folders is off by default.** The “Auto-approve access to other folders” switch is opt-in and only upgrades `ask` to `allow` for `external_directory` requests while Persistent mode is actively running for that session and its subagents. Explicit `deny` rules and all other permissions (read/edit/bash/…) are untouched.

## Installation

### One command (recommended)

Install the plugin with the built-in OpenCode CLI command (bundled with OpenCode Desktop):

```bash
opencode plugin add github:Kyotia/opencode-persistent-mode
```

You can pin a branch or commit: `github:Kyotia/opencode-persistent-mode#main`. The command downloads the package, installs it into OpenCode's cache and adds it to the global `opencode.json` — no manual folder copying is needed.

After installation, restart OpenCode Desktop (or run `opencode reload`). On first launch the app asks once to trust the third-party plugin — click **Enable**. This is OpenCode's standard security check and needs no manual file installation.

Useful commands:

```bash
opencode plugin list                 # verify the plugin is installed
opencode plugin update               # update the plugin from the repository
opencode plugin remove github:Kyotia/opencode-persistent-mode
```

### Manual installation (fallback / development)

1. Copy the plugin folder to `~/.config/opencode/plugins/persistent-mode` (Windows: `%USERPROFILE%\.config\opencode\plugins\persistent-mode`).
2. In OpenCode Desktop open **Settings → Plugins**, enable **Persistent Mode** and confirm **Enable** in the trust dialog.
3. Trust is tied to the SHA-256 of the plugin files, so it is requested again after any file change.

Development requires Node.js 22+:

```bash
npm ci
npm run check
```

## Usage

- Click **∞ Persistent** (it turns purple) and send a message describing the goal. If an agent turn is already running, the current request becomes the goal immediately.
- Click **∞ Persistent** again to turn the mode off. The button returns to normal and the goal and auto-continuation are removed.
- Right-click the button to open **Limits & stop**:
  - OpenCode Go percentage meters with reset countdowns;
  - automatically discovered OpenCode Console budgets (when the workspace has them) shown in the same percentage-only style — no provider picker or manual setup;
  - **“Auto-approve access to other folders”** switch — automatically allows `external_directory` requests while ∞ is running (for the session and its subagents); the setting is shared across chats and persists across restarts;
  - **“Providers · auto-detected”** block — used percentage bars with “remaining N% · resets in …” and hard rate-limit badges from used providers' response headers;
  - threshold presets `70% / 80% / 85% / 90% / Off` and a custom three-value prompt (5h, week, month);
  - step/time/cost/stalled-step/failure budgets stop any provider, even without OpenCode Go or Console connected.

## Provider limit auto-detection and stopping

The plugin automatically parses model response headers and HTTP 429 responses and adds the provider to the “Providers · auto-detected” block:

- **OpenAI-compatible:** `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests`, and the matching `*-tokens` pairs (OpenAI, Groq, Cerebras, Together AI, Fireworks AI, DeepSeek, xAI, Mistral, OpenRouter, SiliconFlow, Novita and other OpenAI-compatible APIs);
- **Anthropic:** subscription unified windows `anthropic-ratelimit-unified-5h-utilization` / `...-7d-utilization` with `...-reset`, falling back to `anthropic-ratelimit-requests-*` and `...-tokens-*`;
- **generic:** `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset` and IETF `ratelimit-limit`, `ratelimit-remaining`, `ratelimit-reset`;
- **HTTP 429:** recorded as a hard rate-limit window (with `Retry-After` reset time when present), even when the provider exposes no rate-limit headers.

The friendly-name catalog contains **61 providers and plans**: OpenAI, Anthropic, Claude Agent, Gemini API key, Google AI Ultra plan, Vertex, GitHub Copilot, OpenRouter, DeepSeek, xAI, Mistral, Groq, Cerebras, Together AI, Fireworks AI, Perplexity, Poe, Requesty, SiliconFlow, Synthetic, Venice AI, Vercel AI Gateway, Z.AI, Zhipu AI, Moonshot AI, Kimi For Coding, Alibaba, MiniMax, Nebius, Novita AI, Nvidia, SambaNova, Baseten, Cloudflare, Cohere, Deep Infra, Friendli, Inception, Morph, Upstage, LiteLLM, DevPass (LLM Gateway) and more.

A provider appears in the panel after its first response carrying such headers or a 429. Detected windows are used for **hard-limit stopping**: when a provider reports HTTP 429 or 100% used in an active (non-expired) window, Persistent mode blocks the goal and interrupts the current turn. Because the provider limit was actually reached, the stop does not depend on any percentage threshold. Windows past their reset time are ignored. If a provider does not expose headers, it is still covered by local budgets (steps, time, cost, stalled steps, failures) and by OpenCode Console budgets when configured.

## Default limits

| Limit | Default | Configured in |
| --- | --- | --- |
| OpenCode Go, 5-hour window | 85% | right-click panel or `maxRollingPercent` |
| OpenCode Go, weekly | 90% | right-click panel or `maxWeeklyPercent` |
| OpenCode Go, monthly | 90% | right-click panel or `maxMonthlyPercent` |
| OpenCode Console budgets | 85% | `maxBudgetPercent` option |
| Auto-continuations | 40 | `maxSteps` in options |
| Active minutes | 240 | `maxMinutes` in options |
| Cost per goal | $10 | `maxCostUsd` in options |
| Consecutive failures | 3 | `maxConsecutiveFailures` |
| Stalled steps | 6 | `maxStalledSteps` |
| Self-review rounds after `done` | 1 | `reviewRounds` in options (`0` disables) |
| Auto-approve access to other folders | off | right-click panel or `autoApproveExternal` |

`0` disables the corresponding percentage threshold, but a hard rate limit reported by OpenCode Go or a provider (HTTP 429 / 100% used) still stops the agent. Provider windows have no configurable percentage threshold: they stop only at an actual hard limit. When a threshold or hard limit is reached the current turn is interrupted and the state becomes `blocked` with a stop reason. After the limit window resets, raise the threshold (or turn the mode off and on again) and send the task again.

## Defaults via options

Override defaults in `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "github:Kyotia/opencode-persistent-mode",
      "options": {
        "maxSteps": 40,
        "maxMinutes": 240,
        "maxCostUsd": 10,
        "maxConsecutiveFailures": 3,
        "maxStalledSteps": 6,
        "reviewRounds": 1,
        "maxRollingPercent": 85,
        "maxWeeklyPercent": 90,
        "maxMonthlyPercent": 90,
        "maxBudgetPercent": 85,
        "autoApproveExternal": false,
        "locale": "auto"
      }
    }
  ]
}
```

Go thresholds changed from the right-click panel (5h/week/month) are stored in the plugin storage and take precedence over options. The auto-approve switch is stored in plugin storage as well; `autoApproveExternal: true` in options enables it by default until the switch is changed. `locale: "auto"` (default) follows the OpenCode interface language; `locale: "en"` forces the plugin panel to English.

## Layout

```text
index.ts            server half: hooks (including http.response and permission.evaluate), persistent tool, RPC, Go/Console usage, limit monitor
rpc.ts              RPC schema between GUI and server
src/engine.ts       goal state machine, auto-continuation, Resting, budget checks, provider usage snapshots
src/provider-usage.ts catalog of 61 providers and rate-limit header parser
src/prompt.ts       system prompt and synthetic message texts
src/types.ts        types and default limits
gui/init.ts         ∞ Persistent toggle and Limits & stop panel
locales/en.json     English GUI catalog (default and fallback)
locales/ru.json     Russian GUI catalog (used for the Russian interface)
test/engine.test.ts engine tests
test/i18n.test.ts   localization catalog parity and key coverage tests
test/provider-usage.test.ts rate-limit header parsing and provider catalog tests
test/plugin.test.ts plugin wiring smoke tests (hooks, RPC, context, steer/disable)
```

## Verification

```bash
npm ci
npm run check
```

- `npm run typecheck` checks both the server and GUI TypeScript projects.
- `npm test` runs 93 tests: state transitions, auto-continuation, Resting, enabling during an active turn, mandatory self-review rounds (`reviewRounds`, including disabling with `0`, multiple rounds and repeat-`done` bypass protection), step/time/cost limits, OpenCode Go thresholds, Console budgets (global and per-model), universal provider hard limits (HTTP 429 / 100% used stop, high-but-not-full windows do not stop, no artificial provider threshold), expired-window resets, provider scoping to the session's current provider, external-folder auto-approval (only while ∞ is running, including subagents), rate-limit header parsing (including IETF headers) for 60+ providers and snapshot persistence, restart recovery, failures and backoff, GUI localization catalog parity/placeholder checks (including the embedded English catalog for the `locale` option), compatibility fallbacks (missing services/hooks/storage/RPC, malformed payloads, event idle fallback, idle signal deduplication), plus plugin wiring smoke tests.
- Manually verified: toggling ∞, steering on mid-run enable, auto-continuation after a turn ends, and stopping on a Go threshold with transition to `blocked` without auto-continuation.

## License

[Persistent Mode Plugin License (No Paid Resale)](LICENSE) — free to use, copy, modify, publish and distribute, including in commercial work and free projects, but selling, reselling, renting, licensing for a fee or republishing/redistributing the plugin (or modified versions) behind a paywall or as a paid product is prohibited. A modified version may be republished as a fork only if the original repository has had no plugin update (commit or release) for at least 1 month; every fork must be clearly marked as a fork of Persistent Mode (∞) and include a link to [the original repository](https://github.com/Kyotia/opencode-persistent-mode) in its README and repository description. See [LICENSE](LICENSE) for the full terms and [CHANGELOG.md](CHANGELOG.md) for release notes.
