// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

import { Plugin } from "@opencode/plugin"
import { PersistentEngine } from "./src/engine.ts"
import type { RuntimeLike, StorageLike } from "./src/engine.ts"
import { PersistentRpc } from "./rpc.ts"
import {
  LIMIT_KEYS,
  type ChangedEvent,
  type ConsoleBudget,
  type ConsoleBudgetModel,
  type GoMeter,
  type GoUsageSnapshot,
  type InterruptReason,
  type Limits,
  type ToolInput,
} from "./src/types.ts"

const TOOL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["plan", "progress", "rest", "wait", "done", "continue"],
      description:
        "plan: record criteria and tasks; progress: update summary/tasks; rest: wait without tokens; wait: ask the user; done: request verified goal completion (starts a mandatory self-review step first unless reviewRounds is 0); continue: clear a pending rest/wait/done/review request.",
    },
    doneCriteria: { type: "string", description: "Verifiable definition of done." },
    tasks: {
      type: "array",
      description: "Ordered task list for the plan.",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          status: { type: "string", enum: ["todo", "doing", "done"] },
        },
        required: ["title"],
        additionalProperties: false,
      },
    },
    summary: { type: "string", description: "Short progress summary or final summary." },
    currentTask: { type: "string", description: "The task being worked on now." },
    evidence: { type: "string", description: "Verification evidence for done: tests, build output, checks." },
    afterMinutes: { type: "number", description: "How long to rest before the next check-in (1-1440)." },
    wakeAt: { type: "number", description: "Unix timestamp in ms for a custom wake-up time." },
    reason: { type: "string", description: "Why the agent rests." },
    question: { type: "string", description: "Question for the user when action is wait." },
  },
  required: ["action"],
  additionalProperties: false,
} as const

function parseGoMeter(value: unknown): GoMeter {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
  const percent = typeof record.percent === "number" && Number.isFinite(record.percent) ? record.percent : 0
  let resetsAt = 0
  if (typeof record.resetsAt === "number" && Number.isFinite(record.resetsAt)) {
    resetsAt = record.resetsAt
  } else if (typeof record.resetsAt === "string") {
    const parsed = Date.parse(record.resetsAt)
    if (Number.isFinite(parsed)) resetsAt = parsed
  }
  return {
    percent,
    limited: record.status === "rate-limited" || record.limited === true,
    resetsAt,
  }
}

function messageID(raw: string): string {
  // Session message ids must start with `msg_`.
  const body = String(raw ?? "")
    .replace(/^msg_/, "")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120)
  return `msg_${body || "persistent"}`
}

function readDefaults(options: unknown): Partial<Limits> {
  const source = options && typeof options === "object" ? (options as Record<string, unknown>) : {}
  const result: Partial<Limits> = {}
  for (const key of LIMIT_KEYS) {
    const value = source[key]
    if (typeof value === "number" && Number.isFinite(value)) result[key] = value
  }
  return result
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function cloneValue<T>(value: T): T {
  try {
    return structuredClone(value)
  } catch {
    return value
  }
}

/**
 * Keeps the plugin usable even if a future OpenCode changes or removes a storage method:
 * reads and writes fall back to an in-memory map, and broken calls never throw into hooks.
 */
function safeStorage(raw: unknown): StorageLike {
  const source = isRecord(raw) ? raw : {}
  const memory = new Map<string, unknown>()
  return {
    async get(key: string): Promise<unknown> {
      try {
        if (typeof source.get === "function") {
          const value = await source.get(key)
          if (value !== undefined) return value
        }
      } catch {
        // Fall back to the in-memory copy.
      }
      return cloneValue(memory.get(key))
    },
    async set(key: string, value: unknown): Promise<void> {
      memory.set(key, cloneValue(value))
      try {
        if (typeof source.set === "function") await source.set(key, value)
      } catch {
        // The in-memory copy keeps the current process working.
      }
    },
    async remove(key: string): Promise<void> {
      memory.delete(key)
      try {
        if (typeof source.remove === "function") await source.remove(key)
      } catch {
        // Ignore and keep going with the in-memory copy removed.
      }
    },
    async scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
      entries: ReadonlyArray<{ key: string; value: unknown }>
      next?: string
    }> {
      const entries: Array<{ key: string; value: unknown }> = []
      const seen = new Set<string>()
      try {
        if (typeof source.scan === "function") {
          const result = await source.scan(options)
          if (isRecord(result) && Array.isArray(result.entries)) {
            for (const entry of result.entries) {
              if (!isRecord(entry) || typeof entry.key !== "string" || !entry.key.startsWith(options.prefix)) continue
              if (seen.has(entry.key)) continue
              seen.add(entry.key)
              entries.push({ key: entry.key, value: entry.value })
            }
          }
        }
      } catch {
        // Fall through and serve the in-memory entries.
      }
      for (const [key, value] of memory) {
        if (!key.startsWith(options.prefix) || seen.has(key)) continue
        seen.add(key)
        entries.push({ key, value: cloneValue(value) })
      }
      entries.sort((a, b) => a.key.localeCompare(b.key))
      return { entries }
    },
  }
}

