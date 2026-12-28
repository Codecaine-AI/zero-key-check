/**
 * One zero-key check of one repo: pick the kind, prepare a fresh copy (or use the repo in place),
 * build the empty child environment, and run the kind's check.
 */
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { buildChildEnv, findNodes, type Host } from "./env.ts"
import { OutputLog, portHeld, probe, runStep, SpawnError, start, type StepResult } from "./process.ts"
import { KINDS, type Kind, MembersFileJson, type RowConfig, type ZeroKeyConfig, ZeroKeyConfigJson } from "./schema.ts"

export type Verdict = "pass" | "fail" | "port-busy" | "error" | "skipped"
export type Mode = "fresh-copy" | "in-place"
/** What a fresh copy checks out: the local HEAD, or the fetched default branch (origin/HEAD). */
export type Ref = "head" | "origin-default"
export const REFS: ReadonlyArray<Ref> = ["head", "origin-default"]
/** The refs `--ref origin-default` tries, in order. The sweep reads the fetched members.json from the same ref. */
export const DEFAULT_BRANCH_REFS: ReadonlyArray<string> = ["origin/HEAD", "origin/main", "origin/master"]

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

/** A meta-workspace to copy around the repo: the workspace repo, its member repos, and declared inputs. */
export interface WorkspaceCopy {
  /** The local checkout of the workspace repo. It holds `members.json`, and the repo dir is inside it. */
  readonly root: string
  /** Ignored paths in the local workspace checkout to copy into the fresh copy. */
  readonly inputs: ReadonlyArray<string>
}

export interface CheckOptions {
  readonly repoDir: string
  /** The kind that wins over every other source: the `--kind` flag. */
  readonly kind: Kind | undefined
  /** The kind when neither `zero-key.json` nor `rowConfig` gives one: a repos.json row's `kind`. */
  readonly fallbackKind?: Kind | undefined
  /** The config when the repo has no committed `zero-key.json`: a repos.json row's `config`. */
  readonly rowConfig?: RowConfig | undefined
  /** Run the repo inside a fresh copy of this meta-workspace. */
  readonly workspace?: WorkspaceCopy | undefined
  readonly inPlace: boolean
  /** What a fresh copy checks out. Defaults to `head`. The check never fetches: the caller does. */
  readonly ref?: Ref | undefined
  /** How the repo is named in the result. Defaults to the absolute path. */
  readonly label?: string
  /** How long each central-service run gets. Defaults to CENTRAL_WINDOW_MS. Tests set it lower. */
  readonly centralWindowMs?: number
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
/** A central service must fail within this time with no keys, and must not with fake keys. */
export const CENTRAL_WINDOW_MS = 30 * 1000
/** With fake keys, an exit with the same exit code still passes when run 2 lasts this much longer than run 1. */
const CENTRAL_LONGER_RUN2_MS = 2 * 1000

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

/**
 * Whether the repo has a `zero-key.json` where the check will read it: the working tree in place, else the commit
 * that a fresh copy checks out. A dir with no such commit, such as a plain folder, is read as it is.
 */
const hasConfig = (git: Git, repoDir: string, options: Pick<CheckOptions, "inPlace" | "ref">): boolean => {
  const refs = options.inPlace ? [] : options.ref === "origin-default" ? DEFAULT_BRANCH_REFS : ["HEAD"]
  const ref = refs.find((name) => git(repoDir, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]).status === 0)
  return ref === undefined ? existsSync(join(repoDir, "zero-key.json")) : git(repoDir, ["cat-file", "-e", `${ref}:./zero-key.json`]).status === 0
}

const missingKind = (repoDir: string) =>
  new CheckError({
    reason: `no kind for ${repoDir}. Pass --kind <${KINDS.join("|")}>, or add zero-key.json at the repo root, ` +
      `for example {"kind":"library-cli"} or {"kind":"app","health":{"url":"http://localhost:5173"}}`
  })

/**
 * Git as the check runs it: with only PATH, the throwaway HOME and TMPDIR, no global or system
 * config, and no fsmonitor or hooks, so nothing in the repo's git config sees the caller's env.
 * A git that could not start, or that a signal ended, gave no answer. It throws a CheckError, which checkRepo turns into
 * an `error` result, so no lookup can read it as "not there" and go on with another commit.
 */
