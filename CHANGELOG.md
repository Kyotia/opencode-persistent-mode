# Changelog

## v0.3.1 — 2026-12-24

- License updated to v1.2: added the fork/republication rule — a modified version may be republished as a fork only after 1 month without plugin updates in the original repository; every fork must be clearly marked as a fork of Persistent Mode (∞) and link to the original repository. Paid resale and paid republication remain prohibited.

## v0.3.0 — 2026-12-24

- Added the `locale` plugin option: `locale: "en"` forces the **Limits & stop** panel to English regardless of the OpenCode interface language; `"auto"` (default) follows OpenCode.
- Added screenshots to the README and a **Security & privacy** section: no telemetry, only official OpenCode Go/Console endpoints are read with the active integration credential, provider meters are parsed locally, and external-folder auto-approve is off by default.
- Switched to the **Persistent Mode Plugin License (No Paid Resale)**: free use, modification and distribution (including commercial work), with paid resale or paid republication prohibited.
- Added GitHub issue templates and enabled GitHub Discussions.
- Includes the 0.2.x features: mandatory self-review round before completion (`reviewRounds`), English README by default with Russian translation, EN/RU GUI localization, automatic provider rate-limit detection, OpenCode Go and Console budgets, and opt-in external-folder auto-approval.
