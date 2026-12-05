/**
 * The shapes that enter from outside: `zero-key.json`, the audit file, and the `--kind` flag.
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

/** `zero-key.json` at a repo root. */
export const ZeroKeyConfig = Schema.Struct({
  kind: Kind,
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
})
export type ZeroKeyConfig = typeof ZeroKeyConfig.Type

/** One row of an audit file. Extra fields are allowed and ignored. */
export const AuditRow = Schema.Struct({
  repo: Schema.String,
  kind: Schema.optional(Kind)
})

/** An audit file: `{ rows: [{ repo, kind, ... }] }`, with `repo` relative to the workspace root. */
export const AuditFile = Schema.Struct({ rows: Schema.Array(AuditRow) })
export type AuditFile = typeof AuditFile.Type

export const ZeroKeyConfigJson = Schema.fromJsonString(ZeroKeyConfig)
export const AuditFileJson = Schema.fromJsonString(AuditFile)