const gitRunner = (env: Readonly<Record<string, string>>) => {
  const gitEnv = {
    PATH: env.PATH ?? "",
    HOME: env.HOME ?? "",
    TMPDIR: env.TMPDIR ?? "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null"
  }
  return (cwd: string, args: ReadonlyArray<string>) => {
    const run = spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env: gitEnv, maxBuffer: Infinity })
    // Bun can return an undefined status for a missing executable. Node returns null.
    if (run.error || typeof run.status !== "number") throw new CheckError({ reason: `git ${args[0]} did not finish in ${cwd}: ${run.error?.message ?? run.signal}` })
    return run
  }
}

/**
 * Every `.env*` entry under `dir`, in any letter case (macOS opens `.ENV` as `.env`), that is not a
 * directory: files and symlinks, tracked or not,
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
      } else if (entry.name.toLowerCase().startsWith(".env")) {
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

/**
 * A throwaway root for HOME, TMPDIR, and the fresh copy. Removed when the Scope closes. A command can leave a folder in it
 * that cannot be removed, such as a read-only one: then the rest is removed, and a note names the root. No symlink is followed.
 */
const tempRoot = (notes: Array<string>) => Effect.acquireRelease(
  Effect.promise(async () => {
    // A short root under /tmp: macOS caps Unix socket paths at 104 bytes, and the name avoids
    // words such as "key" that tests can match in a path.
    const base = process.platform === "win32" ? tmpdir() : "/tmp"
    const root = await mkdtemp(join(realpathSync(base), "zkc-"))
    await mkdir(join(root, "home"))
    await mkdir(join(root, "tmp"))
    return root
  }),
  (root) =>
    Effect.promise(() =>
      rm(root, { recursive: true, force: true }).catch((cause) => {
        // It stops at the first part it cannot remove. `rm -rf` goes on, and does not follow a link at `root` either.
        const rest = spawnSync("/bin/rm", ["-rf", "--", root], { env: {}, stdio: "ignore" })
        if (rest.status !== 0) notes.push(`the temp folder ${root} was not removed: ${String(cause)}`)
      })
    )
)

const failIfNonZero = (step: StepResult, what: string) =>
  step.exitCode === 0
    ? Effect.void
    : Effect.fail(new Verdict_({ verdict: "fail", reason: step.exitCode === null ? `${what} \`${step.command}\` timed out` : `${what} \`${step.command}\` exited ${step.exitCode}` }))

type Step = "install" | "dev" | "test"

/** The command lists this kind runs, from the config or the defaults. A list the kind needs may not be empty. */
const commandsFor = (kind: Kind, config: RowConfig | undefined, inPlace: boolean) =>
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
        return yield* new CheckError({ reason: `"${step}" in the config is empty. Kind ${kind}${desktop ? " (desktop)" : ""} needs at least one ${step} command` })
      }
    }
    const requiredKeys = config?.requiredKeys ?? []
    if (kind === "central-service" && requiredKeys.length === 0) {
      return yield* new CheckError({ reason: `kind central-service needs "requiredKeys" in zero-key.json or the repos.json row config: the keys it must refuse to start without, for example ["DEEPGRAM_API_KEY"]` })
    }
    return { ...lists, desktop, requiredKeys }
  })


/** A row that repos.json excepts: never run, reported as `skipped` with the row's reason. */
export const skippedResult = (
  label: string,
  kind: Kind | undefined,
  reason: string,
  why: "exception" | "platform" = "exception"
): CheckResult => ({
  repo: label,
  kind: kind ?? null,
  mode: "fresh-copy",
  verdict: "skipped",
  reason: `${why}: ${reason}`,
  notes: [why === "exception" ? "not run: the repos.json row has an exception" : "not run: the repos.json row does not list this platform"],
  steps: [],
  outputTail: [],
  durationMs: 0
})

type Git = ReturnType<typeof gitRunner>

/**
 * The commit to check out in the copy of the local checkout `dir`: undefined for `head`, else the fetched
 * default branch. origin/HEAD first; a checkout with no origin/HEAD falls back to origin/main, then origin/master.
 */
