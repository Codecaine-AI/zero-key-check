#!/usr/bin/env bun
/**
 * zero-key-check [repo-dir] [--kind <kind>] [--in-place] [--audit <repos.json>] [--workspace <dir>] [--json]
 *
 * The one runner. It reads the caller's environment once, through Config, and only for PATH, HOME
 * and the toolchain locations. It is the only place that prints and sets the exit code.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Runtime from "effect/Runtime"
import * as Schema from "effect/Schema"
import { checkRepo, type CheckResult, type Ref, REFS, skippedResult } from "./check.ts"
import { bunDir, type Host } from "./env.ts"
import { exitCodeFor, formatResult, formatTable } from "./report.ts"
import { AuditFileJson, Kind, KINDS, runsOn } from "./schema.ts"

const USAGE = `zero-key-check [repo-dir] [options]

Run a repo with an empty env and no HOME secrets, and check it by its kind.

  repo-dir              The repo to check (default: .)
  --kind <kind>         ${KINDS.join(" | ")} (default: from zero-key.json)
  --in-place            Check the repo where it is: no fresh clone, no install
  --audit <repos.json>  Check each row of { rows: [{ repo, kind, config, exception, workspace }] },
                        repo relative to the workspace (an older { rows: [{ repo, kind }] } file works too)
  --workspace <dir>     The root that audit rows are relative to (default: ~/workspace)
  --ref <ref>           What a fresh copy checks out: head (default) or origin-default, the fetched
                        default branch (origin/HEAD). It never fetches; fetch first
  --json                Print a machine-readable result
  --central-window-ms <ms>  The central-service window per run (default 30000; for tests)
  -h, --help            Print this help

Exit: 0 all passed, 1 a check failed or could not run, 2 bad arguments, 3 only busy ports.`

class UsageError extends Data.TaggedError("UsageError")<{ readonly message: string }> {
  override readonly [Runtime.errorExitCode] = 2
}

/** The command already printed its result. */
class ExitWith extends Data.TaggedError("ExitWith")<{ readonly code: number }> {
  override readonly [Runtime.errorReported] = false
  override readonly [Runtime.errorExitCode] = this.code
}

interface Args {
  readonly repoDir: string
  readonly kind: string | undefined
  readonly inPlace: boolean
  readonly audit: string | undefined
  readonly workspace: string | undefined
  readonly json: boolean
  readonly ref: Ref | undefined
  readonly help: boolean
  readonly centralWindowMs: number | undefined
}

const parseArgs = (argv: ReadonlyArray<string>): Effect.Effect<Args, UsageError> =>
  Effect.gen(function*() {
    const positional: Array<string> = []
    let kind: string | undefined
    let audit: string | undefined
    let workspace: string | undefined
    let inPlace = false
    let json = false
    let ref: Ref | undefined
    let help = false
    let centralWindowMs: number | undefined
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!
      const value = () => {
        const next = argv[++i]
        return next === undefined || next.startsWith("--") ? undefined : next
      }
      switch (arg) {
        case "--kind": kind = value(); if (!kind) return yield* new UsageError({ message: "--kind needs a value" }); break
        case "--audit": audit = value(); if (!audit) return yield* new UsageError({ message: "--audit needs a file" }); break
        case "--workspace": workspace = value(); if (!workspace) return yield* new UsageError({ message: "--workspace needs a dir" }); break
        case "--central-window-ms": {
          const ms = Number(value())
          if (!Number.isInteger(ms) || ms <= 0) return yield* new UsageError({ message: "--central-window-ms needs a positive whole number of ms" })
          centralWindowMs = ms
          break
        }
        case "--ref": {
          const text = value()
          const found = REFS.find((r) => r === text)
          if (!found) return yield* new UsageError({ message: `--ref needs one of: ${REFS.join(", ")}` })
          ref = found
          break
        }
        case "--in-place": inPlace = true; break
        case "--json": json = true; break
        case "-h": case "--help": help = true; break
        default:
          if (arg.startsWith("-")) return yield* new UsageError({ message: `unknown option ${arg}` })
          positional.push(arg)
      }
    }
    if (ref === "origin-default" && inPlace) return yield* new UsageError({ message: "--ref origin-default needs a fresh copy; drop --in-place" })
    if (positional.length > 1) return yield* new UsageError({ message: `one repo-dir only, got: ${positional.join(" ")}` })
    return { repoDir: positional[0] ?? ".", kind, inPlace, audit, workspace, json, ref, help, centralWindowMs }
  })

