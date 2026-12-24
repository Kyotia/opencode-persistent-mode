// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

import {
  DEFAULT_LIMITS,
  normalizeLimits,
  type Arm,
  type ChangedEvent,
  type ConsoleBudget,
  type FailureInput,
  type GoMeter,
  type GoUsageSnapshot,
  type InterruptReason,
  type Limits,
  type ProviderUsageSnapshot,
  type SessionModel,
  type UsageStatus,
  type PendingDirective,
  type PersistentState,
  type Phase,
  type StateTarget,
  type StateView,
  type Task,
  type TaskStatus,
  type ToolInput,
  type ToolResult,
} from "./types.ts"
import {
  activationText,
  buildSystemPrompt,
  continuationText,
  recoveryText,
  resumeText,
  retryText,
  reviewText,
  wakeText,
} from "./prompt.ts"
import {
  activeProviderWindows,
  hydrateProviderUsage,
  parseRateLimitHeaders,
  parseResetAt,
  providerDisplayName,
} from "./provider-usage.ts"

export interface StorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: ReadonlyArray<{ key: string; value: unknown }>
    next?: string
  }>
}

export interface SyntheticInput {
  sessionID: string
  id: string
  text: string
  description?: string
  delivery?: "steer" | "queue"
}

export interface RuntimeLike {
  synthetic(input: SyntheticInput): Promise<void>
  interrupt(sessionID: string): Promise<void>
  cost(sessionID: string): Promise<number | undefined>
  isBusy?(sessionID: string): boolean
  lastUserPrompt?(sessionID: string): Promise<string | undefined>
  sessionModel?(sessionID: string): Promise<{ providerID: string; modelID: string } | undefined>
}

export interface EngineDeps {
  storage: StorageLike
  runtime: RuntimeLike
  now?: () => number
  setTimeout?: (fn: () => void, ms: number) => any
  clearTimeout?: (id: any) => void
  emit?: (event: ChangedEvent) => void
  defaults?: Partial<Limits>
  autoApproveExternal?: boolean
  armTtlMs?: number
  recoveryDelayMs?: number
  retryBaseMs?: number
  usage?: () => Promise<GoUsageSnapshot | null>
  budgets?: () => Promise<ConsoleBudget[] | null>
  usageTtlMs?: number
  usageErrorTtlMs?: number
}

const STATE_PREFIX = "state:"
const ARM_PREFIX = "arm:"
const DEFAULTS_KEY = "settings:defaults"
const PROVIDER_USAGE_KEY = "settings:providerUsage"
const DEFAULT_USAGE_TTL_MS = 15_000
const DEFAULT_USAGE_ERROR_TTL_MS = 10_000
const THRESHOLD_KEYS: ReadonlyArray<
  "maxRollingPercent" | "maxWeeklyPercent" | "maxMonthlyPercent" | "maxBudgetPercent" | "maxProviderPercent"
> = ["maxRollingPercent", "maxWeeklyPercent", "maxMonthlyPercent", "maxBudgetPercent", "maxProviderPercent"]
const DEFAULT_ARM_TTL_MS = 60 * 60_000
const DEFAULT_RECOVERY_DELAY_MS = 1_500
const DEFAULT_RETRY_BASE_MS = 5_000
const DEFAULT_REST_MINUTES = 15
const MIN_REST_MINUTES = 1
const MAX_REST_MINUTES = 24 * 60
const MAX_TASKS = 40
const MAX_TITLE = 300
const MAX_SUMMARY = 8_000
const PHASES: ReadonlyArray<Phase> = [
  "armed",
  "running",
  "resting",
  "waiting_user",
  "paused",
  "completed",
  "blocked",
]

type TimerKind = "wake" | "retry" | "recover"

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed) return ""
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function normalizeTasks(input: unknown): Task[] {
  if (!Array.isArray(input)) return []
  const result: Task[] = []
  const seen = new Set<string>()
  for (let i = 0; i < input.length && result.length < MAX_TASKS; i++) {
    const raw = input[i]
    if (!isRecord(raw)) continue
    const title = cleanText(raw.title, MAX_TITLE)
    if (!title) continue
    let id = cleanText(raw.id, 80) || `t${i + 1}`
    while (seen.has(id)) id = `${id}_${i + 1}`
    seen.add(id)
    const status: TaskStatus = raw.status === "done" || raw.status === "doing" ? raw.status : "todo"
    result.push({ id, title, status })
  }
  return result
}

function hydratePending(raw: unknown): PendingDirective | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.kind !== "done" && raw.kind !== "review" && raw.kind !== "rest" && raw.kind !== "wait") return undefined
  const setAt = finiteNumber(raw.setAt) ?? 0
  const pending: PendingDirective = { kind: raw.kind, setAt }
  const summary = cleanText(raw.summary, MAX_SUMMARY)
  const evidence = cleanText(raw.evidence, MAX_SUMMARY)
  const question = cleanText(raw.question, 2_000)
  const reason = cleanText(raw.reason, 1_000)
  const wakeAt = finiteNumber(raw.wakeAt)
  if (summary !== undefined) pending.summary = summary
  if (evidence !== undefined) pending.evidence = evidence
  if (question !== undefined) pending.question = question
  if (reason !== undefined) pending.reason = reason
  if (wakeAt !== undefined) pending.wakeAt = wakeAt
  return pending
}

function hydrateState(raw: unknown, defaults: Limits): PersistentState | null {
  if (!isRecord(raw)) return null
  if (raw.version !== 1) return null
  if (typeof raw.sessionID !== "string" || !raw.sessionID) return null
  if (!PHASES.includes(raw.phase)) return null
  const iteration = Math.max(0, Math.floor(finiteNumber(raw.iteration) ?? 0))
  const lastProgressIteration = Math.min(
    iteration,
    Math.max(0, Math.floor(finiteNumber(raw.lastProgressIteration) ?? 0)),
  )
  const state: PersistentState = {
    version: 1,
    sessionID: raw.sessionID,
    directory: typeof raw.directory === "string" ? raw.directory : "",
    phase: raw.phase,
    goal: typeof raw.goal === "string" ? raw.goal : "",
    doneCriteria: typeof raw.doneCriteria === "string" ? raw.doneCriteria : "",
    tasks: normalizeTasks(raw.tasks),
    currentTask: typeof raw.currentTask === "string" ? raw.currentTask : "",
    summary: typeof raw.summary === "string" ? raw.summary : "",
    iteration,
    lastProgressIteration,
    limits: normalizeLimits(defaults, isRecord(raw.limits) ? raw.limits : undefined),
    startedAt: finiteNumber(raw.startedAt) ?? 0,
    updatedAt: finiteNumber(raw.updatedAt) ?? 0,
    activeMs: Math.max(0, finiteNumber(raw.activeMs) ?? 0),
    lastActiveStart: finiteNumber(raw.lastActiveStart) ?? null,
    costStart: finiteNumber(raw.costStart) ?? null,
    lastCost: finiteNumber(raw.lastCost) ?? null,
    consecutiveFailures: Math.max(0, Math.floor(finiteNumber(raw.consecutiveFailures) ?? 0)),
  }
  const reviewRoundsDone = Math.max(0, Math.floor(finiteNumber(raw.reviewRoundsDone) ?? 0))
  if (reviewRoundsDone > 0) state.reviewRoundsDone = reviewRoundsDone
  if (typeof raw.lastError === "string") state.lastError = raw.lastError
  const retryAt = finiteNumber(raw.retryAt)
  if (retryAt !== undefined) state.retryAt = retryAt
  const pending = hydratePending(raw.pending)
  if (pending) state.pending = pending
  const wakeAt = finiteNumber(raw.wakeAt)
  if (wakeAt !== undefined) state.wakeAt = wakeAt
  if (typeof raw.waitQuestion === "string") state.waitQuestion = raw.waitQuestion
  if (typeof raw.completedSummary === "string") state.completedSummary = raw.completedSummary
  if (typeof raw.completedEvidence === "string") state.completedEvidence = raw.completedEvidence
  if (typeof raw.stopReason === "string") state.stopReason = raw.stopReason
  const lastContinuationAt = finiteNumber(raw.lastContinuationAt)
  if (lastContinuationAt !== undefined) state.lastContinuationAt = lastContinuationAt
  return state
}

