// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

import { PersistentEngine } from "../src/engine.ts"
import type { EngineDeps, RuntimeLike, StorageLike } from "../src/engine.ts"
import type { ChangedEvent, ConsoleBudget, GoMeter, GoUsageSnapshot, Limits, StateView } from "../src/types.ts"

export class FakeClock {
  now = 1_700_000_000_000
  private nextID = 1
  private timers = new Map<number, { at: number; fn: () => void }>()

  setTimeout = (fn: () => void, ms: number): number => {
    const id = this.nextID++
    this.timers.set(id, { at: this.now + Math.max(0, ms), fn })
    return id
  }

  clearTimeout = (id: number): void => {
    this.timers.delete(id)
  }

  pending(): number {
    return this.timers.size
  }

  async advance(ms: number): Promise<void> {
    const target = this.now + Math.max(0, ms)
    let guard = 0
    while (true) {
      let next: { id: number; at: number; fn: () => void } | undefined
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (!next || timer.at < next.at)) next = { id, ...timer }
      }
      if (!next) break
      this.timers.delete(next.id)
      this.now = next.at
      next.fn()
      await flush()
      if (++guard > 1000) throw new Error("FakeClock timer loop")
    }
    this.now = target
    await flush()
  }
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

export class MemoryStorage implements StorageLike {
  data = new Map<string, unknown>()

  async get(key: string): Promise<unknown> {
    const value = this.data.get(key)
    return value === undefined ? undefined : structuredClone(value)
  }

  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value))
  }

  async remove(key: string): Promise<void> {
    this.data.delete(key)
  }

  async scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: Array<{ key: string; value: unknown }>
    next?: string
  }> {
    const entries = [...this.data.entries()]
      .filter(([key]) => key.startsWith(options.prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => ({ key, value: structuredClone(value) }))
    return { entries }
  }
}

export interface SyntheticCall {
  sessionID: string
  id: string
  text: string
  description?: string
  delivery?: "steer" | "queue"
}

export class FakeRuntime implements RuntimeLike {
  syntheticCalls: SyntheticCall[] = []
  interruptCalls: string[] = []
  costs = new Map<string, number>()
  defaultCost = 0
  syntheticError: Error | null = null
  interruptError: Error | null = null
  busySessions = new Set<string>()
  lastPrompts = new Map<string, string>()
  models = new Map<string, { providerID: string; modelID: string }>()

  isBusy(sessionID: string): boolean {
    return this.busySessions.has(sessionID)
  }

  async sessionModel(sessionID: string): Promise<{ providerID: string; modelID: string } | undefined> {
    return this.models.get(sessionID)
  }

  async lastUserPrompt(sessionID: string): Promise<string | undefined> {
    return this.lastPrompts.get(sessionID)
  }

  async synthetic(input: SyntheticCall): Promise<void> {
    if (this.syntheticError) throw this.syntheticError
    this.syntheticCalls.push({ ...input })
  }

  async interrupt(sessionID: string): Promise<void> {
    if (this.interruptError) throw this.interruptError
    this.interruptCalls.push(sessionID)
  }

  async cost(sessionID: string): Promise<number | undefined> {
    return this.costs.get(sessionID) ?? this.defaultCost
  }
}

export interface Harness {
  clock: FakeClock
  storage: MemoryStorage
  runtime: FakeRuntime
  engine: PersistentEngine
  emitted: ChangedEvent[]
}

export function meter(percent: number, extra?: Partial<GoMeter>): GoMeter {
  return { percent, limited: false, resetsAt: 0, ...extra }
}

export function goUsage(rolling: number, weekly = 0, monthly = 0): GoUsageSnapshot {
  return { rolling: meter(rolling), weekly: meter(weekly), monthly: meter(monthly) }
}

export interface UsageFake {
  calls: number
  value: GoUsageSnapshot | null
  error: Error | null
  read: () => Promise<GoUsageSnapshot | null>
}

export function makeUsage(value?: GoUsageSnapshot | null): UsageFake {
  const fake: UsageFake = {
    calls: 0,
    value: value ?? goUsage(10, 20, 30),
    error: null,
    read: async () => {
      fake.calls += 1
      if (fake.error) throw fake.error
      return fake.value
    },
  }
  return fake
}

export function makeHarness(options?: {
  defaults?: Partial<Limits>
  autoApproveExternal?: boolean
  armTtlMs?: number
  recoveryDelayMs?: number
  storage?: MemoryStorage
  clock?: FakeClock
  runtime?: FakeRuntime
  usage?: UsageFake
  budgets?: ConsoleBudget[] | null
  usageTtlMs?: number
  usageErrorTtlMs?: number
}): Harness {
  const clock = options?.clock ?? new FakeClock()
  const storage = options?.storage ?? new MemoryStorage()
  const runtime = options?.runtime ?? new FakeRuntime()
  const emitted: ChangedEvent[] = []
  const deps: EngineDeps = {
    storage,
    runtime,
    now: () => clock.now,
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    emit: (event) => emitted.push(event),
    defaults: options?.defaults,
    autoApproveExternal: options?.autoApproveExternal,
    armTtlMs: options?.armTtlMs,
    recoveryDelayMs: options?.recoveryDelayMs,
    usage: options?.usage ? () => options.usage!.read() : undefined,
    budgets: options?.budgets !== undefined ? async () => options.budgets ?? null : undefined,
    usageTtlMs: options?.usageTtlMs,
    usageErrorTtlMs: options?.usageErrorTtlMs,
  }
  return { clock, storage, runtime, engine: new PersistentEngine(deps), emitted }
}

export const DIR = "D:\\work\\project"
export const SESSION = "ses_1"

export async function start(h: Harness, goal = "Improve the mod", sessionID = SESSION): Promise<StateView> {
  await h.engine.toggleArm({ sessionID: null, directory: DIR })
  await h.engine.onPrompt({ sessionID, text: goal, directory: DIR })
  return h.engine.describe({ sessionID, directory: DIR })
}