const optional = (name: string) => Config.String(name).pipe(Config.option, Config.map(Option.getOrUndefined))

/** The caller's machine, read once. Only these names are read from the caller's environment. */
const readHost = Effect.gen(function*() {
  const values = yield* Config.all({
    path: Config.String("PATH").pipe(Config.withDefault("")),
    home: optional("HOME"),
    playwright: optional("PLAYWRIGHT_BROWSERS_PATH"),
    rustup: optional("RUSTUP_HOME"),
    cargo: optional("CARGO_HOME")
  })
  const host: Host = {
    path: values.path,
    home: values.home ?? homedir(),
    platform: process.platform,
    playwrightBrowsersPath: values.playwright,
    rustupHome: values.rustup,
    cargoHome: values.cargo,
    runtimeDir: bunDir(process.execPath)
  }
  return host
})

const decodeKind = (text: string | undefined) =>
  text === undefined
    ? Effect.succeed(undefined)
    : Schema.decodeUnknownEffect(Kind)(text).pipe(
      Effect.mapError(() => new UsageError({ message: `unknown kind "${text}". Use one of: ${KINDS.join(", ")}` }))
    )

const program = Effect.gen(function*() {
  const args = yield* parseArgs(process.argv.slice(2))
  if (args.help) return yield* Console.log(USAGE)
  const kind = yield* decodeKind(args.kind)
  const host = yield* readHost
  const windowOption = {
    ...(args.centralWindowMs === undefined ? {} : { centralWindowMs: args.centralWindowMs }),
    ...(args.ref === undefined ? {} : { ref: args.ref })
  }
  const say = (text: string) => (args.json ? Effect.void : Console.log(text))

  let results: Array<CheckResult>
  if (args.audit) {
    const file = resolve(args.audit)
    const text = yield* Effect.try({ try: () => readFileSync(file, "utf8"), catch: () => new UsageError({ message: `cannot read ${file}` }) })
    const audit = yield* Schema.decodeUnknownEffect(AuditFileJson)(text).pipe(
      Effect.mapError((issue) => new UsageError({ message: `invalid audit file ${file}: ${issue.message}` }))
    )
    const workspace = resolve(args.workspace ?? join(host.home, "workspace"))
    results = []
    for (const row of audit.rows) {
      const result = row.exception
        ? skippedResult(row.repo, row.config?.kind ?? row.kind, row.exception.reason)
        : !runsOn(row, process.platform)
        ? skippedResult(row.repo, row.config?.kind ?? row.kind, `runs only on ${(row.platforms ?? []).join(", ")}`, "platform")
        : yield* checkRepo(host, {
          repoDir: join(workspace, row.repo),
          kind: undefined,
          fallbackKind: row.kind ?? kind,
          rowConfig: row.config,
          workspace: row.workspace && { root: join(workspace, row.workspace.root), inputs: row.workspace.inputs ?? [] },
          inPlace: args.inPlace,
          label: row.repo,
          ...windowOption
        })
      const noted = row.vendorKeys
        ? { ...result, notes: [...result.notes, `allowed vendor keys: ${row.vendorKeys.keys.join(", ")} (${row.vendorKeys.reason})`] }
        : result
      results.push(noted)
      yield* say(formatResult(noted))
    }
    yield* say(`\n${formatTable(results)}`)
    if (args.json) yield* Console.log(JSON.stringify({ results }, null, 2))
  } else {
    const result = yield* checkRepo(host, { repoDir: args.repoDir, kind, inPlace: args.inPlace, ...windowOption })
    results = [result]
    yield* say(formatResult(result))
    if (args.json) yield* Console.log(JSON.stringify(result, null, 2))
  }
  const code = exitCodeFor(results)
  if (code !== 0) return yield* new ExitWith({ code })
})

const report = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.void
  const error = Cause.squash(cause)
  if (error instanceof ExitWith) return Effect.void
  if (error instanceof UsageError) return Console.error(`zero-key-check: ${error.message}\n\n${USAGE}`)
  return Console.error(`zero-key-check: ${error instanceof Error ? error.message : String(error)}`)
}

program.pipe(Effect.tapCause(report), BunRuntime.runMain({ disableErrorReporting: true }))