function hydrateArm(raw: unknown): Arm | null {
  if (!isRecord(raw)) return null
  if (typeof raw.directory !== "string" || !raw.directory) return null
  const armedAt = finiteNumber(raw.armedAt)
  const expiresAt = finiteNumber(raw.expiresAt)
  if (armedAt === undefined || expiresAt === undefined) return null
  return { directory: raw.directory, armedAt, expiresAt }
}

function emptyView(phase: "off" | "armed", limits: Limits): StateView {
  return {
    exists: false,
    phase,
    goal: "",
    doneCriteria: "",
    tasks: [],
    currentTask: "",
    summary: "",
    iteration: 0,
    limits: { ...limits },
    activeMs: 0,
    cost: 0,
    costDelta: 0,
    consecutiveFailures: 0,
    stalled: 0,
  }
}

function viewOf(state: PersistentState, now: number, costNow: number): StateView {
  const runningElapsed =
    state.phase === "running" && state.lastActiveStart != null ? Math.max(0, now - state.lastActiveStart) : 0
  const view: StateView = {
    exists: true,
    phase: state.phase,
    goal: state.goal,
    doneCriteria: state.doneCriteria,
    tasks: state.tasks.map((task) => ({ ...task })),
    currentTask: state.currentTask,
    summary: state.summary,
    iteration: state.iteration,
    limits: { ...state.limits },
    activeMs: Math.max(0, state.activeMs + runningElapsed),
    cost: costNow,
    costDelta: state.costStart != null ? Math.max(0, costNow - state.costStart) : 0,
    consecutiveFailures: state.consecutiveFailures,
    stalled: Math.max(0, state.iteration - state.lastProgressIteration),
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
  }
  if (state.pending) view.pending = state.pending.kind
  if (state.wakeAt !== undefined) view.wakeAt = state.wakeAt
  if (state.retryAt !== undefined) view.retryAt = state.retryAt
  if (state.waitQuestion !== undefined) view.waitQuestion = state.waitQuestion
  if (state.completedSummary !== undefined) view.completedSummary = state.completedSummary
  if (state.completedEvidence !== undefined) view.completedEvidence = state.completedEvidence
  if (state.stopReason !== undefined) view.stopReason = state.stopReason
  if (state.lastError !== undefined) view.lastError = state.lastError
  return view
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export class PersistentEngine {
  private readonly storage: StorageLike
  private readonly runtime: RuntimeLike
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => any
  private readonly clearTimer: (id: any) => void
  private readonly emit: (event: ChangedEvent) => void
  private defaults: Limits
  private readonly armTtlMs: number
  private readonly recoveryDelayMs: number
  private readonly retryBaseMs: number
  private readonly usageProvider?: () => Promise<GoUsageSnapshot | null>
  private readonly budgetProvider?: () => Promise<ConsoleBudget[] | null>
  private readonly usageTtlMs: number
  private readonly usageErrorTtlMs: number

  private readonly states = new Map<string, PersistentState>()
  private readonly arms = new Map<string, Arm>()
  private readonly timers = new Map<string, any>()
  private queue: Promise<void> = Promise.resolve()
  private usageCache: { at: number; value: GoUsageSnapshot | null; error?: string } | null = null
  private usageInFlight: Promise<{ at: number; value: GoUsageSnapshot | null; error?: string }> | null = null
  private budgetCache: { at: number; value: ConsoleBudget[] | null; error?: string } | null = null
  private budgetInFlight: Promise<{ at: number; value: ConsoleBudget[] | null; error?: string }> | null = null
  private autoApproveExternal = false
  private providerUsage = new Map<string, ProviderUsageSnapshot>()
  private readonly lastPrompts = new Map<string, string>()
  private readonly sessionModels = new Map<string, SessionModel>()

  constructor(deps: EngineDeps) {
    this.storage = deps.storage
    this.runtime = deps.runtime
    this.now = deps.now ?? (() => Date.now())
    this.setTimer = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimeout ?? ((id) => clearTimeout(id))
    this.emit = deps.emit ?? (() => {})
    this.defaults = normalizeLimits(DEFAULT_LIMITS, deps.defaults)
    this.autoApproveExternal = deps.autoApproveExternal === true
    this.armTtlMs = deps.armTtlMs ?? DEFAULT_ARM_TTL_MS
    this.recoveryDelayMs = deps.recoveryDelayMs ?? DEFAULT_RECOVERY_DELAY_MS
    this.retryBaseMs = deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS
    this.usageProvider = deps.usage
    this.budgetProvider = deps.budgets
    this.usageTtlMs = deps.usageTtlMs ?? DEFAULT_USAGE_TTL_MS
    this.usageErrorTtlMs = deps.usageErrorTtlMs ?? DEFAULT_USAGE_ERROR_TTL_MS
  }

  // ---- lifecycle -------------------------------------------------------

  async restore(): Promise<void> {
    return this.serialize(async () => {
      const now = this.now()
      const savedDefaults = await this.storage.get(DEFAULTS_KEY)
      if (isRecord(savedDefaults) && isRecord(savedDefaults.limits)) {
        // reviewRounds has no persisted UI override: the plugin option always owns it.
        const savedLimits = { ...savedDefaults.limits }
        delete savedLimits.reviewRounds
        this.defaults = normalizeLimits(this.defaults, savedLimits)
      }
      if (isRecord(savedDefaults) && typeof savedDefaults.autoApproveExternal === "boolean") {
        this.autoApproveExternal = savedDefaults.autoApproveExternal
      }
      for (const snapshot of hydrateProviderUsage(await this.storage.get(PROVIDER_USAGE_KEY))) {
        this.providerUsage.set(snapshot.providerID, snapshot)
      }
      for (const entry of await this.scanAll(STATE_PREFIX)) {
        const state = hydrateState(entry.value, this.defaults)
        if (!state) continue
        this.states.set(state.sessionID, state)
      }
      for (const entry of await this.scanAll(ARM_PREFIX)) {
        const arm = hydrateArm(entry.value)
        if (!arm) continue
        if (arm.expiresAt <= now) {
          await this.storage.remove(entry.key)
          continue
        }
        this.arms.set(arm.directory, arm)
      }
      for (const state of this.states.values()) {
        if (state.phase === "resting") {
          this.scheduleWake(state.sessionID)
        } else if (state.phase === "running") {
          if (state.retryAt !== undefined && state.retryAt > now) {
            this.scheduleRetry(state.sessionID)
          } else {
            state.retryAt = undefined
            this.scheduleRecovery(state.sessionID)
          }
        }
      }
    })
  }

  dispose(): void {
    for (const id of this.timers.values()) this.clearTimer(id)
    this.timers.clear()
  }

  // ---- queries ---------------------------------------------------------

  async describe(target: StateTarget): Promise<StateView> {
    const now = this.now()
    const sessionID = target.sessionID ?? null
    if (sessionID) {
      const state = this.states.get(sessionID)
      if (!state) return emptyView("off", this.defaults)
      const cost = await this.costOf(sessionID)
      if (cost !== undefined) state.lastCost = cost
      return viewOf(state, now, cost ?? state.lastCost ?? state.costStart ?? 0)
    }
    const directory = target.directory ?? ""
    const arm = this.arms.get(directory)
    if (arm && arm.expiresAt > now) return { ...emptyView("armed", this.defaults), exists: false }
    return emptyView("off", this.defaults)
  }

  noteModel(sessionID: string, model: SessionModel | undefined): void {
    if (!sessionID || !model) return
    const providerID = typeof model.providerID === "string" ? model.providerID.trim() : ""
    const modelID = typeof model.modelID === "string" ? model.modelID.trim() : ""
    if (!providerID || !modelID) return
    this.sessionModels.set(sessionID, { providerID, modelID })
  }

  private async modelFor(sessionID: string): Promise<SessionModel | undefined> {
    const cached = this.sessionModels.get(sessionID)
    if (cached) return cached
    if (!this.runtime.sessionModel) return undefined
    try {
      const model = await this.runtime.sessionModel(sessionID)
      if (model && model.providerID && model.modelID) {
        const value = { providerID: model.providerID, modelID: model.modelID }
        this.sessionModels.set(sessionID, value)
        return value
      }
    } catch {
      // The session may not be readable right now.
    }
    return undefined
  }

  buildContext(sessionID: string): string | null {
    const state = this.states.get(sessionID)
    if (!state || state.phase !== "running") return null
    return buildSystemPrompt(state, this.now())
  }

  hasActiveGoal(sessionID: string): boolean {
    const phase = this.states.get(sessionID)?.phase
    return phase !== undefined && phase !== "completed" && phase !== "armed"
  }

  async usageStatus(target: StateTarget, refresh = false): Promise<UsageStatus> {
    const now = this.now()
    const sessionID = target.sessionID ?? null
    const state = sessionID ? this.states.get(sessionID) : undefined
    const limits = state ? state.limits : this.defaults
    const snapshot = this.usageProvider ? await this.readUsage(refresh) : { at: 0, value: null, error: "OpenCode Go unavailable" }
    const budgetSnap = this.budgetProvider ? await this.readBudgets(refresh) : { at: 0, value: null }
    const budgets = budgetSnap.value ?? []
    const providers = [...this.providerUsage.values()]
      .map((provider) => ({
        ...provider,
        windows: activeProviderWindows(provider.windows, now).map((window) => ({ ...window })),
      }))
      .filter((provider) => provider.windows.length > 0 && !(provider.providerID === "opencode" && snapshot.value != null))
      .sort((a, b) => {
        const maxA = Math.max(...a.windows.map((window) => window.percent), 0)
        const maxB = Math.max(...b.windows.map((window) => window.percent), 0)
        if (maxA !== maxB) return maxB - maxA
        return a.name.localeCompare(b.name)
      })
      .map((provider) => ({
        ...provider,
        windows: provider.windows.map((window) => ({ ...window })),
      }))
    const result: UsageStatus = {
      available: snapshot.value != null || budgets.length > 0 || providers.length > 0,
      go: snapshot.value,
      budgets,
      providers,
      limits: { ...limits },
      autoApproveExternal: this.autoApproveExternal,
    }
    if (snapshot.at > 0) result.fetchedAt = snapshot.at
    if (snapshot.error) result.error = snapshot.error
    else if (!snapshot.value) result.error = "OpenCode Go not connected"
    if (budgetSnap.error) result.budgetsError = budgetSnap.error
    return result
  }

  autoApproveExternalEnabled(): boolean {
    return this.autoApproveExternal
  }

  /** True only while the session's Persistent goal is actively running and the toggle is on. */
  shouldAutoApproveExternal(sessionID: string): boolean {
    if (!this.autoApproveExternal) return false
    return this.states.get(sessionID)?.phase === "running"
  }

  async setAutoApproveExternal(enabled: boolean): Promise<boolean> {
    return this.serialize(async () => {
      const next = enabled === true
      if (this.autoApproveExternal === next) return next
      this.autoApproveExternal = next
      await this.persistDefaults()
      this.emit({ sessionID: null, directory: "" })
      return next
    })
  }

  /** Records provider rate-limit percentages parsed from a model response's HTTP headers. */
  async noteProviderUsage(input: {
    providerID: string
    headers: { get(name: string): string | null }
    status?: number
    now?: number
  }): Promise<void> {
    const providerID = input.providerID?.trim()
    if (!providerID) return
    const now = input.now ?? this.now()
    const windows = parseRateLimitHeaders(input.headers, now)
    if (input.status === 429 && !windows.some((window) => window.id === "rate-limit")) {
      windows.unshift({
        id: "rate-limit",
        label: "Rate limit",
        percent: 100,
        resetsAt: parseResetAt(input.headers.get("retry-after"), now),
        limited: true,
      })
    }
    if (windows.length === 0) return
    const changed = await this.serialize(async () => {
      const name = providerDisplayName(providerID)
      const previous = this.providerUsage.get(providerID)
      if (
        previous &&
        previous.name === name &&
        previous.windows.length === windows.length &&
        previous.windows.every((window, index) => {
          const next = windows[index]!
          return (
            window.id === next.id &&
            window.label === next.label &&
            window.percent === next.percent &&
            window.resetsAt === next.resetsAt &&
            window.limited === next.limited
          )
        })
      ) {
        return false
      }
      this.providerUsage.set(providerID, { providerID, name, windows, updatedAt: now })
      if (this.providerUsage.size > 100) {
        const oldest = [...this.providerUsage.values()].sort((a, b) => a.updatedAt - b.updatedAt)
        for (const item of oldest.slice(0, this.providerUsage.size - 100)) {
          this.providerUsage.delete(item.providerID)
        }
      }
      await this.storage.set(PROVIDER_USAGE_KEY, [...this.providerUsage.values()])
      this.emit({ sessionID: null, directory: "" })
      return true
    })
    if (changed) {
      try {
        await this.enforceBudgets()
      } catch {
        // The monitor retries budget enforcement on its next tick.
      }
    }
  }

  async enforceBudgets(): Promise<void> {
    return this.serialize(async () => {
      await this.enforceRunningBudgets(this.now())
    })
  }

  private async enforceRunningBudgets(now: number): Promise<void> {
    for (const state of [...this.states.values()]) {
      if (state.phase !== "running") continue
      const extra = state.lastActiveStart != null ? Math.max(0, now - state.lastActiveStart) : 0
      const violation = await this.checkBudget(state, now, extra)
      if (!violation) continue
      state.activeMs += extra
      await this.block(state, violation, now)
      try {
        await this.runtime.interrupt(state.sessionID)
      } catch {
        // The turn may already have finished; blocking still stops future continuations.
      }
    }
  }

  async setThresholds(input: {
    sessionID?: string | null
    directory?: string
    limits: Partial<Limits>
  }): Promise<{ state: StateView; usage: UsageStatus }> {
    return this.serialize(async () => {
      const now = this.now()
      const patch: Partial<Limits> = {}
      for (const key of THRESHOLD_KEYS) {
        const value = finiteNumber(input.limits[key])
        if (value !== undefined) patch[key] = Math.max(0, Math.min(100, value))
      }
      // Thresholds are also the defaults for future goals, so tuning them while a goal is
      // finished or paused still carries over to the next one.
      this.defaults = normalizeLimits(this.defaults, patch)
      await this.persistDefaults()

      const sessionID = input.sessionID ?? null
      const directory = input.directory ?? ""
      const state = sessionID ? this.states.get(sessionID) : undefined
      if (state) {
        state.limits = normalizeLimits(state.limits, patch)
        state.updatedAt = now
        await this.persist(state)
        this.emit({ sessionID: state.sessionID, directory: state.directory || directory })
        if (state.phase === "running") {
          const extra = state.lastActiveStart != null ? Math.max(0, now - state.lastActiveStart) : 0
          const violation = await this.checkBudget(state, now, extra)
          if (violation) {
            state.activeMs += extra
            await this.block(state, violation, now)
            try {
              await this.runtime.interrupt(state.sessionID)
            } catch {
              // The turn may already have finished.
            }
          }
        }
        const target = { sessionID: state.sessionID, directory: state.directory || directory }
        return { state: await this.describe(target), usage: await this.usageStatus(target, true) }
      }

      this.emit({ sessionID: null, directory })
      const usage = await this.usageStatus({ sessionID: null, directory }, true)
      return { state: await this.describe({ sessionID, directory }), usage }
    })
  }

  activeSessions(): Array<{
    sessionID: string
    directory: string
    phase: Phase
    goal: string
    iteration: number
    updatedAt: number
  }> {
    return [...this.states.values()]
      .filter((state) => state.phase !== "armed")
      .map((state) => ({
        sessionID: state.sessionID,
        directory: state.directory,
        phase: state.phase,
        goal: state.goal,
        iteration: state.iteration,
        updatedAt: state.updatedAt,
      }))
  }

  // ---- arming / prompts ------------------------------------------------

  async toggleArm(target: StateTarget & { busy?: boolean }): Promise<StateView> {
    return this.serialize(async () => {
      const now = this.now()
      const sessionID = target.sessionID ?? null
      const directory = target.directory ?? ""
      if (sessionID) {
        const existing = this.states.get(sessionID)
        if (existing) {
          if (existing.phase === "armed") {
            this.cancelTimers(sessionID)
            this.states.delete(sessionID)
            await this.storage.remove(STATE_PREFIX + sessionID)
            this.emit({ sessionID, directory: existing.directory || directory })
            return emptyView("off", this.defaults)
          }
          return this.describe({ sessionID, directory })
        }
        // If the agent is already running a turn, enabling Persistent mode must apply to
        // that turn at once: adopt the current user request as the goal, switch to running
        // so the next model step gets the persistent instructions via the context hook,
        // and let the idle hook continue after this turn ends.
        const busy = target.busy === true || this.runtime.isBusy?.(sessionID) === true
        if (busy) {
          let goal = this.lastPrompts.get(sessionID)
          if (!goal && this.runtime.lastUserPrompt) {
            try {
              goal = await this.runtime.lastUserPrompt(sessionID)
            } catch {
              goal = undefined
            }
          }
          if (goal && goal.trim()) {
            const running = this.freshState(sessionID, directory, "running", now)
            this.states.set(sessionID, running)
            await this.startGoal(running, goal, now)
            // Steer the instruction into the turn that is already running so the agent
            // adopts Persistent mode in this run instead of waiting for a new prompt.
            try {
              await this.runtime.synthetic({
                sessionID,
                id: `persistent:${sessionID}:activate:${now}`,
                text: activationText(running),
                description: "Persistent mode enabled",
                delivery: "steer",
              })
            } catch {
              // If steering is not accepted, the next step and idle continuation still pick it up.
            }
            return this.describe({ sessionID, directory: running.directory || directory })
          }
        }
        const state = this.freshState(sessionID, directory, "armed", now)
        this.states.set(sessionID, state)
        await this.persist(state)
        this.emit({ sessionID, directory })
        return viewOf(state, now, 0)
      }
      const existingArm = this.arms.get(directory)
      if (existingArm && existingArm.expiresAt > now) {
        this.arms.delete(directory)
        await this.storage.remove(ARM_PREFIX + directory)
        this.emit({ sessionID: null, directory })
        return emptyView("off", this.defaults)
      }
      const arm: Arm = { directory, armedAt: now, expiresAt: now + this.armTtlMs }
      this.arms.set(directory, arm)
      await this.storage.set(ARM_PREFIX + directory, arm)
      this.emit({ sessionID: null, directory })
      return emptyView("armed", this.defaults)
    })
  }

  async onPrompt(input: { sessionID: string; text: string; directory?: string }): Promise<void> {
    return this.serialize(async () => {
      const now = this.now()
      const { sessionID } = input
      const directory = input.directory ?? this.states.get(sessionID)?.directory ?? ""
      const state = this.states.get(sessionID)
      if (input.text && input.text.trim()) this.lastPrompts.set(sessionID, input.text)

      if (state) {
        if (state.phase === "armed") {
          await this.startGoal(state, input.text, now)
          return
        }
        if (state.phase === "running") {
          this.accrueActive(state, now)
          state.lastActiveStart = now
          state.lastProgressIteration = state.iteration
          state.consecutiveFailures = 0
          delete state.lastError
          delete state.retryAt
          this.cancelTimer(sessionID, "retry")
          await this.persist(state)
          this.emit({ sessionID, directory: state.directory || directory })
          return
        }
        if (state.phase === "resting" || state.phase === "waiting_user") {
          this.cancelTimer(sessionID, "wake")
          state.phase = "running"
          delete state.wakeAt
          delete state.waitQuestion
          delete state.retryAt
          state.consecutiveFailures = 0
          delete state.lastError
          state.lastProgressIteration = state.iteration
          state.lastActiveStart = now
          await this.persist(state)
          this.emit({ sessionID, directory: state.directory || directory })
          return
        }
        // paused, blocked and completed goals only resume through an explicit UI action.
        return
      }

      const arm = await this.takeArm(directory, now)
      if (!arm) return
      const fresh = this.freshState(sessionID, directory, "running", now)
      this.states.set(sessionID, fresh)
      await this.startGoal(fresh, input.text, now)
      this.emit({ sessionID: null, directory })
    })
  }

  async onIdle(input: { sessionID: string }): Promise<void> {
    return this.serialize(async () => {
      const { sessionID } = input
      const state = this.states.get(sessionID)
      if (!state || state.phase !== "running") return
      const now = this.now()
      this.accrueActive(state, now)
      state.consecutiveFailures = 0
      delete state.lastError
      delete state.retryAt
      this.cancelTimer(sessionID, "retry")

      const directive = state.pending
      const review = directive?.kind === "review" ? directive : undefined
      if (!review) delete state.pending

      if (directive?.kind === "done") {
        state.phase = "completed"
        state.lastActiveStart = null
        state.completedSummary = directive.summary || state.summary || "Goal completed."
        if (directive.evidence) state.completedEvidence = directive.evidence
        else delete state.completedEvidence
        delete state.stopReason
        delete state.wakeAt
        delete state.waitQuestion
        await this.syncCost(state)
        await this.persist(state)
        this.emit({ sessionID, directory: state.directory })
        return
      }

      if (directive?.kind === "rest") {
        const minutes = clampRestMinutes(
          directive.wakeAt !== undefined ? (directive.wakeAt - now) / 60_000 : DEFAULT_REST_MINUTES,
        )
        const wakeAt = directive.wakeAt !== undefined && directive.wakeAt > now ? directive.wakeAt : now + minutes * 60_000
        state.phase = "resting"
        state.wakeAt = wakeAt
        state.lastActiveStart = null
        delete state.waitQuestion
        await this.syncCost(state)
        await this.persist(state)
        this.scheduleWake(sessionID)
        this.emit({ sessionID, directory: state.directory })
        return
      }

      if (directive?.kind === "wait") {
        state.phase = "waiting_user"
        state.waitQuestion = directive.question || "Waiting for your input."
        state.lastActiveStart = null
        delete state.wakeAt
        await this.syncCost(state)
        await this.persist(state)
        this.emit({ sessionID, directory: state.directory })
        return
      }

      const violation = await this.checkBudget(state, now, 0)
      if (violation) {
        await this.block(state, violation, now)
        return
      }

      state.iteration += 1
      state.lastContinuationAt = now
      state.lastActiveStart = now
      state.updatedAt = now
      await this.syncCost(state)

      if (review) {
        delete state.pending
        await this.persist(state)
        this.emit({ sessionID, directory: state.directory })
        const delivered = await this.send(state, {
          id: `persistent:${sessionID}:review:${state.iteration}`,
          text: reviewText(state, { summary: review.summary, evidence: review.evidence }),
          description: `Persistent mode · self-review ${(state.reviewRoundsDone ?? 0) + 1}/${Math.max(1, Math.floor(state.limits.reviewRounds ?? 0))}`,
          kind: "review",
        })
        if (delivered) {
          state.reviewRoundsDone = (state.reviewRoundsDone ?? 0) + 1
          await this.persist(state)
        }
        return
      }

      await this.persist(state)
      this.emit({ sessionID, directory: state.directory })
      await this.send(state, {
        id: `persistent:${sessionID}:${state.iteration}`,
        text: continuationText(state, state.iteration + 1),
        description: `Persistent mode · step ${state.iteration + 1}`,
        kind: "continue",
      })
    })
  }

  // ---- agent tool ------------------------------------------------------

  async onTool(input: ToolInput & { sessionID: string }): Promise<ToolResult> {
    return this.serialize(async () => {
      const state = this.states.get(input.sessionID)
      if (!state || state.phase === "armed") {
        return { content: "Persistent mode is not active for this session. Nothing was recorded." }
      }
      const now = this.now()
      const action = input.action
      if (action !== "plan" && action !== "progress" && action !== "rest" && action !== "wait" && action !== "done" && action !== "continue") {
        return { content: "Unknown persistent action. Use one of: plan, progress, rest, wait, done, continue." }
      }

      state.lastProgressIteration = state.iteration
      state.updatedAt = now

      if (action === "plan") {
        const criteria = cleanText(input.doneCriteria, 4_000)
        if (criteria !== undefined) state.doneCriteria = criteria
        const tasks = normalizeTasks(input.tasks)
        if (Array.isArray(input.tasks)) state.tasks = tasks
        const summary = cleanText(input.summary, MAX_SUMMARY)
        if (summary !== undefined) state.summary = summary
        const current = cleanText(input.currentTask, MAX_TITLE)
        if (current !== undefined) state.currentTask = current
        await this.persist(state)
        this.emit({ sessionID: state.sessionID, directory: state.directory })
        return {
          content: `Plan recorded: ${state.tasks.length} task(s). Completion criteria: ${state.doneCriteria || "not set"}. Continue working and call progress after verified steps.`,
        }
      }

      if (action === "progress") {
        const summary = cleanText(input.summary, MAX_SUMMARY)
        if (summary !== undefined) state.summary = summary
        const current = cleanText(input.currentTask, MAX_TITLE)
        if (current !== undefined) state.currentTask = current
        if (Array.isArray(input.tasks)) state.tasks = normalizeTasks(input.tasks)
        await this.persist(state)
        this.emit({ sessionID: state.sessionID, directory: state.directory })
        return { content: "Progress recorded. Continue with the next concrete step, or call done / rest / wait when appropriate." }
      }

      if (action === "rest") {
        const minutes = clampRestMinutes(finiteNumber(input.afterMinutes) ?? DEFAULT_REST_MINUTES)
        const requestedWake = finiteNumber(input.wakeAt)
        const wakeAt = requestedWake !== undefined && requestedWake > now ? requestedWake : now + minutes * 60_000
        const reason = cleanText(input.reason, 1_000) ?? ""
        state.pending = { kind: "rest", setAt: now, wakeAt, reason }
        await this.persist(state)
        this.emit({ sessionID: state.sessionID, directory: state.directory })
        return {
          content: `Rest requested for ${new Date(wakeAt).toISOString()} (${minutes} min). End your turn now: no model tokens are spent while Resting; the session will wake on its own.`,
        }
      }

      if (action === "wait") {
        const question = cleanText(input.question, 2_000) || cleanText(input.reason, 2_000) || "Waiting for your input."
        state.pending = { kind: "wait", setAt: now, question }
        await this.persist(state)
        this.emit({ sessionID: state.sessionID, directory: state.directory })
        return { content: "Waiting for the user. End your turn with the question; Persistent mode will resume after the user replies." }
      }

      if (action === "done") {
        const summary = cleanText(input.summary, MAX_SUMMARY) ?? state.summary
        const evidence = cleanText(input.evidence, MAX_SUMMARY) ?? ""
        const reviewRounds = Math.max(0, Math.floor(state.limits.reviewRounds ?? 0))
        const reviewsDone = state.reviewRoundsDone ?? 0
        if (reviewRounds > 0 && reviewsDone < reviewRounds) {
          const round = reviewsDone + 1
          state.pending = { kind: "review", setAt: now, summary, evidence }
          await this.persist(state)
          this.emit({ sessionID: state.sessionID, directory: state.directory })
          return {
            content: `Self-review required before completion (round ${round} of ${reviewRounds}). The goal is still running. End your turn to start the mandatory self-review step: re-check every completion criterion against the real workspace, run the relevant tests, build and checks yourself, look for bugs, edge cases, regressions and rough edges, and fix anything unfinished. If you fix or improve something, verify again and record it with action progress. Then call done again with concrete evidence; the goal completes after this review and the next verified done.`,
          }
        }
        state.pending = { kind: "done", setAt: now, summary, evidence }
        await this.persist(state)
        this.emit({ sessionID: state.sessionID, directory: state.directory })
        return { content: "Marked as done. End your turn with a concise final report (summary + verification evidence)." }
      }

      // continue
      delete state.pending
      await this.persist(state)
      this.emit({ sessionID: state.sessionID, directory: state.directory })
      return { content: "Continuing the active goal immediately after this turn." }
    })
  }

  // ---- user controls ---------------------------------------------------

  async pause(sessionID: string): Promise<StateView> {
    return this.serialize(async () => {
      const state = this.states.get(sessionID)
      if (!state) return emptyView("off", this.defaults)
      if (state.phase === "armed") {
        this.cancelTimers(sessionID)
        this.states.delete(sessionID)
        await this.storage.remove(STATE_PREFIX + sessionID)
        this.emit({ sessionID, directory: state.directory })
        return emptyView("off", this.defaults)
      }
      if (state.phase === "paused" || state.phase === "completed" || state.phase === "blocked") {
        return this.describe({ sessionID, directory: state.directory })
      }
      const now = this.now()
      if (state.phase === "running") this.accrueActive(state, now)
      const shouldInterrupt = state.phase === "running" || state.phase === "waiting_user"
      this.cancelTimers(sessionID)
      state.phase = "paused"
      state.lastActiveStart = null
      state.stopReason = "Paused by user."
      delete state.retryAt
      delete state.wakeAt
      delete state.waitQuestion
      delete state.pending
      state.updatedAt = now
      await this.syncCost(state)
      await this.persist(state)
      this.emit({ sessionID, directory: state.directory })
      if (shouldInterrupt) {
        try {
          await this.runtime.interrupt(sessionID)
        } catch {
          // The session may already be idle; pausing the goal is what matters.
        }
      }
      return this.describe({ sessionID, directory: state.directory })
    })
  }

  async resume(sessionID: string): Promise<StateView> {
    return this.serialize(async () => {
      const state = this.states.get(sessionID)
      if (!state) return emptyView("off", this.defaults)
      const now = this.now()
      if (state.phase === "resting") {
        await this.wakeFromRest(state, now, true)
        return this.describe({ sessionID, directory: state.directory })
      }
      if (state.phase !== "paused" && state.phase !== "blocked") {
        return this.describe({ sessionID, directory: state.directory })
      }

      state.phase = "running"
      state.lastProgressIteration = state.iteration
      state.consecutiveFailures = 0
      state.lastActiveStart = null
      delete state.stopReason
      delete state.lastError
      delete state.retryAt
      delete state.pending
      delete state.waitQuestion
      state.reviewRoundsDone = 0
      this.cancelTimers(sessionID)

      const violation = await this.checkBudget(state, now, 0)
      if (violation) {
        await this.block(state, violation, now)
        return this.describe({ sessionID, directory: state.directory })
      }

      state.lastActiveStart = now
      state.updatedAt = now
      await this.persist(state)
      this.emit({ sessionID, directory: state.directory })
      await this.send(state, {
        id: `persistent:${sessionID}:resume:${now}:${state.iteration}`,
        text: resumeText(state),
        description: "Persistent mode · resumed",
        kind: "resume",
      })
      return this.describe({ sessionID, directory: state.directory })
    })
  }

  async wakeNow(sessionID: string): Promise<StateView> {
    return this.serialize(async () => {
      const state = this.states.get(sessionID)
      if (!state) return emptyView("off", this.defaults)
      if (state.phase === "resting") await this.wakeFromRest(state, this.now(), true)
      return this.describe({ sessionID, directory: state.directory })
    })
  }

  async clear(sessionID: string): Promise<StateView> {
    return this.serialize(async () => {
      const state = this.states.get(sessionID)
      if (!state) return emptyView("off", this.defaults)
      this.cancelTimers(sessionID)
      this.states.delete(sessionID)
      await this.storage.remove(STATE_PREFIX + sessionID)
      if (state.phase === "running" || state.phase === "waiting_user") {
        try {
          await this.runtime.interrupt(sessionID)
        } catch {
          // Clearing the goal is what matters.
        }
      }
      this.emit({ sessionID, directory: state.directory })
      return emptyView("off", this.defaults)
    })
  }

  /**
   * Left-click toggle off: removes Persistent mode and its goal without interrupting
   * the current turn. The turn finishes as a normal reply and no auto-continuation runs.
   */
  async disable(sessionID: string): Promise<StateView> {
    return this.serialize(async () => {
      const state = this.states.get(sessionID)
      if (!state) return emptyView("off", this.defaults)
      this.cancelTimers(sessionID)
      this.states.delete(sessionID)
      await this.storage.remove(STATE_PREFIX + sessionID)
      this.emit({ sessionID, directory: state.directory })
      return emptyView("off", this.defaults)
    })
  }

  async editGoal(input: { sessionID: string; goal: string; doneCriteria?: string }): Promise<StateView> {
    return this.serialize(async () => {
      const state = this.states.get(input.sessionID)
      if (!state) return emptyView("off", this.defaults)
      const now = this.now()
      const goal = cleanText(input.goal, 20_000)
      if (goal !== undefined) state.goal = goal
      if (input.doneCriteria !== undefined) {
        const criteria = cleanText(input.doneCriteria, 4_000)
        if (criteria !== undefined) state.doneCriteria = criteria
      }
      state.lastProgressIteration = state.iteration
      state.consecutiveFailures = 0
      state.reviewRoundsDone = 0
      delete state.retryAt
      delete state.lastError
      this.cancelTimer(input.sessionID, "retry")
      state.updatedAt = now

      if (state.phase === "completed") {
        state.phase = "paused"
        state.stopReason = "Goal edited. Resume to continue."
        delete state.completedSummary
        delete state.completedEvidence
        delete state.pending
      }

      await this.persist(state)
      this.emit({ sessionID: state.sessionID, directory: state.directory })

      if (state.phase === "running") {
        await this.send(state, {
          id: `persistent:${state.sessionID}:goal:${now}`,
          text: `Persistent mode — the user updated the goal. New goal: ${state.goal}${state.doneCriteria ? `\nCompletion criteria: ${state.doneCriteria}` : ""}\nIncorporate this into your work and continue.`,
          description: "Persistent mode · goal updated",
          kind: "goal",
          delivery: "steer",
        })
      }
      return this.describe({ sessionID: state.sessionID, directory: state.directory })
    })
  }

  async setLimits(input: { sessionID: string; limits: Partial<Limits> }): Promise<StateView> {
    return this.serialize(async () => {
      const state = this.states.get(input.sessionID)
      if (!state) return emptyView("off", this.defaults)
      const now = this.now()
      const patch = { ...input.limits }
      for (const key of THRESHOLD_KEYS) {
        const value = finiteNumber(patch[key])
        if (value !== undefined) patch[key] = Math.max(0, Math.min(100, value))
      }
      state.limits = normalizeLimits(state.limits, patch)
      state.updatedAt = now
      await this.persist(state)
      this.emit({ sessionID: state.sessionID, directory: state.directory })
      if (state.phase === "running") {
        const extra = state.lastActiveStart != null ? Math.max(0, now - state.lastActiveStart) : 0
        const violation = await this.checkBudget(state, now, extra)
        if (violation) {
          state.activeMs += extra
          await this.block(state, violation, now)
          try {
            await this.runtime.interrupt(state.sessionID)
          } catch {
            // The turn may already have finished.
          }
        }
      }
      return this.describe({ sessionID: state.sessionID, directory: state.directory })
    })
  }

  async onDeleted(sessionID: string): Promise<void> {
    return this.serialize(async () => {
      this.lastPrompts.delete(sessionID)
      this.sessionModels.delete(sessionID)
      const state = this.states.get(sessionID)
      if (!state) return
      this.cancelTimers(sessionID)
      this.states.delete(sessionID)
      await this.storage.remove(STATE_PREFIX + sessionID)
      this.emit({ sessionID, directory: state.directory })
    })
  }

  // ---- failures / interruptions ---------------------------------------

  async onFailure(input: { sessionID: string; error: FailureInput }): Promise<void> {
    return this.serialize(async () => {
      const state = this.states.get(input.sessionID)
      if (!state || state.phase !== "running") return
      await this.fail(state, input.error, this.now())
    })
  }

  async onInterrupted(input: { sessionID: string; reason: InterruptReason }): Promise<void> {
    return this.serialize(async () => {
      const state = this.states.get(input.sessionID)
      if (!state || state.phase !== "running") return
      const now = this.now()
      if (input.reason === "user") {
        this.accrueActive(state, now)
        this.cancelTimers(state.sessionID)
        state.phase = "paused"
        state.lastActiveStart = null
        state.stopReason = "Stopped by user."
        delete state.pending
        delete state.retryAt
        state.updatedAt = now
        await this.persist(state)
        this.emit({ sessionID: state.sessionID, directory: state.directory })
        return
      }
      if (input.reason === "shutdown") {
        this.accrueActive(state, now)
        state.lastActiveStart = null
        state.updatedAt = now
        await this.persist(state)
        return
      }
      if (input.reason === "inactivity") {
        this.accrueActive(state, now)
        this.cancelTimers(state.sessionID)
        state.phase = "paused"
        state.lastActiveStart = null
        state.stopReason = "Stopped after inactivity."
        delete state.pending
        state.updatedAt = now
        await this.persist(state)
        this.emit({ sessionID: state.sessionID, directory: state.directory })
      }
      // "superseded": a newer input replaced this run; that newer turn will reach idle normally.
    })
  }

  // ---- internals -------------------------------------------------------

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async scanAll(prefix: string): Promise<Array<{ key: string; value: unknown }>> {
    const entries: Array<{ key: string; value: unknown }> = []
    let after: string | undefined
    for (let page = 0; page < 100; page++) {
      const result = await this.storage.scan({ prefix, after, limit: 200 })
      entries.push(...result.entries)
      if (!result.next) break
      after = result.next
    }
    return entries
  }

  private freshState(sessionID: string, directory: string, phase: Phase, now: number): PersistentState {
    return {
      version: 1,
      sessionID,
      directory,
      phase,
      goal: "",
      doneCriteria: "",
      tasks: [],
      currentTask: "",
      summary: "",
      iteration: 0,
      lastProgressIteration: 0,
      limits: { ...this.defaults },
      startedAt: phase === "armed" ? 0 : now,
      updatedAt: now,
      activeMs: 0,
      lastActiveStart: null,
      costStart: null,
      lastCost: null,
      consecutiveFailures: 0,
      reviewRoundsDone: 0,
    }
  }

  private async startGoal(state: PersistentState, text: string, now: number): Promise<void> {
    const goal = cleanText(text, 20_000) || "(no goal text provided)"
    state.phase = "running"
    state.goal = goal
    state.doneCriteria = ""
    state.tasks = []
    state.currentTask = ""
    state.summary = ""
    state.iteration = 0
    state.lastProgressIteration = 0
    state.startedAt = now
    state.updatedAt = now
    state.activeMs = 0
    state.lastActiveStart = now
    state.consecutiveFailures = 0
    state.reviewRoundsDone = 0
    state.costStart = (await this.costOf(state.sessionID)) ?? 0
    state.lastCost = state.costStart
    delete state.lastError
    delete state.retryAt
    delete state.pending
    delete state.wakeAt
    delete state.waitQuestion
    delete state.completedSummary
    delete state.completedEvidence
    delete state.stopReason
    delete state.lastContinuationAt
    await this.persist(state)
    this.emit({ sessionID: state.sessionID, directory: state.directory })
  }

  private accrueActive(state: PersistentState, now: number): void {
    if (state.lastActiveStart == null) return
    state.activeMs += Math.max(0, now - state.lastActiveStart)
    state.lastActiveStart = null
  }

  private async costOf(sessionID: string): Promise<number | undefined> {
    try {
      const cost = await this.runtime.cost(sessionID)
      return typeof cost === "number" && Number.isFinite(cost) ? cost : undefined
    } catch {
      return undefined
    }
  }

  private async syncCost(state: PersistentState): Promise<void> {
    const cost = await this.costOf(state.sessionID)
    if (cost !== undefined) {
      if (state.costStart == null) state.costStart = cost
      state.lastCost = cost
    }
  }

  private async readUsage(force = false): Promise<{ at: number; value: GoUsageSnapshot | null; error?: string }> {
    if (!this.usageProvider) return { at: 0, value: null, error: "OpenCode Go unavailable" }
    const now = this.now()
    const cached = this.usageCache
    if (!force && cached) {
      const ttl = cached.error ? this.usageErrorTtlMs : this.usageTtlMs
      if (now - cached.at < ttl) return cached
    }
    if (this.usageInFlight) return this.usageInFlight
    const previous = cached?.value ?? null
    const run = (async () => {
      try {
        const value = await this.usageProvider!()
        const next = { at: this.now(), value, error: value ? undefined : "OpenCode Go not connected" }
        this.usageCache = next
        return next
      } catch (error) {
        const next = { at: this.now(), value: previous, error: errorMessage(error) || "OpenCode Go unavailable" }
        this.usageCache = next
        return next
      } finally {
        this.usageInFlight = null
      }
    })()
    this.usageInFlight = run
    return run
  }

  private async readBudgets(force = false): Promise<{ at: number; value: ConsoleBudget[] | null; error?: string }> {
    if (!this.budgetProvider) return { at: 0, value: null }
    const now = this.now()
    const cached = this.budgetCache
    if (!force && cached) {
      const ttl = cached.error ? this.usageErrorTtlMs : this.usageTtlMs
      if (now - cached.at < ttl) return cached
    }
    if (this.budgetInFlight) return this.budgetInFlight
    const previous = cached?.value ?? null
    const run = (async () => {
      try {
        const value = await this.budgetProvider!()
        const next = { at: this.now(), value }
        this.budgetCache = next
        return next
      } catch (error) {
        const next = { at: this.now(), value: previous, error: errorMessage(error) || "Console budgets unavailable" }
        this.budgetCache = next
        return next
      } finally {
        this.budgetInFlight = null
      }
    })()
    this.budgetInFlight = run
    return run
  }

  private async persistDefaults(): Promise<void> {
    const limits: Partial<Limits> = { ...this.defaults }
    delete limits.reviewRounds
    await this.storage.set(DEFAULTS_KEY, {
      version: 1,
      limits,
      autoApproveExternal: this.autoApproveExternal,
    })
  }

  private consoleBudgetSpent(budget: ConsoleBudget, model: SessionModel | undefined): number | null {
    if (budget.coversAll) return budget.spentUsd
    if (model) {
      const entry = budget.models.find(
        (item) => item.providerID === model.providerID && item.modelID === model.modelID,
      )
      if (!entry) return null
      return budget.perModel ? (entry.spentUsd ?? budget.spentUsd) : budget.spentUsd
    }
    if (budget.perModel && budget.models.length > 0) {
      let worst: number | null = null
      for (const entry of budget.models) {
        const spent = entry.spentUsd ?? budget.spentUsd
        if (worst === null || spent > worst) worst = spent
      }
      return worst
    }
    return budget.spentUsd
  }

  private async checkBudget(state: PersistentState, now: number, extraActiveMs: number): Promise<string | null> {
    const limits = state.limits
    if (limits.maxSteps > 0 && state.iteration >= limits.maxSteps) {
      return `Step limit reached (${state.iteration}/${limits.maxSteps}). Raise the limit and toggle Persistent mode off and on to continue.`
    }
    const stalled = state.iteration - state.lastProgressIteration
    if (limits.maxStalledSteps > 0 && stalled >= limits.maxStalledSteps) {
      return `No progress recorded for ${stalled} continuation steps. Review what is blocking the agent, then toggle Persistent mode off and on.`
    }
    let goAvailable = false
    if (this.usageProvider) {
      const snapshot = await this.readUsage()
      const usage = snapshot.value
      if (usage) {
        goAvailable = true
        const windows: Array<{ meter: GoMeter; label: string; limit: number }> = [
          { meter: usage.rolling, label: "5-hour window", limit: limits.maxRollingPercent },
          { meter: usage.weekly, label: "week", limit: limits.maxWeeklyPercent },
          { meter: usage.monthly, label: "month", limit: limits.maxMonthlyPercent },
        ]
        for (const { meter, label, limit } of windows) {
          const percent = Math.round(Math.max(0, meter.percent) * 10) / 10
          if (meter.limited) {
            return `OpenCode Go: ${label} limit reached (rate-limited, ${percent}%). Reset: ${formatReset(meter.resetsAt, now)}.`
          }
          if (limit > 0 && meter.percent >= limit) {
            return `OpenCode Go stop threshold reached (${label}: ${percent}% >= ${limit}%). Raise the threshold and toggle ∞ off and on again.`
          }
        }
      }
    }
    const model = await this.modelFor(state.sessionID)
    if (this.providerUsage.size > 0) {
      // Only enforce meters for the provider the session is actually using. When the model
      // is not known yet and there is exactly one detected provider, use it as a safe fallback.
      const relevantProviders = model
        ? [...this.providerUsage.values()].filter((provider) => provider.providerID === model.providerID)
        : this.providerUsage.size === 1
          ? [...this.providerUsage.values()]
          : []
      for (const provider of relevantProviders) {
        if (provider.providerID === "opencode" && goAvailable) continue
        for (const window of activeProviderWindows(provider.windows, now)) {
          const percent = Math.round(Math.max(0, window.percent) * 10) / 10
          if (window.limited) {
            return `${provider.name}: ${window.label} rate limit reached (rate-limited, ${percent}%). Reset: ${formatReset(window.resetsAt, now)}.`
          }
          if (limits.maxProviderPercent > 0 && window.percent >= limits.maxProviderPercent) {
            return `${provider.name} provider stop threshold reached (${window.label}: ${percent}% >= ${limits.maxProviderPercent}%). Raise the threshold and toggle ∞ off and on again.`
          }
        }
      }
    }
    if (this.budgetProvider && limits.maxBudgetPercent > 0) {
      const snapshot = await this.readBudgets()
      for (const budget of snapshot.value ?? []) {
        if (budget.limitUsd <= 0) continue
        const spent = this.consoleBudgetSpent(budget, model)
        if (spent === null) continue
        const percent = Math.round(Math.max(0, (spent / budget.limitUsd) * 100) * 10) / 10
        if (percent >= limits.maxBudgetPercent) {
          return `Console budget stop threshold reached (${budget.name}: ${percent}% >= ${limits.maxBudgetPercent}%, $${spent.toFixed(2)} of $${budget.limitUsd.toFixed(2)}). Raise the threshold and toggle ∞ off and on again.`
        }
      }
    }
    const cost = await this.costOf(state.sessionID)
    if (cost !== undefined) {
      if (state.costStart == null) state.costStart = cost
      state.lastCost = cost
      const delta = Math.max(0, cost - state.costStart)
      if (limits.maxCostUsd > 0 && delta >= limits.maxCostUsd) {
        return `Cost limit reached ($${delta.toFixed(2)} of $${limits.maxCostUsd.toFixed(2)}). Raise the limit and toggle Persistent mode off and on to continue.`
      }
    }
    const active = state.activeMs + Math.max(0, extraActiveMs)
    if (limits.maxMinutes > 0 && active >= limits.maxMinutes * 60_000) {
      return `Time limit reached (${Math.round(active / 60_000)}m of ${limits.maxMinutes}m active). Raise the limit and toggle Persistent mode off and on to continue.`
    }
    return null
  }

  private async block(state: PersistentState, reason: string, now: number): Promise<void> {
    this.cancelTimers(state.sessionID)
    state.phase = "blocked"
    state.stopReason = reason
    state.lastActiveStart = null
    delete state.pending
    delete state.retryAt
    delete state.wakeAt
    delete state.waitQuestion
    state.updatedAt = now
    await this.syncCost(state)
    await this.persist(state)
    this.emit({ sessionID: state.sessionID, directory: state.directory })
  }

  private async send(
    state: PersistentState,
    message: { id: string; text: string; description: string; kind: string; delivery?: "steer" | "queue" },
  ): Promise<boolean> {
    try {
      await this.runtime.synthetic({
        sessionID: state.sessionID,
        id: message.id,
        text: message.text,
        description: message.description,
        delivery: message.delivery,
      })
      return true
    } catch (error) {
      await this.fail(state, { type: "plugin.send", message: `Could not start the next step: ${errorMessage(error)}` }, this.now())
      return false
    }
  }

  private async fail(state: PersistentState, error: FailureInput, now: number): Promise<void> {
    if (state.phase !== "running") return
    this.accrueActive(state, now)
    state.consecutiveFailures += 1
    state.lastError = error.message || "Unknown error"
    state.updatedAt = now
    delete state.retryAt
    this.cancelTimer(state.sessionID, "retry")

    const terminal =
      error.status === 401 ||
      error.status === 402 ||
      error.status === 403 ||
      /unauthori[sz]ed|forbidden|payment required|insufficient (funds|quota)|invalid api key|billing/i.test(state.lastError)
    const maxFailures = state.limits.maxConsecutiveFailures
    if (terminal || (maxFailures > 0 && state.consecutiveFailures >= maxFailures)) {
      await this.block(state, `Paused after ${state.consecutiveFailures} failure(s): ${state.lastError}`, now)
      return
    }

    const retryAfter = finiteNumber(error.retryAfterMs)
    const backoff = Math.min(300_000, this.retryBaseMs * 3 ** (state.consecutiveFailures - 1))
    const delay = Math.min(24 * 60 * 60_000, Math.max(1_000, retryAfter ?? backoff))
    state.retryAt = now + delay
    await this.persist(state)
    this.scheduleRetry(state.sessionID)
    this.emit({ sessionID: state.sessionID, directory: state.directory })
  }

  private async wakeFromRest(state: PersistentState, now: number, manual: boolean): Promise<void> {
    this.cancelTimer(state.sessionID, "wake")
    state.lastActiveStart = null
    const violation = await this.checkBudget(state, now, 0)
    if (violation) {
      await this.block(state, violation, now)
      return
    }
    state.iteration += 1
    state.phase = "running"
    delete state.wakeAt
    delete state.retryAt
    delete state.waitQuestion
    state.lastProgressIteration = state.iteration
    state.lastActiveStart = now
    state.lastContinuationAt = now
    state.updatedAt = now
    await this.syncCost(state)
    await this.persist(state)
    this.emit({ sessionID: state.sessionID, directory: state.directory })
    await this.send(state, {
      id: `persistent:${state.sessionID}:${state.iteration}`,
      text: wakeText(state, manual),
      description: manual ? "Persistent mode · woken" : "Persistent mode · check-in",
      kind: "wake",
    })
  }

  private scheduleWake(sessionID: string): void {
    this.cancelTimer(sessionID, "wake")
    const state = this.states.get(sessionID)
    if (!state || state.phase !== "resting" || state.wakeAt == null) return
    const delay = Math.max(0, Math.min(state.wakeAt - this.now(), 2_000_000_000))
    const timer = this.setTimer(() => {
      this.timers.delete(`wake:${sessionID}`)
      void this.serialize(async () => {
        const current = this.states.get(sessionID)
        if (!current || current.phase !== "resting") return
        const now = this.now()
        if (current.wakeAt != null && current.wakeAt > now) {
          this.scheduleWake(sessionID)
          return
        }
        await this.wakeFromRest(current, now, false)
      })
    }, delay)
    this.timers.set(`wake:${sessionID}`, timer)
  }

  private scheduleRetry(sessionID: string): void {
    this.cancelTimer(sessionID, "retry")
    const state = this.states.get(sessionID)
    if (!state || state.phase !== "running" || state.retryAt == null) return
    const delay = Math.max(0, Math.min(state.retryAt - this.now(), 2_000_000_000))
    const timer = this.setTimer(() => {
      this.timers.delete(`retry:${sessionID}`)
      void this.serialize(() => this.retry(state.sessionID))
    }, delay)
    this.timers.set(`retry:${sessionID}`, timer)
  }

  private async retry(sessionID: string): Promise<void> {
    const state = this.states.get(sessionID)
    if (!state || state.phase !== "running" || state.retryAt == null) return
    const now = this.now()
    if (state.retryAt > now) {
      this.scheduleRetry(sessionID)
      return
    }
    const failure = state.consecutiveFailures
    const error = state.lastError ?? "transient error"
    delete state.retryAt
    const violation = await this.checkBudget(state, now, 0)
    if (violation) {
      await this.block(state, violation, now)
      return
    }
    state.lastActiveStart = now
    state.updatedAt = now
    await this.syncCost(state)
    await this.persist(state)
    this.emit({ sessionID, directory: state.directory })
    await this.send(state, {
      id: `persistent:${sessionID}:retry:${failure}:${state.lastContinuationAt ?? state.startedAt}:${Math.floor(now)}`,
      text: retryText(state, error),
      description: "Persistent mode · retry",
      kind: "retry",
    })
  }

  private scheduleRecovery(sessionID: string): void {
    this.cancelTimer(sessionID, "recover")
    const state = this.states.get(sessionID)
    if (!state || state.phase !== "running") return
    state.lastActiveStart = null
    const timer = this.setTimer(() => {
      this.timers.delete(`recover:${sessionID}`)
      void this.serialize(() => this.recover(state.sessionID))
    }, this.recoveryDelayMs)
    this.timers.set(`recover:${sessionID}`, timer)
  }

  private async recover(sessionID: string): Promise<void> {
    const state = this.states.get(sessionID)
    if (!state || state.phase !== "running") return
    const now = this.now()
    state.retryAt = undefined
    delete state.retryAt
    const violation = await this.checkBudget(state, now, 0)
    if (violation) {
      await this.block(state, violation, now)
      return
    }
    state.iteration += 1
    state.lastContinuationAt = now
    state.lastActiveStart = now
    state.lastProgressIteration = state.iteration
    state.consecutiveFailures = 0
    delete state.lastError
    state.updatedAt = now
    await this.syncCost(state)
    await this.persist(state)
    this.emit({ sessionID, directory: state.directory })
    await this.send(state, {
      id: `persistent:${sessionID}:${state.iteration}`,
      text: recoveryText(state),
      description: "Persistent mode · recovered",
      kind: "recover",
    })
  }

  private cancelTimer(sessionID: string, kind: TimerKind): void {
    const key = `${kind}:${sessionID}`
    const timer = this.timers.get(key)
    if (timer !== undefined) {
      this.clearTimer(timer)
      this.timers.delete(key)
    }
  }

  private cancelTimers(sessionID: string): void {
    this.cancelTimer(sessionID, "wake")
    this.cancelTimer(sessionID, "retry")
    this.cancelTimer(sessionID, "recover")
  }

  private async takeArm(directory: string, now: number): Promise<boolean> {
    if (!directory) return false
    const arm = this.arms.get(directory)
    if (!arm) return false
    this.arms.delete(directory)
    await this.storage.remove(ARM_PREFIX + directory)
    return arm.expiresAt > now
  }

  private async persist(state: PersistentState): Promise<void> {
    state.updatedAt = state.updatedAt || this.now()
    await this.storage.set(STATE_PREFIX + state.sessionID, state)
  }
}

function clampRestMinutes(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_REST_MINUTES
  return Math.max(MIN_REST_MINUTES, Math.min(MAX_REST_MINUTES, value))
}

function formatReset(resetsAt: number, now: number): string {
  if (!Number.isFinite(resetsAt) || resetsAt <= 0) return "reset time unknown"
  const diff = resetsAt - now
  if (diff <= 0) return "window is already resetting"
  const totalMinutes = Math.ceil(diff / 60_000)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return hours > 0 ? `in ${hours}h ${String(minutes).padStart(2, "0")}m` : `in ${minutes}m`
}
