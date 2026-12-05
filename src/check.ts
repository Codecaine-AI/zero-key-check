/**
 * One zero-key check of one repo: pick the kind, prepare a fresh copy (or use the repo in place),
 * build the empty child environment, and run the kind's check.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { Data, Effect, Option, Schema } from "effect"
import { buildChildEnv, findNodes, type Host } from "./env.ts"
import { OutputLog, probe, runStep, SpawnError, start, type StepResult } from "./process.ts"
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

/** `zero-key.json` at the repo root, decoded; undefined when there is none. */
export const loadConfig = (repoDir: string): Effect.Effect<ZeroKeyConfig | undefined, CheckError> => {
  const file = join(repoDir, "zero-key.json")
  if (!existsSync(file)) return Effect.succeed(undefined)
  return Effect.try({ try: () => readFileSync(file, "utf8"), catch: (cause) => new CheckError({ reason: `cannot read ${file}: ${String(cause)}` }) }).pipe(
    Effect.flatMap((text) => Schema.decodeUnknownEffect(ZeroKeyConfigJson)(text)),
    Effect.mapError((error) => error instanceof CheckError ? error : new CheckError({ reason: `invalid ${file}: ${error.message}` }))
  )
}

const missingKind = (repoDir: string) =>
  new CheckError({
    reason: `no kind for ${repoDir}. Pass --kind <${KINDS.join("|")}>, or add zero-key.json at the repo root, ` +
      `for example {"kind":"library-cli"} or {"kind":"app","health":{"url":"http://localhost:5173"}}`
  })

const git = (cwd: string, args: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) =>
  spawnSync("git", [...args], { cwd, encoding: "utf8", ...(env ? { env: { ...env } } : {}) })

const isGitRepo = (dir: string) => git(dir, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true"

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "target", "dist", "build", ".next", ".turbo", ".cache"])

/** Every `.env*` file under `dir` that git does not track. In a non-git dir, every `.env*` file. */
export const untrackedEnvFiles = (dir: string): ReadonlyArray<string> => {
  const found: Array<string> = []
  const walk = (current: string, depth: number) => {
    if (depth > 8) return
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) walk(full, depth + 1)
      else if (entry.isFile() && entry.name.startsWith(".env")) found.push(relative(dir, full))
    }
  }
  walk(dir, 0)
  if (found.length === 0 || !isGitRepo(dir)) return found
  const tracked = new Set(git(dir, ["ls-files", "-z", "--", ...found]).stdout.split("\0").filter(Boolean))
  return found.filter((file) => !tracked.has(file))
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

