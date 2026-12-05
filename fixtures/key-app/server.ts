// Needs OPENAI_API_KEY at start, so a zero-key run must fail.
if (!process.env.OPENAI_API_KEY) {
  console.error("OPENAI_API_KEY is missing")
  process.exit(1)
}
Bun.serve({ hostname: "127.0.0.1", port: 47812, fetch: () => new Response("ok") })
