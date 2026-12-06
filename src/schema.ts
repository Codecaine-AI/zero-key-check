/**
 * The shapes that enter from outside: `zero-key.json`, repos.json (or an audit file), `members.json`, and the `--kind` flag.
 * Each is decoded once here, and the rest of the tool trusts the decoded type.
 */
import { Schema } from "effect"

/** What a repo is, and so which check it gets. */
export const Kind = Schema.Literals(["app", "library-cli", "central-service", "no-code"])
export type Kind = typeof Kind.Type
export const KINDS: ReadonlyArray<Kind> = ["app", "library-cli", "central-service", "no-code"]

/** One shell command. A blank one is a config error. */
const Command = Schema.String.check(Schema.isPattern(/\S/))
/** A list of commands. Each kind decides which lists must be non-empty (check.ts `commandsFor`). */
const Commands = Schema.Array(Command)

/** The fields of `zero-key.json` other than `kind`. A repos.json row's `config` holds the same fields. */
const configFields = {
  install: Schema.optional(Commands),
  dev: Schema.optional(Commands),
  test: Schema.optional(Commands),
  health: Schema.optional(
    Schema.Struct({
      url: Schema.String,
      timeoutSec: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0)))
    })
  ),
  /** The env names a central service refuses to start without. Required for kind central-service. */
  requiredKeys: Schema.optional(Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)))),
  desktop: Schema.optional(Schema.Boolean)
}

/** `zero-key.json` at a repo root. */
export const ZeroKeyConfig = Schema.Struct({ kind: Kind, ...configFields })
export type ZeroKeyConfig = typeof ZeroKeyConfig.Type

/** A repos.json row's `config`: the fields of `zero-key.json`, with `kind` optional. */
export const RowConfig = Schema.Struct({ kind: Schema.optional(Kind), ...configFields })
export type RowConfig = typeof RowConfig.Type

/** A path relative to a root that stays inside it: no absolute path and no `..` part. */
const InsidePath = Schema.String.check(Schema.isPattern(/^(?!\/)(?!.*(^|\/)\.\.(\/|$)).+$/))

/**
 * A meta-workspace whose members are separate git repos, ignored by the workspace repo.
 * The check copies the workspace HEAD, then each member's HEAD, then each declared input, and runs in the row's subdir.
 */
export const WorkspaceSpec = Schema.Struct({
  /** The workspace repo, relative to the workspace root that rows are relative to. It holds `members.json`. */
  root: InsidePath,
  /** Ignored paths in the local workspace checkout to copy into the fresh copy, for example `.mirror`. */
  inputs: Schema.optional(Schema.Array(InsidePath))
})
export type WorkspaceSpec = typeof WorkspaceSpec.Type

/** `members.json` at a meta-workspace root: the member repos, each a dir relative to that root. */
export const MembersFile = Schema.Array(Schema.Struct({ dir: InsidePath }))
export const MembersFileJson = Schema.fromJsonString(MembersFile)

/**
 * One row of repos.json or of an older audit file. Extra fields are allowed and ignored.
 * A committed `zero-key.json` in the repo wins over `config`. The kind comes from `zero-key.json`,
 * then `config.kind`, then `kind`. An `exception` row is never run and reports `skipped` with its reason.
 * `vendorKeys` names vendor keys that an app may still read, each with its reason. The row still runs.
 * The check reads no source, so this field only records the decision and adds a note to the result.
 */
export const AuditRow = Schema.Struct({
  repo: Schema.String,
  kind: Schema.optional(Kind),
  config: Schema.optional(RowConfig),
  exception: Schema.optional(Schema.Struct({ reason: Schema.String.check(Schema.isPattern(/\S/)) })),
  /** The OS platforms (Node `process.platform`) the repo runs on. On any other platform the row reports `skipped`. */
  platforms: Schema.optional(Schema.Array(Schema.Literals(["darwin", "linux", "win32"]))),
  vendorKeys: Schema.optional(Schema.Struct({
    keys: Schema.Array(Schema.String.check(Schema.isPattern(/\S/))),
    reason: Schema.String.check(Schema.isPattern(/\S/))
  })),
  workspace: Schema.optional(WorkspaceSpec)
})
export type AuditRow = typeof AuditRow.Type

/** repos.json, or an audit file: `{ rows: [{ repo, kind, ... }] }`, with `repo` relative to the workspace root. */
export const AuditFile = Schema.Struct({ rows: Schema.Array(AuditRow) })
export type AuditFile = typeof AuditFile.Type

export const ZeroKeyConfigJson = Schema.fromJsonString(ZeroKeyConfig)
export const AuditFileJson = Schema.fromJsonString(AuditFile)

/** Whether a row runs on `platform`. A row with no `platforms` runs everywhere. The audit and the sweep share it. */
export const runsOn = (row: AuditRow, platform: string): boolean =>
  !row.platforms || (row.platforms as ReadonlyArray<string>).includes(platform)
