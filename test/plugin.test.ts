// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

import { afterEach, describe, expect, it } from "vitest"
import plugin from "../index.ts"
import { flush } from "./harness.ts"

const DIRECTORY = "C:\\workspace\\demo"

interface SyntheticCall {
  sessionID: string
  id?: string | null
  text: string
  description?: string | null
  delivery?: "steer" | "queue" | null
}

interface PluginTestHarness {
  hooks: Map<string, (...args: any[]) => any>
  permissionHooks: Map<string, (...args: any[]) => any>
  parents: Map<string, string>
  tools: Array<{ name: string; execute: (input: unknown, context: { sessionID: string }) => Promise<any> }>
  rpc: Record<string, (input?: any) => Promise<any>>
  syntheticCalls: SyntheticCall[]
  interrupts: string[]
  cleanup: () => Promise<void>
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function setupPlugin(
  options: Record<string, unknown> = {},
  customize?: (ctx: any) => void,
): Promise<PluginTestHarness> {
  const store = new Map<string, unknown>()
  const hooks = new Map<string, (...args: any[]) => any>()
  const permissionHooks = new Map<string, (...args: any[]) => any>()
  const parents = new Map<string, string>()
  const tools: PluginTestHarness["tools"] = []
  const syntheticCalls: SyntheticCall[] = []
  const interrupts: string[] = []
  let rpc: PluginTestHarness["rpc"] = {}

  const ctx = {
    options,
    location: { directory: DIRECTORY },
    integration: {
      connection: {
        active: async () => null,
        resolve: async () => null,
      },
    },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      remove: async (key: string) => void store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
      }),
    },
    session: {
      synthetic: async (input: SyntheticCall) => {
        syntheticCalls.push({ ...input })
      },
      interrupt: async (input: string | { sessionID?: string }) => {
        interrupts.push(typeof input === "string" ? input : (input?.sessionID ?? ""))
      },
      get: async (input?: { sessionID?: string }) => ({
        cost: 0,
        model: { id: "test-model", providerID: "test-provider" },
        ...(parents.has(input?.sessionID ?? "") ? { parentID: parents.get(input?.sessionID ?? "") } : {}),
      }),
      context: async () => [{ type: "user", text: "Finish the migration" }],
      hook: async (name: string, handler: (...args: any[]) => any) => {
        hooks.set(name, handler)
        return { dispose: async () => {} }
      },
    },
    permission: {
      hook: async (name: string, handler: (...args: any[]) => any) => {
        permissionHooks.set(name, handler)
        return { dispose: async () => {} }
      },
    },
    tool: {
      transform: async (fn: (editor: { add: (tool: PluginTestHarness["tools"][number]) => void }) => void) => {
        fn({
          add: (tool) => tools.push(tool),
        })
        return { dispose: async () => {} }
      },
    },
    rpc: {
      register: async (_definition: unknown, methods: PluginTestHarness["rpc"]) => {
        rpc = methods
        return {
          events: { emit: async () => {} },
          dispose: async () => {},
        }
      },
    },
    event: {
      subscribe: async function* () {},
    },
  }

  customize?.(ctx)
  const dispose = await plugin.setup(ctx as any)
  const cleanup = async () => {
    if (typeof dispose === "function") await dispose()
  }
  cleanups.push(cleanup)
  return { hooks, permissionHooks, parents, tools, rpc, syntheticCalls, interrupts, cleanup }
}

function contextEvent(sessionID: string) {
  return {
    sessionID,
    model: { id: "test-model", providerID: "test-provider" },
    system: [] as Array<{ type: string; text: string }>,
    tools: {
      persistent: { description: "persistent", input: {} },
      read: { description: "read", input: {} },
    } as Record<string, unknown>,
  }
}

