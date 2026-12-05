/**
 * Start commands that run a package.json script. The check runs them in their silent form, so the
 * runner does not echo the script text into the log, and it knows the script text to strip.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Option, Schema } from "effect"

const PackageScripts = Schema.fromJsonString(
  Schema.Struct({ scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)) })
)

export type Scripts = Readonly<Record<string, string>>

/** The `scripts` of package.json in `dir`. Empty when there is no package.json or it does not decode. */
export const readScripts = (dir: string): Scripts => {
  const file = join(dir, "package.json")
  if (!existsSync(file)) return {}
  const decoded = Schema.decodeUnknownOption(PackageScripts)(readFileSync(file, "utf8"))
  return Option.match(decoded, { onNone: () => ({}), onSome: (pkg) => pkg.scripts ?? {} })
}

export interface StartCommand {
  /** The command to run: the silent form when it runs a package.json script. */
  readonly command: string
  /** The non-empty trimmed lines of the script it runs. Empty when it runs no known script. */
  readonly scriptLines: ReadonlyArray<string>
}

const SHELL_META = /[|&;<>()$`\\"'*?[\]#~{}=%\n]/

const linesOf = (script: string | undefined): ReadonlyArray<string> =>
  script === undefined ? [] : script.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)

/**
 * `bun run X` becomes `bun run --silent X`, `bun X` (X a script) becomes `bun run --silent X`,
 * `npm run X` becomes `npm run --silent X`, and `npm start` becomes `npm start --silent`.
 * Any other command stays as it is.
 */
export const silentStart = (command: string, scripts: Scripts): StartCommand => {
  if (SHELL_META.test(command)) return { command, scriptLines: [] }
  const words = command.trim().split(/\s+/)
  const has = (name: string) => Object.hasOwn(scripts, name)
  const done = (out: ReadonlyArray<string>, script: string | undefined) => ({ command: out.join(" "), scriptLines: linesOf(script === undefined ? undefined : scripts[script]) })

  if (words[0] === "bun") {
    // The first word after bun's own flags is the subcommand or the script name.
    const at = words.findIndex((word, i) => i > 0 && !word.startsWith("-"))
    if (at < 0) return { command, scriptLines: [] }
    const word = words[at]!
    if (word === "run") {
      const name = words.slice(at + 1).find((w) => !w.startsWith("-"))
      const silent = words.includes("--silent") ? words : [...words.slice(0, at + 1), "--silent", ...words.slice(at + 1)]
      return done(silent, name !== undefined && has(name) ? name : undefined)
    }
    if (has(word)) return done([...words.slice(0, at), "run", "--silent", ...words.slice(at)], word)
    return { command, scriptLines: [] }
  }

  if (words[0] === "npm") {
    if ((words[1] === "run" || words[1] === "run-script") && words[2] !== undefined) {
      const name = words[2]
      const silent = words.includes("--silent") ? words : [words[0], words[1], "--silent", ...words.slice(2)]
      return done(silent, has(name) ? name : undefined)
    }
    if (words[1] === "start") {
      const silent = words.includes("--silent") ? words : [words[0], "start", "--silent", ...words.slice(2)]
      return done(silent, has("start") ? "start" : undefined)
    }
  }
  return { command, scriptLines: [] }
}

/**
 * The non-empty trimmed lines of every script in every package.json under `dir`, outside
 * node_modules and .git. A start script can call another script, and bun echoes that inner
 * script's text even under --silent, so the strip must know every script in the repo.
 */
export const allScriptLines = (dir: string): ReadonlyArray<string> => {
  const lines: Array<string> = []
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue
      if (entry.isDirectory()) walk(join(at, entry.name))
      else if (entry.isFile() && entry.name === "package.json") {
        for (const script of Object.values(readScripts(at))) lines.push(...linesOf(script))
      }
    }
  }
  walk(dir)
  return lines
}

/**
 * `text` without each line that is, word for word, a line of a script. The runner echoes the
 * first line of a script after "$ ", so a line also matches with that prefix removed.
 */
export const withoutScriptLines = (text: string, scriptLines: ReadonlyArray<string>): string => {
  if (scriptLines.length === 0) return text
  const script = new Set(scriptLines)
  return text
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim()
      return !script.has(trimmed) && !(trimmed.startsWith("$ ") && script.has(trimmed.slice(2).trim()))
    })
    .join("\n")
}
