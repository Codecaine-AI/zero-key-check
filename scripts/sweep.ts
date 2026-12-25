#!/usr/bin/env bun
/**
 * bun scripts/sweep.ts --out <dir> [--repos <repos.json>] [--workspace <dir>] [--dry-run]
 *
 * The weekly sweep. It runs the audit on repos.json, writes the JSON result to <dir>, and opens,
 * updates or closes the one GitHub issue "Zero-key sweep: failing repos". gh runs with the caller's
 * environment and auth. Only the checked repos run with the empty environment (the audit does that).
 *
 * Before the audit, it fetches origin and its default branch in each row's checkout (for a workspace row: the
 * workspace repo, then each member that the fetched members.json names), with the caller's environment, and the audit checks the fetched default branch (`--ref origin-default`).
 * It never changes, pulls or resets a local checkout. A row whose fetch fails, or whose fetched members.json
 * names a member with no local checkout, is not audited: it reports `error`.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as Cause from "effect/Cause"
import * as Console from "effect/Console"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Runtime from "effect/Runtime"
import * as Schema from "effect/Schema"
import { DEFAULT_BRANCH_REFS } from "../src/check.ts"
import { type AuditRow, AuditFileJson, MembersFileJson, runsOn } from "../src/schema.ts"
import { AuditOutputJson, decideAction, type ExistingIssue, ISSUE_REPO, ISSUE_TITLE } from "../src/sweep.ts"

const ROOT = join(import.meta.dir, "..")
const CLI = join(ROOT, "src", "cli.ts")

const USAGE = `bun scripts/sweep.ts --out <dir> [--repos <repos.json>] [--workspace <dir>] [--dry-run]

  --out <dir>          Where to write the audit result (sweep-<time>.json and latest.json)
  --repos <file>       The repo list (default: repos.json in this repo)
  --workspace <dir>    The root that rows are relative to (default: ~/workspace)
  --dry-run            Print the issue action and body; do not call gh`

class UsageError extends Data.TaggedError("UsageError")<{ readonly message: string }> {
  override readonly [Runtime.errorExitCode] = 2
}
class SweepError extends Data.TaggedError("SweepError")<{ readonly message: string }> {}

interface Args {
  readonly out: string
  readonly repos: string
  readonly workspace: string | undefined
  readonly dryRun: boolean
}

const parseArgs = (argv: ReadonlyArray<string>): Effect.Effect<Args, UsageError> =>
  Effect.gen(function*() {
    let out: string | undefined
    let repos = join(ROOT, "repos.json")
    let workspace: string | undefined
    let dryRun = false
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!
      const value = () => {
        const next = argv[++i]
        if (next === undefined || next.startsWith("--")) return undefined
        return next
      }
      switch (arg) {
        case "--out": out = value(); break
        case "--repos": repos = value() ?? ""; break
        case "--workspace": workspace = value(); if (!workspace) return yield* new UsageError({ message: "--workspace needs a dir" }); break
        case "--dry-run": dryRun = true; break
        default: return yield* new UsageError({ message: `unknown argument ${arg}` })
      }
    }
    if (!out) return yield* new UsageError({ message: "--out <dir> is required" })
    if (!repos) return yield* new UsageError({ message: "--repos needs a file" })
    return { out: resolve(out), repos: resolve(repos), workspace: workspace && resolve(workspace), dryRun }
  })

/** Run git in `dir` and wait for it. A git that a signal ended gave no answer, so it throws, as one that cannot start does. */
const gitSync = (dir: string, ...args: ReadonlyArray<string>) => {
  const run = Bun.spawnSync(["git", "-C", dir, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  if (run.exitCode === null) throw new Error(`git ${args[0]} did not finish in ${dir}: ${run.signalCode}`)
  return { exitCode: run.exitCode, stdout: run.stdout.toString() }
}

/** The commit of `dir`'s fetched default branch: the same ref the audit's `--ref origin-default` resolves. */
const fetchedDefault = (dir: string): string | undefined => {
  for (const name of DEFAULT_BRANCH_REFS) {
    const run = gitSync(dir, "rev-parse", "--verify", "--quiet", `${name}^{commit}`)
    const sha = run.stdout.trim()
    if (run.exitCode === 0 && sha) return sha
  }
  return undefined
}

/** The members in `members.json` at the fetched default branch of the workspace root. Empty when there is no such file or it is invalid; the audit reports that. */
const fetchedMembers = (root: string): ReadonlyArray<{ readonly dir: string }> => {
  const sha = fetchedDefault(root)
  if (!sha) return []
  const show = gitSync(root, "show", `${sha}:members.json`)
  if (show.exitCode !== 0) return []
  const members = Schema.decodeUnknownOption(MembersFileJson)(show.stdout)
  return members._tag === "Some" ? members.value : []
}

/** True when `dir` is the toplevel of its own git checkout. */
const isCheckout = (dir: string) => {
  if (!existsSync(dir)) return false
  const run = gitSync(dir, "rev-parse", "--show-toplevel")
  return run.exitCode === 0 && run.stdout.trim() === realpathSync(dir)
}

/** True when `dir` is in a git checkout that has an `origin` remote. */
const hasOrigin = (dir: string) =>
  existsSync(dir) && gitSync(dir, "remote", "get-url", "origin").exitCode === 0

/** Run git in `dir` with the caller's environment. */
const gitIn = async (dir: string, ...args: ReadonlyArray<string>) => {
  const child = Bun.spawn(["git", "-C", dir, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { stdout, exitCode, last: stderr.trim().split("\n").at(-1) ?? "" }
}

/**
 * Fetch origin in `dir`, then its default branch by name, and point origin/HEAD at that branch. A plain fetch is not enough:
 * it never moves origin/HEAD, and a single-branch clone fetches only the branch it was made from. The reason on failure, else undefined.
 */
const fetchOrigin = (dir: string) =>
  Effect.promise(async () => {
    const failed = (what: string, run: { readonly exitCode: number; readonly last: string }) =>
      `${what} failed in ${dir} (exit ${run.exitCode})${run.last ? `: ${run.last}` : ""}`
    const plain = await gitIn(dir, "fetch", "--quiet", "origin")
    const remote = await gitIn(dir, "ls-remote", "--symref", "origin", "HEAD")
    const branch = /^ref: refs\/heads\/([^\t\n]+)\tHEAD$/m.exec(remote.stdout)?.[1]
    if (branch === undefined) {
      if (plain.exitCode !== 0) return failed("git fetch origin", plain)
      if (remote.exitCode !== 0) return failed("git ls-remote origin", remote)
      // Origin names no default branch, such as a detached HEAD: let git guess it, else origin/HEAD stays as it is.
      await gitIn(dir, "remote", "set-head", "origin", "--auto")
      // The guess can land on an old ref that this fetch did not update, so the audit's commit must be the one origin reports.
      const reported = /^([0-9a-f]+)\tHEAD$/m.exec(remote.stdout)?.[1]
      return reported === undefined || reported === fetchedDefault(dir)
        ? undefined
        : `origin names no default branch, and the fetched default branch of ${dir} is not at the HEAD of origin (${reported.slice(0, 12)})`
    }
    // The plain fetch can fail only because the clone's one branch is gone, so the fetch by name decides.
    const named = await gitIn(dir, "fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`)
    if (named.exitCode !== 0) return failed("git fetch origin", named)
    const head = await gitIn(dir, "remote", "set-head", "origin", branch)
    return head.exitCode === 0 ? undefined : failed(`git remote set-head origin ${branch}`, head)
  }).pipe(Effect.catchDefect((cause) => Effect.succeed(`git fetch origin failed in ${dir}: ${String(cause)}`)))

/**
 * Fetch each local checkout that a row's fresh copy is cloned from, once per dir (`fetched` caches the result).
 * A workspace row fetches the workspace root first, then each member that the FETCHED `members.json` names,
 * so the sweep refreshes the same members the audit copies. The reason the row cannot be audited, else undefined.
 */
const refreshRow = (row: AuditRow, workspace: string, fetched: Map<string, string | undefined>) =>
  Effect.gen(function*() {
    // A no-code row can be a plain folder. It needs a fetch only when it has an origin: its fetched zero-key.json can name another kind.
    if ((row.config?.kind ?? row.kind) === "no-code" && !hasOrigin(join(workspace, row.repo))) return undefined
    const once = (dir: string) =>
      Effect.gen(function*() {
        if (!fetched.has(dir)) fetched.set(dir, yield* fetchOrigin(dir))
        return fetched.get(dir)
      })
    if (!row.workspace) return yield* once(join(workspace, row.repo))
    const root = join(workspace, row.workspace.root)
    const rootFailure = yield* once(root)
    if (rootFailure !== undefined) return rootFailure
    for (const member of fetchedMembers(root)) {
      const dir = join(root, member.dir)
      if (!isCheckout(dir)) return `workspace member ${member.dir} is named in the fetched members.json of ${root} but has no local git checkout at ${dir}`
      const failure = yield* once(dir)
      if (failure !== undefined) return failure
    }
    return undefined
  }).pipe(Effect.catchDefect((cause) => Effect.succeed(`the refresh of ${row.repo} failed: ${String(cause)}`)))

/** The result of a row the sweep did not audit, because its refresh failed. The same shape as a CheckResult. */
const fetchErrorResult = (row: AuditRow, reason: string) => ({
  repo: row.repo,
  kind: row.config?.kind ?? row.kind ?? null,
  mode: "fresh-copy" as const,
  verdict: "error" as const,
  reason,
  notes: ["not audited: the refresh before the audit failed"],
  steps: [],
  outputTail: [],
  durationMs: 0
})

/** Run a command with the caller's environment; stderr goes to ours. */
const run = (argv: ReadonlyArray<string>, stdin?: string) =>
  Effect.tryPromise({
    try: async () => {
      const child = Bun.spawn([...argv], { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "inherit" })
      const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
      return { stdout, exitCode }
    },
    catch: (cause) => new SweepError({ message: `cannot run ${argv[0]}: ${String(cause)}` })
  })

const gh = (args: ReadonlyArray<string>, stdin?: string) =>
  run(["gh", ...args], stdin).pipe(
    Effect.flatMap((r) => r.exitCode === 0 ? Effect.succeed(r.stdout) : Effect.fail(new SweepError({ message: `gh ${args.slice(0, 2).join(" ")} exited ${r.exitCode}` })))
  )

const IssueList = Schema.fromJsonString(Schema.Array(Schema.Struct({
  number: Schema.Number,
  state: Schema.Literals(["OPEN", "CLOSED"]),
  title: Schema.String
})))

const findIssues = gh(["issue", "list", "-R", ISSUE_REPO, "--state", "all", "--limit", "50", "--search", `"${ISSUE_TITLE}" in:title`, "--json", "number,state,title"]).pipe(
  Effect.flatMap((text) => Schema.decodeUnknownEffect(IssueList)(text)),
  Effect.map((issues) => issues.filter((issue) => issue.title === ISSUE_TITLE).map((issue): ExistingIssue => ({ number: issue.number, state: issue.state }))),
  Effect.mapError((e) => e instanceof SweepError ? e : new SweepError({ message: `cannot read the gh issue list: ${e.message}` }))
)

/** Write the file whole or not at all: a temp file in the same dir, then a rename. */
const writeAtomic = (file: string, text: string) =>
  Effect.try({
    try: () => {
      const temp = `${file}.${process.pid}.tmp`
      writeFileSync(temp, text)
      renameSync(temp, file)
    },
    catch: (cause) => new SweepError({ message: `cannot write ${file}: ${String(cause)}` })
  })

const incomplete = (n: number) =>
  `the run was incomplete: no failing rows, but ${n} row(s) were not checked (port-busy); the issue state stays as it is`

const program = Effect.gen(function*() {
  if (process.argv.includes("-h") || process.argv.includes("--help")) return yield* Console.log(USAGE)
  const args = yield* parseArgs(process.argv.slice(2))
  const ranAt = new Date().toISOString()

  // Refresh each checkout's origin refs, once per dir. Exception and other-platform rows clone nothing; the audit reports
  // them skipped.
  const list = yield* Effect.try({ try: () => readFileSync(args.repos, "utf8"), catch: () => new SweepError({ message: `cannot read ${args.repos}` }) }).pipe(
    Effect.flatMap((text) => Schema.decodeUnknownEffect(AuditFileJson)(text)),
    Effect.mapError((e) => e instanceof SweepError ? e : new SweepError({ message: `invalid repo list ${args.repos}: ${e.message}` }))
  )
  const workspace = args.workspace ?? join(homedir(), "workspace")
  const fetched = new Map<string, string | undefined>()
  const fetchErrors = new Map<number, string>()
  for (const [index, row] of list.rows.entries()) {
    if (row.exception || !runsOn(row, process.platform)) continue
    const failure = yield* refreshRow(row, workspace, fetched)
    if (failure !== undefined) fetchErrors.set(index, failure)
  }
  for (const reason of new Set(fetchErrors.values())) yield* Console.error(`sweep: ${reason}`)

  // Audit only the rows whose fetch worked, at the fetched default branch.
  const temp = mkdtempSync(join(tmpdir(), "zks-"))
  const auditFile = join(temp, "repos.json")
  writeFileSync(auditFile, JSON.stringify({ rows: list.rows.filter((_, index) => !fetchErrors.has(index)) }))
  const audit = yield* run([process.execPath, CLI, "--audit", auditFile, "--ref", "origin-default", "--json", "--workspace", workspace]).pipe(
    Effect.ensuring(Effect.sync(() => rmSync(temp, { recursive: true, force: true })))
  )
  // The audit exits 0 (all pass), 1 (a row failed) or 3 (only busy ports). Anything else means it did not run.
  if (![0, 1, 3].includes(audit.exitCode)) return yield* new SweepError({ message: `the audit exited ${audit.exitCode}; no result` })
  const audited = yield* Schema.decodeUnknownEffect(AuditOutputJson)(audit.stdout).pipe(
    Effect.mapError((issue) => new SweepError({ message: `the audit printed no valid JSON result: ${issue.message}` }))
  )
  // Put the fetch-error rows back in list order.
  const auditedFull = (JSON.parse(audit.stdout) as { results: ReadonlyArray<unknown> }).results
  const merge = <A,>(results: ReadonlyArray<A>, error: (row: AuditRow, reason: string) => A): Array<A> => {
    const queue = [...results]
    return list.rows.map((row, index) => {
      const reason = fetchErrors.get(index)
      return reason === undefined ? queue.shift()! : error(row, reason)
    })
  }
  const output = { results: merge(audited.results, fetchErrorResult) }

  yield* Effect.try({ try: () => mkdirSync(args.out, { recursive: true }), catch: () => new SweepError({ message: `cannot make ${args.out}` }) })
  const json = JSON.stringify({ ranAt, repos: args.repos, results: merge(auditedFull, fetchErrorResult) }, null, 2)
  const file = join(args.out, `sweep-${ranAt.replace(/[:.]/g, "-")}.json`)
  yield* writeAtomic(file, json)
  yield* writeAtomic(join(args.out, "latest.json"), json)
  yield* Console.log(`wrote ${file}`)

  // The issue is public: show home paths as ~.
  const home = homedir()
  const tidy = (text: string) => text.split(home).join("~")
  const rows = output.results.map((row) => ({ ...row, reason: tidy(row.reason), outputTail: row.outputTail.map(tidy) }))
  const existing = args.dryRun ? [] : yield* findIssues
  const action = decideAction(rows, existing, ranAt)
  if (args.dryRun) {
    yield* Console.log(
      action._tag === "Nothing"
        ? `dry run: no failing rows; a real run closes an open "${ISSUE_TITLE}" issue, if one exists`
        : action._tag === "Incomplete"
        ? incomplete(action.notChecked.length)
        : `dry run: a real run opens or updates the issue "${ISSUE_TITLE}" with this body (gh was not called)`
    )
    if (action._tag === "Create") yield* Console.log(`\n${action.body}`)
    return
  }
  switch (action._tag) {
    case "Create": {
      const url = yield* gh(["issue", "create", "-R", ISSUE_REPO, "--title", ISSUE_TITLE, "--body-file", "-"], action.body)
      return yield* Console.log(`opened ${url.trim()}`)
    }
    case "Update": {
      if (action.reopen) yield* gh(["issue", "reopen", String(action.number), "-R", ISSUE_REPO])
      yield* gh(["issue", "edit", String(action.number), "-R", ISSUE_REPO, "--body-file", "-"], action.body)
      return yield* Console.log(`${action.reopen ? "reopened and updated" : "updated"} issue #${action.number}`)
    }
    case "Close": {
      yield* gh(["issue", "close", String(action.number), "-R", ISSUE_REPO, "--comment", action.comment])
      return yield* Console.log(`closed issue #${action.number}: no failing rows`)
    }
    case "Incomplete":
      return yield* Console.log(incomplete(action.notChecked.length))
    case "Nothing":
      return yield* Console.log("no failing rows and no open sweep issue")
  }
})

const report = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.void
  const error = Cause.squash(cause)
  if (error instanceof UsageError) return Console.error(`sweep: ${error.message}\n\n${USAGE}`)
  return Console.error(`sweep: ${error instanceof Error ? error.message : String(error)}`)
}

program.pipe(Effect.tapCause(report), BunRuntime.runMain({ disableErrorReporting: true }))
