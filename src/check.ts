/**
 * One zero-key check of one repo: pick the kind, prepare a fresh copy (or use the repo in place),
 * build the empty child environment, and run the kind's check.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { Data, Effect, Option, Schema } from "effect"
import { buildChildEnv, findNodes, type Host } from "./env.ts"
import { OutputLog, probe, runStep, SpawnError, start, type StepResult } from "./process.ts"
import { allScriptLines, readScripts, silentStart, withoutScriptLines } from "./scripts.ts"
import { KINDS, type Kind, type ZeroKeyConfig, ZeroKeyConfigJson } from "./schema.ts"

export type Verdict = "pass" | "fail" | "port-busy" | "error"
export type Mode = "fresh-copy" | "in-place"

export interface CheckResult {
  readonly repo: string
  readonly kind: Kind | null
  readonly mode: Mode
  readonly verdict: Verdict
  readonly reason: string
  readonly notes: ReadonlyArray<string>
  readonly steps: ReadonlyArray<StepResult>
  /** The last 30 lines the commands printed. */
  readonly outputTail: ReadonlyArray<string>
  readonly durationMs: number
}

export interface CheckOptions {
  readonly repoDir: string
  readonly kind: Kind | undefined
  readonly inPlace: boolean
  /** How the repo is named in the result. Defaults to the absolute path. */
  readonly label?: string
}

/** A check could not run as asked. The reason says what to change. */
export class CheckError extends Data.TaggedError("CheckError")<{ readonly reason: string }> {}

/** The check reached its verdict early. */
class Verdict_ extends Data.TaggedError("Verdict")<{ readonly verdict: Verdict; readonly reason: string }> {}

export const DEFAULTS = {
  install: ["bun install"],
  dev: ["bun dev"],
  test: ["bun test"],
  healthTimeoutSec: 60
} as const

/** A step may take this long before the check calls it hung. */
const STEP_TIMEOUT_MS = 15 * 60 * 1000
/** A central service must fail within this time. */
export const CENTRAL_FAIL_FAST_MS = 30 * 1000
/** Text that names a key, when `requiredKeys` lists none. */
const KEY_NAME = /\b[A-Z][A-Z0-9_]*(KEY|TOKEN|SECRET)\b/

const TAIL = 30

/** `zero-key.json` at the root of `dir`, decoded; undefined when there is none. */
export const loadConfig = (dir: string): Effect.Effect<ZeroKeyConfig | undefined, CheckError> => {
  const file = join(dir, "zero-key.json")
  if (!existsSync(file)) return Effect.succeed(undefined)
  return Effect.try({ try: () => readFileSync(file, "utf8"), catch: (cause) => new CheckError({ reason: `cannot read zero-key.json: ${String(cause)}` }) }).pipe(
    Effect.flatMap((text) => Schema.decodeUnknownEffect(ZeroKeyConfigJson)(text)),
    Effect.mapError((error) => error instanceof CheckError ? error : new CheckError({ reason: `invalid zero-key.json: ${error.message}` }))
  )
}

const missingKind = (repoDir: string) =>
  new CheckError({
    reason: `no kind for ${repoDir}. Pass --kind <${KINDS.join("|")}>, or add zero-key.json at the repo root, ` +
      `for example {"kind":"library-cli"} or {"kind":"app","health":{"url":"http://localhost:5173"}}`
  })

/**
 * Git as the check runs it: with only PATH, the throwaway HOME and TMPDIR, no global or system
 * config, and no fsmonitor or hooks, so nothing in the repo's git config sees the caller's env.
 */
const gitRunner = (env: Readonly<Record<string, string>>) => {
  const gitEnv = {
    PATH: env.PATH ?? "",
    HOME: env.HOME ?? "",
    TMPDIR: env.TMPDIR ?? "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null"
  }
  return (cwd: string, args: ReadonlyArray<string>) =>
    spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env: gitEnv })
}

/**
 * Every `.env*` entry under `dir` that is not a directory: files and symlinks, tracked or not,
 * at any depth and inside node_modules too. Only `.git` is skipped. Symlinked directories are not followed.
 */
export const envEntries = (dir: string): ReadonlyArray<string> => {
  const found: Array<string> = []
  const pending = [dir]
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== ".git") pending.push(full)
      } else if (entry.name.startsWith(".env")) {
        found.push(relative(dir, full))
      }
    }
  }
  return found.sort()
}

/** Delete every `.env*` entry in the fresh copy, and note each deleted path. Values are never read. */
const deleteEnvEntries = (workDir: string, when: string, notes: Array<string>) => {
  const found = envEntries(workDir)
  for (const file of found) unlinkSync(join(workDir, file))
  if (found.length > 0) notes.push(`deleted from the fresh copy${when}: ${found.join(", ")}`)
}

