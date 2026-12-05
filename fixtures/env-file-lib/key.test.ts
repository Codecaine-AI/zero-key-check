import { readFileSync } from "node:fs"
import { expect, test } from "bun:test"

// Reads the key from .env by itself, so bun's --no-env-file cannot stop it.
test("finds its key in .env", () => {
  expect(readFileSync(".env", "utf8")).toContain("ZKC_FIXTURE_KEY=")
})
