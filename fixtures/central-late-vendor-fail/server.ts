// Stops at once without its key. With a key it clears startup, then a vendor call fails later.
if (!process.env.DEEPGRAM_API_KEY) {
  console.error("DEEPGRAM_API_KEY is not set; refusing to start")
  process.exit(1)
}
console.log("started; calling the vendor")
setTimeout(() => {
  console.error("vendor call failed: 401")
  process.exit(1)
}, 2600)
