// Prints what the child sees: its env names, and its HOME and what HOME holds.
import { readdirSync } from "node:fs"
console.log(`ZKC_PROBE ${JSON.stringify({ names: Object.keys(process.env).sort(), home: process.env.HOME, homeEntries: readdirSync(process.env.HOME ?? "/") })}`)