/** A throwaway root for HOME, TMPDIR, and the fresh copy. Removed when the Scope closes. */
const tempRoot = Effect.acquireRelease(
  Effect.promise(async () => {
    const root = await mkdtemp(join(realpathSync(tmpdir()), "zero-key-"))
    await mkdir(join(root, "home"))
    await mkdir(join(root, "tmp"))
    return root
  }),
  (root) => Effect.promise(() => rm(root, { recursive: true, force: true }))
)

const failIfNonZero = (step: StepResult, what: string) =>
  step.exitCode === 0
    ? Effect.void
    : Effect.fail(new Verdict_({ verdict: "fail", reason: step.exitCode === null ? `${what} \`${step.command}\` timed out` : `${what} \`${step.command}\` exited ${step.exitCode}` }))

type Step = "install" | "dev" | "test"

/** The command lists this kind runs, from zero-key.json or the defaults. A list the kind needs may not be empty. */
const commandsFor = (kind: Kind, config: ZeroKeyConfig | undefined, inPlace: boolean) =>
  Effect.gen(function*() {
    const desktop = kind === "app" && config?.desktop === true
    const needed: Array<Step> = inPlace ? [] : ["install"]
    if (kind === "library-cli" || desktop) needed.push("test")
    else if (kind === "app" || kind === "central-service") needed.push("dev")
    const lists: Record<Step, ReadonlyArray<string>> = {
      install: config?.install ?? DEFAULTS.install,
      dev: config?.dev ?? DEFAULTS.dev,
      test: config?.test ?? DEFAULTS.test
    }
    for (const step of needed) {
      if (lists[step].length === 0) {
        return yield* new CheckError({ reason: `"${step}" in zero-key.json is empty. Kind ${kind}${desktop ? " (desktop)" : ""} needs at least one ${step} command` })
      }
    }
    return { ...lists, desktop }
  })


