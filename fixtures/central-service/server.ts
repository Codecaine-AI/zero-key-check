// Holds a vendor key: it stops at once without it, and with any key value it serves.
if (!process.env.DEEPGRAM_API_KEY) {
  console.error("DEEPGRAM_API_KEY is not set; refusing to start")
  process.exit(1)
}
Bun.serve({ hostname: "127.0.0.1", port: 47814, fetch: () => new Response("ok") })
console.log("central-service on http://127.0.0.1:47814")
