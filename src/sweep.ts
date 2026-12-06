/**
 * The pure part of the weekly sweep: which rows go in the issue, the issue body, and what to do
 * with the one sweep issue. scripts/sweep.ts runs the audit and calls gh.
 */
import { Schema } from "effect"

export const ISSUE_TITLE = "Zero-key sweep: failing repos"
export const ISSUE_REPO = "Codecaine-AI/zero-key-check"

/** The fields of a CheckResult that the sweep reads, decoded from `zero-key-check --audit --json`. */
const SweepRow = Schema.Struct({
  repo: Schema.String,
  kind: Schema.NullOr(Schema.String),
  verdict: Schema.Literals(["pass", "fail", "port-busy", "error", "skipped"]),
  reason: Schema.String,
  outputTail: Schema.Array(Schema.String)
})
export type SweepRow = typeof SweepRow.Type
export const AuditOutputJson = Schema.fromJsonString(Schema.Struct({ results: Schema.Array(SweepRow) }))

/** The rows the issue lists: each fail and each error. */
export const failingRows = (rows: ReadonlyArray<SweepRow>): ReadonlyArray<SweepRow> =>
  rows.filter((row) => row.verdict === "fail" || row.verdict === "error")

/** The rows the audit did not check: a busy port stopped it. Such a run is incomplete. */
export const notCheckedRows = (rows: ReadonlyArray<SweepRow>): ReadonlyArray<SweepRow> =>
  rows.filter((row) => row.verdict === "port-busy")

const cell = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim()
  const cut = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
  return cut.replace(/\|/g, "\\|").replace(/`/g, "'")
}

/** The last non-blank line of output, on one line. */
export const lastLine = (tail: ReadonlyArray<string>): string => [...tail].reverse().find((line) => line.trim().length > 0) ?? ""

const count = (rows: ReadonlyArray<SweepRow>, verdict: SweepRow["verdict"]) => rows.filter((r) => r.verdict === verdict).length

const notCheckedSection = (rows: ReadonlyArray<SweepRow>): ReadonlyArray<string> => {
  const notChecked = notCheckedRows(rows)
  if (notChecked.length === 0) return []
  return [
    "Not checked (this run is incomplete for these rows):",
    "",
    "| repo | verdict | reason |",
    "|---|---|---|",
    ...notChecked.map((row) => `| ${cell(row.repo, 80)} | ${row.verdict} | ${cell(row.reason, 200)} |`),
    ""
  ]
}

export const issueBody = (rows: ReadonlyArray<SweepRow>, ranAt: string): string => {
  const failing = failingRows(rows)
  const lines = [
    `The weekly zero-key sweep found ${failing.length} failing or error row(s) in repos.json.`,
    "",
    `Run: ${ranAt}. Totals: ${count(rows, "pass")} pass, ${count(rows, "fail")} fail, ${count(rows, "error")} error, ` +
    `${count(rows, "port-busy")} port-busy, ${count(rows, "skipped")} skipped by exception.`,
    "",
    "| repo | verdict | reason | last output line |",
    "|---|---|---|---|",
    ...failing.map((row) => `| ${cell(row.repo, 80)} | ${row.verdict} | ${cell(row.reason, 200)} | ${cell(lastLine(row.outputTail), 160)} |`),
    "",
    ...notCheckedSection(rows),
    "The sweep updates this issue each run, and closes it only when no row fails and every row was checked. To fix a row, fix the repo, or change its row in repos.json."
  ]
  return lines.join("\n")
}

export const closeComment = (rows: ReadonlyArray<SweepRow>, ranAt: string): string =>
  `The zero-key sweep of ${ranAt} found no failing or error rows and checked every row (${count(rows, "pass")} pass, ` +
  `${count(rows, "skipped")} skipped by exception). Closing.`

export interface ExistingIssue {
  readonly number: number
  readonly state: "OPEN" | "CLOSED"
}

export type IssueAction =
  | { readonly _tag: "Create"; readonly body: string }
  | { readonly _tag: "Update"; readonly number: number; readonly reopen: boolean; readonly body: string }
  | { readonly _tag: "Close"; readonly number: number; readonly comment: string }
  /** No failing rows, but some rows were not checked: leave the issue as it is. */
  | { readonly _tag: "Incomplete"; readonly notChecked: ReadonlyArray<SweepRow> }
  | { readonly _tag: "Nothing" }

/**
 * One issue for the sweep: reuse the open one, else reopen the last closed one, else create one.
 * A run with a not-checked row never closes the issue.
 */
export const decideAction = (rows: ReadonlyArray<SweepRow>, existing: ReadonlyArray<ExistingIssue>, ranAt: string): IssueAction => {
  const open = existing.find((issue) => issue.state === "OPEN")
  const latest = open ?? [...existing].sort((a, b) => b.number - a.number)[0]
  if (failingRows(rows).length > 0) {
    const body = issueBody(rows, ranAt)
    return latest ? { _tag: "Update", number: latest.number, reopen: latest.state === "CLOSED", body } : { _tag: "Create", body }
  }
  const notChecked = notCheckedRows(rows)
  if (notChecked.length > 0) return { _tag: "Incomplete", notChecked }
  return open ? { _tag: "Close", number: open.number, comment: closeComment(rows, ranAt) } : { _tag: "Nothing" }
}
