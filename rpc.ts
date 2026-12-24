// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

import { Rpc } from "@opencode/plugin/rpc"

const nullableString = {
  anyOf: [{ type: "string" }, { type: "null" }],
} as const

const objectOutput = { type: "object" } as const

const sessionInput = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const

export const PersistentRpc = Rpc.define({
  id: "persistent",
  methods: {
    state: {
      input: {
        type: "object",
        properties: {
          sessionID: nullableString,
          directory: { type: "string" },
        },
        additionalProperties: false,
      },
      output: objectOutput,
    },
    list: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: objectOutput,
    },
    toggle: {
      input: {
        type: "object",
        properties: {
          sessionID: nullableString,
          directory: { type: "string" },
          busy: { type: "boolean" },
        },
        required: ["directory"],
        additionalProperties: false,
      },
      output: objectOutput,
    },
    disable: {
      input: sessionInput,
      output: objectOutput,
    },
    setLimits: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          limits: {
            type: "object",
            properties: {
              maxSteps: { type: "number", minimum: 0 },
              maxMinutes: { type: "number", minimum: 0 },
              maxCostUsd: { type: "number", minimum: 0 },
              maxConsecutiveFailures: { type: "number", minimum: 0 },
              maxStalledSteps: { type: "number", minimum: 0 },
              reviewRounds: { type: "number", minimum: 0 },
              maxRollingPercent: { type: "number", minimum: 0, maximum: 100 },
              maxWeeklyPercent: { type: "number", minimum: 0, maximum: 100 },
              maxMonthlyPercent: { type: "number", minimum: 0, maximum: 100 },
              maxBudgetPercent: { type: "number", minimum: 0, maximum: 100 },
              maxProviderPercent: { type: "number", minimum: 0, maximum: 100 },
            },
            additionalProperties: false,
          },
        },
        required: ["sessionID", "limits"],
        additionalProperties: false,
      },
      output: objectOutput,
    },
    usage: {
      input: {
        type: "object",
        properties: {
          sessionID: nullableString,
          directory: { type: "string" },
          refresh: { type: "boolean" },
        },
        required: ["directory"],
        additionalProperties: false,
      },
      output: objectOutput,
    },
    setThresholds: {
      input: {
        type: "object",
        properties: {
          sessionID: nullableString,
          directory: { type: "string" },
          limits: {
            type: "object",
            properties: {
              maxRollingPercent: { type: "number", minimum: 0, maximum: 100 },
              maxWeeklyPercent: { type: "number", minimum: 0, maximum: 100 },
              maxMonthlyPercent: { type: "number", minimum: 0, maximum: 100 },
              maxBudgetPercent: { type: "number", minimum: 0, maximum: 100 },
              maxProviderPercent: { type: "number", minimum: 0, maximum: 100 },
            },
            additionalProperties: false,
          },
        },
        required: ["directory", "limits"],
        additionalProperties: false,
      },
      output: objectOutput,
    },
    setAutoApproveExternal: {
      input: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
        },
        required: ["enabled"],
        additionalProperties: false,
      },
      output: objectOutput,
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          sessionID: nullableString,
          directory: { type: "string" },
        },
        required: ["sessionID", "directory"],
        additionalProperties: false,
      },
    },
  },
})

export type PersistentRpcDefinition = typeof PersistentRpc