describe("plugin wiring", () => {
  it("registers hooks, the persistent tool and the compact RPC surface", async () => {
    const h = await setupPlugin()
    expect([...h.hooks.keys()].sort()).toEqual(["context", "experimental.idle", "http.response", "prompt"])
    expect([...h.permissionHooks.keys()]).toEqual(["evaluate"])
    expect(h.tools.map((tool) => tool.name)).toEqual(["persistent"])
    expect(Object.keys(h.rpc).sort()).toEqual([
      "disable",
      "list",
      "setAutoApproveExternal",
      "setLimits",
      "setThresholds",
      "state",
      "toggle",
      "usage",
    ])
  })

  it("injects the active system prompt and gates the persistent tool by mode", async () => {
    const h = await setupPlugin()
    const sessionID = "ses_test_off"
    const offEvent = contextEvent(sessionID)
    await h.hooks.get("context")!(offEvent)
    expect(offEvent.system).toHaveLength(0)
    expect("persistent" in offEvent.tools).toBe(false)
    expect("read" in offEvent.tools).toBe(true)

    await h.rpc.toggle({ sessionID: null, directory: DIRECTORY })
    await h.hooks.get("prompt")!({ sessionID, prompt: { text: "Ship the fix" } })
    const state = await h.rpc.state({ sessionID, directory: DIRECTORY })
    expect(state.phase).toBe("running")
    expect(state.goal).toBe("Ship the fix")

    const activeEvent = contextEvent(sessionID)
    await h.hooks.get("context")!(activeEvent)
    expect(activeEvent.system).toHaveLength(1)
    const prompt = activeEvent.system[0]!.text
    expect(prompt).toContain("Persistent mode (active)")
    expect(prompt).toContain("Ship the fix")
    expect(prompt).toMatch(/automatically continue/i)
    expect("persistent" in activeEvent.tools).toBe(true)
  })

  it("gates done behind a mandatory self-review step via the persistent tool and idle hook", async () => {
    const h = await setupPlugin()
    const sessionID = "ses_review_default"
    await h.rpc.toggle({ sessionID: null, directory: DIRECTORY })
    await h.hooks.get("prompt")!({ sessionID, prompt: { text: "Ship a verified fix" } })
    const tool = h.tools.find((entry) => entry.name === "persistent")!

    const first = await tool.execute(
      { action: "done", summary: "Fix shipped", evidence: "tests passed" },
      { sessionID },
    )
    expect(first.content).toMatch(/self-review/i)
    await h.hooks.get("experimental.idle")!({ sessionID })
    expect((await h.rpc.state({ sessionID, directory: DIRECTORY })).phase).toBe("running")
    expect(h.syntheticCalls).toHaveLength(1)
    expect(h.syntheticCalls[0]!.description).toMatch(/self-review/i)
    expect(h.syntheticCalls[0]!.text).toContain("Ship a verified fix")

    await tool.execute({ action: "done", summary: "Reviewed and verified", evidence: "build clean" }, { sessionID })
    await h.hooks.get("experimental.idle")!({ sessionID })
    const state = await h.rpc.state({ sessionID, directory: DIRECTORY })
    expect(state.phase).toBe("completed")
    expect(h.syntheticCalls).toHaveLength(1)
  })

  it("accepts reviewRounds: 0 from plugin options to disable the self-review gate", async () => {
    const h = await setupPlugin({ reviewRounds: 0 })
    const sessionID = "ses_review_off"
    await h.rpc.toggle({ sessionID: null, directory: DIRECTORY })
    await h.hooks.get("prompt")!({ sessionID, prompt: { text: "Quick verified task" } })
    const tool = h.tools.find((entry) => entry.name === "persistent")!

    const result = await tool.execute({ action: "done", summary: "Done", evidence: "checks passed" }, { sessionID })
    expect(result.content).toMatch(/done/i)
    await h.hooks.get("experimental.idle")!({ sessionID })
    expect((await h.rpc.state({ sessionID, directory: DIRECTORY })).phase).toBe("completed")
    expect(h.syntheticCalls).toHaveLength(0)
  })

  it("applies enabling during a busy turn via steer and disables without interrupting", async () => {
    const h = await setupPlugin()
    const sessionID = "ses_test_busy"
    const started = await h.rpc.toggle({ sessionID, directory: DIRECTORY, busy: true })
    expect(started.phase).toBe("running")
    expect(started.goal).toBe("Finish the migration")
    expect(h.syntheticCalls).toHaveLength(1)
    expect(h.syntheticCalls[0]?.delivery).toBe("steer")
    expect(h.syntheticCalls[0]?.text).toContain("Finish the migration")

    const disabled = await h.rpc.disable({ sessionID })
    expect(disabled.phase).toBe("off")
    expect(h.interrupts).toEqual([])
    expect((await h.rpc.state({ sessionID, directory: DIRECTORY })).phase).toBe("off")
  })

  it("records provider rate-limit headers from model responses for the usage panel", async () => {
    const h = await setupPlugin()
    const httpResponse = h.hooks.get("http.response")!
    await httpResponse({
      sessionID: "ses_headers",
      agent: "build",
      model: { id: "gpt-test", providerID: "openai" },
      kind: "primary",
      request: new Request("https://api.openai.com/v1/responses"),
      response: new Response("{}", {
        headers: {
          "x-ratelimit-limit-requests": "100",
          "x-ratelimit-remaining-requests": "25",
          "x-ratelimit-reset-requests": "6m0s",
        },
      }),
    })
    const usage = await h.rpc.usage({ sessionID: null, directory: DIRECTORY, refresh: false })
    expect(usage.providers).toHaveLength(1)
    expect(usage.providers[0].providerID).toBe("openai")
    expect(usage.providers[0].name).toBe("OpenAI")
    expect(usage.providers[0].windows[0]).toMatchObject({ id: "requests", percent: 75 })
  })

  it("propagates a 429 rate-limit response into the provider stop limit", async () => {
    const h = await setupPlugin({ maxProviderPercent: 0 }, (ctx) => {
      const originalGet = ctx.session.get
      ctx.session.get = async (input?: { sessionID?: string }) => ({
        ...(await originalGet(input)),
        model: { id: "claude-test", providerID: "anthropic" },
      })
    })
    const sessionID = "ses_rate_limit"
    await h.rpc.toggle({ sessionID: null, directory: DIRECTORY })
    await h.hooks.get("prompt")!({ sessionID, prompt: { text: "Run the long job" } })
    const httpResponse = h.hooks.get("http.response")!
    await httpResponse({
      sessionID,
      agent: "build",
      model: { id: "claude-test", providerID: "anthropic" },
      kind: "primary",
      request: new Request("https://api.anthropic.com/v1/messages"),
      response: new Response("{}", { status: 429, headers: { "retry-after": "60" } }),
    })
    const state = await h.rpc.state({ sessionID, directory: DIRECTORY })
    expect(state.phase).toBe("blocked")
    expect(state.stopReason).toMatch(/rate limit/i)
    expect(h.interrupts).toContain(sessionID)
    const usage = await h.rpc.usage({ sessionID: null, directory: DIRECTORY, refresh: false })
    expect(usage.providers?.[0]?.windows[0]).toMatchObject({ id: "rate-limit", limited: true })
  })

  it("starts with missing optional services, hooks and a throwing storage", async () => {
    const h = await setupPlugin({}, (ctx) => {
      delete ctx.integration
      delete ctx.permission
      delete ctx.event
      ctx.options = undefined
      ctx.storage = {
        get: async () => {
          throw new Error("storage.get removed")
        },
        set: async () => {
          throw new Error("storage.set removed")
        },
        remove: async () => {
          throw new Error("storage.remove removed")
        },
        scan: async () => {
          throw new Error("storage.scan removed")
        },
      }
      const originalHook = ctx.session.hook
      ctx.session.hook = async (name: string, handler: (...args: any[]) => any) => {
        if (name === "http.response" || name === "experimental.idle") {
          throw new Error(`unsupported hook: ${name}`)
        }
        return originalHook(name, handler)
      }
    })
    expect(h.hooks.has("prompt")).toBe(true)
    expect(h.hooks.has("context")).toBe(true)
    expect(h.hooks.has("http.response")).toBe(false)
    expect(h.hooks.has("experimental.idle")).toBe(false)
    expect([...h.permissionHooks.keys()]).toEqual([])
    expect(h.tools.map((tool) => tool.name)).toEqual(["persistent"])

    const sessionID = "ses_degraded"
    await h.rpc.toggle({ sessionID: null, directory: DIRECTORY })
    await h.hooks.get("prompt")!({ sessionID, prompt: { text: "Finish offline" } })
    const state = await h.rpc.state({ sessionID, directory: DIRECTORY })
    expect(state.phase).toBe("running")
    expect(state.goal).toBe("Finish offline")
  })

  it("loads even when RPC, tools, session hooks and event APIs are absent", async () => {
    const h = await setupPlugin({}, (ctx) => {
      delete ctx.rpc
      delete ctx.tool
      delete ctx.session
      delete ctx.event
      delete ctx.permission
      delete ctx.integration
    })
    expect(h.tools).toEqual([])
    expect(Object.keys(h.rpc)).toEqual([])
    expect(typeof h.cleanup).toBe("function")
  })

  it("ignores malformed hook payloads instead of crashing", async () => {
    const h = await setupPlugin()
    await expect(Promise.resolve(h.hooks.get("prompt")!({}))).resolves.toBeUndefined()
    await expect(Promise.resolve(h.hooks.get("context")!({}))).resolves.toBeUndefined()
    await expect(Promise.resolve(h.hooks.get("http.response")!({}))).resolves.toBeUndefined()
    await expect(Promise.resolve(h.hooks.get("experimental.idle")!({}))).resolves.toBeUndefined()
    await expect(
      Promise.resolve(
        h.permissionHooks.get("evaluate")!({
          sessionID: undefined,
          action: undefined,
          effect: undefined,
        }),
      ),
    ).resolves.toBeUndefined()
  })

  it("falls back to session events for idle continuation when the experimental idle hook is missing", async () => {
    let pushEvent: (event: any) => void = () => {}
    const h = await setupPlugin({}, (ctx) => {
      const originalHook = ctx.session.hook
      ctx.session.hook = async (name: string, handler: (...args: any[]) => any) => {
        if (name === "experimental.idle") throw new Error("idle hook removed")
        return originalHook(name, handler)
      }
      const queue: any[] = []
      let wake: (() => void) | null = null
      pushEvent = (event) => {
        queue.push(event)
        wake?.()
        wake = null
      }
      ctx.event.subscribe = async function* (options: any) {
        if (options?.types) throw new Error("typed subscription unsupported")
        while (!options?.signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()
            continue
          }
          await new Promise<void>((resolve) => {
            wake = resolve
            options?.signal?.addEventListener("abort", () => resolve(), { once: true })
          })
        }
      }
    })

    const sessionID = "ses_event_idle"
    await h.rpc.toggle({ sessionID: null, directory: DIRECTORY })
    await h.hooks.get("prompt")!({ sessionID, prompt: { text: "Keep going" } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    pushEvent({ type: "session.status", data: { sessionID, status: { type: "idle" } } })
    await new Promise((resolve) => setTimeout(resolve, 30))
    await flush()
    expect(h.syntheticCalls).toHaveLength(1)
    expect(h.syntheticCalls[0]?.text).toMatch(/Persistent mode/i)
  })

  it("deduplicates fallback idle signals from the same turn", async () => {
    let pushEvent: (event: any) => void = () => {}
    const h = await setupPlugin({}, (ctx) => {
      const originalHook = ctx.session.hook
      ctx.session.hook = async (name: string, handler: (...args: any[]) => any) => {
        if (name === "experimental.idle") throw new Error("idle hook removed")
        return originalHook(name, handler)
      }
      const queue: any[] = []
      let wake: (() => void) | null = null
      pushEvent = (event) => {
        queue.push(event)
        wake?.()
        wake = null
      }
      ctx.event.subscribe = async function* (options: any) {
        while (!options?.signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()
            continue
          }
          await new Promise<void>((resolve) => {
            wake = resolve
            options?.signal?.addEventListener("abort", () => resolve(), { once: true })
          })
        }
      }
    })

    const sessionID = "ses_event_dedupe"
    await h.rpc.toggle({ sessionID: null, directory: DIRECTORY })
    await h.hooks.get("prompt")!({ sessionID, prompt: { text: "Keep going" } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    pushEvent({ type: "session.execution.succeeded", data: { sessionID } })
    await new Promise((resolve) => setTimeout(resolve, 10))
    pushEvent({ type: "session.status", data: { sessionID, status: { type: "idle" } } })
    await new Promise((resolve) => setTimeout(resolve, 30))
    await flush()
    expect(h.syntheticCalls).toHaveLength(1)
  })

  it("auto-approves external folder access only for running persistent sessions when enabled", async () => {
    const h = await setupPlugin()
    const evaluate = h.permissionHooks.get("evaluate")!
    const sessionID = "ses_auto"
    const event = (id: string, action = "external_directory", effect = "ask") => ({
      sessionID: id,
      action,
      resources: ["C:\\other-folder\\*"],
      effect,
    })

    await h.rpc.toggle({ sessionID: null, directory: DIRECTORY })
    await h.hooks.get("prompt")!({ sessionID, prompt: { text: "Work across folders" } })

    const off = event(sessionID)
    await evaluate(off)
    expect(off.effect).toBe("ask")

    const set = await h.rpc.setAutoApproveExternal({ enabled: true })
    expect(set.autoApproveExternal).toBe(true)

    const on = event(sessionID)
    await evaluate(on)
    expect(on.effect).toBe("allow")

    const otherAction = event(sessionID, "read")
    await evaluate(otherAction)
    expect(otherAction.effect).toBe("ask")

    const denied = event(sessionID, "external_directory", "deny")
    await evaluate(denied)
    expect(denied.effect).toBe("deny")

    h.parents.set("ses_child", sessionID)
    const child = event("ses_child")
    await evaluate(child)
    expect(child.effect).toBe("allow")

    await h.rpc.disable({ sessionID })
    const afterDisable = event(sessionID)
    await evaluate(afterDisable)
    expect(afterDisable.effect).toBe("ask")
  })
})
