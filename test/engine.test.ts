// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

import { describe, expect, it } from "vitest"
import { DIR, FakeClock, FakeRuntime, MemoryStorage, SESSION, goUsage, makeHarness, makeUsage, meter, start } from "./harness.ts"
import type { Harness } from "./harness.ts"

async function idle(h: Harness, sessionID = SESSION): Promise<void> {
  await h.engine.onIdle({ sessionID })
}

async function fail(
  h: Harness,
  error: { message: string; status?: number; type?: string; retryAfterMs?: number },
  sessionID = SESSION,
): Promise<void> {
  await h.engine.onFailure({ sessionID, error: { type: "provider", ...error } })
}

describe("arming and starting a goal", () => {
  it("arms a draft for the next prompt and starts the goal when that prompt arrives", async () => {
    const h = makeHarness()
    const armed = await h.engine.toggleArm({ sessionID: null, directory: DIR })
    expect(armed.phase).toBe("armed")
    expect(armed.goal).toBe("")

    await h.engine.onPrompt({ sessionID: SESSION, text: "Fix the crash on launch", directory: DIR })

    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.goal).toBe("Fix the crash on launch")
    expect((await h.engine.describe({ sessionID: null, directory: DIR })).phase).toBe("off")
    expect(h.emitted.length).toBeGreaterThan(0)
  })

  it("toggles a draft arm off again", async () => {
    const h = makeHarness()
    await h.engine.toggleArm({ sessionID: null, directory: DIR })
    const off = await h.engine.toggleArm({ sessionID: null, directory: DIR })
    expect(off.phase).toBe("off")

    await h.engine.onPrompt({ sessionID: SESSION, text: "Just a normal message", directory: DIR })
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("off")
  })

  it("ignores an expired draft arm", async () => {
    const h = makeHarness({ armTtlMs: 1_000 })
    await h.engine.toggleArm({ sessionID: null, directory: DIR })
    await h.clock.advance(1_500)
    await h.engine.onPrompt({ sessionID: SESSION, text: "Too late", directory: DIR })
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("off")
    expect((await h.engine.describe({ sessionID: null, directory: DIR })).phase).toBe("off")
  })

  it("arms an existing session and uses its next prompt as the goal", async () => {
    const h = makeHarness()
    expect((await h.engine.toggleArm({ sessionID: SESSION, directory: DIR })).phase).toBe("armed")
    await h.engine.onPrompt({ sessionID: SESSION, text: "Ship the update", directory: DIR })
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.goal).toBe("Ship the update")
  })

  it("does not overwrite a running goal when the user steers with another message", async () => {
    const h = makeHarness()
    await start(h, "Original goal")
    await h.engine.onPrompt({ sessionID: SESSION, text: "Also keep the API stable", directory: DIR })
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.goal).toBe("Original goal")
  })
})

describe("automatic continuation", () => {
  it("queues one synthetic continuation whenever an active turn goes idle", async () => {
    const h = makeHarness()
    await start(h)

    await idle(h)

    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.iteration).toBe(1)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    const call = h.runtime.syntheticCalls[0]!
    expect(call.sessionID).toBe(SESSION)
    expect(call.id).toContain(SESSION)
    expect(call.text).toContain("Persistent")
    expect(call.description).toContain("Persistent")
  })

  it("uses a fresh idempotency id for every continuation", async () => {
    const h = makeHarness()
    await start(h)
    await idle(h)
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(2)
    expect(h.runtime.syntheticCalls[0]!.id).not.toBe(h.runtime.syntheticCalls[1]!.id)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).iteration).toBe(2)
  })

  it("does nothing on idle when the session is not in persistent mode", async () => {
    const h = makeHarness()
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(0)
  })
})

