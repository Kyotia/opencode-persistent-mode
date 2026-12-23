// Persistent Mode GUI plugin
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import type {
  ConsoleBudget,
  GoMeter,
  GoUsageSnapshot,
  Limits,
  ProviderUsageSnapshot,
  ProviderUsageWindow,
  StateView,
  TaskStatus,
  UsageStatus,
  ViewPhase,
} from "../src/types.js"

type BadgeVariant = "neutral" | "accent" | "subtle" | "warning" | "danger" | "success"
type StatusColor =
  | "text-base"
  | "text-weak"
  | "text-weaker"
  | "status-success"
  | "status-warning"
  | "status-danger"
  | "status-info"
  | "accent"

interface Target {
  key: string
  sessionID: string | null
  directory: string
}

interface PhaseMeta {
  label: string
  color: StatusColor
  badge: BadgeVariant
}

type WaitingKind = "permission" | "question" | null

const RPC_ID = "persistent"
const TOGGLE_KEY = "persistent-mode:toggle"
const USAGE_PANEL_ID = "persistent-mode:usage"
const REFRESH_ID = "persistent-mode:refresh"
const TOOLBAR_KEY = "persistent-mode:toolbar"

const VIOLET = "#7c3aed"
const VIOLET_HOVER = "#6d28d9"
const VIOLET_PRESS = "#5b21b6"
const VIOLET_LIGHT = "#a78bfa"
const USAGE_REFRESH_MS = 10_000

