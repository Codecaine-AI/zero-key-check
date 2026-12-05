// Serves HTTP 200 with no env at all.
Bun.serve({ hostname: "127.0.0.1", port: 47811, fetch: () => new Response("ok") })
console.log("clean-app on http://127.0.0.1:47811")
