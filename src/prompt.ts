// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

import type { PersistentState, Task } from "./types.js"

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m`
  return `${totalSeconds}s`
}

function formatCost(usd: number): string {
  if (usd === 0) return "$0"
  return `$${usd.toFixed(usd < 1 ? 3 : 2)}`
}

function taskLine(task: Task): string {
  const box = task.status === "done" ? "x" : task.status === "doing" ? "~" : " "
  return `- [${box}] ${task.title} (${task.status})`
}

export function buildSystemPrompt(state: PersistentState, now = Date.now()): string {
  const { limits } = state
  const activeMs = state.activeMs + (state.lastActiveStart != null ? Math.max(0, now - state.lastActiveStart) : 0)
  const costDelta = state.lastCost != null && state.costStart != null ? Math.max(0, state.lastCost - state.costStart) : 0
  const steps = limits.maxSteps > 0 ? `${state.iteration}/${limits.maxSteps} auto-continuations used` : `${state.iteration} auto-continuations used (no step limit)`
  const time = limits.maxMinutes > 0 ? `${formatDuration(activeMs)} of ${limits.maxMinutes}m active` : `${formatDuration(activeMs)} active (no time limit)`
  const money = limits.maxCostUsd > 0 ? `${formatCost(costDelta)} of ${formatCost(limits.maxCostUsd)}` : `${formatCost(costDelta)} (no cost limit)`
  const stalled = state.iteration - state.lastProgressIteration

  const lines: string[] = [
    "## Persistent mode (active)",
    "You are working autonomously toward the user's goal. Keep moving through concrete, verified steps until the goal is complete, or until you need to rest or ask the user. The user can still steer you at any time.",
    "",
    `Goal:\n${state.goal || "(not set)"}`,
    "",
    `Completion criteria:\n${state.doneCriteria || "Not recorded yet. Infer clear, verifiable completion criteria from the goal and record them with the persistent tool (action: plan)."}`,
    "",
    `Budget so far: ${steps}; ${time}; cost ${money}.`,
  ]

  if (state.tasks.length > 0) {
    lines.push("", "Plan:", ...state.tasks.map(taskLine))
  } else {
    lines.push("", "Plan: none yet. Break the goal into a short, verifiable task list with the persistent tool (action: plan).")
  }
  if (state.currentTask) lines.push("", `Current task: ${state.currentTask}`)
  if (state.summary) lines.push("", `Progress summary:\n${state.summary}`)

  lines.push(
    "",
    "How to work in this mode:",
    "- Before finishing a turn, call the `persistent` tool to keep the shared state current.",
    "- action `plan`: record completion criteria and an ordered task list (tasks: [{id, title, status: todo|doing|done}]).",
    "- action `progress`: update summary, currentTask and the task list after each meaningful, verified step.",
    "- action `rest`: wait without spending tokens. Pass afterMinutes (1-1440) and reason. The session will wake and continue later; end your turn after calling it.",
    "- action `wait`: stop and ask the user a question when a decision or missing information truly blocks you. Pass question and end your turn.",
    "- action `done`: finish the goal. Pass summary and evidence (tests, build output, files checked). Only call it when every completion criterion is met and verified; end your turn with a concise final report.",
    "- action `continue`: clear a previous rest/wait/done request if you decide to keep working now.",
    "- Work with the real workspace and tools. Do not claim success without verification. Do not repeat work that is already done.",
    "- Writing \"done\" or \"ready\" in chat does not finish the goal: only the `persistent` tool with action `done` does. If you believe the goal is complete, verify it against the criteria and call `done` with evidence.",
    "- Permissions are enforced by OpenCode. If an action needs approval, wait for the user; never try to bypass permissions.",
    "- If you end a turn while the goal is still active, Persistent mode will automatically continue with the next step within the budget.",
  )
  const reviewRounds = Math.max(0, Math.floor(limits.reviewRounds ?? 0))
  if (reviewRounds > 0) {
    const reviewsDone = Math.max(0, Math.floor(state.reviewRoundsDone ?? 0))
    if (reviewsDone < reviewRounds) {
      lines.push(
        `- Completion is gated by ${reviewRounds} self-review round(s): a \`done\` request starts a mandatory self-review step instead of finishing the goal immediately. Re-check every criterion against the real workspace, run the relevant tests/build/checks, look for bugs, edge cases and rough edges, fix what is needed, record it with \`progress\`, and call \`done\` again with concrete evidence. Only that following \`done\` completes the goal.`,
      )
    } else {
      lines.push(
        "- The mandatory self-review has been performed for this goal. If everything is genuinely complete and verified after any fixes, call `done` with concrete evidence (tests, build, checks, files inspected) to finish the goal.",
      )
    }
  }

  if (stalled >= 2) {
    lines.push(
      "",
      `Warning: no progress has been recorded for ${stalled} automatic continuation steps. Change your approach, or record what is blocking you. Persistent mode will pause if this continues.`,
    )
  }
  return lines.join("\n")
}

