// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

import { describe, expect, it } from "vitest"
import {
  PROVIDER_NAMES,
  parseRateLimitHeaders,
  parseResetAt,
  providerDisplayName,
} from "../src/provider-usage.ts"
import { DIR, FakeClock, MemoryStorage, goUsage, makeHarness, makeUsage } from "./harness.ts"

describe("provider header catalog", () => {
  it("ships a friendly-name catalog for 50+ providers and falls back to the provider id", () => {
    expect(Object.keys(PROVIDER_NAMES).length).toBeGreaterThanOrEqual(50)
    for (const id of ["openai", "anthropic", "google", "openrouter", "deepseek", "xai", "mistral", "groq", "github-copilot"]) {
      expect(PROVIDER_NAMES[id]).toBeTruthy()
    }
    expect(providerDisplayName("openai")).toBe("OpenAI")
    expect(providerDisplayName("xai")).toBe("xAI")
    expect(providerDisplayName("some-custom-provider")).toBe("some-custom-provider")
  })
})

describe("parseResetAt", () => {
  it("parses ISO timestamps, duration strings and epoch seconds/ms", () => {
    const now = Date.UTC(2026, 11, 24, 0, 0, 0)
    expect(parseResetAt("2026-12-24T03:00:00Z", now)).toBe(Date.UTC(2026, 11, 24, 3, 0, 0))
    expect(parseResetAt("6m0s", now)).toBe(now + 360_000)
    expect(parseResetAt("1h2m3s", now)).toBe(now + 3_723_000)
    expect(parseResetAt("500ms", now)).toBe(now + 500)
    expect(parseResetAt("1800000000", now)).toBe(1_800_000_000_000)
    expect(parseResetAt("1800000000123", now)).toBe(1_800_000_000_123)
    expect(parseResetAt("30", now)).toBe(now + 30_000)
    expect(parseResetAt("Wed, 21 Oct 2015 07:28:00 GMT", now)).toBe(Date.UTC(2015, 9, 21, 7, 28, 0))
    expect(parseResetAt("", now)).toBe(0)
    expect(parseResetAt("not-a-date", now)).toBe(0)
  })
})

describe("parseRateLimitHeaders", () => {
  it("parses OpenAI-compatible x-ratelimit request and token windows", () => {
    const now = 1_000_000
    const headers = new Headers({
      "x-ratelimit-limit-requests": "100",
      "x-ratelimit-remaining-requests": "75",
      "x-ratelimit-reset-requests": "6m0s",
      "x-ratelimit-limit-tokens": "200000",
      "x-ratelimit-remaining-tokens": "50000",
      "x-ratelimit-reset-tokens": "1h2m3s",
    })
    expect(parseRateLimitHeaders(headers, now)).toEqual([
      { id: "requests", label: "Requests", percent: 25, resetsAt: now + 360_000 },
      { id: "tokens", label: "Tokens", percent: 75, resetsAt: now + 3_723_000 },
    ])
  })

  it("prefers Anthropic unified 5h/7d utilization headers over per-minute limits", () => {
    const now = 1_000_000
    const headers = new Headers({
      "anthropic-ratelimit-unified-5h-utilization": "0.42",
      "anthropic-ratelimit-unified-5h-reset": "2026-12-24T03:00:00Z",
      "anthropic-ratelimit-unified-7d-utilization": "0.8",
      "anthropic-ratelimit-unified-7d-reset": "2026-12-30T00:00:00Z",
      "anthropic-ratelimit-requests-limit": "1000",
      "anthropic-ratelimit-requests-remaining": "100",
      "anthropic-ratelimit-requests-reset": "2026-12-24T01:00:00Z",
    })
    expect(parseRateLimitHeaders(headers, now)).toEqual([
      {
        id: "5h",
        label: "5-hour window",
        percent: 42,
        resetsAt: Date.UTC(2026, 11, 24, 3, 0, 0),
      },
      {
        id: "week",
        label: "Week",
        percent: 80,
        resetsAt: Date.UTC(2026, 11, 30, 0, 0, 0),
      },
    ])
  })

  it("parses Anthropic API-key request/token limits when unified headers are absent", () => {
    const now = 1_000_000
    const headers = new Headers({
      "anthropic-ratelimit-requests-limit": "200",
      "anthropic-ratelimit-requests-remaining": "150",
      "anthropic-ratelimit-requests-reset": "2026-12-24T01:00:00Z",
      "anthropic-ratelimit-tokens-limit": "1000",
      "anthropic-ratelimit-tokens-remaining": "250",
      "anthropic-ratelimit-tokens-reset": "2026-12-24T01:00:00Z",
    })
    const windows = parseRateLimitHeaders(headers, now)
    expect(windows).toEqual([
      {
        id: "requests",
        label: "Requests",
        percent: 25,
        resetsAt: Date.UTC(2026, 11, 24, 1, 0, 0),
      },
      {
        id: "tokens",
        label: "Tokens",
        percent: 75,
        resetsAt: Date.UTC(2026, 11, 24, 1, 0, 0),
      },
    ])
  })

  it("parses generic x-ratelimit headers, clamps percentages and ignores malformed input", () => {
    const now = 1_000_000
    expect(
      parseRateLimitHeaders(
        new Headers({
          "x-ratelimit-limit": "10",
          "x-ratelimit-remaining": "12",
          "x-ratelimit-reset": "1800000000",
        }),
        now,
      ),
    ).toEqual([{ id: "limit", label: "Limit", percent: 0, resetsAt: 1_800_000_000_000 }])

    expect(
      parseRateLimitHeaders(
        new Headers({
          "x-ratelimit-limit-requests": "100",
          "x-ratelimit-remaining-requests": "0",
          "x-ratelimit-reset-requests": "soon",
        }),
        now,
      ),
    ).toEqual([{ id: "requests", label: "Requests", percent: 100, resetsAt: 0, limited: true }])

    expect(
      parseRateLimitHeaders(
        new Headers({
          "ratelimit-limit": "100",
          "ratelimit-remaining": "80",
          "ratelimit-reset": "30",
        }),
        now,
      ),
    ).toEqual([{ id: "limit", label: "Limit", percent: 20, resetsAt: now + 30_000 }])

    expect(parseRateLimitHeaders(new Headers({ "x-ratelimit-limit-requests": "nope" }), now)).toEqual([])
    expect(parseRateLimitHeaders(new Headers(), now)).toEqual([])
  })
})