const refCommit = (git: Git, dir: string, ref: Ref | undefined, notes: Array<string>, what: string) =>
  Effect.gen(function*() {
    if (ref !== "origin-default") return undefined
    for (const name of DEFAULT_BRANCH_REFS) {
      const sha = git(dir, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]).stdout.trim()
      if (sha) {
        notes.push(`${what}: checked ${name} at ${sha.slice(0, 12)}, not the local HEAD`)
        return sha
      }
    }
    return yield* new CheckError({ reason: `${dir} has no fetched default branch (origin/HEAD, origin/main or origin/master). Run \`git fetch origin\` there` })
  })

/** Move a fresh clone to `sha`, detached. */
const checkoutCommit = (git: Git, dest: string, sha: string, what: string) =>
  git(dest, ["checkout", "--quiet", "--detach", sha]).status === 0
    ? Effect.void
    : Effect.fail(new CheckError({ reason: `cannot check out ${sha.slice(0, 12)} in the copy of ${what}` }))

/**
 * Move a full clone of a local checkout to `sha`, detached. A clone of a shallow checkout ignores `--local`
 * and copies only the source's branches and HEAD, not its `origin/*` refs, so fetch `sha` from the source first.
 */
const checkoutFromSource = (git: Git, dest: string, sha: string, what: string) =>
  Effect.gen(function*() {
    if (git(dest, ["cat-file", "-e", `${sha}^{commit}`]).status !== 0) {
      const fetch = git(dest, ["fetch", "--quiet", "--no-tags", "origin", sha])
      if (fetch.status !== 0) return yield* new CheckError({ reason: `cannot copy ${sha.slice(0, 12)} of ${what}: ${fetch.stderr.trim()}` })
    }
    yield* checkoutCommit(git, dest, sha, what)
  })

/** A fresh copy: the dir that was cloned into, and the repo's subdir inside it. */
interface Copy {
  readonly scanRoot: string
  readonly subdir: string
  /** What was cloned, for messages. */
  readonly top: string
}