describe("agent directives", () => {
  it("completes immediately when self-review rounds are disabled", async () => {
    const h = makeHarness({ defaults: { reviewRounds: 0 } })
    await start(h)
    const result = await h.engine.onTool({
      sessionID: SESSION,
      action: "done",
      summary: "Fixed the crash and verified the launch",
      evidence: "npm test: 12 passed",
    })
    expect(result.content).toContain("done")

    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("completed")
    expect(view.completedSummary).toContain("Fixed the crash")
    expect(view.completedEvidence).toContain("12 passed")
    expect(h.runtime.syntheticCalls).toHaveLength(0)
  })

  it("rests without spending tokens and wakes by timer", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.onTool({ sessionID: SESSION, action: "rest", afterMinutes: 10, reason: "waiting for CI" })
    await idle(h)

    let view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("resting")
    expect(view.wakeAt).toBe(h.clock.now + 10 * 60_000)
    expect(h.runtime.syntheticCalls).toHaveLength(0)
    expect(h.clock.pending()).toBe(1)

    await h.clock.advance(9 * 60_000)
    expect(h.runtime.syntheticCalls).toHaveLength(0)
    view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("resting")

    await h.clock.advance(60_000)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.iteration).toBe(1)
  })

  it("rest time does not count toward the active-time budget", async () => {
    const h = makeHarness({ defaults: { maxMinutes: 30, maxSteps: 0, maxCostUsd: 0 } })
    await start(h)
    await h.clock.advance(10 * 60_000)
    await h.engine.onTool({ sessionID: SESSION, action: "rest", afterMinutes: 120, reason: "long wait" })
    await idle(h)
    await h.clock.advance(125 * 60_000)
    // 10 active minutes before rest + ~5 active minutes after waking, still under 30.
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.activeMs).toBeLessThan(20 * 60_000)
  })

  it("waits for the user and resumes automatically when the user answers", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.onTool({ sessionID: SESSION, action: "wait", question: "Which Java version should I target?" })
    await idle(h)

    let view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("waiting_user")
    expect(view.waitQuestion).toContain("Java version")
    expect(h.runtime.syntheticCalls).toHaveLength(0)

    await h.engine.onPrompt({ sessionID: SESSION, text: "Java 21", directory: DIR })
    await idle(h)
    view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.waitQuestion).toBeUndefined()
    expect(view.goal).toBe("Improve the mod")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("tracks plan and progress updates and resets the no-progress counter", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.onTool({
      sessionID: SESSION,
      action: "plan",
      doneCriteria: "All tests pass and the build succeeds",
      tasks: [
        { id: "t1", title: "Inspect failures", status: "doing" },
        { id: "t2", title: "Fix and test", status: "todo" },
      ],
    })
    await idle(h)
    await h.engine.onTool({
      sessionID: SESSION,
      action: "progress",
      summary: "Found the failing mixin",
      currentTask: "Fix and test",
      tasks: [
        { id: "t1", title: "Inspect failures", status: "done" },
        { id: "t2", title: "Fix and test", status: "doing" },
      ],
    })
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.doneCriteria).toContain("tests pass")
    expect(view.summary).toContain("failing mixin")
    expect(view.currentTask).toBe("Fix and test")
    expect(view.tasks.map((task) => task.status)).toEqual(["done", "doing"])
    expect(view.stalled).toBe(0)
  })

  it("a continue directive clears a previously requested rest", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.onTool({ sessionID: SESSION, action: "rest", afterMinutes: 5 })
    await h.engine.onTool({ sessionID: SESSION, action: "continue" })
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })
})

