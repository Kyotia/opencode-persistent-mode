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

export default Plugin.define({
  id: "persistent-mode",
  async setup(ctx) {
    const abort = new AbortController()
    const registrations: Array<{ dispose(): Promise<void> }> = []
    const busySessions = new Set<string>()
    let emitChange: ((event: ChangedEvent) => void) | null = null

    const resolveConsole = async () => {
      const connection = await ctx.integration.connection.active("opencode")
      if (!connection) return null
      const credential = await ctx.integration.connection.resolve(connection)
      if (!credential || credential.type === "external") return null
      const workspaceID = credential.metadata?.orgID
      if (typeof workspaceID !== "string" || !workspaceID) return null
      const rawServer =
        typeof credential.metadata?.server === "string" ? credential.metadata.server : "https://opencode.ai/console"
      const server = rawServer
        .replace(/^https:\/\/console\.opencode\.ai(?=\/|$)/, "https://opencode.ai/console")
        .replace(/\/+$/, "")
      const origin = new URL(server).origin
      const token = credential.type === "oauth" ? credential.access : credential.key
      return { token, workspaceID, server, origin }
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
        await ctx.session.synthetic({
          sessionID: input.sessionID,
          id: messageID(input.id),
          text: input.text,
          description: input.description,
          delivery: input.delivery,
        })
      },
      interrupt: async (sessionID) => {
        await ctx.session.interrupt({ sessionID, resume: false })
      },
      cost: async (sessionID) => {
        try {
          const session = await ctx.session.get({ sessionID })
          return typeof session.cost === "number" && Number.isFinite(session.cost) ? session.cost : undefined
        } catch {
          return undefined
        }
      },
      isBusy: (sessionID) => busySessions.has(sessionID),
      sessionModel: async (sessionID) => {
        try {
          const session = await ctx.session.get({ sessionID })
          const model = (session as { model?: { id?: unknown; providerID?: unknown } }).model
          if (model && typeof model.providerID === "string" && typeof model.id === "string") {
            return { providerID: model.providerID, modelID: model.id }
          }
        } catch {
          // The session may not exist anymore or may not have a model yet.
        }
        return undefined
      },
      lastUserPrompt: async (sessionID) => {
        try {
          const messages = await ctx.session.context({ sessionID })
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
      typeof ctx.options.recoveryDelayMs === "number" && ctx.options.recoveryDelayMs >= 0
        ? ctx.options.recoveryDelayMs
        : undefined

    const pluginOptions = ctx.options as Record<string, unknown>
    const engine = new PersistentEngine({
      storage: ctx.storage as unknown as StorageLike,
      runtime,
      defaults: readDefaults(ctx.options),
      autoApproveExternal: pluginOptions.autoApproveExternal === true,
      recoveryDelayMs,
      usage: readGoUsage,
      budgets: readConsoleBudgets,
      emit: (event) => emitChange?.(event),
    })

    const rpc = await ctx.rpc.register(PersistentRpc, {
      state: async (input) => {
        const value = (input ?? {}) as { sessionID?: string | null; directory?: string }
        return engine.describe({ sessionID: value.sessionID ?? null, directory: value.directory ?? "" })
      },
      list: async () => ({ sessions: engine.activeSessions() }),
      toggle: async (input) => {
        const value = (input ?? {}) as { sessionID?: string | null; directory?: string; busy?: boolean }
        return engine.toggleArm({
          sessionID: value.sessionID ?? null,
          directory: value.directory ?? "",
          busy: value.busy === true,
        })
      },
      disable: async (input) => engine.disable((input as { sessionID: string }).sessionID),
      setLimits: async (input) => {
        const value = input as { sessionID: string; limits?: Partial<Limits> }
        return engine.setLimits({ sessionID: value.sessionID, limits: value.limits ?? {} })
      },
      usage: async (input) => {
        const value = (input ?? {}) as { sessionID?: string | null; directory?: string; refresh?: boolean }
        return engine.usageStatus(
          { sessionID: value.sessionID ?? null, directory: value.directory ?? "" },
          value.refresh === true,
        )
      },
      setThresholds: async (input) => {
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
      setAutoApproveExternal: async (input) => {
        const value = (input ?? {}) as { enabled?: boolean }
        const autoApproveExternal = await engine.setAutoApproveExternal(value.enabled === true)
        return { autoApproveExternal }
      },
    })
    registrations.push(rpc)
    emitChange = (event) => {
      void rpc.events.emit("changed", { sessionID: event.sessionID, directory: event.directory }).catch(() => {})
    }

    const toolRegistration = await ctx.tool.transform((editor) => {
      editor.add({
        name: "persistent",
        description:
          "Manage the active Persistent mode goal. Record the plan and progress, and before ending a turn call this with rest, wait or done. Not needed outside Persistent mode.",
        input: TOOL_INPUT_SCHEMA as any,
        execute: async (input, context) => {
          const result = await engine.onTool({ ...(input as ToolInput), sessionID: context.sessionID })
          return { content: result.content }
        },
      })
    })
    registrations.push(toolRegistration)

    registrations.push(
      await ctx.session.hook("prompt", async (event) => {
        await engine.onPrompt({
          sessionID: event.sessionID,
          text: event.prompt.text,
          directory: ctx.location.directory,
        })
      }),
    )

    registrations.push(
      await ctx.session.hook("context", (event) => {
        // Track the concrete model a session is using so Console per-model budgets and
        // per-provider checks apply to the right provider while the turn is running.
        const model = event.model as { id?: unknown; providerID?: unknown } | undefined
        if (model && typeof model.providerID === "string" && typeof model.id === "string") {
          engine.noteModel(event.sessionID, { providerID: model.providerID, modelID: model.id })
        }
        const context = engine.buildContext(event.sessionID)
        if (!context) {
          if (event.tools && "persistent" in event.tools) delete event.tools.persistent
          return
        }
        event.system.push({ type: "text", text: context })
      }),
    )

    registrations.push(
      await ctx.session.hook("experimental.idle", async (event) => {
        await engine.onIdle({ sessionID: event.sessionID })
      }),
    )

    // Auto-detect provider limits from standard rate-limit response headers
    // (OpenAI-compatible x-ratelimit-*, Anthropic unified 5h/7d, generic x-ratelimit-*).
    registrations.push(
      await ctx.session.hook("http.response", async (event) => {
        try {
          await engine.noteProviderUsage({
            providerID: event.model.providerID,
            headers: event.response.headers,
          })
        } catch {
          // Usage detection must never interfere with the model response.
        }
      }),
    )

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
          const session = await ctx.session.get({ sessionID: current })
          const parent = (session as { parentID?: unknown }).parentID
          current = typeof parent === "string" && parent ? parent : undefined
        } catch {
          break
        }
      }
      return false
    }

    registrations.push(
      await ctx.permission.hook("evaluate", async (event) => {
        if (event.action !== "external_directory" || event.effect !== "ask") return
        if (!(await isPersistentSession(event.sessionID))) return
        event.effect = "allow"
      }),
    )

    await engine.restore()

    // Server-side guard for long turns and allowance thresholds while the user is away.
    const monitor = setInterval(() => {
      void engine.enforceBudgets().catch((error) => {
        console.error("[persistent-mode] budget monitor failed:", error)
      })
    }, 30_000)
    monitor.unref?.()

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.status",
            "session.model.selected",
            "session.deleted",
          ],
          signal: abort.signal,
        })) {
          const data = (event.data ?? {}) as Record<string, any>
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
          if (!sessionID) continue
          if (event.type === "session.execution.started") {
            busySessions.add(sessionID)
            continue
          }
          if (event.type === "session.execution.succeeded") {
            busySessions.delete(sessionID)
            continue
          }
          if (event.type === "session.status") {
            const status = data.status as { type?: string } | undefined
            if (status?.type === "busy" || status?.type === "retry") busySessions.add(sessionID)
            else if (status?.type === "idle") busySessions.delete(sessionID)
            continue
          }
          if (event.type === "session.model.selected") {
            const model = data.model as { providerID?: unknown; id?: unknown } | undefined
            if (model && typeof model.providerID === "string" && typeof model.id === "string") {
              engine.noteModel(sessionID, { providerID: model.providerID, modelID: model.id })
            }
            continue
          }
          if (event.type === "session.execution.failed") {
            busySessions.delete(sessionID)
            const error = (data.error ?? {}) as Record<string, any>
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
            await engine.onDeleted(sessionID)
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          console.error("[persistent-mode] event subscription stopped:", error)
        }
      }
    })()

    return async () => {
      clearInterval(monitor)
      emitChange = null
      abort.abort()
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
