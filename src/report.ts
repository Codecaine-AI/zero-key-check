/** What a person reads: one line per check, notes, the output tail on fail, and the audit table. */
import type { CheckResult, Verdict } from "./check.ts"

const LABEL: Record<Verdict, string> = { pass: "PASS", fail: "FAIL", "port-busy": "BUSY", error: "ERROR", skipped: "SKIP" }

export const formatResult = (r: CheckResult): string => {
  const lines = [`${LABEL[r.verdict]}  ${r.repo} (${r.kind ?? "no kind"}, ${r.mode}): ${r.reason}`]
  for (const note of r.notes) lines.push(`      note: ${note}`)
  if ((r.verdict === "fail" || r.verdict === "error") && r.outputTail.length > 0) {
    lines.push(`      last ${r.outputTail.length} lines of output:`)
    for (const line of r.outputTail) lines.push(`      | ${line}`)
  }
  return lines.join("\n")
}

const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - text.length))

export const formatTable = (results: ReadonlyArray<CheckResult>): string => {
  const rows = results.map((r) => [r.repo, r.kind ?? "-", LABEL[r.verdict], r.reason])
  const head = ["repo", "kind", "verdict", "reason"]
  const widths = [0, 1, 2].map((i) => Math.max(head[i]!.length, ...rows.map((row) => row[i]!.length)))
  const line = (cells: ReadonlyArray<string>) => cells.map((c, i) => (i < 3 ? pad(c, widths[i]!) : c)).join("  ")
  const passed = results.filter((r) => r.verdict === "pass").length
  const skipped = results.filter((r) => r.verdict === "skipped").length
  const summary = `${passed}/${results.length - skipped} passed${skipped > 0 ? `, ${skipped} skipped by exception` : ""}`
  return [line(head), line(widths.map((w) => "-".repeat(w)).concat("------")), ...rows.map(line), "", summary].join("\n")
}

/** 0 when every check passed or was skipped by exception, 1 when any failed or errored, 3 when the only misses are busy ports. */
export const exitCodeFor = (results: ReadonlyArray<CheckResult>): number => {
  if (results.some((r) => r.verdict === "fail" || r.verdict === "error")) return 1
  if (results.some((r) => r.verdict === "port-busy")) return 3
  return 0
}