/** Clone the repo's git toplevel HEAD into `dest`. A project in a monorepo subdir works in the same subdir of the clone. */
const repoCopy = (git: Git, repoDir: string, dest: string, notes: Array<string>, ref: Ref | undefined) =>
  Effect.gen(function*() {
    if (git(repoDir, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() !== "true") {
      return yield* new CheckError({ reason: `${repoDir} is not a git repo. Commit it, or pass --in-place` })
    }
    const top = git(repoDir, ["rev-parse", "--show-toplevel"]).stdout.trim()
    if (!top) return yield* new CheckError({ reason: `cannot find the git toplevel of ${repoDir}` })
    const subdir = relative(realpathSync(top), realpathSync(repoDir))
    if (git(repoDir, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim()) notes.push("uncommitted changes are not in the fresh copy")
    const sha = yield* refCommit(git, top, ref, notes, "repo")
    const clone = git(dirname(dest), ["clone", "--quiet", "--local", "--no-hardlinks", top, dest])
    if (clone.status !== 0) return yield* new CheckError({ reason: `git clone failed: ${clone.stderr.trim()}` })
    if (sha) yield* checkoutFromSource(git, dest, sha, top)
    if (subdir.split(sep).includes("..") || isAbsolute(subdir)) return yield* new CheckError({ reason: `${repoDir} is outside its git toplevel ${top}` })
    if (subdir) notes.push(`monorepo: cloned ${top}, checking ${subdir}`)
    const copy: Copy = { scanRoot: dest, subdir, top }
    return copy
  })

/**
 * A fresh copy of a meta-workspace: clone the workspace repo's HEAD, then each member in its committed
 * `members.json` from the member's local checkout, then copy each declared input from the local checkout.
 * Members are shallow clones of HEAD (`--depth 1` over file://), so a member with a large history copies only its tree.
 */
const workspaceCopy = (git: Git, repoDir: string, workspace: WorkspaceCopy, dest: string, notes: Array<string>, ref: Ref | undefined) =>
  Effect.gen(function*() {
    if (!existsSync(workspace.root)) return yield* new CheckError({ reason: `workspace ${workspace.root} does not exist` })
    const wsRoot = realpathSync(workspace.root)
    if (git(wsRoot, ["rev-parse", "--show-toplevel"]).stdout.trim() !== wsRoot) {
      return yield* new CheckError({ reason: `workspace ${wsRoot} is not the toplevel of a git repo` })
    }
    const subdir = relative(wsRoot, realpathSync(repoDir))
    if (subdir.split(sep).includes("..") || isAbsolute(subdir)) return yield* new CheckError({ reason: `${repoDir} is outside its workspace ${wsRoot}` })
    if (git(wsRoot, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim()) notes.push("uncommitted changes in the workspace repo are not in the fresh copy")
    const wsSha = yield* refCommit(git, wsRoot, ref, notes, "workspace")
    const clone = git(dirname(dest), ["clone", "--quiet", "--local", "--no-hardlinks", wsRoot, dest])
    if (clone.status !== 0) return yield* new CheckError({ reason: `git clone of the workspace failed: ${clone.stderr.trim()}` })
    if (wsSha) yield* checkoutFromSource(git, dest, wsSha, wsRoot)

    const membersFile = join(dest, "members.json")
    if (!existsSync(membersFile)) return yield* new CheckError({ reason: `the workspace ${wsRoot} has no committed members.json` })
    const members = yield* Schema.decodeUnknownEffect(MembersFileJson)(readFileSync(membersFile, "utf8")).pipe(
      Effect.mapError((issue) => new CheckError({ reason: `invalid members.json in ${wsRoot}: ${issue.message}` }))
    )
    const cloned: Array<string> = []
    for (const member of members) {
      const source = join(wsRoot, member.dir)
      const target = join(dest, member.dir)
      if (!existsSync(source) || !statSync(source).isDirectory() || git(source, ["rev-parse", "--show-toplevel"]).stdout.trim() !== realpathSync(source)) {
        return yield* new CheckError({ reason: `workspace member ${member.dir} has no local git checkout at ${source}` })
      }
      if (existsSync(target)) return yield* new CheckError({ reason: `workspace member ${member.dir} is tracked in the workspace repo; it must be a separate repo` })
      if (git(source, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim()) notes.push(`uncommitted changes in member ${member.dir} are not in the fresh copy`)
      const sha = yield* refCommit(git, source, ref, notes, `member ${member.dir}`)
      const run = git(dest, ["clone", "--quiet", "--no-local", "--depth", "1", ...(sha ? ["--no-checkout"] : []), pathToFileURL(source).href, target])
      if (run.status !== 0) return yield* new CheckError({ reason: `git clone of member ${member.dir} failed: ${run.stderr.trim()}` })
      if (sha) {
        // A shallow clone holds only the source's HEAD. Fetch the default-branch commit, then check it out.
        const fetch = git(target, ["fetch", "--quiet", "--depth", "1", "origin", sha])
        if (fetch.status !== 0) return yield* new CheckError({ reason: `cannot copy ${sha.slice(0, 12)} of member ${member.dir}: ${fetch.stderr.trim()}` })
        yield* checkoutCommit(git, target, sha, `member ${member.dir}`)
      }
      cloned.push(member.dir)
    }
    notes.push(`workspace: cloned ${wsRoot} and its members (${cloned.join(", ")}) at ${ref === "origin-default" ? "the fetched default branch" : "HEAD"}${subdir ? `, checking ${subdir}` : ""}`)

    for (const input of workspace.inputs) {
      const source = join(wsRoot, input)
      if (!existsSync(source)) return yield* new CheckError({ reason: `declared workspace input ${input} is missing from ${wsRoot}` })
      if (lstatSync(source).isSymbolicLink()) return yield* new CheckError({ reason: `declared workspace input ${input} is a symlink; it must be a real file or dir` })
      cpSync(source, join(dest, input), { recursive: true, verbatimSymlinks: true })
    }
    if (workspace.inputs.length > 0) notes.push(`copied declared inputs from the local workspace checkout, not from git HEAD: ${workspace.inputs.join(", ")}`)
    const copy: Copy = { scanRoot: dest, subdir, top: wsRoot }
    return copy
  })

/**
 * Each part of the subdir must be a real directory in the copy, never a symlink, so the check cannot
 * load config or run commands outside the fresh copy.
 */
const realSubdir = (scanRoot: string, subdir: string, top: string) =>
  Effect.gen(function*() {
    const workDir = join(scanRoot, subdir)
    if (!existsSync(workDir)) return yield* new CheckError({ reason: `${subdir} is not in the committed HEAD of ${top}` })
    let at = scanRoot
    for (const part of subdir.split(sep).filter((p) => p.length > 0)) {
      at = join(at, part)
      const stat = lstatSync(at)
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return yield* new CheckError({ reason: `${subdir} is not a real directory in the committed HEAD of ${top}: ${relative(scanRoot, at)} is a symlink or a file` })
      }
    }
    const real = realpathSync(workDir)
    const realRoot = realpathSync(scanRoot)
    if (real !== realRoot && !real.startsWith(realRoot + sep)) {
      return yield* new CheckError({ reason: `${subdir} is not a real directory in the committed HEAD of ${top}: it resolves outside the clone` })
    }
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
    // A no-code repo needs no copy, and may not be a git repo. A committed zero-key.json could still name another kind.
    const rowKind = options.rowConfig?.kind ?? options.fallbackKind
    const earlyKind = options.kind ?? (rowKind === "no-code" && hasConfig(gitRunner({ PATH: host.path }), repoDir, options) ? undefined : rowKind)
    if (earlyKind === "no-code") {
      kind = earlyKind
      return noCode()
    }

    const root = yield* tempRoot(notes)
    const child = buildChildEnv(host, join(root, "home"), join(root, "tmp"), findNodes(host))
    notes.push(...child.notes)
    const env = child.env
    const git = gitRunner(env)

    // In place, the working tree is the source. In a fresh copy, only the cloned HEAD is.
    // A project in a monorepo subdir: clone the git toplevel, and work in the same subdir of the clone.
    let workDir = repoDir
    let scanRoot = repoDir
    let installDir = repoDir
    if (!options.inPlace) {
      const copy = options.workspace
        ? yield* workspaceCopy(git, repoDir, options.workspace, join(root, "repo"), notes, options.ref)
        : yield* repoCopy(git, repoDir, join(root, "repo"), notes, options.ref)
      scanRoot = copy.scanRoot
      workDir = join(scanRoot, copy.subdir)
      installDir = options.workspace ? scanRoot : workDir
      yield* realSubdir(scanRoot, copy.subdir, copy.top)
    }

    const fileConfig = yield* loadConfig(workDir)
    if (fileConfig && options.rowConfig) notes.push("config from the committed zero-key.json; the repos.json row config is not used")
    else if (options.rowConfig) notes.push("config from the repos.json row")
    const config: RowConfig | undefined = fileConfig ?? options.rowConfig
    const chosen = options.kind ?? config?.kind ?? options.fallbackKind
    if (!chosen) return yield* missingKind(repoDir)
    kind = chosen
    if (chosen === "no-code") return noCode()
    const commands = yield* commandsFor(chosen, config, options.inPlace)

    if (options.inPlace) {
      const envFiles = envEntries(scanRoot)
      if (envFiles.length > 0) {
        const more = envFiles.length > 10 ? ` and ${envFiles.length - 10} more` : ""
        return result("fail", `env files in the repo: ${envFiles.slice(0, 10).join(", ")}${more}. Run without --in-place`)
      }
      notes.push("in-place: no clone and no install")
    } else {
      deleteEnvEntries(scanRoot, "", notes)
    }

    const health = config?.health
    if (chosen === "app" && !commands.desktop && !health) {
      return yield* new CheckError({ reason: `kind app needs a health URL. Add "health": {"url": "http://localhost:<port>"} to zero-key.json or the repos.json row config` })
    }
    const healthUrl = health && URL.parse(health.url)
    if (health && (!healthUrl || !["http:", "https:"].includes(healthUrl.protocol))) {
      return yield* new CheckError({ reason: `the health URL ${JSON.stringify(health.url)} is not a valid http or https URL` })
    }
    const busy = health ? yield* probe(health.url) : undefined
    if (health && busy !== undefined && chosen !== "library-cli" && !commands.desktop) {
      return result("port-busy", `${health.url} already answers (HTTP ${busy}); not started, because something else serves it`)
    }
    if (health && healthUrl && chosen !== "library-cli" && !commands.desktop && (yield* portHeld(healthUrl))) {
      return result("port-busy", `the host and port of ${health.url} are held by another listener; not started, because something else serves it`)
    }

    if (!options.inPlace) {
      for (const command of commands.install) {
        const step = yield* runStep(command, installDir, env, log, STEP_TIMEOUT_MS)
        steps.push(step)
        yield* failIfNonZero(step, "install")
      }
      deleteEnvEntries(scanRoot, " after install", notes)
    }

    const runTests = Effect.gen(function*() {
      for (const command of commands.test) {
        const step = yield* runStep(command, workDir, env, log, STEP_TIMEOUT_MS)
        steps.push(step)
        yield* failIfNonZero(step, "test")
      }
      return commands.test.join(" && ")
    })

    /** Run every dev command but the last to its end. The last one is the start command. */
    const devSetup = Effect.gen(function*() {
      for (const command of commands.dev.slice(0, -1)) {
        const step = yield* runStep(command, workDir, env, log, STEP_TIMEOUT_MS)
        steps.push(step)
        yield* failIfNonZero(step, "dev")
      }
    })
    const startCommand = commands.dev.at(-1)!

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
        yield* devSetup
        const running = yield* start(startCommand, workDir, env, log)
        const deadline = Date.now() + timeoutMs
        let exitCode: number | undefined
        running.exit.then((code) => (exitCode = code))
        // An app can need longer than one short probe to answer. So one patient probe stays open beside the short ones,
        // and a 200 from either one counts, whenever it arrives.
        let healthy = false
        let patientOpen = false
        while (Date.now() < deadline) {
          if (!patientOpen) {
            patientOpen = true
            yield* probe(url, deadline - Date.now()).pipe(
              Effect.map((status) => {
                patientOpen = false
                if (status === 200) healthy = true
              }),
              Effect.forkScoped
            )
          }
          const status = yield* probe(url)
          if (status === 200 || healthy) return result("pass", `${url} answered HTTP 200`)
          if (exitCode !== undefined) {
            return result("fail", `\`${running.command}\` exited ${exitCode} before ${url} answered`)
          }
          yield* Effect.sleep(status === undefined ? 500 : 1000)
        }
        if (healthy) return result("pass", `${url} answered HTTP 200`)
        return result("fail", `${url} did not answer HTTP 200 within ${timeoutMs / 1000} s`)
      }
      case "central-service": {
        // The verdict never reads output. It compares a run with no keys to a run with fake keys.
        const windowMs = options.centralWindowMs ?? CENTRAL_WINDOW_MS
        const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
        yield* devSetup

        // Run 1: no keys. It must exit non-zero within the window.
        log.note("--- run 1: no keys")
        const run1 = yield* runStep(startCommand, workDir, env, log, windowMs)
        if (run1.exitCode === null) {
          return result("fail", `\`${startCommand}\` still ran after ${seconds(windowMs)} with no keys; it must fail fast`)
        }
        if (run1.exitCode === 0) return result("fail", `\`${startCommand}\` exited 0 with no keys; it must fail fast with a non-zero exit`)

        // Run 2: the same command with each required key set to a fake value. It must not fail the same way.
        const fakeEnv = { ...env, ...Object.fromEntries(commands.requiredKeys.map((key) => [key, `zkc-fake-${key}`])) }
        log.note(`--- run 2: fake ${commands.requiredKeys.join(", ")}`)
        const run2 = yield* runStep(startCommand, workDir, fakeEnv, log, windowMs)
        const run1Text = `exit ${run1.exitCode} after ${seconds(run1.durationMs)}`
        if (run2.exitCode === null) {
          return result("pass", `with no keys it failed fast (${run1Text}); with fake keys it still ran after ${seconds(windowMs)}`)
        }
        const longer = run2.durationMs >= run1.durationMs + CENTRAL_LONGER_RUN2_MS
        if (run2.exitCode !== run1.exitCode || longer) {
          return result("pass", `with no keys it failed fast (${run1Text}); with fake keys it got further (exit ${run2.exitCode} after ${seconds(run2.durationMs)})`)
        }
        return result(
          "fail",
          `it fails the same way with fake keys (no keys: ${run1Text}; fake keys: exit ${run2.exitCode} after ${seconds(run2.durationMs)}), so a missing key is not the cause`
        )
      }
    }
  })

  return Effect.scoped(program).pipe(
    Effect.catchTag("Verdict", (v) => Effect.succeed(result(v.verdict, v.reason))),
    Effect.catchTag("CheckError", (e) => Effect.succeed(result("error", e.reason))),
    Effect.catchTag("SpawnError", (e: SpawnError) => Effect.succeed(result("error", `cannot start \`${e.command}\`: ${String(e.cause)}`))),
    Effect.catchDefect((defect) => defect instanceof CheckError ? Effect.succeed(result("error", defect.reason)) : Effect.die(defect))
  )
}
