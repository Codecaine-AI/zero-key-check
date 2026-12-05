// Needs OPENAI_API_KEY. The test puts it in an untracked .env, which a zero-key run must not use.
if (!process.env.OPENAI_API_KEY) {
  console.error("OPENAI_API_KEY is missing")
  process.exit(1)
}
Bun.serve({ hostname: "127.0.0.1", port: 47813, fetch: () => new Response("ok") })
