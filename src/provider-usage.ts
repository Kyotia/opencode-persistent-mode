// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

import type { ProviderUsageSnapshot, ProviderUsageWindow } from "./types.ts"

/**
 * Friendly display names for providers/plans OpenCode knows about. The meter itself is
 * provider-agnostic: any provider whose HTTP response exposes standard rate-limit headers
 * (x-ratelimit-*, anthropic-ratelimit-*, unified 5h/7d) is detected automatically.
 */
export const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  alibaba: "Alibaba",
  "alibaba-cn": "Alibaba (China)",
  "alibaba-coding-plan": "Alibaba Coding Plan",
  "alibaba-coding-plan-cn": "Alibaba Coding Plan (China)",
  "alibaba-token-plan": "Alibaba Token Plan",
  "amazon-bedrock": "Amazon Bedrock",
  anthropic: "Anthropic",
  azure: "Azure",
  baseten: "Baseten",
  cerebras: "Cerebras",
  "claude-agent": "Claude Agent",
  "cloudflare-ai-gateway": "Cloudflare AI Gateway",
  "cloudflare-workers-ai": "Cloudflare Workers AI",
  cohere: "Cohere",
  deepinfra: "Deep Infra",
  deepseek: "DeepSeek",
  "fireworks-ai": "Fireworks AI",
  friendli: "Friendli",
  google: "Gemini API key",
  "github-copilot": "GitHub Copilot",
  "google-ai-plan": "Google AI Ultra plan",
  groq: "Groq",
  inception: "Inception",
  "kimi-code-plan-global": "Kimi For Coding (kimi.ai)",
  "kimi-code-plan-cn": "Kimi For Coding (kimi.com)",
  litellm: "LiteLLM",
  llmgateway: "DevPass (LLM Gateway)",
  minimax: "MiniMax (minimax.io)",
  "minimax-cn": "MiniMax (minimax.cn)",
  "minimax-coding-plan": "MiniMax Token Plan (minimax.io)",
  "minimax-cn-coding-plan": "MiniMax Token Plan (minimax.cn)",
  mistral: "Mistral",
  "moonshotai-cn": "Moonshot AI (China)",
  moonshotai: "Moonshot AI",
  morph: "Morph",
  nebius: "Nebius Token Factory",
  neuralwatt: "Neuralwatt",
  novita: "Novita AI",
  "novita-ai": "Novita AI",
  nvidia: "Nvidia",
  openai: "OpenAI",
  opencode: "OpenCode Go",
  "opencode-go": "OpenCode Go",
  openrouter: "OpenRouter",
  perplexity: "Perplexity",
  poe: "Poe",
  requesty: "Requesty",
  sambanova: "SambaNova",
  siliconflow: "SiliconFlow",
  "siliconflow-cn": "SiliconFlow (China)",
  synthetic: "Synthetic",
  togetherai: "Together AI",
  upstage: "Upstage",
  venice: "Venice AI",
  vercel: "Vercel AI Gateway",
  "google-vertex": "Vertex",
  xai: "xAI",
  zai: "Z.AI",
  "zai-coding-plan": "Z.AI Coding Plan",
  zhipuai: "Zhipu AI",
  "zhipuai-coding-plan": "Zhipu AI Coding Plan",
}

export function providerDisplayName(providerID: string): string {
  const key = providerID.trim().toLowerCase()
  if (!key) return providerID
  return PROVIDER_NAMES[key] ?? providerID
}

interface HeaderReader {
  get(name: string): string | null
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10
}

function readNumber(headers: HeaderReader, name: string): number | undefined {
  const raw = headers.get(name)?.trim()
  if (!raw) return undefined
  const value = Number(raw.replace(/%$/, ""))
  return Number.isFinite(value) ? value : undefined
}

const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

/** Parses ISO timestamps, duration strings ("6m0s", "1h2m") and epoch seconds/ms into Unix ms. */
export function parseResetAt(raw: string | null | undefined, now = Date.now()): number {
  if (!raw) return 0
  const value = raw.trim()
  if (!value) return 0
  if (/^\d{4}-\d{2}-\d{2}/.test(value) || /^[A-Za-z]{3},/.test(value)) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }
  if (/^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/i.test(value)) {
    let ms = 0
    const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi
    let match: RegExpExecArray | null
    while ((match = re.exec(value))) {
      const amount = Number(match[1])
      const unit = DURATION_UNITS[match[2]!.toLowerCase()] ?? 0
      if (Number.isFinite(amount)) ms += amount * unit
    }
    return ms > 0 ? now + ms : 0
  }
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) {
    if (numeric >= 1e12) return numeric
    if (numeric >= 1e9) return numeric * 1000
    return now + numeric * 1000
  }
  return 0
}

function percentUsed(limit: number | undefined, remaining: number | undefined): number | undefined {
  if (limit === undefined || remaining === undefined) return undefined
  if (!Number.isFinite(limit) || !Number.isFinite(remaining) || limit <= 0 || remaining < 0) return undefined
  return clampPercent(((limit - remaining) / limit) * 100)
}

function percentFromUtilization(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw) || raw < 0) return undefined
  return clampPercent(raw <= 1 ? raw * 100 : raw)
}