describe("self-review before completion", () => {
  it("turns the first done into a mandatory self-review step and completes only on the next done", async () => {
    const h = makeHarness()
    await start(h, "Fix the save corruption and verify it")

    const first = await h.engine.onTool({
      sessionID: SESSION,
      action: "done",
      summary: "Fixed the save corruption",
      evidence: "npm test: 12 passed",
    })
    expect(first.content).toMatch(/self-review/i)
    expect(first.content).toContain("1")
    let view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")

    await idle(h)
    view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.iteration).toBe(1)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    const review = h.runtime.syntheticCalls[0]!
    expect(review.description).toMatch(/self-review/i)
    expect(review.text).toContain("Fix the save corruption and verify it")
    expect(review.text).toContain("Fixed the save corruption")
    expect(review.text).toContain("npm test: 12 passed")
    expect(review.text).toMatch(/tests|build|checks/i)
    expect(review.text).toContain("done")

    const second = await h.engine.onTool({
      sessionID: SESSION,
      action: "done",
      summary: "Reviewed everything; fixed an edge case as well",
      evidence: "npm run check: 71 passed; build clean",
    })
    expect(second.content).toMatch(/done/i)
    await idle(h)
    view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("completed")
    expect(view.completedSummary).toContain("Reviewed everything")
    expect(view.completedEvidence).toContain("npm run check")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("accepts the next done after the review found and fixed an issue", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "First claim", evidence: "tests" })
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(1)

    await h.engine.onTool({
      sessionID: SESSION,
      action: "progress",
      summary: "Review found a missing edge case; fixed and retested",
    })
    const result = await h.engine.onTool({
      sessionID: SESSION,
      action: "done",
      summary: "Edge case fixed and verified",
      evidence: "npm test: 71 passed",
    })
    expect(result.content).toMatch(/done/i)
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("completed")
    expect(view.completedSummary).toContain("Edge case fixed")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("cannot be bypassed by calling done repeatedly in the same turn", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "first" })
    const second = await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "second" })
    expect(second.content).toMatch(/self-review/i)
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    expect(h.runtime.syntheticCalls[0]!.description).toMatch(/self-review/i)
  })

  it("can be disabled with reviewRounds: 0 so done completes immediately", async () => {
    const h = makeHarness({ defaults: { reviewRounds: 0 } })
    await start(h)
    await h.engine.onTool({
      sessionID: SESSION,
      action: "done",
      summary: "Done immediately",
      evidence: "checks passed",
    })
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("completed")
    expect(h.runtime.syntheticCalls).toHaveLength(0)
  })

  it("requires the configured number of review rounds", async () => {
    const h = makeHarness({ defaults: { reviewRounds: 2 } })
    await start(h)
    await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "claim 1", evidence: "e1" })
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    expect(h.runtime.syntheticCalls[0]!.description).toContain("1/2")

    const second = await h.engine.onTool({
      sessionID: SESSION,
      action: "done",
      summary: "claim 2",
      evidence: "e2",
    })
    expect(second.content).toMatch(/self-review/i)
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(2)
    expect(h.runtime.syntheticCalls[1]!.description).toContain("2/2")
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("running")

    await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "final", evidence: "e3" })
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("completed")
    expect(view.completedSummary).toBe("final")
    expect(h.runtime.syntheticCalls).toHaveLength(2)
  })

  it("lets continue cancel a pending review request before the review step starts", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "premature" })
    await h.engine.onTool({ sessionID: SESSION, action: "continue" })
    await idle(h)
    let view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    expect(h.runtime.syntheticCalls[0]!.description).not.toMatch(/self-review/i)

    const result = await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "done now" })
    expect(result.content).toMatch(/self-review/i)
    await idle(h)
    view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(h.runtime.syntheticCalls).toHaveLength(2)
    expect(h.runtime.syntheticCalls[1]!.description).toMatch(/self-review/i)
  })

  it("keeps the reviewRounds option effective after thresholds are saved", async () => {
    const storage = new MemoryStorage()
    const first = makeHarness({ storage })
    await first.engine.setThresholds({
      sessionID: null,
      directory: DIR,
      limits: { maxRollingPercent: 70, maxWeeklyPercent: 80, maxMonthlyPercent: 85 },
    })

    const second = makeHarness({ storage, defaults: { reviewRounds: 0 } })
    await second.engine.restore()
    const status = await second.engine.usageStatus({ sessionID: null, directory: DIR })
    expect(status.limits.reviewRounds).toBe(0)
    expect(status.limits.maxRollingPercent).toBe(70)
  })

  it("resets the self-review requirement when the goal is edited", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "claim" })
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(1)

    // The review already happened, but the user changes the goal and criteria.
    await h.engine.editGoal({ sessionID: SESSION, goal: "Expanded goal", doneCriteria: "New criteria are verified" })
    const result = await h.engine.onTool({
      sessionID: SESSION,
      action: "done",
      summary: "all verified",
      evidence: "ok",
    })
    expect(result.content).toMatch(/self-review/i)
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    // One steer from editGoal plus the review step.
    expect(h.runtime.syntheticCalls).toHaveLength(3)
    expect(h.runtime.syntheticCalls[2]!.description).toMatch(/self-review/i)
  })
})

describe("pause, resume and stop", () => {
  it("pauses a running goal, interrupts the session and stops auto-continuation", async () => {
    const h = makeHarness()
    await start(h)
    const view = await h.engine.pause(SESSION)
    expect(view.phase).toBe("paused")
    expect(h.runtime.interruptCalls).toEqual([SESSION])
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(0)
  })

  it("resumes a paused goal with a wake message and then keeps going after idle", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.pause(SESSION)
    const resumed = await h.engine.resume(SESSION)
    expect(resumed.phase).toBe("running")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    expect(h.runtime.syntheticCalls[0]!.description).toContain("resumed")

    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(2)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).iteration).toBe(1)
  })

  it("does not auto-resume a paused goal when the user sends another message", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.pause(SESSION)
    await h.engine.onPrompt({ sessionID: SESSION, text: "Quick side question", directory: DIR })
    await idle(h)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("paused")
    expect(h.runtime.syntheticCalls).toHaveLength(0)
  })

  it("clears the goal, interrupts a running turn and removes persisted state", async () => {
    const h = makeHarness()
    await start(h)
    const view = await h.engine.clear(SESSION)
    expect(view.phase).toBe("off")
    expect(h.runtime.interruptCalls).toEqual([SESSION])
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("off")
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(0)
    expect([...h.storage.data.keys()].some((key) => key.includes(SESSION))).toBe(false)
  })

  it("disables the mode without interrupting the current turn and stops auto-continuation", async () => {
    const h = makeHarness()
    await start(h)
    const view = await h.engine.disable(SESSION)
    expect(view.phase).toBe("off")
    expect(h.runtime.interruptCalls).toHaveLength(0)
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(0)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("off")
    expect([...h.storage.data.keys()].some((key) => key.includes(SESSION))).toBe(false)
  })

  it("wakes from rest on demand and clears the timer", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.onTool({ sessionID: SESSION, action: "rest", afterMinutes: 60 })
    await idle(h)
    const view = await h.engine.wakeNow(SESSION)
    expect(view.phase).toBe("running")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    await h.clock.advance(61 * 60_000)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("edits the goal and criteria, and turns an edited completed goal into a paused one", async () => {
    const h = makeHarness({ defaults: { reviewRounds: 0 } })
    await start(h)
    let view = await h.engine.editGoal({ sessionID: SESSION, goal: "New goal", doneCriteria: "Build is green" })
    expect(view.goal).toBe("New goal")
    expect(view.doneCriteria).toBe("Build is green")

    await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "ok" })
    await idle(h)
    view = await h.engine.editGoal({ sessionID: SESSION, goal: "Another goal" })
    expect(view.phase).toBe("paused")
    expect(view.goal).toBe("Another goal")
    h.runtime.syntheticCalls.length = 0
    await h.engine.resume(SESSION)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    expect(h.runtime.syntheticCalls[0]!.description).toContain("resumed")
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(2)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).iteration).toBe(1)
  })
})

