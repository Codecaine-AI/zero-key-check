import { readFileSync } from "node:fs"
import { expect, test } from "bun:test"

// The test writes vendor/node_modules/fixture/.env and commits it. This reads the key from there.
test("finds its key in a vendored .env", () => {
  expect(readFileSync("vendor/node_modules/fixture/.env", "utf8")).toContain("ZKC_FIXTURE_KEY=")
})