/** Check one repo. Never fails: every problem becomes a result with verdict `fail` or `error`. */
export const checkRepo = (host: Host, options: CheckOptions): Effect.Effect<CheckResult> => {
  const startedAt = Date.now()
  const repoDir = resolve(options.repoDir)
  const label = options.label ?? repoDir
  const mode: Mode = options.inPlace ? "in-place" : "fresh-copy"
  const notes: Array<string> = []
  const steps: Array<StepResult> = []
  const log = new OutputLog()
  let kind: Kind | null = options.kind ?? null

  const result = (verdict: Verdict, reason: string): CheckResult => ({
    repo: label,
    kind,
    mode,
    verdict,
    reason,
    notes,
    steps,
    outputTail: log.tail(TAIL),
    durationMs: Date.now() - startedAt
  })

  const noCode = () => {
    notes.push("no-code: nothing to run")
    return result("pass", "no-code repo, nothing to run")
  }

  const program = Effect.gen(function*() {
    if (!existsSync(repoDir) || !statSync(repoDir).isDirectory()) return yield* new CheckError({ reason: `${repoDir} is not a directory` })
    if (options.kind === "no-code") return noCode()

    const root = yield* tempRoot
    const child = buildChildEnv(host, join(root, "home"), join(root, "tmp"), findNodes(host))
    notes.push(...child.notes)
    const env = child.env
    const git = gitRunner(env)

    // In place, the working tree is the source. In a fresh copy, only the cloned HEAD is.
    let workDir = repoDir
    if (!options.inPlace) {
      if (git(repoDir, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() !== "true") {
        return yield* new CheckError({ reason: `${repoDir} is not a git repo. Commit it, or pass --in-place` })
      }
      if (git(repoDir, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim()) notes.push("uncommitted changes are not in the fresh copy")
      workDir = join(root, "repo")
      const clone = git(root, ["clone", "--quiet", "--local", "--no-hardlinks", repoDir, workDir])
      if (clone.status !== 0) return yield* new CheckError({ reason: `git clone failed: ${clone.stderr.trim()}` })
    }

    const config = yield* loadConfig(workDir)
    const chosen = options.kind ?? config?.kind
    if (!chosen) return yield* missingKind(repoDir)
    kind = chosen
    if (chosen === "no-code") return noCode()
    const commands = yield* commandsFor(chosen, config, options.inPlace)

    if (options.inPlace) {
      const envFiles = envEntries(workDir)
      if (envFiles.length > 0) {
        const more = envFiles.length > 10 ? ` and ${envFiles.length - 10} more` : ""
        return result("fail", `env files in the repo: ${envFiles.slice(0, 10).join(", ")}${more}. Run without --in-place`)
      }
      notes.push("in-place: no clone and no install")
    } else {
      deleteEnvEntries(workDir, "", notes)
    }

    const health = config?.health
    if (chosen === "app" && !commands.desktop && !health) {
      return yield* new CheckError({ reason: `kind app needs a health URL. Add "health": {"url": "http://localhost:<port>"} to zero-key.json` })
    }
    const busy = health ? yield* probe(health.url) : undefined
    if (health && busy !== undefined && chosen !== "library-cli" && !commands.desktop) {
      return result("port-busy", `${health.url} already answers (HTTP ${busy}); not started, because something else serves it`)
    }

    if (!options.inPlace) {
      for (const command of commands.install) {
        const step = yield* runStep(command, workDir, env, log, STEP_TIMEOUT_MS)
        steps.push(step)
        yield* failIfNonZero(step, "install")
      }
      deleteEnvEntries(workDir, " after install", notes)
    }

    const runTests = Effect.gen(function*() {
      for (const command of commands.test) {
        const step = yield* runStep(command, workDir, env, log, STEP_TIMEOUT_MS)
        steps.push(step)
        yield* failIfNonZero(step, "test")
      }
      return commands.test.join(" && ")
    })

    /**
     * Run every dev command but the last to its end, and start the last one. A command that runs a
     * package.json script runs in its silent form, so the runner does not echo the script.
     */
    const scripts = readScripts(workDir)
    const devCommands = commands.dev.map((command) => silentStart(command, scripts))
    const startDev = (own?: OutputLog) =>
      Effect.gen(function*() {
        for (const dev of devCommands.slice(0, -1)) {
          const step = yield* runStep(dev.command, workDir, env, log, STEP_TIMEOUT_MS)
          steps.push(step)
          yield* failIfNonZero(step, "dev")
        }
        return yield* start(devCommands.at(-1)!.command, workDir, env, log, own)
      })

    switch (chosen) {
      case "library-cli": {
        const ran = yield* runTests
        return result("pass", `\`${ran}\` exited 0`)
      }
      case "app": {
        if (commands.desktop) {
          notes.push("desktop app: not started; ran the test command instead")
          const ran = yield* runTests
          return result("pass", `desktop app not started; \`${ran}\` exited 0`)
        }
        const url = health!.url
        const timeoutMs = (health!.timeoutSec ?? DEFAULTS.healthTimeoutSec) * 1000
        if ((yield* probe(url)) !== undefined) {
          return result("port-busy", `${url} began to answer before the app started; not started`)
        }
        const running = yield* startDev()
        const deadline = Date.now() + timeoutMs
        let exitCode: number | undefined
        running.exit.then((code) => (exitCode = code))
        while (Date.now() < deadline) {
          const status = yield* probe(url)
          if (status === 200) return result("pass", `${url} answered HTTP 200`)
          if (exitCode !== undefined) {
            return result("fail", `\`${running.command}\` exited ${exitCode} before ${url} answered`)
          }
          yield* Effect.sleep(status === undefined ? 500 : 1000)
        }
        return result("fail", `${url} did not answer HTTP 200 within ${timeoutMs / 1000} s`)
      }
      case "central-service": {
        // Only the start command's own output counts: never install output, and never command text.
        const own = new OutputLog()
        const running = yield* startDev(own)
        const code = yield* Effect.promise(() => running.exit).pipe(Effect.timeoutOption(CENTRAL_FAIL_FAST_MS))
        if (Option.isNone(code)) {
          return result("fail", `\`${running.command}\` still ran after ${CENTRAL_FAIL_FAST_MS / 1000} s with no keys; it must fail fast`)
        }
        if (code.value === 0) return result("fail", `\`${running.command}\` exited 0 with no keys; it must fail and name the missing key`)
        const output = withoutScriptLines(own.text(), [...devCommands.flatMap((c) => c.scriptLines), ...allScriptLines(workDir)])
        const required = config?.requiredKeys ?? []
        const named = required.length > 0
          ? required.find((key) => new RegExp(`\\b${key}\\b`).test(output))
          : KEY_NAME.exec(output)?.[0]
        if (!named) {
          const wanted = required.length > 0 ? required.join(", ") : "a *KEY, *TOKEN, or *SECRET name"
          return result("fail", `exited ${code.value} but its own output names none of: ${wanted}`)
        }
        return result("pass", `failed fast (exit ${code.value}) and named ${named}`)
      }
    }
  })

  return Effect.scoped(program).pipe(
    Effect.catchTag("Verdict", (v) => Effect.succeed(result(v.verdict, v.reason))),
    Effect.catchTag("CheckError", (e) => Effect.succeed(result("error", e.reason))),
    Effect.catchTag("SpawnError", (e: SpawnError) => Effect.succeed(result("error", `cannot start \`${e.command}\`: ${String(e.cause)}`)))
  )
}