describe("budgets and failure guards", () => {
  it("blocks after the step budget is spent and can resume after raising it", async () => {
    const h = makeHarness({ defaults: { maxSteps: 2, maxMinutes: 0, maxCostUsd: 0 } })
    await start(h)
    await idle(h)
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(2)

    await idle(h)
    let view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/step/i)
    expect(h.runtime.syntheticCalls).toHaveLength(2)

    await h.engine.setLimits({ sessionID: SESSION, limits: { maxSteps: 3 } })
    await h.engine.resume(SESSION)
    expect(h.runtime.syntheticCalls).toHaveLength(3)
    await idle(h)
    view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.iteration).toBe(3)
  })

  it("blocks when the cost budget is exceeded, measured from the goal start", async () => {
    const h = makeHarness({ defaults: { maxSteps: 0, maxMinutes: 0, maxCostUsd: 5 } })
    const runtime = h.runtime as FakeRuntime
    runtime.defaultCost = 1
    await start(h)
    await idle(h)
    runtime.defaultCost = 6.5
    await idle(h)

    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/cost/i)
    expect(view.costDelta).toBeCloseTo(5.5, 5)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("blocks when active time exceeds the budget", async () => {
    const h = makeHarness({ defaults: { maxSteps: 0, maxMinutes: 10, maxCostUsd: 0 } })
    await start(h)
    await h.clock.advance(6 * 60_000)
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(1)

    await h.clock.advance(5 * 60_000)
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/time/i)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("blocks when several continuations happen without any progress update", async () => {
    const h = makeHarness({ defaults: { maxSteps: 0, maxMinutes: 0, maxCostUsd: 0, maxStalledSteps: 2 } })
    await start(h)
    await idle(h)
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(2)

    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/progress/i)
    expect(h.runtime.syntheticCalls).toHaveLength(2)
  })

  it("resets the no-progress counter after a progress update", async () => {
    const h = makeHarness({ defaults: { maxSteps: 0, maxMinutes: 0, maxCostUsd: 0, maxStalledSteps: 2 } })
    await start(h)
    await idle(h)
    await h.engine.onTool({ sessionID: SESSION, action: "progress", summary: "step one done" })
    await idle(h)
    await idle(h)
    let view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.stalled).toBe(2)
    await idle(h)
    view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/progress/i)
  })

  it("retries transient failures with backoff and resets the failure count after a good turn", async () => {
    const h = makeHarness({ defaults: { maxConsecutiveFailures: 2, maxSteps: 0, maxMinutes: 0, maxCostUsd: 0 } })
    await start(h)

    await fail(h, { message: "rate limited", status: 429, retryAfterMs: 10_000 })
    let view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.consecutiveFailures).toBe(1)
    expect(view.retryAt).toBe(h.clock.now + 10_000)

    await h.clock.advance(9_999)
    expect(h.runtime.syntheticCalls).toHaveLength(0)
    await h.clock.advance(1)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    expect(h.runtime.syntheticCalls[0]!.text).toContain("retry")

    await idle(h)
    view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.consecutiveFailures).toBe(0)
    expect(view.iteration).toBe(1)
  })

  it("blocks after too many consecutive failures", async () => {
    const h = makeHarness({ defaults: { maxConsecutiveFailures: 2, maxSteps: 0, maxMinutes: 0, maxCostUsd: 0 } })
    await start(h)
    await fail(h, { message: "network down", retryAfterMs: 1_000 })
    await h.clock.advance(1_000)
    expect(h.runtime.syntheticCalls).toHaveLength(1)

    await fail(h, { message: "network still down", retryAfterMs: 1_000 })
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/failure/i)
    await h.clock.advance(10_000)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("blocks immediately on authentication or payment failures", async () => {
    const h = makeHarness()
    await start(h)
    await fail(h, { message: "payment required", status: 402 })
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toContain("payment required")
    expect(view.retryAt).toBeUndefined()
  })

  it("pauses when the user interrupts the session", async () => {
    const h = makeHarness()
    await start(h)
    await h.engine.onInterrupted({ sessionID: SESSION, reason: "user" })
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("paused")
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(0)
  })
})