describe("engine provider usage snapshots", () => {
  it("stores header snapshots, reports them in usage and persists across restarts", async () => {
    const storage = new MemoryStorage()
    const clock = new FakeClock()
    const first = makeHarness({ storage, clock })
    await first.engine.noteProviderUsage({
      providerID: "openai",
      headers: new Headers({
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "40",
        "x-ratelimit-reset-requests": "6m0s",
      }),
      now: clock.now,
    })
    const usage = await first.engine.usageStatus({ sessionID: null, directory: DIR })
    expect(usage.available).toBe(true)
    expect(usage.providers).toHaveLength(1)
    expect(usage.providers?.[0]?.providerID).toBe("openai")
    expect(usage.providers?.[0]?.name).toBe("OpenAI")
    expect(usage.providers?.[0]?.windows[0]?.percent).toBe(60)

    const second = makeHarness({ storage, clock })
    await second.engine.restore()
    const restored = await second.engine.usageStatus({ sessionID: null, directory: DIR })
    expect(restored.providers?.[0]?.providerID).toBe("openai")
    expect(restored.providers?.[0]?.windows[0]?.percent).toBe(60)
  })

  it("stores and restores a 429 rate-limit window even without rate-limit headers", async () => {
    const storage = new MemoryStorage()
    const clock = new FakeClock()
    const first = makeHarness({ storage, clock })
    await first.engine.noteProviderUsage({
      providerID: "anthropic",
      headers: new Headers({ "retry-after": "120" }),
      status: 429,
      now: clock.now,
    })
    const usage = await first.engine.usageStatus({ sessionID: null, directory: DIR })
    expect(usage.providers?.[0]).toMatchObject({ providerID: "anthropic", name: "Anthropic" })
    expect(usage.providers?.[0]?.windows).toEqual([
      {
        id: "rate-limit",
        label: "Rate limit",
        percent: 100,
        resetsAt: clock.now + 120_000,
        limited: true,
      },
    ])

    const second = makeHarness({ storage, clock })
    await second.engine.restore()
    const restored = await second.engine.usageStatus({ sessionID: null, directory: DIR })
    expect(restored.providers?.[0]?.windows[0]).toMatchObject({ id: "rate-limit", limited: true })
  })

  it("skips responses without limit headers and hides OpenCode headers when Go meters are present", async () => {
    const h = makeHarness({ usage: makeUsage(goUsage(10, 20, 30)) })
    await h.engine.noteProviderUsage({ providerID: "openai", headers: new Headers(), now: h.clock.now })
    await h.engine.noteProviderUsage({
      providerID: "opencode",
      headers: new Headers({
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "100",
      }),
      now: h.clock.now,
    })
    const usage = await h.engine.usageStatus({ sessionID: null, directory: DIR })
    expect(usage.go).not.toBeNull()
    expect(usage.providers ?? []).toEqual([])
  })
})