function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}ч ${String(minutes).padStart(2, "0")}м`
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
}

function formatPercent(percent: number): string {
  const rounded = Math.round(Math.max(0, percent) * 10) / 10
  return `${rounded}%`
}

function isKnownPhase(phase: ViewPhase): boolean {
  return (
    phase === "off" ||
    phase === "armed" ||
    phase === "running" ||
    phase === "resting" ||
    phase === "waiting_user" ||
    phase === "paused" ||
    phase === "blocked" ||
    phase === "completed"
  )
}

function isEngaged(state: StateView | undefined): boolean {
  return !!state && !!state.limits && isKnownPhase(state.phase) && state.phase !== "off"
}

function phaseMeta(phase: ViewPhase, waiting: WaitingKind): PhaseMeta {
  if (phase === "running") {
    if (waiting === "permission") return { label: "Нужно разрешение", color: "status-warning", badge: "warning" }
    if (waiting === "question") return { label: "Нужен ответ", color: "status-warning", badge: "warning" }
    return { label: "Работает", color: "status-success", badge: "accent" }
  }
  switch (phase) {
    case "armed":
      return { label: "Включён", color: "accent", badge: "accent" }
    case "resting":
      return { label: "Отдыхает", color: "status-info", badge: "neutral" }
    case "waiting_user":
      return { label: "Ждёт ответа", color: "status-warning", badge: "warning" }
    case "paused":
      return { label: "Пауза", color: "text-weak", badge: "neutral" }
    case "blocked":
      return { label: "Остановлен", color: "status-danger", badge: "danger" }
    case "completed":
      return { label: "Готово", color: "status-success", badge: "success" }
    default:
      return { label: "Выкл", color: "text-weak", badge: "neutral" }
  }
}

function unwrapRpc(body: unknown): unknown {
  if (body && typeof body === "object" && "output" in body) return (body as { output?: unknown }).output
  return body
}

function normalizeState(raw: unknown): StateView | null {
  if (!raw || typeof raw !== "object") return null
  const value = raw as Partial<StateView>
  if (typeof value.phase !== "string" || !isKnownPhase(value.phase as ViewPhase)) return null
  if (!value.limits || typeof value.limits !== "object") return null
  if (!Array.isArray(value.tasks)) return null
  return value as StateView
}

function normalizeProviderUsage(raw: unknown): ProviderUsageSnapshot[] {
  if (!Array.isArray(raw)) return []
  const result: ProviderUsageSnapshot[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const value = item as Partial<ProviderUsageSnapshot>
    if (typeof value.providerID !== "string" || !value.providerID) continue
    const windows: ProviderUsageWindow[] = []
    if (Array.isArray(value.windows)) {
      for (const entry of value.windows) {
        if (!entry || typeof entry !== "object") continue
        const window = entry as Partial<ProviderUsageWindow>
        if (typeof window.id !== "string" || typeof window.label !== "string") continue
        if (typeof window.percent !== "number" || !Number.isFinite(window.percent)) continue
        windows.push({
          id: window.id,
          label: window.label,
          percent: window.percent,
          resetsAt: typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt) ? window.resetsAt : 0,
        })
      }
    }
    if (windows.length === 0) continue
    result.push({
      providerID: value.providerID,
      name: typeof value.name === "string" && value.name ? value.name : value.providerID,
      windows,
      updatedAt: typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
    })
  }
  return result
}

function normalizeUsage(raw: unknown): UsageStatus | null {
  if (!raw || typeof raw !== "object") return null
  const value = raw as Partial<UsageStatus>
  if (typeof value.available !== "boolean") return null
  if (!value.limits || typeof value.limits !== "object") return null
  const go = value.go && typeof value.go === "object" ? (value.go as GoUsageSnapshot) : null
  return {
    available: value.available,
    go,
    budgets: Array.isArray(value.budgets) ? (value.budgets as ConsoleBudget[]) : [],
    providers: normalizeProviderUsage(value.providers),
    limits: value.limits as Limits,
    autoApproveExternal: value.autoApproveExternal === true,
    fetchedAt: typeof value.fetchedAt === "number" ? value.fetchedAt : undefined,
    error: typeof value.error === "string" ? value.error : undefined,
    budgetsError: typeof value.budgetsError === "string" ? value.budgetsError : undefined,
  }
}

function popoverCard(width: number, children: UiNode[]): UiNode {
  return ui.frame(
    {
      direction: "col",
      w: width,
      maxW: width,
      maxH: 620,
      gap: 10,
      pad: 12,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
      radius: 12,
      shadow: "floating",
      scrollY: true,
    },
    children,
  )
}

function goMeter(value: GoMeter | undefined): GoMeter {
  if (!value) return { percent: 0, limited: false, resetsAt: 0 }
  return {
    percent: Number.isFinite(value.percent) ? value.percent : 0,
    limited: value.limited === true,
    resetsAt: Number.isFinite(value.resetsAt) ? value.resetsAt : 0,
  }
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Popover = ctx.GetService("Popover")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")
  const Sessions = ctx.GetService("Sessions")

  const changed = ctx.CreateSignal()
  const cache = new Map<string, StateView>()
  const cachedAt = new Map<string, number>()
  const stateEpoch = new Map<string, number>()
  const inflight = new Set<string>()
  const refreshQueued = new Set<string>()
  const visible = new Map<string, Target>()

  const usageCache = new Map<string, UsageStatus>()
  const usageAttemptAt = new Map<string, number>()
  const usageError = new Map<string, string>()
  const usageLoading = new Set<string>()

  let refreshTimer: TaskHandle | null = null
  let pollTicks = 0
  let usageTarget: Target | null = null
  let toolbarContribution: Contribution | null = null
  let deferredRefresh = false

  function bump(): void {
    changed.Fire()
  }

  // Signals alone don't always invalidate a cached composer slot in Desktop; asking the
  // contribution to refresh makes the purple state repaint in the very next frame.
  function refreshToolbar(): void {
    toolbarContribution?.Refresh()
  }

  // Redraws requested while an input event or its immediate RPC reply is still being
  // handled can be coalesced away. Re-ask once the current handler batch finishes.
  function scheduleDeferredRefresh(): void {
    if (deferredRefresh) return
    deferredRefresh = true
    task.defer(() => {
      deferredRefresh = false
      refreshToolbar()
      bump()
    })
  }

  // Changing a plugin signal or refreshing a slot invalidates its memo, but in this Desktop
  // build that alone does not wake an idle window: the composer toolbar keeps drawing the
  // old frame until something opens an overlay or a status poll wakes it. Opening the
  // registered empty helper popover and closing it at once asks the host for that frame
  // without showing anything to the user.
  function wakeComposer(): void {
    refreshToolbar()
    bump()
    Popover.Open({
      id: REFRESH_ID,
      anchorKey: TOGGLE_KEY,
      triggerKey: TOGGLE_KEY,
      side: "top",
      align: "start",
      gap: 0,
    })
    Popover.Close()
  }

  function resolveDirectory(sessionID: string | undefined | null, directory: string | undefined): string {
    if (directory) return directory
    if (sessionID) return Sessions.Get(sessionID)?.directory ?? ""
    return ""
  }

  function targetOf(sessionID: string | undefined | null, directory: string | undefined): Target {
    const dir = resolveDirectory(sessionID, directory)
    if (sessionID) return { key: `s:${sessionID}`, sessionID, directory: dir }
    return { key: `d:${dir}`, sessionID: null, directory: dir }
  }

  function updateState(target: Target, state: StateView): void {
    // Every authoritative local update invalidates older in-flight state reads.
    stateEpoch.set(target.key, (stateEpoch.get(target.key) ?? 0) + 1)
    cache.set(target.key, state)
    cachedAt.set(target.key, Date.now())
    refreshToolbar()
    bump()
    scheduleDeferredRefresh()
  }

  function fallbackLimits(): Limits {
    return {
      maxSteps: 40,
      maxMinutes: 240,
      maxCostUsd: 10,
      maxConsecutiveFailures: 3,
      maxStalledSteps: 6,
      maxRollingPercent: 85,
      maxWeeklyPercent: 90,
      maxMonthlyPercent: 90,
      maxBudgetPercent: 85,
    }
  }

  function optimisticArmed(target: Target, previous: StateView | undefined): StateView {
    return {
      exists: previous?.exists ?? !!target.sessionID,
      phase: "armed",
      goal: "",
      doneCriteria: "",
      tasks: [],
      currentTask: "",
      summary: "",
      iteration: 0,
      limits: previous?.limits ? { ...previous.limits } : fallbackLimits(),
      activeMs: 0,
      cost: previous?.cost ?? 0,
      costDelta: 0,
      consecutiveFailures: 0,
      stalled: 0,
    }
  }

  function optimisticOff(previous: StateView | undefined): StateView {
    return {
      exists: false,
      phase: "off",
      goal: "",
      doneCriteria: "",
      tasks: [],
      currentTask: "",
      summary: "",
      iteration: 0,
      limits: previous?.limits ? { ...previous.limits } : fallbackLimits(),
      activeMs: 0,
      cost: 0,
      costDelta: 0,
      consecutiveFailures: 0,
      stalled: 0,
    }
  }

  function toastError(message: string): void {
    Toast.Error("Persistent mode", message)
  }

  async function rpc<T>(
    method: string,
    input: unknown,
    directory?: string,
  ): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
    try {
      const options = directory ? { directory } : undefined
      const res = await Server.RpcAsync<any>(RPC_ID, method, input, options)
      if (!res.ok) {
        let message = res.error || `HTTP ${res.status}`
        const body = res.json
        if (body && typeof body === "object") {
          const record = body as Record<string, unknown>
          const detail = record.message ?? (record.error as Record<string, unknown> | undefined)?.message
          if (typeof detail === "string" && detail) message = detail
        }
        return { ok: false, error: message }
      }
      const data = unwrapRpc(res.json)
      if (data === undefined || data === null) return { ok: false, error: "Пустой ответ сервера" }
      return { ok: true, data: data as T }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async function rpcState(
    method: string,
    input: unknown,
    directory?: string,
  ): Promise<{ ok: true; data: StateView } | { ok: false; error: string }> {
    const res = await rpc<unknown>(method, input, directory)
    if (!res.ok) return res
    const state = normalizeState(res.data)
    if (!state) return { ok: false, error: "Сервер вернул неожиданный формат состояния" }
    return { ok: true, data: state }
  }

  function ensureRefresh(target: Target, force = false, minInterval = 0): void {
    if (!target.sessionID && !target.directory) return
    if (!target.directory && target.sessionID) return
    const key = target.key
    if (inflight.has(key)) return
    const last = cachedAt.get(key) ?? 0
    if (!force && last > 0 && Date.now() - last < minInterval) return
    inflight.add(key)
    const epoch = stateEpoch.get(key) ?? 0
    task.spawn(async () => {
      try {
        const res = await rpcState("state", { sessionID: target.sessionID, directory: target.directory }, target.directory)
        // Discard a read that started before a newer authoritative update (for example a
        // toggle): otherwise the older "off" answer would repaint the button grey.
        if (res.ok && (stateEpoch.get(key) ?? 0) === epoch) {
          cache.set(key, res.data)
          cachedAt.set(key, Date.now())
          refreshToolbar()
          bump()
          scheduleDeferredRefresh()
        }
      } finally {
        inflight.delete(key)
        if (refreshQueued.delete(key)) ensureRefresh(target, true, 0)
      }
    })
  }

  function refreshKey(target: Target, force = true): void {
    if (inflight.has(target.key)) {
      refreshQueued.add(target.key)
      return
    }
    ensureRefresh(target, force, 0)
  }

  function refreshAll(): void {
    for (const target of visible.values()) refreshKey(target, true)
  }

  function remember(target: Target): void {
    visible.set(target.key, target)
    if (!cache.has(target.key)) ensureRefresh(target, true, 0)
  }

  function scheduleRefreshAll(delaySeconds = 0.35): void {
    if (refreshTimer) task.cancel(refreshTimer)
    refreshTimer = task.delay(delaySeconds, () => {
      refreshTimer = null
      refreshAll()
    })
  }

  function waitingKind(target: Target): WaitingKind {
    if (!target.sessionID) return null
    const status = Sessions.Get(target.sessionID)?.status
    if (status === "waiting-permission") return "permission"
    if (status === "waiting-question") return "question"
    return null
  }

  // ---- usage limits (OpenCode Go + local budgets) ---------------------

  function ensureUsage(target: Target, force = false, minInterval = USAGE_REFRESH_MS): void {
    if (!target.directory) return
    const key = target.key
    if (usageLoading.has(key)) return
    const last = usageAttemptAt.get(key) ?? 0
    if (!force && last > 0 && Date.now() - last < minInterval) return
    usageLoading.add(key)
    usageAttemptAt.set(key, Date.now())
    usageTarget = target
    task.spawn(async () => {
      try {
        const res = await rpc<unknown>(
          "usage",
          { sessionID: target.sessionID, directory: target.directory, refresh: force },
          target.directory,
        )
        if (res.ok) {
          const usage = normalizeUsage(res.data)
          if (usage) {
            usageCache.set(key, usage)
            usageError.delete(key)
            bump()
            return
          }
          usageError.set(key, "Сервер вернул неожиданный формат лимитов")
        } else {
          usageError.set(key, res.error)
        }
        bump()
      } finally {
        usageLoading.delete(key)
      }
    })
  }

  function openUsagePanel(target: Target): void {
    remember(target)
    ensureRefresh(target, true, 0)
    usageTarget = target
    ensureUsage(target, true, 0)
    Popover.Open({
      id: USAGE_PANEL_ID,
      anchorKey: TOGGLE_KEY,
      triggerKey: TOGGLE_KEY,
      side: "top",
      align: "start",
      gap: 8,
      data: { key: target.key, sessionID: target.sessionID, directory: target.directory },
    })
  }

  async function applyThresholds(
    target: Target,
    patch: { maxRollingPercent?: number; maxWeeklyPercent?: number; maxMonthlyPercent?: number; maxBudgetPercent?: number },
  ): Promise<void> {
    const previous = cache.get(target.key)?.phase
    const res = await rpc<unknown>(
      "setThresholds",
      { sessionID: target.sessionID, directory: target.directory, limits: patch },
      target.directory,
    )
    if (!res.ok) {
      toastError(`Не удалось сохранить пороги: ${res.error}`)
      return
    }
    const body = res.data as { state?: unknown; usage?: unknown }
    const usage = normalizeUsage(body?.usage)
    if (usage) {
      usageCache.set(target.key, usage)
      usageAttemptAt.set(target.key, Date.now())
      usageError.delete(target.key)
    }
    if (target.sessionID) {
      const state = normalizeState(body?.state)
      if (state) {
        updateState(target, state)
        if (previous === "running" && state.phase === "blocked" && state.stopReason) {
          Toast.Info("Persistent mode", "Порог достигнут — агент остановлен.")
        }
      } else {
        refreshKey(target, true)
      }
    } else {
      bump()
    }
  }

  async function setAutoApproveExternal(target: Target, enabled: boolean): Promise<void> {
    const previous = usageCache.get(target.key)
    if (previous) {
      usageCache.set(target.key, { ...previous, autoApproveExternal: enabled })
      bump()
    }
    const res = await rpc<unknown>("setAutoApproveExternal", { enabled }, target.directory)
    if (!res.ok) {
      if (previous) usageCache.set(target.key, previous)
      toastError(`Не удалось переключить автоподтверждение: ${res.error}`)
      bump()
      return
    }
    const body = res.data as { autoApproveExternal?: unknown } | undefined
    const value = typeof body?.autoApproveExternal === "boolean" ? body.autoApproveExternal : enabled
    const usage = usageCache.get(target.key)
    if (usage) usageCache.set(target.key, { ...usage, autoApproveExternal: value })
    bump()
  }

  async function thresholdsAction(target: Target): Promise<void> {
    const limits = usageCache.get(target.key)?.limits ?? cache.get(target.key)?.limits
    const initial = limits
      ? `${limits.maxRollingPercent}, ${limits.maxWeeklyPercent}, ${limits.maxMonthlyPercent}`
      : "85, 90, 90"
    const raw = await Dialog.PromptAsync({
      title: "Пороги остановки",
      body: "Три процента через запятую: 5-часовое окно, неделя, месяц. 0 — выключить порог. При достижении агент останавливается и текущий ход прерывается.",
      initial,
      placeholder: "85, 90, 90",
      confirmLabel: "Сохранить",
      cancelLabel: "Отмена",
    })
    if (raw == null) return
    const parts = raw
      .split(/[,;\s]+/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => Number(part.replace(",", ".")))
    if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value) || value < 0 || value > 100)) {
      toastError("Нужны три числа от 0 до 100: 5ч, неделя, месяц.")
      return
    }
    await applyThresholds(target, {
      maxRollingPercent: parts[0]!,
      maxWeeklyPercent: parts[1]!,
      maxMonthlyPercent: parts[2]!,
    })
    Toast.Success("Persistent mode", "Пороги остановки обновлены.")
  }

  // ---- actions ---------------------------------------------------------

  async function toggleArm(target: Target): Promise<void> {
    const previous = cache.get(target.key)
    const wasArmed = previous?.phase === "armed"
    const session = target.sessionID ? Sessions.Get(target.sessionID) : undefined
    const sessionStatus = session?.status
    const busy =
      !!session &&
      (session.busy === true ||
        sessionStatus === "busy" ||
        sessionStatus === "waiting-permission" ||
        sessionStatus === "waiting-question")
    // Paint the new state immediately so the left click always gives instant feedback,
    // regardless of network latency or in-flight reads.
    updateState(target, wasArmed ? optimisticOff(previous) : optimisticArmed(target, previous))
    wakeComposer()
    const res = await rpcState(
      "toggle",
      { sessionID: target.sessionID, directory: target.directory, busy },
      target.directory,
    )
    if (!res.ok) {
      updateState(target, previous ?? optimisticOff(previous))
      wakeComposer()
      toastError(`Не удалось переключить режим: ${res.error}`)
      refreshKey(target, true)
      return
    }
    updateState(target, res.data)
    wakeComposer()
  }

  async function disableMode(target: Target): Promise<void> {
    if (!target.sessionID) return
    const previous = cache.get(target.key)
    // Flip the button immediately; the running turn keeps going as a normal reply
    // and Persistent mode will not continue it after the turn ends.
    updateState(target, optimisticOff(previous))
    wakeComposer()
    const res = await rpcState("disable", { sessionID: target.sessionID }, target.directory)
    if (!res.ok) {
      updateState(target, previous ?? optimisticOff(previous))
      wakeComposer()
      toastError(`Не удалось выключить режим: ${res.error}`)
      refreshKey(target, true)
      return
    }
    updateState(target, res.data)
    wakeComposer()
  }

  async function pressInfinity(target: Target): Promise<void> {
    const state = cache.get(target.key)
    // One click toggles like a switch: running/stopped/resting/completed -> off,
    // off/armed -> on (or off for an armed draft). No popover card on the left click.
    if (state && state.phase !== "off" && state.phase !== "armed" && target.sessionID) {
      await disableMode(target)
      return
    }
    await toggleArm(target)
  }

  // ---- toolbar: purple ∞ button beside Max -----------------------------

  toolbarContribution = ctx.AddSlot({
    id: "toolbar",
    at: "composer.toolbar",
    order: 1,
    render: (view, props) => {
      const target = targetOf(props.sessionId, props.directory)
      remember(target)
      return view.Memo(`${TOOLBAR_KEY}:${target.key}`, `${changed.Version()}:${target.key}`, () => {
        const state = cache.get(target.key)
        const active = isEngaged(state)
        const waiting = waitingKind(target)
        const meta = phaseMeta(state?.phase ?? "off", waiting)
        const help = active
          ? `Persistent mode: ${meta.label.toLowerCase()}. Левый клик — выключить, правый — лимиты и остановка`
          : "Persistent mode (∞): включить для этого чата. Правый клик — лимиты и остановка"
        // A native ui.button handles physical presses, focus and its own press frames.
        // The surrounding frame only paints the purple active background and catches
        // secondary clicks for the limits popover.
        return ui.row(
          {
            key: TOOLBAR_KEY,
            align: "center",
            gap: 2,
          },
          [
            ui.frame(
              {
                direction: "row",
                align: "center",
                justify: "center",
                h: 24,
                radius: 7,
                ...(active ? { fill: VIOLET, hover: VIOLET_HOVER, press: VIOLET_PRESS } : {}),
                onContextMenu: view.Handler(() => openUsagePanel(target)),
              },
              [
                ui.button({
                  key: TOGGLE_KEY,
                  text: "∞ Persistent",
                  size: "small",
                  variant: "ghost",
                  help,
                  helpSide: "top",
                  label: active ? "Выключить Persistent mode" : "Включить Persistent mode",
                  onPress: view.Handler(() => pressInfinity(target)),
                }),
              ],
            ),
          ],
        )
      })
    },
  })

  // ---- right-click popover: Go usage percentages and stop thresholds --

  // Empty helper popover used only to force a composer frame on a left click.
  ctx.AddPopover({
    id: REFRESH_ID,
    title: "Persistent mode",
    width: 1,
    render: () => null,
  })

  ctx.AddPopover({
    id: USAGE_PANEL_ID,
    title: "Лимиты и остановка",
    width: 400,
    render: (view, props) => {
      const data = props.data as Target | undefined
      if (!data || !data.key) return null
      const target = targetOf(data.sessionID, data.directory)
      remember(target)
      usageTarget = target
      if (!usageCache.has(target.key) && !usageError.has(target.key) && !usageLoading.has(target.key)) {
        ensureUsage(target, true, 0)
      }
      return view.Memo(`${USAGE_PANEL_ID}:${target.key}`, `${changed.Version()}:${target.key}`, () =>
        renderUsagePanel(view, target),
      )
    },
  })

  function meterBlock(
    label: string,
    meter: GoMeter | undefined,
    threshold: number,
    now: number,
  ): UiNode {
    const m = goMeter(meter)
    const percent = Math.max(0, Math.min(100, m.percent))
    const reached = m.limited || (threshold > 0 && m.percent >= threshold)
    const tone = m.limited ? "danger" : reached ? "warning" : "accent"
    const reset =
      m.resetsAt > 0
        ? m.resetsAt > now
          ? `сброс через ${formatRemaining(m.resetsAt - now)}`
          : "окно скоро сбросится"
        : "время сброса неизвестно"
    const thresholdText = threshold > 0 ? `стоп при ${threshold}%` : "без остановки по этому окну"
    return ui.col({ w: "full", gap: 4 }, [
      ui.row({ w: "full", align: "center", gap: 8 }, [
        ui.text(label, { size: 13, weight: "semibold", color: "text-strong" }),
        ui.spacer({}),
        ...(m.limited
          ? [ui.badge({ text: "лимит исчерпан", variant: "danger" as BadgeVariant })]
          : reached
            ? [ui.badge({ text: "порог достигнут", variant: "warning" as BadgeVariant })]
            : []),
        ui.text(formatPercent(m.percent), {
          size: 14,
          weight: "bold",
          color: reached ? (m.limited ? "status-danger" : "status-warning") : "text-strong",
          tabular: true,
          noWrap: true,
        }),
      ]),
      ui.progressBar({ value: percent, max: 100, tone, height: 6 }),
      ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
        ui.text(thresholdText, { size: 12, color: reached ? (m.limited ? "status-danger" : "status-warning") : "text-weak" }),
        ui.text("·", { size: 12, color: "text-weaker" }),
        ui.text(reset, { size: 12, color: "text-weaker" }),
      ]),
    ])
  }

  function consoleBudgetBlock(budget: ConsoleBudget, threshold: number, now: number): UiNode {
    const percent = Math.max(0, Math.min(100, Number.isFinite(budget.percent) ? budget.percent : 0))
    const reached = threshold > 0 && budget.percent >= threshold
    const tone = reached ? "warning" : "accent"
    const reset =
      budget.resetsAt > 0
        ? budget.resetsAt > now
          ? `сброс через ${formatRemaining(budget.resetsAt - now)}`
          : "окно скоро сбросится"
        : ""
    const thresholdText = threshold > 0 ? `стоп при ${threshold}%` : "без остановки"
    return ui.col({ w: "full", gap: 4 }, [
      ui.row({ w: "full", align: "center", gap: 8 }, [
        ui.text(budget.name, { size: 13, weight: "semibold", color: "text-strong", grow: 1, truncate: true, noWrap: true }),
        ...(reached ? [ui.badge({ text: "порог достигнут", variant: "warning" as BadgeVariant })] : []),
        ui.text(formatPercent(budget.percent), {
          size: 14,
          weight: "bold",
          color: reached ? "status-warning" : "text-strong",
          tabular: true,
          noWrap: true,
        }),
      ]),
      ui.progressBar({ value: percent, max: 100, tone, height: 6 }),
      ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
        ui.text(thresholdText, { size: 12, color: reached ? "status-warning" : "text-weak" }),
        ...(reset
          ? [ui.text("·", { size: 12, color: "text-weaker" }), ui.text(reset, { size: 12, color: "text-weaker" })]
          : []),
      ]),
    ])
  }

  function providerMeterBlock(providerName: string, window: ProviderUsageWindow, now: number): UiNode {
    const percent = Math.max(0, Math.min(100, Number.isFinite(window.percent) ? window.percent : 0))
    const remaining = Math.max(0, 100 - percent)
    const reached = percent >= 95
    const tone = reached ? "warning" : "accent"
    const reset =
      window.resetsAt > 0
        ? window.resetsAt > now
          ? `сброс через ${formatRemaining(window.resetsAt - now)}`
          : "окно скоро сбросится"
        : ""
    return ui.col({ w: "full", gap: 4 }, [
      ui.row({ w: "full", align: "center", gap: 8 }, [
        ui.text(`${providerName} · ${window.label}`, {
          size: 13,
          weight: "semibold",
          color: "text-strong",
          grow: 1,
          truncate: true,
          noWrap: true,
        }),
        ui.text(formatPercent(percent), {
          size: 14,
          weight: "bold",
          color: reached ? "status-warning" : "text-strong",
          tabular: true,
          noWrap: true,
        }),
      ]),
      ui.progressBar({ value: percent, max: 100, tone, height: 6 }),
      ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
        ui.text(`осталось ${formatPercent(remaining)}`, {
          size: 12,
          color: reached ? "status-warning" : "text-weak",
        }),
        ...(reset
          ? [ui.text("·", { size: 12, color: "text-weaker" }), ui.text(reset, { size: 12, color: "text-weaker" })]
          : []),
      ]),
    ])
  }

  function renderUsagePanel(view: View, target: Target): UiNode {
    const usage = usageCache.get(target.key)
    const error = usageError.get(target.key)
    const state = cache.get(target.key)
    const limits: Pick<Limits, "maxRollingPercent" | "maxWeeklyPercent" | "maxMonthlyPercent" | "maxBudgetPercent"> =
      usage?.limits ??
      state?.limits ?? { maxRollingPercent: 85, maxWeeklyPercent: 90, maxMonthlyPercent: 90, maxBudgetPercent: 85 }
    const now = Date.now()
    const rows: UiNode[] = []

    rows.push(
      ui.row({ w: "full", align: "center", gap: 8 }, [
        ui.text("∞", { size: 22, weight: "bold", color: VIOLET_LIGHT }),
        ui.text("Лимиты и остановка", { size: 15, weight: "semibold", color: "text-strong" }),
        ui.spacer({}),
        ui.button({
          text: "Обновить",
          size: "small",
          variant: "ghost",
          loading: usageLoading.has(target.key),
          onPress: view.Handler(() => {
            ensureUsage(target, true, 0)
            bump()
          }),
        }),
      ]),
    )

    if (!usage && !error) {
      rows.push(
        ui.row({ w: "full", align: "center", gap: 8, py: 6 }, [
          ui.loader({ size: 14 }),
          ui.text("Получаю лимиты…", { color: "text-weak" }),
        ]),
      )
    }

    if (error) {
      rows.push(
        ui.frame({ direction: "col", w: "full", gap: 3, px: 10, py: 8, fill: "status-warning-bg", radius: 6 }, [
          ui.text("Не удалось получить лимиты OpenCode Go", { size: 12, weight: "semibold", color: "status-warning" }),
          ui.text(error, { size: 12, color: "text-weak", wrap: true }),
          ui.text(
            "Пороги остановки всё равно сохранятся и заработают, как только OpenCode Go вернёт проценты. Локальный бюджет работает всегда.",
            { size: 12, color: "text-weak", wrap: true },
          ),
        ]),
      )
    }

    if (usage?.go) {
      const go = usage.go
      rows.push(
        ui.col({ w: "full", gap: 10 }, [
          meterBlock("5-часовое окно", go.rolling, limits?.maxRollingPercent ?? 0, now),
          meterBlock("Неделя", go.weekly, limits?.maxWeeklyPercent ?? 0, now),
          meterBlock("Месяц", go.monthly, limits?.maxMonthlyPercent ?? 0, now),
        ]),
      )
    } else if (usage && usage.available === false && !error) {
      rows.push(
        ui.frame({ direction: "col", w: "full", gap: 3, px: 10, py: 8, fill: "surface-2", radius: 6 }, [
          ui.text("OpenCode Go не подключён или у workspace нет Go-лимитов.", { size: 12, color: "text-weak", wrap: true }),
          ui.text("Локальный бюджет продолжит останавливать агента по шагам, времени и расходу.", {
            size: 12,
            color: "text-weak",
            wrap: true,
          }),
        ]),
      )
    }

    // Console budgets (if the workspace has them) are discovered automatically and
    // displayed in the same percentage-only style as the Go meters.
    if (usage?.budgets && usage.budgets.length > 0) {
      rows.push(ui.divider({}))
      rows.push(
        ui.col({ w: "full", gap: 10 }, usage.budgets.slice(0, 8).map((budget) =>
          consoleBudgetBlock(budget, limits?.maxBudgetPercent ?? 85, now),
        )),
      )
    }

    // Auto-discovered provider limits from response headers (x-ratelimit-*, Anthropic unified...).
    const providers = usage?.providers ?? []
    if (providers.length > 0) {
      rows.push(ui.divider({}))
      rows.push(ui.text("Провайдеры · автоопределение", { size: 11, weight: "semibold", color: "text-weaker" }))
      const providerNodes: UiNode[] = []
      for (const provider of providers.slice(0, 6)) {
        const windows = [...provider.windows].sort((a, b) => b.percent - a.percent).slice(0, 2)
        for (const window of windows) providerNodes.push(providerMeterBlock(provider.name, window, now))
      }
      rows.push(ui.col({ w: "full", gap: 10 }, providerNodes))
      if (providers.length > 6) {
        rows.push(ui.text(`…и ещё ${providers.length - 6} провайдер(ов)`, { size: 11, color: "text-weaker" }))
      }
    }

    // Auto-approval for external folder access while Persistent mode is running.
    rows.push(ui.divider({}))
    rows.push(
      ui.row({ w: "full", align: "center", gap: 10 }, [
        ui.text("Автоподтверждение доступа к другим папкам", {
          size: 13,
          weight: "semibold",
          color: "text-strong",
          grow: 1,
          wrap: true,
        }),
        ui.switch({
          key: "persistent-auto-approve-external",
          label: "Автоподтверждение доступа к другим папкам",
          checked: usage?.autoApproveExternal === true,
          onChange: view.Handler((event) => setAutoApproveExternal(target, event.checked === true)),
        }),
      ]),
    )
    rows.push(
      ui.text(
        "Когда ∞ активен, запросы OpenCode на доступ к папкам вне проекта подтверждаются автоматически (включая субагентов). Явные запреты и остальные разрешения не меняются.",
        { size: 12, color: "text-weak", wrap: true },
      ),
    )

    // Threshold controls
    rows.push(ui.divider({}))
    const rollingLimit = limits?.maxRollingPercent ?? 0
    const weeklyLimit = limits?.maxWeeklyPercent ?? 0
    const monthlyLimit = limits?.maxMonthlyPercent ?? 0
    if (limits) {
      rows.push(
        ui.col({ w: "full", gap: 3 }, [
          ui.text("Остановить агента, когда использовано", { size: 11, weight: "semibold", color: "text-weaker" }),
          ui.text(
            `5ч — ${rollingLimit > 0 ? `${rollingLimit}%` : "выкл"} · неделя — ${weeklyLimit > 0 ? `${weeklyLimit}%` : "выкл"} · месяц — ${monthlyLimit > 0 ? `${monthlyLimit}%` : "выкл"}`,
            { size: 13, color: "text-strong" },
          ),
        ]),
      )
      rows.push(
        ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
          ...[70, 80, 85, 90, 0].map((value) => {
            const selected =
              rollingLimit === value && weeklyLimit === value && monthlyLimit === value
            return ui.button({
              text: value === 0 ? "Выкл" : `${value}%`,
              size: "small",
              variant: selected ? "outline" : "ghost",
              onPress: view.Handler(() =>
                applyThresholds(target, {
                  maxRollingPercent: value,
                  maxWeeklyPercent: value,
                  maxMonthlyPercent: value,
                }),
              ),
            })
          }),
          ui.button({
            text: "Настроить…",
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => thresholdsAction(target)),
          }),
        ]),
      )
    }

    rows.push(
      ui.text(
        "Проверка идёт на сервере перед каждым шагом и каждые 30 секунд, даже если окно OpenCode закрыто. При достижении порога агент останавливается и текущий ход прерывается. Когда окно лимита сбросится, поднимите порог и включите ∞ заново.",
        { size: 12, color: "text-weak", wrap: true },
      ),
    )

    return popoverCard(400, rows)
  }

  // ---- live updates ----------------------------------------------------

  Server.OnEvent("rpc.persistent").Connect((event) => {
    const data = (event.data ?? {}) as { sessionID?: string | null; directory?: string }
    if (typeof data.sessionID === "string") {
      const target = visible.get(`s:${data.sessionID}`)
      if (target) refreshKey(target, true)
      else scheduleRefreshAll(0.3)
    } else if (typeof data.directory === "string") {
      const target = visible.get(`d:${data.directory}`)
      if (target) refreshKey(target, true)
      else bump()
    } else {
      scheduleRefreshAll(0.3)
    }
  })

  // Only low-frequency lifecycle events matter here. Streaming deltas must not trigger RPC
  // polls; session metadata/status changes arrive through Sessions.Changed.
  const onSessionLifecycle = () => {
    bump()
    scheduleRefreshAll(0.25)
  }
  Server.OnEvent("session.status").Connect(onSessionLifecycle)
  Server.OnEvent("session.execution.").Connect(onSessionLifecycle)
  Server.OnEvent("session.deleted").Connect(onSessionLifecycle)
  Server.OnEvent("permission.").Connect(onSessionLifecycle)
  Server.OnEvent("form.").Connect(onSessionLifecycle)

  Server.Connected.Connect((connected) => {
    if (connected) scheduleRefreshAll(0.1)
  })

  Sessions.Changed.Connect(() => {
    bump()
  })

  // A popover belongs to the chat it was opened in. Switching chats closes it instead of
  // showing one session's limits over another.
  Sessions.RoutedChanged.Connect(() => {
    Popover.Close()
    usageTarget = null
    bump()
  })

  task.spawn(async () => {
    while (!task.signal.aborted) {
      await task.wait(1)
      if (task.signal.aborted) break
      let ticking = Popover.IsOpen(USAGE_PANEL_ID)
      for (const target of visible.values()) {
        const state = cache.get(target.key)
        if (state && (state.phase === "running" || state.phase === "resting")) {
          ticking = true
          break
        }
      }
      if (ticking) bump()

      if (Popover.IsOpen(USAGE_PANEL_ID) && usageTarget) {
        const last = usageAttemptAt.get(usageTarget.key) ?? 0
        if (Date.now() - last >= USAGE_REFRESH_MS) ensureUsage(usageTarget, true, USAGE_REFRESH_MS)
      }

      pollTicks += 1
      if (pollTicks >= 2) {
        pollTicks = 0
        for (const target of visible.values()) ensureRefresh(target, false, 1_200)
      }
    }
  })
})