describe("restore after a restart", () => {
  it("restores a running goal and schedules a recovery continuation", async () => {
    const storage = new MemoryStorage()
    const clock = new FakeClock()
    const runtime = new FakeRuntime()
    const first = makeHarness({ storage, clock, runtime, recoveryDelayMs: 2_000 })
    await start(first)
    await idle(first)
    first.engine.dispose()
    expect(runtime.syntheticCalls).toHaveLength(1)

    const second = makeHarness({ storage, clock, runtime, recoveryDelayMs: 2_000 })
    await second.engine.restore()
    let view = await second.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(view.iteration).toBe(1)

    await second.clock.advance(1_999)
    expect(runtime.syntheticCalls).toHaveLength(1)
    await second.clock.advance(1)
    expect(runtime.syntheticCalls).toHaveLength(2)
    view = await second.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.iteration).toBe(2)
  })

  it("restores a resting goal with the remaining wait time", async () => {
    const storage = new MemoryStorage()
    const clock = new FakeClock()
    const runtime = new FakeRuntime()
    const first = makeHarness({ storage, clock, runtime })
    await start(first)
    await first.engine.onTool({ sessionID: SESSION, action: "rest", afterMinutes: 10 })
    await idle(first)
    first.engine.dispose()
    const wakeAt = (await first.engine.describe({ sessionID: SESSION, directory: DIR })).wakeAt

    await clock.advance(4 * 60_000)
    const second = makeHarness({ storage, clock, runtime })
    await second.engine.restore()
    expect(wakeAt).toBeDefined()
    expect((await second.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("resting")

    await clock.advance(5 * 60_000)
    expect(runtime.syntheticCalls).toHaveLength(0)
    await clock.advance(60_000)
    expect(runtime.syntheticCalls).toHaveLength(1)
  })

  it("keeps a paused goal paused after restart", async () => {
    const storage = new MemoryStorage()
    const clock = new FakeClock()
    const runtime = new FakeRuntime()
    const first = makeHarness({ storage, clock, runtime })
    await start(first)
    await first.engine.pause(SESSION)
    first.engine.dispose()

    const second = makeHarness({ storage, clock, runtime, recoveryDelayMs: 10 })
    await second.engine.restore()
    await clock.advance(60_000)
    expect((await second.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("paused")
    expect(runtime.syntheticCalls).toHaveLength(0)
  })

  it("ignores corrupted storage records", async () => {
    const storage = new MemoryStorage()
    storage.data.set("state:broken", { nope: true })
    storage.data.set("arm:D:\\bad", "not-an-arm")
    const h = makeHarness({ storage })
    await expect(h.engine.restore()).resolves.toBeUndefined()
    expect((await h.engine.describe({ sessionID: "broken", directory: DIR })).phase).toBe("off")
  })
})

describe("OpenCode Go usage limits", () => {
  it("blocks a continuation when the rolling usage reaches its stop threshold", async () => {
    const usage = makeUsage(goUsage(84, 20, 30))
    const h = makeHarness({
      usage,
      defaults: { maxRollingPercent: 85, maxWeeklyPercent: 90, maxMonthlyPercent: 90, maxSteps: 0, maxMinutes: 0, maxCostUsd: 0 },
    })
    await start(h)
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(1)

    usage.value = goUsage(85, 20, 30)
    await h.clock.advance(20_000)
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/OpenCode Go/i)
    expect(view.stopReason).toMatch(/85%/)
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("blocks when Go reports a rate-limited window even if its threshold is disabled", async () => {
    const usage = makeUsage({
      rolling: meter(100, { limited: true }),
      weekly: meter(10),
      monthly: meter(10),
    })
    const h = makeHarness({
      usage,
      defaults: { maxRollingPercent: 0, maxWeeklyPercent: 0, maxMonthlyPercent: 0, maxSteps: 0, maxMinutes: 0, maxCostUsd: 0 },
    })
    await start(h)
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/rate-limited|limit reached/i)
  })

  it("does not block while usage stays below the thresholds", async () => {
    const usage = makeUsage(goUsage(84, 89, 89))
    const h = makeHarness({
      usage,
      defaults: { maxRollingPercent: 85, maxWeeklyPercent: 90, maxMonthlyPercent: 90, maxSteps: 0, maxMinutes: 0, maxCostUsd: 0 },
    })
    await start(h)
    await idle(h)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("running")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("caches usage between checks and refreshes after the cache TTL", async () => {
    const usage = makeUsage(goUsage(10, 20, 30))
    const h = makeHarness({ usage, usageTtlMs: 15_000 })
    await start(h)
    await h.engine.usageStatus({ sessionID: SESSION, directory: DIR })
    await h.engine.usageStatus({ sessionID: SESSION, directory: DIR })
    expect(usage.calls).toBe(1)
    await h.clock.advance(15_001)
    await h.engine.usageStatus({ sessionID: SESSION, directory: DIR })
    expect(usage.calls).toBe(2)
  })

  it("reports usage percentages, thresholds, and falls back gracefully when Go is unavailable", async () => {
    const usage = makeUsage(goUsage(9, 53, 76))
    const h = makeHarness({ usage, defaults: { maxRollingPercent: 80, maxWeeklyPercent: 85, maxMonthlyPercent: 90 } })
    await start(h)
    const status = await h.engine.usageStatus({ sessionID: SESSION, directory: DIR })
    expect(status.available).toBe(true)
    expect(status.go?.rolling.percent).toBe(9)
    expect(status.go?.weekly.percent).toBe(53)
    expect(status.go?.monthly.percent).toBe(76)
    expect(status.limits.maxRollingPercent).toBe(80)

    usage.error = new Error("network down")
    const failed = makeHarness({ usage, usageTtlMs: 0, usageErrorTtlMs: 0 })
    await start(failed)
    const unavailable = await failed.engine.usageStatus({ sessionID: SESSION, directory: DIR })
    expect(unavailable.available).toBe(false)
    expect(unavailable.go).toBeNull()
    expect(unavailable.error).toContain("network down")
    await idle(failed)
    expect((await failed.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("running")
  })

  it("enforces thresholds during a long running turn via enforceBudgets and interrupts the session", async () => {
    const usage = makeUsage(goUsage(10, 20, 30))
    const h = makeHarness({ usage, usageTtlMs: 0, defaults: { maxRollingPercent: 85, maxSteps: 0, maxMinutes: 0, maxCostUsd: 0 } })
    await start(h)
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(1)

    usage.value = goUsage(90, 20, 30)
    await h.engine.enforceBudgets()
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/OpenCode Go/i)
    expect(h.runtime.interruptCalls).toContain(SESSION)
  })

  it("lets the user raise a threshold and resume", async () => {
    const usage = makeUsage(goUsage(90, 20, 30))
    const h = makeHarness({ usage, defaults: { maxRollingPercent: 85, maxSteps: 0, maxMinutes: 0, maxCostUsd: 0 } })
    await start(h)
    await idle(h)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("blocked")

    const updated = await h.engine.setThresholds({ sessionID: SESSION, directory: DIR, limits: { maxRollingPercent: 95 } })
    expect(updated.usage.limits.maxRollingPercent).toBe(95)
    await h.engine.resume(SESSION)
    await idle(h)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("running")
    expect(h.runtime.syntheticCalls).toHaveLength(2)
  })

  it("stops immediately when a lower threshold is set below current usage", async () => {
    const usage = makeUsage(goUsage(60, 20, 30))
    const h = makeHarness({ usage, defaults: { maxRollingPercent: 90, maxSteps: 0, maxMinutes: 0, maxCostUsd: 0 } })
    await start(h)
    await h.engine.setThresholds({ sessionID: SESSION, directory: DIR, limits: { maxRollingPercent: 50 } })
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(h.runtime.interruptCalls).toContain(SESSION)
  })

  it("saves default thresholds for future goals when no session state exists yet", async () => {
    const storage = new MemoryStorage()
    const usage = makeUsage(goUsage(10, 20, 30))
    const first = makeHarness({ storage, usage })
    const result = await first.engine.setThresholds({
      sessionID: null,
      directory: DIR,
      limits: { maxRollingPercent: 70, maxWeeklyPercent: 80, maxMonthlyPercent: 85 },
    })
    expect(result.usage.limits.maxRollingPercent).toBe(70)

    await first.engine.toggleArm({ sessionID: null, directory: DIR })
    await first.engine.onPrompt({ sessionID: SESSION, text: "Use saved defaults", directory: DIR })
    let view = await first.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.limits.maxRollingPercent).toBe(70)
    expect(view.limits.maxWeeklyPercent).toBe(80)
    expect(view.limits.maxMonthlyPercent).toBe(85)

    const second = makeHarness({ storage, usage })
    await second.engine.restore()
    view = await second.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.limits.maxRollingPercent).toBe(70)
    const fresh = makeHarness({ storage })
    await fresh.engine.restore()
    const defaults = await fresh.engine.usageStatus({ sessionID: null, directory: DIR })
    expect(defaults.limits.maxRollingPercent).toBe(70)
  })
})

describe("enabling while a turn is already running", () => {
  it("adopts the current user request and starts running immediately when the session is busy", async () => {
    const h = makeHarness()
    h.runtime.busySessions.add(SESSION)
    h.runtime.lastPrompts.set(SESSION, "Fix the current build error")

    const view = await h.engine.toggleArm({ sessionID: SESSION, directory: DIR, busy: true })

    expect(view.phase).toBe("running")
    expect(view.goal).toBe("Fix the current build error")
    const context = h.engine.buildContext(SESSION)
    expect(context).toContain("Fix the current build error")
    // The instruction is steered into the already running turn right away.
    expect(h.runtime.syntheticCalls).toHaveLength(1)
    expect(h.runtime.syntheticCalls[0]?.delivery).toBe("steer")
    expect(h.runtime.syntheticCalls[0]?.text).toContain("Fix the current build error")
    await idle(h)
    expect(h.runtime.syntheticCalls).toHaveLength(2)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).iteration).toBe(1)
  })

  it("uses the runtime fallback to find the last user prompt", async () => {
    const h = makeHarness()
    h.runtime.lastPrompts.set(SESSION, "Prompt from before reload")
    const view = await h.engine.toggleArm({ sessionID: SESSION, directory: DIR, busy: true })
    expect(view.phase).toBe("running")
    expect(view.goal).toBe("Prompt from before reload")
  })

  it("still just arms when the session is not busy", async () => {
    const h = makeHarness()
    h.runtime.lastPrompts.set(SESSION, "Old prompt")
    const view = await h.engine.toggleArm({ sessionID: SESSION, directory: DIR, busy: false })
    expect(view.phase).toBe("armed")
    expect(view.goal).toBe("")
  })
})

describe("Console budgets", () => {
  it("applies a Console per-model budget only when the session uses that model", async () => {
    const perModelBudget = {
      id: "b:anthropic/claude",
      name: "Claude",
      limitUsd: 20,
      spentUsd: 18,
      percent: 90,
      resetsAt: 0,
      coversAll: false,
      perModel: true,
      eachMember: true,
      shared: false,
      picked: true,
      vendors: [],
      models: [{ providerID: "anthropic", modelID: "claude", name: "Claude", spentUsd: 18 }],
    }
    const h = makeHarness({
      budgets: [perModelBudget],
      defaults: { maxBudgetPercent: 85, maxSteps: 0, maxMinutes: 0, maxCostUsd: 0 },
    })
    h.engine.noteModel(SESSION, { providerID: "openai", modelID: "gpt" })
    await start(h)
    await idle(h)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("running")

    h.engine.noteModel(SESSION, { providerID: "anthropic", modelID: "claude" })
    await h.engine.enforceBudgets()
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toContain("Claude")
    expect(h.runtime.interruptCalls).toContain(SESSION)
  })

  it("checks Console workspace budgets against the global budget threshold", async () => {
    const h = makeHarness({
      budgets: [
        {
          id: "b1",
          name: "All providers",
          limitUsd: 100,
          spentUsd: 90,
          percent: 90,
          resetsAt: 0,
          coversAll: true,
          perModel: false,
          eachMember: true,
          shared: false,
          picked: false,
          vendors: [],
          models: [],
        },
      ],
      defaults: { maxBudgetPercent: 85, maxSteps: 0, maxMinutes: 0, maxCostUsd: 0 },
    })
    await start(h)
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toContain("Console")
    const usage = await h.engine.usageStatus({ sessionID: SESSION, directory: DIR })
    expect(usage.budgets?.[0]?.percent).toBe(90)
  })
})

describe("universal provider limits", () => {
  const base = {
    maxSteps: 0,
    maxMinutes: 0,
    maxCostUsd: 0,
    maxStalledSteps: 0,
    maxRollingPercent: 0,
    maxWeeklyPercent: 0,
    maxMonthlyPercent: 0,
    maxBudgetPercent: 0,
  }

  it("stops a running turn when an auto-detected provider reaches maxProviderPercent", async () => {
    const h = makeHarness({ defaults: { ...base, maxProviderPercent: 80 } })
    await start(h)
    await h.engine.noteProviderUsage({
      providerID: "openai",
      headers: new Headers({
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "10",
        "x-ratelimit-reset-requests": "5m0s",
      }),
      now: h.clock.now,
    })
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/OpenAI/)
    expect(view.stopReason).toMatch(/Requests/)
    expect(view.stopReason).toMatch(/90%/)
    expect(h.runtime.interruptCalls).toContain(SESSION)
  })

  it("blocks before the next continuation if a provider limit was already crossed", async () => {
    const h = makeHarness({ defaults: { ...base, maxProviderPercent: 80 } })
    await h.engine.noteProviderUsage({
      providerID: "anthropic",
      headers: new Headers({
        "anthropic-ratelimit-unified-5h-utilization": "0.9",
        "anthropic-ratelimit-unified-5h-reset": "1h",
      }),
      now: h.clock.now,
    })
    await start(h)
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/Anthropic/)
    expect(view.stopReason).toMatch(/90%/)
    expect(h.runtime.syntheticCalls).toHaveLength(0)
  })

  it("stops on a 429 rate-limit response even when the provider threshold is disabled", async () => {
    const h = makeHarness({ defaults: { ...base, maxProviderPercent: 0 } })
    await start(h)
    await h.engine.noteProviderUsage({
      providerID: "anthropic",
      headers: new Headers({ "retry-after": "120" }),
      status: 429,
      now: h.clock.now,
    })
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/Anthropic/i)
    expect(view.stopReason).toMatch(/rate limit/i)
    expect(h.runtime.interruptCalls).toContain(SESSION)
  })

  it("ignores expired provider windows after their reset time", async () => {
    const h = makeHarness({ defaults: { ...base, maxProviderPercent: 80 } })
    await h.engine.noteProviderUsage({
      providerID: "openai",
      headers: new Headers({
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "5",
        "x-ratelimit-reset-requests": "60s",
      }),
      now: h.clock.now,
    })
    let usage = await h.engine.usageStatus({ sessionID: null, directory: DIR })
    expect(usage.providers).toHaveLength(1)

    await h.clock.advance(61_000)
    usage = await h.engine.usageStatus({ sessionID: null, directory: DIR })
    expect(usage.providers ?? []).toEqual([])

    await start(h)
    await idle(h)
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("running")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("only applies provider limits to the session's current provider", async () => {
    const h = makeHarness({ defaults: { ...base, maxProviderPercent: 80 } })
    h.runtime.models.set(SESSION, { providerID: "groq", modelID: "llama-3.3-70b" })
    await h.engine.noteProviderUsage({
      providerID: "openai",
      headers: new Headers({
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "5",
        "x-ratelimit-reset-requests": "1h",
      }),
      now: h.clock.now,
    })
    await start(h)
    await idle(h)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("running")
    expect(h.runtime.syntheticCalls).toHaveLength(1)
  })

  it("applies a lowered provider threshold immediately to a running goal", async () => {
    const h = makeHarness({ defaults: { ...base, maxProviderPercent: 90 } })
    await start(h)
    await h.engine.noteProviderUsage({
      providerID: "groq",
      headers: new Headers({
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "30",
        "x-ratelimit-reset-requests": "1h",
      }),
      now: h.clock.now,
    })
    expect((await h.engine.describe({ sessionID: SESSION, directory: DIR })).phase).toBe("running")

    const updated = await h.engine.setThresholds({
      sessionID: SESSION,
      directory: DIR,
      limits: { maxProviderPercent: 60 },
    })
    expect(updated.usage.limits.maxProviderPercent).toBe(60)
    const view = await h.engine.describe({ sessionID: SESSION, directory: DIR })
    expect(view.phase).toBe("blocked")
    expect(view.stopReason).toMatch(/Groq/)
    expect(h.runtime.interruptCalls).toContain(SESSION)
  })
})

describe("auto-approve external folder access", () => {
  it("defaults off, persists the toggle and applies only to a running persistent goal", async () => {
    const storage = new MemoryStorage()
    const clock = new FakeClock()
    const first = makeHarness({ storage, clock })
    expect(first.engine.autoApproveExternalEnabled()).toBe(false)
    expect((await first.engine.usageStatus({ sessionID: null, directory: DIR })).autoApproveExternal).toBe(false)

    await first.engine.setAutoApproveExternal(true)
    expect(first.engine.autoApproveExternalEnabled()).toBe(true)
    expect((await first.engine.usageStatus({ sessionID: null, directory: DIR })).autoApproveExternal).toBe(true)
    expect(first.engine.shouldAutoApproveExternal(SESSION)).toBe(false)

    const second = makeHarness({ storage, clock })
    await second.engine.restore()
    expect(second.engine.autoApproveExternalEnabled()).toBe(true)
    await start(second)
    expect(second.engine.shouldAutoApproveExternal(SESSION)).toBe(true)
    await second.engine.disable(SESSION)
    expect(second.engine.shouldAutoApproveExternal(SESSION)).toBe(false)
    expect(second.engine.autoApproveExternalEnabled()).toBe(true)
  })

  it("accepts autoApproveExternal as an option default", () => {
    const h = makeHarness({ autoApproveExternal: true })
    expect(h.engine.autoApproveExternalEnabled()).toBe(true)
  })
})

describe("model context", () => {
  it("returns an active system prompt with the goal, criteria, plan and remaining budget", async () => {
    const h = makeHarness()
    await start(h, "Migrate the mod to the new loader")
    await h.engine.onTool({
      sessionID: SESSION,
      action: "plan",
      doneCriteria: "Game launches without errors",
      tasks: [{ id: "t1", title: "Port mixins", status: "doing" }],
    })

    const context = h.engine.buildContext(SESSION)
    expect(context).toContain("Migrate the mod to the new loader")
    expect(context).toContain("Game launches without errors")
    expect(context).toContain("Port mixins")
    expect(context).toContain("persistent")
    expect(context).toContain("done")
    expect(context).toContain("rest")
  })

  it("returns no context prompt outside an active goal", async () => {
    const h = makeHarness()
    expect(h.engine.buildContext(SESSION)).toBeNull()
    await start(h)
    expect(h.engine.buildContext(SESSION)).toMatch(/self-review/i)

    await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "done" })
    await idle(h)
    // Still active during the mandatory self-review step.
    expect(h.engine.buildContext(SESSION)).not.toBeNull()

    await h.engine.onTool({ sessionID: SESSION, action: "done", summary: "reviewed", evidence: "checks passed" })
    await idle(h)
    expect(h.engine.buildContext(SESSION)).toBeNull()
  })
})
