// Holds a vendor key, so it must stop at start and name the missing key.
if (!process.env.DEEPGRAM_API_KEY) {
  console.error("DEEPGRAM_API_KEY is not set; refusing to start")
  process.exit(1)
}
Bun.serve({ hostname: "127.0.0.1", port: 47814, fetch: () => new Response("ok") })