/** Accepts both provider/model objects and common alternative field spellings. */
function extractModel(raw: unknown): { providerID: string; modelID: string } | undefined {
  if (!isRecord(raw)) return undefined
  const providerID = raw.providerID ?? raw.providerId ?? raw.provider
  const modelID = raw.id ?? raw.modelID ?? raw.modelId
  if (typeof providerID === "string" && providerID.trim() && typeof modelID === "string" && modelID.trim()) {
    return { providerID: providerID.trim(), modelID: modelID.trim() }
  }
  return undefined
}

/** Reads a numeric cost from the current or future session shapes. */
function extractCost(raw: unknown): number | undefined {
  if (!isRecord(raw)) return undefined
  const candidates = [raw.cost, raw.totalCost, isRecord(raw.usage) ? raw.usage.cost : undefined]
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

/** Normalizes Fetch Headers, plain objects and case-insensitive maps. */
function headerReader(raw: unknown): { get(name: string): string | null } {
  if (isRecord(raw) && typeof raw.get === "function") {
    return {
      get(name: string) {
        try {
          const value = raw.get(name)
          return value === undefined || value === null ? null : String(value)
        } catch {
          return null
        }
      },
    }
  }
  const map = new Map<string, string>()
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "string") map.set(key.toLowerCase(), value)
    }
  }
  return {
    get(name: string) {
      return map.get(name.toLowerCase()) ?? null
    },
  }
}