function rateWindow(
  headers: HeaderReader,
  id: string,
  label: string,
  limitName: string,
  remainingName: string,
  resetName: string,
  now: number,
): ProviderUsageWindow | undefined {
  const percent = percentUsed(readNumber(headers, limitName), readNumber(headers, remainingName))
  if (percent === undefined) return undefined
  const window: ProviderUsageWindow = {
    id,
    label,
    percent,
    resetsAt: parseResetAt(headers.get(resetName), now),
  }
  if (percent >= 100) window.limited = true
  return window
}

/**
 * Extracts percentage windows from common provider rate-limit headers:
 * - Anthropic unified subscription windows (5h / 7d utilization + reset);
 * - Anthropic per-window request/token limits;
 * - OpenAI-compatible x-ratelimit-{limit,remaining,reset}-{requests,tokens};
 * - generic x-ratelimit-{limit,remaining,reset} and IETF ratelimit-{limit,remaining,reset}.
 * Returns an empty array when the response carries no usable limit headers.
 */
export function parseRateLimitHeaders(headers: HeaderReader, now = Date.now()): ProviderUsageWindow[] {
  const windows: ProviderUsageWindow[] = []
  const seen = new Set<string>()
  const push = (window: ProviderUsageWindow | undefined) => {
    if (!window || seen.has(window.id)) return
    seen.add(window.id)
    windows.push(window)
  }

  const fiveHour = percentFromUtilization(readNumber(headers, "anthropic-ratelimit-unified-5h-utilization"))
  const weekly = percentFromUtilization(readNumber(headers, "anthropic-ratelimit-unified-7d-utilization"))
  if (fiveHour !== undefined) {
    push({
      id: "5h",
      label: "5-hour window",
      percent: fiveHour,
      resetsAt: parseResetAt(headers.get("anthropic-ratelimit-unified-5h-reset"), now),
      ...(fiveHour >= 100 ? { limited: true } : {}),
    })
  }
  if (weekly !== undefined) {
    push({
      id: "week",
      label: "Week",
      percent: weekly,
      resetsAt: parseResetAt(headers.get("anthropic-ratelimit-unified-7d-reset"), now),
      ...(weekly >= 100 ? { limited: true } : {}),
    })
  }

  if (windows.length > 0) return windows

  push(rateWindow(headers, "requests", "Requests", "anthropic-ratelimit-requests-limit", "anthropic-ratelimit-requests-remaining", "anthropic-ratelimit-requests-reset", now))
  push(rateWindow(headers, "tokens", "Tokens", "anthropic-ratelimit-tokens-limit", "anthropic-ratelimit-tokens-remaining", "anthropic-ratelimit-tokens-reset", now))
  push(rateWindow(headers, "input-tokens", "Input tokens", "anthropic-ratelimit-input-tokens-limit", "anthropic-ratelimit-input-tokens-remaining", "anthropic-ratelimit-input-tokens-reset", now))
  push(rateWindow(headers, "output-tokens", "Output tokens", "anthropic-ratelimit-output-tokens-limit", "anthropic-ratelimit-output-tokens-remaining", "anthropic-ratelimit-output-tokens-reset", now))

  push(rateWindow(headers, "requests", "Requests", "x-ratelimit-limit-requests", "x-ratelimit-remaining-requests", "x-ratelimit-reset-requests", now))
  push(rateWindow(headers, "tokens", "Tokens", "x-ratelimit-limit-tokens", "x-ratelimit-remaining-tokens", "x-ratelimit-reset-tokens", now))
  push(rateWindow(headers, "limit", "Limit", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", now))
  // IETF RateLimit headers used by newer APIs.
  push(rateWindow(headers, "limit", "Limit", "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", now))
  return windows
}

/** Returns windows that have not passed their reset timestamp yet. */
export function activeProviderWindows(
  windows: ReadonlyArray<ProviderUsageWindow>,
  now: number,
): ProviderUsageWindow[] {
  return windows.filter((window) => !(window.resetsAt > 0 && window.resetsAt <= now))
}

export function hydrateProviderUsage(raw: unknown): ProviderUsageSnapshot[] {
  if (!Array.isArray(raw)) return []
  const result: ProviderUsageSnapshot[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    if (typeof record.providerID !== "string" || !record.providerID || seen.has(record.providerID)) continue
    const windows: ProviderUsageWindow[] = []
    if (Array.isArray(record.windows)) {
      for (const entry of record.windows) {
        if (!entry || typeof entry !== "object") continue
        const window = entry as Record<string, unknown>
        if (typeof window.id !== "string" || typeof window.label !== "string") continue
        if (typeof window.percent !== "number" || !Number.isFinite(window.percent)) continue
        const resetsAt =
          typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt) && window.resetsAt > 0
            ? window.resetsAt
            : 0
        const percent = clampPercent(window.percent)
        windows.push({
          id: window.id,
          label: window.label,
          percent,
          resetsAt,
          ...(window.limited === true || percent >= 100 ? { limited: true } : {}),
        })
        if (windows.length >= 8) break
      }
    }
    if (windows.length === 0) continue
    seen.add(record.providerID)
    result.push({
      providerID: record.providerID,
      name:
        typeof record.name === "string" && record.name.trim()
          ? record.name.trim()
          : providerDisplayName(record.providerID),
      windows,
      updatedAt:
        typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) && record.updatedAt > 0
          ? record.updatedAt
          : 0,
    })
    if (result.length >= 100) break
  }
  return result
}
