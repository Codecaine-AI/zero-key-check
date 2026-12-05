import { expect, test } from "bun:test"

test("has an API key", () => {
  expect(process.env.OPENAI_API_KEY).toBeDefined()
})