/** Check one repo. Never fails: every problem becomes a result with verdict `fail` or `error`. */
export const checkRepo = (host: Host, options: CheckOptions): Effect.Effect<CheckResult> => {
  const startedAt = Date.now()
  const repoDir = resolve(options.repoDir)
  const label = options.label ?? repoDir
  const mode: Mode = options.inPlace ? "in-place" : "fresh-copy"
  const notes: Array<string> = []
  const steps: Array<StepResult> = []
  const log = new OutputLog()
  let kind: Kind | null = null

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

  const program = Effect.gen(function*() {
    if (!existsSync(repoDir) || !statSync(repoDir).isDirectory()) return yield* new CheckError({ reason: `${repoDir} is not a directory` })
    const config = yield* loadConfig(repoDir)
    const chosen = options.kind ?? config?.kind
    if (!chosen) return yield* missingKind(repoDir)
    kind = chosen
    if (chosen === "no-code") {
      notes.push("no-code: nothing to run")
      return result("pass", "no-code repo, nothing to run")
    }

    const health = config?.health
    const desktop = chosen === "app" && config?.desktop === true
    if (chosen === "app" && !desktop && !health) {
      return yield* new CheckError({ reason: `kind app needs a health URL. Add "health": {"url": "http://localhost:<port>"} to ${join(repoDir, "zero-key.json")}` })
    }
    const busy = health ? yield* probe(health.url) : undefined
    if (health && busy !== undefined && chosen !== "library-cli" && !desktop) {
      return result("port-busy", `${health.url} already answers (HTTP ${busy}); not started, because something else serves it`)
    }

    const root = yield* tempRoot
    const child = buildChildEnv(host, join(root, "home"), join(root, "tmp"), findNodes(host))
    notes.push(...child.notes)
    const env = child.env

    let workDir = repoDir
    if (options.inPlace) {
      const leaks = untrackedEnvFiles(repoDir)
      if (leaks.length > 0) {
        return result("fail", `untracked env files in the repo: ${leaks.join(", ")}. Run without --in-place, or move them out`)
      }
      notes.push("in-place: no clone and no install")
    } else {
      if (!isGitRepo(repoDir)) return yield* new CheckError({ reason: `${repoDir} is not a git repo. Commit it, or pass --in-place` })
      if (git(repoDir, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim()) notes.push("uncommitted changes are not in the fresh copy")
      workDir = join(root, "repo")
      const clone = git(root, ["clone", "--quiet", "--local", "--no-hardlinks", repoDir, workDir], env)
      if (clone.status !== 0) return yield* new CheckError({ reason: `git clone failed: ${clone.stderr.trim()}` })
      for (const command of config?.install ?? DEFAULTS.install) {
        const step = yield* runStep(command, workDir, env, log, STEP_TIMEOUT_MS)
        steps.push(step)
        yield* failIfNonZero(step, "install")
      }
    }

    const runTests = Effect.gen(function*() {
      const commands = config?.test ?? DEFAULTS.test
      for (const command of commands) {
        const step = yield* runStep(command, workDir, env, log, STEP_TIMEOUT_MS)
        steps.push(step)
        yield* failIfNonZero(step, "test")
      }
      return commands.join(" && ")
    })

    /** Run every dev command but the last to its end, and start the last one. */
    const startDev = Effect.gen(function*() {
      const commands = config?.dev ?? DEFAULTS.dev
      const last = commands.at(-1)
      if (!last) return yield* new CheckError({ reason: "dev is empty in zero-key.json" })
      for (const command of commands.slice(0, -1)) {
        const step = yield* runStep(command, workDir, env, log, STEP_TIMEOUT_MS)
        steps.push(step)
        yield* failIfNonZero(step, "dev")
      }
      return yield* start(last, workDir, env, log)
    })

    switch (chosen) {
      case "library-cli": {
        const ran = yield* runTests
        return result("pass", `\`${ran}\` exited 0`)
      }
      case "app": {
        if (desktop) {
          notes.push("desktop app: not started; ran the test command instead")
          const ran = yield* runTests
          return result("pass", `desktop app not started; \`${ran}\` exited 0`)
        }
        const url = health!.url
        const timeoutMs = (health!.timeoutSec ?? DEFAULTS.healthTimeoutSec) * 1000
        if ((yield* probe(url)) !== undefined) {
          return result("port-busy", `${url} began to answer before the app started; not started`)
        }
        const running = yield* startDev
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
        const running = yield* startDev
        const code = yield* Effect.promise(() => running.exit).pipe(Effect.timeoutOption(CENTRAL_FAIL_FAST_MS))
        if (Option.isNone(code)) {
          return result("fail", `\`${running.command}\` still ran after ${CENTRAL_FAIL_FAST_MS / 1000} s with no keys; it must fail fast`)
        }
        if (code.value === 0) return result("fail", `\`${running.command}\` exited 0 with no keys; it must fail and name the missing key`)
        const output = log.text()
        const required = config?.requiredKeys ?? []
        const named = required.length > 0
          ? required.find((key) => new RegExp(`\\b${key}\\b`).test(output))
          : KEY_NAME.exec(output)?.[0]
        if (!named) {
          const wanted = required.length > 0 ? required.join(", ") : "a *KEY, *TOKEN, or *SECRET name"
          return result("fail", `exited ${code.value} but its output names none of: ${wanted}`)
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
