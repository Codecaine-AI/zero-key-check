#!/usr/bin/env bun
/**
 * bun scripts/sweep.ts --out <dir> [--repos <repos.json>] [--workspace <dir>] [--dry-run]
 *
 * The weekly sweep. It runs the audit on repos.json, writes the JSON result to <dir>, and opens,
 * updates or closes the one GitHub issue "Zero-key sweep: failing repos". gh runs with the caller's
 * environment and auth. Only the checked repos run with the empty environment (the audit does that).
 *
 * Before the audit, it runs `git fetch --quiet origin` in each row's checkout (and each workspace member),
 * with the caller's environment, and the audit checks the fetched default branch (`--ref origin-default`).
 * It never changes, pulls or resets a local checkout. A row whose fetch fails is not audited: it reports `error`.
 */
import { BunRuntime } from "@effect/platform-bun"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Cause, Console, Data, Effect, Runtime, Schema } from "effect"
import { type AuditRow, AuditFileJson, MembersFileJson } from "../src/schema.ts"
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
        case "--workspace": workspace = value(); break
        case "--dry-run": dryRun = true; break
        default: return yield* new UsageError({ message: `unknown argument ${arg}` })
      }
    }
    if (!out) return yield* new UsageError({ message: "--out <dir> is required" })
    if (!repos) return yield* new UsageError({ message: "--repos needs a file" })
    return { out: resolve(out), repos: resolve(repos), workspace: workspace && resolve(workspace), dryRun }
  })

/** The local checkouts a row's fresh copy is cloned from: the repo, or the workspace repo and each member. */
const rowCheckouts = (row: AuditRow, workspace: string): ReadonlyArray<string> => {
  if (!row.workspace) return [join(workspace, row.repo)]
  const root = join(workspace, row.workspace.root)
  const membersFile = join(root, "members.json")
  if (!existsSync(membersFile)) return [root]
  const members = Schema.decodeUnknownOption(MembersFileJson)(readFileSync(membersFile, "utf8"))
  return [root, ...(members._tag === "Some" ? members.value.map((m) => join(root, m.dir)) : [])]
}

/** `git fetch --quiet origin` in `dir` with the caller's environment. The reason on failure, else undefined. */
const fetchOrigin = (dir: string) =>
  Effect.promise(async () => {
    const child = Bun.spawn(["git", "-C", dir, "fetch", "--quiet", "origin"], { stdin: "ignore", stdout: "ignore", stderr: "pipe" })
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
    if (exitCode === 0) return undefined
    const last = stderr.trim().split("\n").at(-1) ?? ""
    return `git fetch origin failed in ${dir} (exit ${exitCode})${last ? `: ${last}` : ""}`
  }).pipe(Effect.catchDefect((cause) => Effect.succeed(`git fetch origin failed in ${dir}: ${String(cause)}`)))

/** The result of a row the sweep did not audit, because its fetch failed. The same shape as a CheckResult. */
const fetchErrorResult = (row: AuditRow, reason: string) => ({
  repo: row.repo,
  kind: row.config?.kind ?? row.kind ?? null,
  mode: "fresh-copy" as const,
  verdict: "error" as const,
  reason,
  notes: ["not audited: the fetch before the audit failed"],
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

  // Refresh each checkout's origin refs, once per dir. Exception and no-code rows clone nothing.
  const list = yield* Effect.try({ try: () => readFileSync(args.repos, "utf8"), catch: () => new SweepError({ message: `cannot read ${args.repos}` }) }).pipe(
    Effect.flatMap((text) => Schema.decodeUnknownEffect(AuditFileJson)(text)),
    Effect.mapError((e) => e instanceof SweepError ? e : new SweepError({ message: `invalid repo list ${args.repos}: ${e.message}` }))
  )
  const workspace = args.workspace ?? join(homedir(), "workspace")
  const fetched = new Map<string, string | undefined>()
  const fetchErrors = new Map<number, string>()
  for (const [index, row] of list.rows.entries()) {
    if (row.exception || (row.config?.kind ?? row.kind) === "no-code") continue
    for (const dir of rowCheckouts(row, workspace)) {
      if (!fetched.has(dir)) fetched.set(dir, yield* fetchOrigin(dir))
      const failure = fetched.get(dir)
      if (failure !== undefined) {
        fetchErrors.set(index, failure)
        break
      }
    }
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
    if (action._tag === "Create" || action._tag === "Update") yield* Console.log(`\n${action.body}`)
    if (action._tag === "Close") yield* Console.log(`\n${action.comment}`)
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
