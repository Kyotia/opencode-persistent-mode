// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

export type Phase = "armed" | "running" | "resting" | "waiting_user" | "paused" | "completed" | "blocked"
export type ViewPhase = Phase | "off"
export type TaskStatus = "todo" | "doing" | "done"
export type PendingKind = "done" | "review" | "rest" | "wait"
export type ToolAction = "plan" | "progress" | "rest" | "wait" | "done" | "continue"

export interface Task {
  id: string
  title: string
  status: TaskStatus
}

export interface Limits {
  maxSteps: number
  maxMinutes: number
  maxCostUsd: number
  maxConsecutiveFailures: number
  maxStalledSteps: number
  /** Mandatory self-review rounds after a done request before a goal completes (0 = off). */
  reviewRounds: number
  /** Stop when the OpenCode Go rolling (5h) allowance reaches this percent (0 = off). */
  maxRollingPercent: number
  /** Stop when the OpenCode Go weekly allowance reaches this percent (0 = off). */
  maxWeeklyPercent: number
  /** Stop when the OpenCode Go monthly allowance reaches this percent (0 = off). */
  maxMonthlyPercent: number
  /** Stop when any OpenCode Console workspace budget reaches this percent (0 = off). */
  maxBudgetPercent: number
  /** Stop when any auto-detected provider rate-limit window reaches this percent (0 = off). */
  maxProviderPercent: number
}

export const DEFAULT_LIMITS: Limits = {
  maxSteps: 40,
  maxMinutes: 240,
  maxCostUsd: 10,
  maxConsecutiveFailures: 3,
  maxStalledSteps: 6,
  reviewRounds: 1,
  maxRollingPercent: 85,
  maxWeeklyPercent: 90,
  maxMonthlyPercent: 90,
  maxBudgetPercent: 85,
  maxProviderPercent: 90,
}

export const LIMIT_KEYS: ReadonlyArray<keyof Limits> = [
  "maxSteps",
  "maxMinutes",
  "maxCostUsd",
  "maxConsecutiveFailures",
  "maxStalledSteps",
  "reviewRounds",
  "maxRollingPercent",
  "maxWeeklyPercent",
  "maxMonthlyPercent",
  "maxBudgetPercent",
  "maxProviderPercent",
]

export const PERCENT_LIMIT_KEYS: ReadonlyArray<keyof Limits> = [
  "maxRollingPercent",
  "maxWeeklyPercent",
  "maxMonthlyPercent",
  "maxBudgetPercent",
  "maxProviderPercent",
]

export interface GoMeter {
  percent: number
  limited: boolean
  resetsAt: number
}

export interface GoUsageSnapshot {
  rolling: GoMeter
  weekly: GoMeter
  monthly: GoMeter
}

export interface SessionModel {
  providerID: string
  modelID: string
}

export interface ConsoleBudgetModel {
  providerID: string
  modelID: string
  name: string
  spentUsd?: number
}

export interface ConsoleBudget {
  id: string
  name: string
  /** Translation key for generic budget names; `name` is the English fallback. */
  nameKey?: string
  nameParams?: Record<string, string | number>
  limitUsd: number
  spentUsd: number
  percent: number
  resetsAt: number
  coversAll: boolean
  perModel: boolean
  eachMember: boolean
  shared: boolean
  picked: boolean
  vendors: string[]
  models: ConsoleBudgetModel[]
  inputPriceAtLeast?: number
}

export interface ProviderUsageWindow {
  id: string
  label: string
  /** Used percent 0..100. */
  percent: number
  /** Unix ms timestamp when the window resets, or 0 when unknown. */
  resetsAt: number
  /** True when the provider explicitly reported a rate limit (HTTP 429 or 100% used). */
  limited?: boolean
}

export interface ProviderUsageSnapshot {
  providerID: string
  name: string
  windows: ProviderUsageWindow[]
  updatedAt: number
}

export interface UsageStatus {
  available: boolean
  go: GoUsageSnapshot | null
  budgets?: ConsoleBudget[]
  providers?: ProviderUsageSnapshot[]
  limits: Limits
  /** Auto-approve external-directory permission requests while Persistent mode is running. */
  autoApproveExternal: boolean
  fetchedAt?: number
  error?: string
  budgetsError?: string
}

export function normalizeLimits(base: Limits, patch?: Partial<Limits> | null): Limits {
  const result: Limits = { ...base }
  if (!patch) return result
  for (const key of LIMIT_KEYS) {
    const value = patch[key]
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    const raw = Math.max(0, key === "maxCostUsd" ? value : Math.floor(value))
    result[key] = PERCENT_LIMIT_KEYS.includes(key) ? Math.min(100, raw) : raw
  }
  return result
}

export interface PendingDirective {
  kind: PendingKind
  setAt: number
  summary?: string
  evidence?: string
  question?: string
  reason?: string
  wakeAt?: number
}

export interface PersistentState {
  version: 1
  sessionID: string
  directory: string
  phase: Phase
  goal: string
  doneCriteria: string
  tasks: Task[]
  currentTask: string
  summary: string
  iteration: number
  lastProgressIteration: number
  limits: Limits
  startedAt: number
  updatedAt: number
  activeMs: number
  lastActiveStart: number | null
  costStart: number | null
  lastCost: number | null
  consecutiveFailures: number
  /** Self-review steps already performed for the current completion cycle. */
  reviewRoundsDone?: number
  lastError?: string
  retryAt?: number
  pending?: PendingDirective
  wakeAt?: number
  waitQuestion?: string
  completedSummary?: string
  completedEvidence?: string
  stopReason?: string
  lastContinuationAt?: number
}

export interface Arm {
  directory: string
  armedAt: number
  expiresAt: number
}

export interface StateView {
  exists: boolean
  phase: ViewPhase
  goal: string
  doneCriteria: string
  tasks: Task[]
  currentTask: string
  summary: string
  iteration: number
  limits: Limits
  activeMs: number
  cost: number
  costDelta: number
  consecutiveFailures: number
  stalled: number
  pending?: PendingKind
  wakeAt?: number
  retryAt?: number
  waitQuestion?: string
  completedSummary?: string
  completedEvidence?: string
  stopReason?: string
  lastError?: string
  startedAt?: number
  updatedAt?: number
}

export interface ChangedEvent {
  sessionID: string | null
  directory: string
}

export interface ToolInput {
  action?: string
  doneCriteria?: string
  tasks?: unknown
  summary?: string
  currentTask?: string
  evidence?: string
  afterMinutes?: number
  wakeAt?: number
  reason?: string
  question?: string
}

export interface ToolResult {
  content: string
}

export interface FailureInput {
  type?: string
  message: string
  status?: number
  retryAfterMs?: number
}

export interface StateTarget {
  sessionID?: string | null
  directory?: string
}

export type InterruptReason = "user" | "shutdown" | "superseded" | "inactivity"