export function continuationText(state: PersistentState, nextStep: number): string {
  const criteria = state.doneCriteria
    ? ` Completion criteria: ${state.doneCriteria}`
    : " If completion criteria are not recorded yet, infer and record them."
  const current = state.currentTask ? ` Current task: ${state.currentTask}.` : ""
  return [
    `Persistent mode — automatic continuation step ${nextStep}.`,
    `Continue working toward the goal: ${state.goal}`,
    criteria + current,
    "Review the real workspace and your previous work, take the next concrete step, verify it, and update the `persistent` tool (plan/progress).",
    "If you think the goal is already complete, do not just write \"done\" in chat: re-check the criteria, run the relevant checks, and call `persistent` with action `done` and evidence. If you need to wait, call `rest`; if truly blocked by the user, call `wait`.",
  ].join(" ")
}

export function reviewText(
  state: PersistentState,
  claim?: { summary?: string; evidence?: string },
): string {
  const lines = [
    "Persistent mode — mandatory self-review before completion.",
    `Goal: ${state.goal}`,
    state.doneCriteria
      ? `Completion criteria: ${state.doneCriteria}`
      : "Completion criteria were not recorded: derive clear, verifiable criteria from the goal and check each one.",
  ]
  if (claim?.summary) lines.push(`Your completion claim: ${claim.summary}`)
  if (claim?.evidence) lines.push(`Evidence you cited: ${claim.evidence}`)
  else lines.push("You have not cited concrete verification evidence yet.")
  lines.push(
    "Do not accept the claim of being done at face value. Re-check the actual workspace and result against every criterion:",
    "run the relevant tests, build, typecheck, lint or manual checks yourself and inspect the output; look for bugs, edge cases, regressions, unfinished parts, placeholders, debug leftovers and rough edges, and fix whatever needs fixing to bring the result to a finished state; re-read your previous work and diff instead of trusting your memory.",
    "If you find anything to fix or improve: fix it, verify again, record it with the `persistent` tool (action `progress`), then call `done` again with concrete evidence.",
    "If after this review everything is genuinely complete and verified: call `persistent` with action `done` and pass concrete evidence (tests, build, checks, files inspected). Completion is accepted on this next `done`.",
    "End your turn after calling `done`.",
  )
  return lines.join(" ")
}

export function activationText(state: PersistentState): string {
  return [
    "Persistent mode was just enabled for this already running session.",
    `Goal: ${state.goal}`,
    "Keep this goal and continue the work you are already doing without restarting it. From now on follow Persistent mode: record the plan and progress with the `persistent` tool, call `done` once the goal is complete and verified, `rest` to wait without spending tokens, or `wait` if you are truly blocked by the user.",
  ].join(" ")
}

export function resumeText(state: PersistentState): string {
  return [
    "Persistent mode — resume the goal from current progress.",
    `Goal: ${state.goal}`,
    state.doneCriteria ? `Completion criteria: ${state.doneCriteria}` : "",
    "Continue with the next concrete step. Update the `persistent` tool as you go, and call `done` once the goal is complete and verified.",
  ]
    .filter(Boolean)
    .join(" ")
}

export function wakeText(state: PersistentState, manual: boolean): string {
  return [
    manual ? "Persistent mode — the user woke you early from Resting." : "Persistent mode — scheduled check-in after Resting.",
    `Goal: ${state.goal}`,
    state.summary ? `Last recorded progress: ${state.summary}` : "",
    "Check the current state of the workspace and any relevant tests or build output, then take the next concrete step. Update the `persistent` tool as you go, or call `done` if the goal is complete and verified.",
  ]
    .filter(Boolean)
    .join(" ")
}

export function recoveryText(state: PersistentState): string {
  return [
    "Persistent mode — recovered after OpenCode restarted.",
    `Goal: ${state.goal}`,
    state.summary ? `Last recorded progress: ${state.summary}` : "",
    "Inspect the real workspace to establish what is actually done, then continue with the next concrete step. Update the `persistent` tool as you go.",
  ]
    .filter(Boolean)
    .join(" ")
}

export function retryText(state: PersistentState, error: string): string {
  return [
    "Persistent mode — retry after a transient error.",
    `Goal: ${state.goal}`,
    `Error: ${error}`,
    "Resume from the current state without repeating completed work. If the error is permanent, explain what is blocking you and use the `persistent` tool (wait, rest or done as appropriate).",
  ].join(" ")
}
