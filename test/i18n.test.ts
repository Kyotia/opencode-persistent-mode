// Persistent Mode: https://github.com/Kyotia/opencode-persistent-mode
// License: Persistent Mode Plugin License (No Paid Resale), see LICENSE.

import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const LOCALES = ["en", "ru"] as const
type Locale = (typeof LOCALES)[number]

function readCatalog(locale: Locale): Record<string, string> {
  const raw = readFileSync(new URL(`../locales/${locale}.json`, import.meta.url), "utf8")
  return JSON.parse(raw) as Record<string, string>
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]!).sort()
}

const catalogs = Object.fromEntries(LOCALES.map((locale) => [locale, readCatalog(locale)])) as Record<
  Locale,
  Record<string, string>
>

// Keys built at runtime instead of written as t("...") literals.
const DYNAMIC_KEYS = [
  "budget.name.console",
  "budget.name.allProviders",
  "budget.name.pickedModels",
  "budget.name.priceFrom",
  "provider.window.5h",
  "provider.window.week",
  "provider.window.rate-limit",
  "provider.window.requests",
  "provider.window.tokens",
  "provider.window.input-tokens",
  "provider.window.output-tokens",
  "provider.window.limit",
]

describe("GUI localization catalogs", () => {
  it("defines the same non-empty keys in English and Russian", () => {
    expect(Object.keys(catalogs.en).sort()).toEqual(Object.keys(catalogs.ru).sort())
    for (const locale of LOCALES) {
      for (const [key, value] of Object.entries(catalogs[locale])) {
        expect(typeof value, `${locale}:${key}`).toBe("string")
        expect(value.trim(), `${locale}:${key}`).not.toBe("")
      }
    }
  })

  it("keeps English messages free of Cyrillic and Russian messages translated", () => {
    for (const [key, value] of Object.entries(catalogs.en)) {
      expect(/[\u0400-\u04FF]/.test(value), `en:${key}`).toBe(false)
    }
    const cyrillic = Object.entries(catalogs.ru).filter(([, value]) => /[\u0400-\u04FF]/.test(value))
    expect(cyrillic.length).toBeGreaterThan(50)
  })

  it("uses matching placeholders in both catalogs", () => {
    for (const key of Object.keys(catalogs.en)) {
      expect(placeholders(catalogs.ru[key]!), `ru:${key}`).toEqual(placeholders(catalogs.en[key]!))
    }
  })

  it("contains every key referenced by the GUI and server-generated labels", () => {
    const gui = readFileSync(new URL("../gui/init.ts", import.meta.url), "utf8")
    const used = new Set(DYNAMIC_KEYS)
    for (const match of gui.matchAll(/\bt\(\s*"([^"]+)"/g)) used.add(match[1]!)
    for (const key of used) {
      expect(catalogs.en, `en:${key}`).toHaveProperty(key)
      expect(catalogs.ru, `ru:${key}`).toHaveProperty(key)
    }
  })

  it("keeps runtime UI and server output English by default", () => {
    const sources = ["../gui/init.ts", "../index.ts", "../src/engine.ts", "../src/provider-usage.ts"]
    for (const source of sources) {
      const text = readFileSync(new URL(source, import.meta.url), "utf8")
      expect(/[\u0400-\u04FF]/.test(text), `${source} must not contain hardcoded Russian`).toBe(false)
    }
  })

  it("embeds the English catalog used when the locale option forces English", () => {
    const gui = readFileSync(new URL("../gui/init.ts", import.meta.url), "utf8")
    expect(gui).toContain("ctx.options")
    expect(gui).toMatch(/locale/)
    for (const key of Object.keys(catalogs.en)) {
      expect(gui, `en:${key}`).toContain(`${JSON.stringify(key)}:`)
    }
  })
})