export default Plugin.define({
  id: "persistent-mode",
  async setup(ctx) {
    const abort = new AbortController()
    const registrations: Array<{ dispose(): Promise<void> }> = []
    const busySessions = new Set<string>()
    let emitChange: ((event: ChangedEvent) => void) | null = null
    const pluginOptions = isRecord(ctx.options) ? ctx.options : {}
    const pluginDirectory =
      typeof ctx.location?.directory === "string"
        ? ctx.location.directory
        : typeof (ctx as any).directory === "string"
          ? (ctx as any).directory
          : ""

    const logWarning = (message: string, error: unknown) => {
      try {
        console.warn(`[persistent-mode] ${message}:`, error)
      } catch {
        // Logging must never break the host.
      }
    }

    const addRegistration = (registration: unknown): boolean => {
      if (typeof registration === "function") {
        registrations.push({
          dispose: async () => {
            await registration()
          },
        })
        return true
      }
      if (isRecord(registration) && typeof registration.dispose === "function") {
        registrations.push(registration as unknown as { dispose(): Promise<void> })
        return true
      }
      return false
    }

    const registerOptional = async (label: string, fn: () => Promise<unknown>): Promise<boolean> => {
      try {
        const registration = await fn()
        const added = addRegistration(registration)
        if (!added) logWarning(`${label} unavailable`, new Error("host returned no registration"))
        return added
      } catch (error) {
        logWarning(`${label} unavailable`, error)
        return false
      }
    }

    const resolveConsole = async () => {
      try {
        const connectionApi = ctx.integration?.connection
        if (
          !connectionApi ||
          typeof connectionApi.active !== "function" ||
          typeof connectionApi.resolve !== "function"
        ) {
          return null
        }
        const connection = await connectionApi.active("opencode")
        if (!connection) return null
        const credential = await connectionApi.resolve(connection)
        if (!credential || credential.type === "external") return null
        const metadata = isRecord(credential.metadata) ? credential.metadata : {}
        const workspaceID = metadata.orgID ?? metadata.orgId ?? metadata.workspaceID ?? metadata.workspaceId
        if (typeof workspaceID !== "string" || !workspaceID) return null
        const rawServer =
          typeof metadata.server === "string" && metadata.server ? metadata.server : "https://opencode.ai/console"
        const server = rawServer
          .replace(/^https:\/\/console\.opencode\.ai(?=\/|$)/, "https://opencode.ai/console")
          .replace(/\/+$/, "")
        const origin = new URL(server).origin
        const token = credential.type === "oauth" ? credential.access : credential.key
        if (typeof token !== "string" || !token) return null
        return { token, workspaceID, server, origin }
      } catch {
        return null
      }
    }

    // Reads the OpenCode Go allowance with the same public methods OpenCode itself uses:
    // active integration -> credential -> inference API usage endpoint. The controller calls
    // this on the server, so stop thresholds hold even when the desktop window is closed.
    const readGoUsage = async (): Promise<GoUsageSnapshot | null> => {
      const console = await resolveConsole()
      if (!console) return null
      const response = await fetch(`${console.origin}/zen/go/v1/usage`, {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${console.token}`,
          "x-opencode-org-id": console.workspaceID,
        },
        signal: AbortSignal.timeout(15_000),
      })
      // A workspace without a Go allowance answers 403; that simply means no Go meters to enforce.
      if (response.status === 403) return null
      if (!response.ok) throw new Error(`OpenCode Go usage: HTTP ${response.status}`)
      const body = (await response.json()) as { usage?: Record<string, unknown> }
      if (!body || typeof body.usage !== "object" || body.usage === null) return null
      return {
        rolling: parseGoMeter(body.usage.rolling),
        weekly: parseGoMeter(body.usage.weekly),
        monthly: parseGoMeter(body.usage.monthly),
      }
    }

    // OpenCode Console budgets can cover every provider, selected vendors or models.
    // They use the same active integration credential as the Go meter. Console reads the
    // workspace from x-org-id, while the inference API serving Go uses x-opencode-org-id.
    const readConsoleBudgets = async (): Promise<ConsoleBudget[]> => {
      const console = await resolveConsole()
      if (!console) return []
      const response = await fetch(`${console.server}/api/policies/current-budgets`, {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${console.token}`,
          "x-org-id": console.workspaceID,
        },
        signal: AbortSignal.timeout(15_000),
      })
      // 403: service account key or no Console budgets; 404: workspace/server without budgets.
      if (response.status === 403 || response.status === 404) return []
      if (!response.ok) throw new Error(`OpenCode Console budgets: HTTP ${response.status}`)
      const raw = (await response.json()) as unknown
      if (!Array.isArray(raw)) return []
      const result: ConsoleBudget[] = []
      for (const item of raw) {
        if (!item || typeof item !== "object") continue
        const record = item as Record<string, unknown>
        const id = typeof record.ruleID === "string" ? record.ruleID : "budget"
        const limitUsd =
          typeof record.limitDollars === "number" && Number.isFinite(record.limitDollars) ? record.limitDollars : 0
        if (limitUsd <= 0) continue
        const spentUsd =
          typeof record.spentDollars === "number" && Number.isFinite(record.spentDollars) ? record.spentDollars : 0
        let resetsAt = 0
        if (typeof record.resetsAt === "string") {
          const parsed = Date.parse(record.resetsAt)
          if (Number.isFinite(parsed)) resetsAt = parsed
        }
        const coversAll = record.coverage === "all"
        const perModel = record.per === "model"
        const picked = record.picked === true
        const inputPriceAtLeast =
          typeof record.inputPriceAtLeast === "number" &&
          Number.isFinite(record.inputPriceAtLeast) &&
          record.inputPriceAtLeast > 0
            ? record.inputPriceAtLeast
            : undefined
        const vendors: string[] = []
        for (const vendor of Array.isArray(record.vendors) ? record.vendors : []) {
          if (typeof vendor === "string" && vendor) vendors.push(vendor)
          else if (
            vendor &&
            typeof vendor === "object" &&
            typeof (vendor as Record<string, unknown>).name === "string"
          ) {
            vendors.push((vendor as Record<string, unknown>).name as string)
          }
        }
        const models: ConsoleBudgetModel[] = []
        for (const model of Array.isArray(record.models) ? record.models : []) {
          if (!model || typeof model !== "object") continue
          const entry = model as Record<string, unknown>
          if (typeof entry.providerID !== "string" || typeof entry.modelID !== "string") continue
          const modelSpent =
            typeof entry.spentDollars === "number" && Number.isFinite(entry.spentDollars)
              ? entry.spentDollars
              : undefined
          models.push({
            providerID: entry.providerID,
            modelID: entry.modelID,
            name: typeof entry.name === "string" && entry.name ? entry.name : entry.modelID,
            ...(modelSpent !== undefined ? { spentUsd: modelSpent } : {}),
          })
        }
        let baseName = "Console budget"
        let nameKey: string | undefined = "budget.name.console"
        let nameParams: Record<string, string | number> | undefined
        if (coversAll) {
          baseName = "All providers"
          nameKey = "budget.name.allProviders"
        } else if (vendors.length > 0) {
          baseName = vendors.join(", ")
          nameKey = undefined
        } else if (models.length > 0) {
          baseName =
            models
              .slice(0, 3)
              .map((model) => model.name)
              .join(", ") + (models.length > 3 ? ` +${models.length - 3}` : "")
          nameKey = undefined
        } else if (picked) {
          baseName = "Selected models"
          nameKey = "budget.name.pickedModels"
        } else if (inputPriceAtLeast !== undefined) {
          baseName = `Models from $${inputPriceAtLeast}/1M`
          nameKey = "budget.name.priceFrom"
          nameParams = { price: inputPriceAtLeast }
        }
        const label = {
          ...(nameKey ? { nameKey } : {}),
          ...(nameParams ? { nameParams } : {}),
        }
        const common = {
          resetsAt,
          perModel,
          eachMember: record.scope === "each",
          shared: record.shared === true,
          picked,
          vendors,
          ...(inputPriceAtLeast !== undefined ? { inputPriceAtLeast } : {}),
        }
        if (perModel && models.length > 0) {
          // Each model has its own limit: surface one percentage meter per model.
          for (const model of models) {
            const spent = model.spentUsd ?? spentUsd
            result.push({
              id: `${id}:${model.providerID}/${model.modelID}`,
              name: model.name,
              limitUsd,
              spentUsd: spent,
              percent: (spent / limitUsd) * 100,
              coversAll: false,
              ...common,
              models: [model],
            })
            if (result.length >= 50) return result
          }
        } else {
          result.push({
            id,
            name: baseName,
            ...label,
            limitUsd,
            spentUsd,
            percent: (spentUsd / limitUsd) * 100,
            coversAll,
            ...common,
            models,
          })
          if (result.length >= 50) return result
        }
      }
      return result
    }

    const runtime: RuntimeLike = {
      synthetic: async (input) => {
        if (typeof ctx.session?.synthetic !== "function") throw new Error("ctx.session.synthetic is unavailable")
        await ctx.session.synthetic({
          sessionID: input.sessionID,
          id: messageID(input.id),
          text: input.text,
          description: input.description,
          delivery: input.delivery,
        })
      },
      interrupt: async (sessionID) => {
        if (typeof ctx.session?.interrupt !== "function") return
        await ctx.session.interrupt({ sessionID, resume: false })
      },
      cost: async (sessionID) => {
        try {
          if (typeof ctx.session?.get !== "function") return undefined
          return extractCost(await ctx.session.get({ sessionID }))
        } catch {
          return undefined
        }
      },
      isBusy: (sessionID) => busySessions.has(sessionID),
      sessionModel: async (sessionID) => {
        try {
          if (typeof ctx.session?.get !== "function") return undefined
          const session = await ctx.session.get({ sessionID })
          const model = extractModel((session as { model?: unknown } | undefined)?.model)
          if (model) return model
        } catch {
          // The session may not exist anymore or may not have a model yet.
        }
        return undefined
      },
      lastUserPrompt: async (sessionID) => {
        try {
          if (typeof ctx.session?.context !== "function") return undefined
          const rawMessages: unknown = await ctx.session.context({ sessionID })
          const messages = Array.isArray(rawMessages)
            ? rawMessages
            : isRecord(rawMessages) && Array.isArray(rawMessages.messages)
              ? rawMessages.messages
              : []
          for (let i = messages.length - 1; i >= 0; i--) {
            const message = messages[i] as { type?: string; text?: unknown }
            if (message?.type === "user" && typeof message.text === "string" && message.text.trim()) {
              return message.text
            }
          }
        } catch {
          // The session may not have a readable history yet.
        }
        return undefined
      },
    }

    const recoveryDelayMs =
      typeof pluginOptions.recoveryDelayMs === "number" && pluginOptions.recoveryDelayMs >= 0
        ? pluginOptions.recoveryDelayMs
        : undefined

    const engine = new PersistentEngine({
      storage: safeStorage(ctx.storage),
      runtime,
      defaults: readDefaults(pluginOptions),
      autoApproveExternal: pluginOptions.autoApproveExternal === true,
      recoveryDelayMs,
      usage: readGoUsage,
      budgets: readConsoleBudgets,
      emit: (event) => emitChange?.(event),
    })

    const rpcHandlers = {
      state: async (input: unknown) => {
        const value = (input ?? {}) as { sessionID?: string | null; directory?: string }
        return engine.describe({ sessionID: value.sessionID ?? null, directory: value.directory ?? "" })
      },
      list: async () => ({ sessions: engine.activeSessions() }),
      toggle: async (input: unknown) => {
        const value = (input ?? {}) as { sessionID?: string | null; directory?: string; busy?: boolean }
        return engine.toggleArm({
          sessionID: value.sessionID ?? null,
          directory: value.directory ?? "",
          busy: value.busy === true,
        })
      },
      disable: async (input: unknown) =>
        engine.disable((input as { sessionID?: string } | null)?.sessionID ?? ""),
      setLimits: async (input: unknown) => {
        const value = (input ?? {}) as { sessionID?: string; limits?: Partial<Limits> }
        return engine.setLimits({ sessionID: value.sessionID ?? "", limits: value.limits ?? {} })
      },
      usage: async (input: unknown) => {
        const value = (input ?? {}) as { sessionID?: string | null; directory?: string; refresh?: boolean }
        return engine.usageStatus(
          { sessionID: value.sessionID ?? null, directory: value.directory ?? "" },
          value.refresh === true,
        )
      },
      setThresholds: async (input: unknown) => {
        const value = (input ?? {}) as {
          sessionID?: string | null
          directory?: string
          limits?: Partial<Limits>
        }
        return engine.setThresholds({
          sessionID: value.sessionID ?? null,
          directory: value.directory ?? "",
          limits: value.limits ?? {},
        })
      },
      setAutoApproveExternal: async (input: unknown) => {
        const value = (input ?? {}) as { enabled?: boolean }
        const autoApproveExternal = await engine.setAutoApproveExternal(value.enabled === true)
        return { autoApproveExternal }
      },
    }
    let rpc: { events?: { emit?: (...args: any[]) => any } } | null = null
    await registerOptional("RPC", async () => {
      if (!ctx.rpc || typeof ctx.rpc.register !== "function") throw new Error("ctx.rpc.register is unavailable")
      rpc = (await ctx.rpc.register(PersistentRpc, rpcHandlers as any)) as typeof rpc
      return rpc
    })
    emitChange = (event) => {
      try {
        const pending = rpc?.events?.emit?.("changed", { sessionID: event.sessionID, directory: event.directory })
        if (pending && typeof pending.catch === "function") void pending.catch(() => {})
      } catch {
        // UI notifications are best-effort.
      }
    }

    const toolDefinition = {
      name: "persistent",
      description:
        "Manage the active Persistent mode goal. Record the plan and progress, and before ending a turn call this with rest, wait or done. Not needed outside Persistent mode.",
      input: TOOL_INPUT_SCHEMA as any,
      execute: async (input: unknown, context: { sessionID?: string }) => {
        if (!context?.sessionID) return { content: "Persistent mode is not active for this session. Nothing was recorded." }
        const result = await engine.onTool({ ...(input as ToolInput), sessionID: context.sessionID })
        return { content: result.content }
      },
    }
    await registerOptional("persistent tool", async () => {
      if (typeof ctx.tool?.transform === "function") {
        return ctx.tool.transform((editor) => {
          editor.add(toolDefinition)
        })
      }
      const toolApi = ctx.tool as unknown as { register?: (tool: typeof toolDefinition) => unknown } | undefined
      if (typeof toolApi?.register === "function") return toolApi.register(toolDefinition)
      throw new Error("tool API is unavailable")
    })

    await registerOptional("prompt hook", async () => {
      if (typeof ctx.session?.hook !== "function") throw new Error("ctx.session.hook is unavailable")
      return ctx.session.hook("prompt", async (event: any) => {
        try {
          if (!isRecord(event) || typeof event.sessionID !== "string" || !event.sessionID) return
          const prompt = isRecord(event.prompt) ? event.prompt : {}
          const text = typeof prompt.text === "string" ? prompt.text : ""
          if (!text.trim()) return
          idleFallbackHandled.delete(event.sessionID)
          await engine.onPrompt({ sessionID: event.sessionID, text, directory: pluginDirectory })
        } catch (error) {
          logWarning("prompt hook failed", error)
        }
      })
    })

    await registerOptional("context hook", async () => {
      if (typeof ctx.session?.hook !== "function") throw new Error("ctx.session.hook is unavailable")
      return ctx.session.hook("context", (event: any) => {
        try {
          if (!isRecord(event) || typeof event.sessionID !== "string" || !event.sessionID) return
          // Track the concrete model a session is using so Console per-model budgets and
          // per-provider checks apply to the right provider while the turn is running.
          const model = extractModel(event.model)
          if (model) engine.noteModel(event.sessionID, model)
          const context = engine.buildContext(event.sessionID)
          if (!context) {
            if (isRecord(event.tools) && "persistent" in event.tools) delete event.tools.persistent
            return
          }
          if (Array.isArray(event.system)) event.system.push({ type: "text", text: context })
        } catch (error) {
          logWarning("context hook failed", error)
        }
      })
    })

    let idleHookAvailable = false
    await registerOptional("idle hook", async () => {
      if (typeof ctx.session?.hook !== "function") throw new Error("ctx.session.hook is unavailable")
      return ctx.session.hook("experimental.idle", async (event: any) => {
        try {
          if (isRecord(event) && typeof event.sessionID === "string" && event.sessionID) {
            await engine.onIdle({ sessionID: event.sessionID })
          }
        } catch (error) {
          logWarning("idle hook failed", error)
        }
      })
    }).then((ok) => {
      idleHookAvailable = ok
    })

    // Auto-detect provider limits from standard rate-limit response headers
    // (OpenAI-compatible x-ratelimit-*, Anthropic unified 5h/7d, generic x-ratelimit-*)
    // and from HTTP 429 rate-limit responses.
    await registerOptional("http.response hook", async () => {
      if (typeof ctx.session?.hook !== "function") throw new Error("ctx.session.hook is unavailable")
      return ctx.session.hook("http.response", async (event: any) => {
        try {
          if (!isRecord(event) || !isRecord(event.model)) return
          const model = extractModel(event.model)
          const providerID =
            model?.providerID ??
            (typeof event.model.providerID === "string"
              ? event.model.providerID
              : typeof event.model.providerId === "string"
                ? event.model.providerId
                : "")
          if (!providerID) return
          const response = isRecord(event.response) ? event.response : undefined
          const status = typeof response?.status === "number" ? response.status : undefined
          await engine.noteProviderUsage({
            providerID,
            headers: headerReader(response?.headers),
            status,
          })
        } catch {
          // Usage detection must never interfere with the model response.
        }
      })
    })

    // Opt-in auto-approval for "other folders" requests while Persistent mode is running.
    // Only upgrades `ask` to `allow` for external_directory; explicit deny rules and all
    // other permission actions (read/edit/bash/...) keep their normal behavior.
    const isPersistentSession = async (sessionID: string): Promise<boolean> => {
      if (!engine.autoApproveExternalEnabled()) return false
      let current: string | undefined = sessionID
      const seen = new Set<string>()
      for (let depth = 0; depth < 8 && current && !seen.has(current); depth++) {
        seen.add(current)
        if (engine.shouldAutoApproveExternal(current)) return true
        try {
          if (typeof ctx.session?.get !== "function") break
          const session = await ctx.session.get({ sessionID: current })
          const parent = isRecord(session) ? session.parentID : undefined
          current = typeof parent === "string" && parent ? parent : undefined
        } catch {
          break
        }
      }
      return false
    }

    if (typeof ctx.permission?.hook === "function") {
      await registerOptional("permission hook", async () => {
        const hook = ctx.permission.hook.bind(ctx.permission)
        return hook("evaluate", async (event: any) => {
          try {
            if (
              !isRecord(event) ||
              event.action !== "external_directory" ||
              event.effect !== "ask" ||
              typeof event.sessionID !== "string" ||
              !event.sessionID
            ) {
              return
            }
            if (!(await isPersistentSession(event.sessionID))) return
            event.effect = "allow"
          } catch (error) {
            logWarning("permission hook failed", error)
          }
        })
      })
    }

    try {
      await engine.restore()
    } catch (error) {
      logWarning("state restore failed", error)
    }

    // Server-side guard for long turns and allowance thresholds while the user is away.
    const monitor = setInterval(() => {
      void engine.enforceBudgets().catch((error) => {
        console.error("[persistent-mode] budget monitor failed:", error)
      })
    }, 30_000)
    monitor.unref?.()

    const fallbackIdleTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const idleFallbackHandled = new Set<string>()
    const cancelIdleFallback = (sessionID: string) => {
      const timer = fallbackIdleTimers.get(sessionID)
      if (timer !== undefined) {
        clearTimeout(timer)
        fallbackIdleTimers.delete(sessionID)
      }
    }
    const scheduleIdleFallback = (sessionID: string) => {
      if (
        idleHookAvailable ||
        abort.signal.aborted ||
        fallbackIdleTimers.has(sessionID) ||
        idleFallbackHandled.has(sessionID)
      ) {
        return
      }
      const timer = setTimeout(() => {
        fallbackIdleTimers.delete(sessionID)
        if (abort.signal.aborted) return
        idleFallbackHandled.add(sessionID)
        void engine.onIdle({ sessionID }).catch((error) => logWarning("idle fallback failed", error))
      }, 0)
      timer.unref?.()
      fallbackIdleTimers.set(sessionID, timer)
    }

    const handleEvent = async (event: unknown) => {
      if (!isRecord(event) || typeof event.type !== "string") return
      const data = isRecord(event.data) ? event.data : {}
      const sessionID = typeof data.sessionID === "string" && data.sessionID ? data.sessionID : undefined
      if (!sessionID) return

      if (event.type === "session.execution.started") {
        busySessions.add(sessionID)
        cancelIdleFallback(sessionID)
        idleFallbackHandled.delete(sessionID)
        return
      }
      if (event.type === "session.execution.succeeded") {
        busySessions.delete(sessionID)
        scheduleIdleFallback(sessionID)
        return
      }
      if (event.type === "session.status") {
        const status = isRecord(data.status) ? data.status : undefined
        const type = typeof status?.type === "string" ? status.type : ""
        if (type === "busy" || type === "retry") {
          busySessions.add(sessionID)
          cancelIdleFallback(sessionID)
          idleFallbackHandled.delete(sessionID)
        } else if (type === "idle") {
          busySessions.delete(sessionID)
          scheduleIdleFallback(sessionID)
        }
        return
      }
      if (event.type === "session.idle" || event.type.endsWith(".idle")) {
        busySessions.delete(sessionID)
        scheduleIdleFallback(sessionID)
        return
      }
      if (event.type === "session.model.selected") {
        const model = extractModel(data.model)
        if (model) engine.noteModel(sessionID, model)
        return
      }
      if (event.type === "session.execution.failed") {
        busySessions.delete(sessionID)
        idleFallbackHandled.delete(sessionID)
        const error = isRecord(data.error) ? data.error : {}
        await engine.onFailure({
          sessionID,
          error: {
            type: typeof error.type === "string" ? error.type : "unknown",
            message: typeof error.message === "string" ? error.message : "Session execution failed",
            status: typeof error.status === "number" ? error.status : undefined,
            retryAfterMs: typeof error.retryAfterMs === "number" ? error.retryAfterMs : undefined,
          },
        })
      } else if (event.type === "session.execution.interrupted") {
        busySessions.delete(sessionID)
        cancelIdleFallback(sessionID)
        idleFallbackHandled.delete(sessionID)
        const reason: InterruptReason =
          data.reason === "user" ||
          data.reason === "shutdown" ||
          data.reason === "superseded" ||
          data.reason === "inactivity"
            ? data.reason
            : "user"
        await engine.onInterrupted({ sessionID, reason })
      } else if (event.type === "session.deleted") {
        busySessions.delete(sessionID)
        cancelIdleFallback(sessionID)
        await engine.onDeleted(sessionID)
      }
    }

    const eventTypes = [
      "session.execution.started",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.status",
      "session.idle",
      "session.model.selected",
      "session.deleted",
    ]
    const subscribeEvents = async (types?: string[]) => {
      const eventApi = ctx.event
      if (!eventApi || typeof eventApi.subscribe !== "function") return
      const options: any = types ? { types, signal: abort.signal } : { signal: abort.signal }
      for await (const event of eventApi.subscribe(options)) {
        if (abort.signal.aborted) break
        try {
          await handleEvent(event)
        } catch (error) {
          logWarning("event handling failed", error)
        }
      }
    }
    void (async () => {
      try {
        await subscribeEvents(eventTypes)
      } catch (error) {
        if (abort.signal.aborted) return
        logWarning("typed event subscription stopped; retrying with all events", error)
        try {
          await subscribeEvents()
        } catch (fallbackError) {
          if (!abort.signal.aborted) {
            console.error("[persistent-mode] event subscription stopped:", fallbackError)
          }
        }
      }
    })()

    return async () => {
      clearInterval(monitor)
      emitChange = null
      abort.abort()
      for (const sessionID of [...fallbackIdleTimers.keys()]) cancelIdleFallback(sessionID)
      engine.dispose()
      for (const registration of registrations.reverse()) {
        try {
          await registration.dispose()
        } catch {
          // The host may have already withdrawn the registration on reload.
        }
      }
    }
  },
})
