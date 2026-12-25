import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { skippedResult } from "../src/check.ts"
import { exitCodeFor, formatTable } from "../src/report.ts"
import { decideAction, issueBody, type SweepRow } from "../src/sweep.ts"

const SWEEP = join(import.meta.dir, "..", "scripts", "sweep.ts")

const ROOT = join(import.meta.dir, "..")
const CLI = join(ROOT, "src", "cli.ts")
const WORK = mkdtempSync(join(realpathSync(tmpdir()), "zkc-list-"))
afterAll(() => rmSync(WORK, { recursive: true, force: true }))

const git = (cwd: string, ...args: Array<string>) => {
  const run = spawnSync("git", ["-c", "user.name=zkc", "-c", "user.email=zkc@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" })
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`)
}

const commitAll = (dir: string) => {
  git(dir, "init", "-q", "-b", "main")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "fixture")
}

/** A workspace dir holding fixtures/<name> as a committed repo at `rel`. `edit` changes the copy before the commit. */
const repoAt = (workspace: string, rel: string, fixture: string, edit?: (dir: string) => void) => {
  const dir = join(workspace, rel)
  cpSync(join(ROOT, "fixtures", fixture), dir, { recursive: true })
  edit?.(dir)
  commitAll(dir)
  return dir
}

/** A PATH where git is killed at each call that has an argument like `pattern`, or where there is no git when it is undefined. */
const brokenGit = (workspace: string, pattern: string | undefined) => {
  const bin = join(workspace, "bin")
  mkdirSync(bin)
  // The check puts the newest Node's dir first, so this dir needs one to stay before /usr/bin.
  writeFileSync(join(bin, "node"), "#!/bin/sh\necho v99.0.0\n", { mode: 0o755 })
  if (pattern === undefined) return bin
  writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do case "$a" in ${pattern}) kill -KILL $$;; esac; done\nexec /usr/bin/git "$@"\n`, { mode: 0o755 })
  return `${bin}:/usr/bin:/bin`
}

interface Row {
  readonly repo: string
  readonly kind: string | null
  readonly verdict: string
  readonly reason: string
  readonly notes: ReadonlyArray<string>
}

/** Write repos.json in `workspace` and run the audit over it. */
const audit = (workspace: string, rows: ReadonlyArray<unknown>, ...extra: Array<string>) => auditWith(process.env, workspace, rows, ...extra)
const auditWith = async (env: Record<string, string | undefined>, workspace: string, rows: ReadonlyArray<unknown>, ...extra: Array<string>) => {
  const file = join(workspace, "repos.json")
  writeFileSync(file, JSON.stringify({ rows }))
  const child = Bun.spawn([process.execPath, CLI, "--audit", file, "--workspace", workspace, "--json", ...extra], { cwd: WORK, env, stdout: "pipe", stderr: "pipe" })
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
  return { exitCode, results: (JSON.parse(stdout) as { results: ReadonlyArray<Row> }).results }
}

describe("row precedence", () => {
  test.concurrent("a committed zero-key.json wins over the row config, and the row says so", async () => {
    const workspace = mkdtempSync(join(WORK, "ws-"))
    repoAt(workspace, "lib", "clean-lib")
    const { results } = await audit(workspace, [{ repo: "lib", kind: "app", config: { kind: "app", health: { url: "http://127.0.0.1:1/" } } }])
    expect(results[0]!.kind).toBe("library-cli")
    expect(results[0]!.verdict).toBe("pass")
    expect(results[0]!.notes).toContain("config from the committed zero-key.json; the repos.json row config is not used")
  })

  test.concurrent("with no zero-key.json the row config is used, and its kind wins over the row kind", async () => {
    const workspace = mkdtempSync(join(WORK, "ws-"))
    repoAt(workspace, "lib", "clean-lib", (dir) => rmSync(join(dir, "zero-key.json")))
    const { results } = await audit(workspace, [{ repo: "lib", kind: "app", config: { kind: "library-cli", test: ["bun test add.test.ts"] } }])
    expect(results[0]!.kind).toBe("library-cli")
    expect(results[0]!.verdict).toBe("pass")
    expect(results[0]!.reason).toContain("bun test add.test.ts")
    expect(results[0]!.notes).toContain("config from the repos.json row")
  })

  test.concurrent("with neither zero-key.json nor a config kind, the row kind is used", async () => {
    const workspace = mkdtempSync(join(WORK, "ws-"))
    repoAt(workspace, "lib", "key-lib", (dir) => rmSync(join(dir, "zero-key.json"), { force: true }))
    const { results, exitCode } = await audit(workspace, [{ repo: "lib", kind: "library-cli" }])
    expect(results[0]!.kind).toBe("library-cli")
    expect(results[0]!.verdict).toBe("fail")
    expect(exitCode).toBe(1)
  })
})

describe("kind precedence in an audit", () => {
  test.concurrent("--kind on the command line wins over the row, the row config and zero-key.json", async () => {
    const workspace = mkdtempSync(join(WORK, "ws-"))
    repoAt(workspace, "lib", "key-lib")
    const { results } = await audit(workspace, [{ repo: "lib", kind: "library-cli", config: { kind: "library-cli" } }], "--kind", "no-code")
    expect(results.map((r) => [r.kind, r.verdict])).toEqual([["no-code", "pass"]])
  })

  /** A repo whose newest commit adds a zero-key.json that names a failing library. */
  const libraryAddedLater = (workspace: string) => {
    const dir = repoAt(workspace, "lib", "key-lib", (d) => rmSync(join(d, "zero-key.json")))
    writeFileSync(join(dir, "zero-key.json"), JSON.stringify({ kind: "library-cli", install: ["true"], test: ["false"] }))
    git(dir, "add", "-A")
    git(dir, "commit", "-q", "-m", "name the kind")
    return dir
  }

  test.concurrent("a no-code row is checked by the zero-key.json of the fetched default branch, which the working tree lacks", async () => {
    const workspace = mkdtempSync(join(WORK, "ws-"))
    const dir = libraryAddedLater(workspace)
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD")
    git(dir, "reset", "-q", "--hard", "HEAD~1")
    const { results } = await audit(workspace, [{ repo: "lib", kind: "no-code" }], "--ref", "origin-default")
    expect(results.map((r) => [r.kind, r.verdict])).toEqual([["library-cli", "fail"]])
  })

  test.concurrent("a no-code row is checked by the committed zero-key.json, also when the working tree deleted it", async () => {
    const workspace = mkdtempSync(join(WORK, "ws-"))
    rmSync(join(libraryAddedLater(workspace), "zero-key.json"))
    const { results } = await audit(workspace, [{ repo: "lib", kind: "no-code" }])
    expect(results.map((r) => [r.kind, r.verdict])).toEqual([["library-cli", "fail"]])
  })
})

test.concurrent("an exception row is skipped with its reason, never run, and does not fail the audit", async () => {
  const workspace = mkdtempSync(join(WORK, "ws-"))
  repoAt(workspace, "lib", "clean-lib")
  const { results, exitCode } = await audit(workspace, [
    { repo: "lib", kind: "library-cli" },
    { repo: "missing", kind: "central-service", exception: { reason: "health URL unknown" } }
  ])
  expect(results.map((r) => [r.repo, r.verdict])).toEqual([["lib", "pass"], ["missing", "skipped"]])
  expect(results[1]!.reason).toBe("exception: health URL unknown")
  expect(exitCode).toBe(0)
})

test.concurrent("a vendorKeys row still runs, and its result notes the allowed keys and reason", async () => {
  const workspace = mkdtempSync(join(WORK, "ws-"))
  repoAt(workspace, "lib", "clean-lib")
  const { results } = await audit(workspace, [
    { repo: "lib", kind: "library-cli", vendorKeys: { keys: ["DEEPGRAM_API_KEY"], reason: "live dictation" } }
  ])
  expect(results[0]!.verdict).toBe("pass")
  expect(results[0]!.notes).toContain("allowed vendor keys: DEEPGRAM_API_KEY (live dictation)")
})

test.concurrent("a row whose platforms leave out this platform is skipped with the reason", async () => {
  const workspace = mkdtempSync(join(WORK, "ws-"))
  repoAt(workspace, "lib", "clean-lib")
  const other = process.platform === "linux" ? "darwin" : "linux"
  const { results, exitCode } = await audit(workspace, [{ repo: "lib", kind: "library-cli", platforms: [other] }])
  expect(results[0]!.verdict).toBe("skipped")
  expect(results[0]!.reason).toBe(`platform: runs only on ${other}`)
  expect(exitCode).toBe(0)
})

test.concurrent.each([
  ["is killed while it reads the default branch", "'origin/HEAD^{commit}'", "library-cli"],
  ["is killed while it looks for zero-key.json", "*:./zero-key.json", "no-code"],
  ["cannot start", undefined, "library-cli"],
  ["cannot start for a no-code row", undefined, "no-code"]
])("when git %s, the row is an error, not a check of another commit, and the other rows are kept", async (_name, pattern, kind) => {
  const workspace = mkdtempSync(join(WORK, "ws-"))
  const lib = repoAt(workspace, "lib", "clean-lib")
  // origin/main is an old commit that passes. origin/HEAD names a newer one that fails.
  git(lib, "update-ref", "refs/remotes/origin/main", "HEAD")
  writeFileSync(join(lib, "add.ts"), "export const add = (a: number, b: number): number => a - b\n")
  git(lib, "commit", "-q", "-am", "break")
  git(lib, "update-ref", "refs/remotes/origin/dev", "HEAD")
  git(lib, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/dev")
  rmSync(join(lib, "zero-key.json"))
  const env = { HOME: mkdtempSync(join(WORK, "home-")), PATH: brokenGit(workspace, pattern) }
  const { results, exitCode } = await auditWith(env, workspace, [{ repo: "lib", kind }, { repo: "x", exception: { reason: "x" } }], "--ref", "origin-default")
  expect(results.map((r) => [r.repo, r.verdict])).toEqual([["lib", "error"], ["x", "skipped"]])
  expect(results[0]!.reason).toContain("git")
  expect(exitCode).toBe(1)
})

test.concurrent("a checkout with over 1 MB of changed file names is still checked, with the note about uncommitted changes", async () => {
  const workspace = mkdtempSync(join(WORK, "ws-"))
  const names = Array.from({ length: 5000 }, (_, i) => `${"x".repeat(230)}${i}`)
  const lib = repoAt(workspace, "lib", "clean-lib", (dir) => names.forEach((name) => writeFileSync(join(dir, name), "")))
  for (const name of names) rmSync(join(lib, name))
  const { results } = await audit(workspace, [{ repo: "lib", kind: "library-cli" }])
  expect(results[0]!.verdict).toBe("pass")
  expect(results[0]!.notes).toContain("uncommitted changes are not in the fresh copy")
}, 60_000)

test.concurrent("a command that swaps its temp folder for a link out of it cannot make the cleanup delete there", async () => {
  const workspace = mkdtempSync(join(WORK, "ws-"))
  const outside = mkdtempSync(join(WORK, "outside-"))
  mkdirSync(join(outside, "repo"))
  writeFileSync(join(outside, "repo", "kept"), "")
  repoAt(workspace, "lib", "clean-lib", (dir) => rmSync(join(dir, "zero-key.json")))
  const swap = `root=$(dirname "$HOME"); mv "$root" '${workspace}/moved' && ln -s '${outside}' "$root"`
  const { results } = await audit(workspace, [{ repo: "lib", kind: "library-cli", config: { install: ["true"], test: [swap] } }])
  expect(results[0]!.verdict).toBe("pass")
  expect(existsSync(join(outside, "repo", "kept"))).toBe(true)
})

// Root can delete from a read-only folder, so there is nothing left behind to see.
const testAsUser = process.getuid?.() === 0 ? test.skip : test.concurrent
testAsUser("a row whose commands leave a read-only folder keeps its verdict, a note names the folder left behind, and the other rows still run", async () => {
  const workspace = mkdtempSync(join(WORK, "ws-"))
  const outside = mkdtempSync(join(WORK, "outside-"))
  writeFileSync(join(outside, "kept"), "")
  const noConfig = (dir: string) => rmSync(join(dir, "zero-key.json"))
  const leave = (exit: number) => `ln -s '${outside}' "$HOME/link"; mkdir -p "$HOME/ro/x" && chmod 555 "$HOME/ro"; exit ${exit}`
  for (const name of ["good", "bad", "lib"]) repoAt(workspace, name, "clean-lib", noConfig)
  const { results } = await audit(workspace, [
    { repo: "good", kind: "library-cli", config: { install: ["true"], test: [leave(0)] } },
    { repo: "bad", kind: "library-cli", config: { install: ["true"], test: [leave(1)] } },
    { repo: "lib", kind: "library-cli" }
  ])
  const roots = results.map((r) => r.notes.map((note) => /^the temp folder (\S+) was not removed/.exec(note)?.[1]).find(Boolean))
  try {
    expect(results.map((r) => [r.repo, r.verdict])).toEqual([["good", "pass"], ["bad", "fail"], ["lib", "pass"]])
    expect(roots.map((root) => root !== undefined)).toEqual([true, true, false])
    // Only what could not be removed is left: the copy of the repo is gone, and nothing outside was touched.
    for (const root of roots.slice(0, 2)) expect([existsSync(join(root!, "home", "ro", "x")), existsSync(join(root!, "repo"))]).toEqual([true, false])
    expect(existsSync(join(outside, "kept"))).toBe(true)
  } finally {
    for (const root of roots) {
      if (!root) continue
      spawnSync("chmod", ["700", join(root, "home", "ro")])
      rmSync(root, { recursive: true })
    }
  }
})

describe("workspace member copy", () => {
  /**
   * A meta-workspace `ws` whose members alpha and beta are separate git repos, ignored by ws.
   * alpha's test imports beta from ../beta and needs ../.mirror/pkg.tgz, which only the local ws checkout has.
   */
  const makeWorkspace = () => {
    const workspace = mkdtempSync(join(WORK, "meta-"))
    const ws = join(workspace, "ws")
    mkdirSync(ws)
    writeFileSync(join(ws, "members.json"), JSON.stringify([{ dir: "alpha" }, { dir: "beta" }]))
    writeFileSync(join(ws, ".gitignore"), "/alpha/\n/beta/\n.mirror/\n")
    commitAll(ws)
    mkdirSync(join(ws, ".mirror"))
    writeFileSync(join(ws, ".mirror", "pkg.tgz"), "local only\n")
    const beta = join(ws, "beta")
    mkdirSync(beta)
    writeFileSync(join(beta, "beta.ts"), "export const beta = \"committed\"\n")
    commitAll(beta)
    writeFileSync(join(beta, "beta.ts"), "export const beta = \"uncommitted\"\n")
    const alpha = join(ws, "alpha")
    mkdirSync(alpha)
    writeFileSync(join(alpha, "alpha.test.ts"), [
      "import { expect, test } from \"bun:test\"",
      "import { existsSync } from \"node:fs\"",
      "import { beta } from \"../beta/beta.ts\"",
      "test(\"sees the committed sibling and the declared input\", () => {",
      "  expect(beta).toBe(\"committed\")",
      "  expect(existsSync(new URL(\"../.mirror/pkg.tgz\", import.meta.url))).toBe(true)",
      "})",
      ""
    ].join("\n"))
    commitAll(alpha)
    return workspace
  }

  const row = (inputs: ReadonlyArray<string>) => ({
    repo: "ws/alpha",
    kind: "library-cli",
    // Install runs at the workspace root of the copy, so this path is relative to it.
    config: { install: ["test -f .mirror/pkg.tgz"], test: ["bun test alpha.test.ts"] },
    workspace: { root: "ws", inputs }
  })

  test.concurrent("a member runs in a fresh copy of the workspace with its committed siblings and the declared input", async () => {
    const { results } = await audit(makeWorkspace(), [row([".mirror"])])
    expect(results[0]!.verdict).toBe("pass")
    expect(results[0]!.notes).toContain("uncommitted changes in member beta are not in the fresh copy")
    expect(results[0]!.notes.some((n) => n.startsWith("workspace: cloned") && n.includes("(alpha, beta)") && n.endsWith("checking alpha"))).toBe(true)
    expect(results[0]!.notes).toContain("copied declared inputs from the local workspace checkout, not from git HEAD: .mirror")
  })

  test.concurrent("with --ref origin-default, the workspace and each member are copied at their fetched default branch", async () => {
    const workspace = makeWorkspace()
    const ws = join(workspace, "ws")
    // origin/main is the committed state; then beta's local HEAD moves past it with a change alpha's test rejects.
    for (const dir of [ws, join(ws, "alpha"), join(ws, "beta")]) git(dir, "update-ref", "refs/remotes/origin/main", "HEAD")
    git(join(ws, "beta"), "commit", "-q", "-am", "local only")
    const atHead = await audit(workspace, [row([".mirror"])])
    expect(atHead.results[0]!.verdict).toBe("fail")
    const atOrigin = await audit(workspace, [row([".mirror"])], "--ref", "origin-default")
    expect(atOrigin.results[0]!.verdict).toBe("pass")
    expect(atOrigin.results[0]!.notes.some((n) => n.startsWith("member beta: checked origin/main at "))).toBe(true)
  })

  test.concurrent("a member with no local checkout is an error on its row, and the other rows still run", async () => {
    const workspace = makeWorkspace()
    rmSync(join(workspace, "ws", "beta"), { recursive: true })
    repoAt(workspace, "lib", "clean-lib")
    const { results, exitCode } = await audit(workspace, [row([".mirror"]), { repo: "lib", kind: "library-cli" }])
    expect(results.map((r) => [r.repo, r.verdict])).toEqual([["ws/alpha", "error"], ["lib", "pass"]])
    expect(results[0]!.reason).toContain("workspace member beta has no local git checkout")
    expect(exitCode).toBe(1)
  })

  test.concurrent.each([
    ["the path", "beta"],
    ["a parent of the path", "packages/beta"]
  ])("a file at %s of a member is an error on its row, and the other rows still run", async (_name, member) => {
    const workspace = makeWorkspace()
    const ws = join(workspace, "ws")
    rmSync(join(ws, "beta"), { recursive: true })
    writeFileSync(join(ws, member.split("/")[0]!), "not a checkout\n")
    writeFileSync(join(ws, "members.json"), JSON.stringify([{ dir: "alpha" }, { dir: member }]))
    git(ws, "commit", "-q", "--allow-empty", "-am", "members")
    repoAt(workspace, "lib", "clean-lib")
    const { results, exitCode } = await audit(workspace, [row([".mirror"]), { repo: "lib", kind: "library-cli" }])
    expect(results.map((r) => [r.repo, r.verdict])).toEqual([["ws/alpha", "error"], ["lib", "pass"]])
    expect(results[0]!.reason).toContain(`workspace member ${member} has no local git checkout`)
    expect(exitCode).toBe(1)
  })

  test.concurrent("an ignored path that the row does not declare is not in the copy", async () => {
    const { results } = await audit(makeWorkspace(), [row([])])
    expect(results[0]!.verdict).toBe("fail")
    expect(results[0]!.reason).toContain("install")
  })
})

describe("sweep issue", () => {
  const rows: ReadonlyArray<SweepRow> = [
    { repo: "a", kind: "app", verdict: "pass", reason: "ok", outputTail: [] },
    { repo: "b", kind: "library-cli", verdict: "fail", reason: "test `bun test` exited 1", outputTail: ["x", "error | here", ""] },
    { repo: "c", kind: "app", verdict: "skipped", reason: "exception: health URL unknown", outputTail: [] }
  ]

  test("the body lists each failing row with its last output line, and no passing or skipped row", () => {
    const body = issueBody(rows, "2026-12-05T00:00:00.000Z")
    expect(body).toContain("| b | fail | test 'bun test' exited 1 | error \\| here |")
    expect(body).not.toContain("| a |")
    expect(body).not.toContain("| c |")
  })

  test("one issue: update the open one, reopen a closed one, close it when nothing fails", () => {
    expect(decideAction(rows, [], "t")._tag).toBe("Create")
    expect(decideAction(rows, [{ number: 3, state: "CLOSED" }, { number: 7, state: "OPEN" }], "t")).toMatchObject({ _tag: "Update", number: 7, reopen: false })
    expect(decideAction(rows, [{ number: 3, state: "CLOSED" }], "t")).toMatchObject({ _tag: "Update", number: 3, reopen: true })
    const green = rows.filter((r) => r.verdict !== "fail")
    expect(decideAction(green, [{ number: 7, state: "OPEN" }], "t")._tag).toBe("Close")
    expect(decideAction(green, [{ number: 3, state: "CLOSED" }], "t")._tag).toBe("Nothing")
  })

  test("a row skipped by platform is not counted as skipped by exception", () => {
    const skipped: ReadonlyArray<SweepRow> = [...rows, { repo: "m", kind: "app", verdict: "skipped", reason: "platform: runs only on darwin", outputTail: [] }]
    expect(issueBody(skipped, "t")).toContain("2 skipped.")
    const green = skipped.filter((r) => r.verdict !== "fail")
    expect(decideAction(green, [{ number: 7, state: "OPEN" }], "t")).toMatchObject({ _tag: "Close", comment: expect.stringContaining("(1 pass, 2 skipped)") })
    expect(formatTable([skippedResult("m", "app", "runs only on darwin", "platform")])).toEndWith("0/0 passed, 1 skipped")
  })

  const busy: SweepRow = { repo: "d", kind: "app", verdict: "port-busy", reason: "http://127.0.0.1:4888/ already answers", outputTail: [] }

  test("a run with a not-checked row never closes the issue, and leaves its state as it is", () => {
    const green = rows.filter((r) => r.verdict !== "fail")
    expect(decideAction([...green, busy], [{ number: 7, state: "OPEN" }], "t")).toMatchObject({ _tag: "Incomplete", notChecked: [busy] })
    expect(decideAction([busy], [{ number: 3, state: "CLOSED" }], "t")._tag).toBe("Incomplete")
  })

  test("a port-busy row never counts as a pass, also beside a passing row", () => {
    const result = (verdict: "pass" | "port-busy") => ({ ...skippedResult("x", "app", "x"), verdict })
    expect(exitCodeFor([result("pass"), result("port-busy")])).toBe(3)
    expect(formatTable([result("pass"), result("port-busy")])).toEndWith("1/2 passed")
  })

  test("with failures, the body lists not-checked rows under Not checked", () => {
    const body = issueBody([...rows, busy], "t")
    expect(body).toContain("Not checked")
    expect(body).toContain("| d | port-busy | http://127.0.0.1:4888/ already answers |")
  })
})

describe("weekly sweep", () => {
  test.concurrent("with only /usr/bin:/bin on PATH, it fetches each checkout, audits the fetched default branch, and reports a failed fetch as error", async () => {
    const workspace = mkdtempSync(join(WORK, "sweep-"))
    // origin: its first commit fails; the checkout clones it; then origin gets the fix.
    const upstream = repoAt(workspace, "upstream", "clean-lib", (dir) => writeFileSync(join(dir, "add.ts"), "export const add = (a: number, b: number): number => a - b\n"))
    git(workspace, "clone", "-q", upstream, "lib")
    const local = join(workspace, "lib")
    writeFileSync(join(upstream, "add.ts"), "export const add = (a: number, b: number): number => a + b\n")
    git(upstream, "commit", "-q", "-am", "fix")
    const localHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: local, encoding: "utf8" }).stdout
    // A checkout whose origin is gone.
    git(workspace, "clone", "-q", upstream, "lost")
    git(join(workspace, "lost"), "remote", "set-url", "origin", join(workspace, "no-such-origin"))
    const list = join(workspace, "list.json")
    writeFileSync(list, JSON.stringify({ rows: [{ repo: "lib", kind: "library-cli" }, { repo: "lost", kind: "library-cli" }] }))
    const home = mkdtempSync(join(WORK, "home-"))

    const child = Bun.spawn([process.execPath, SWEEP, "--out", join(workspace, "out"), "--repos", list, "--workspace", workspace, "--dry-run"], {
      cwd: WORK,
      env: { PATH: "/usr/bin:/bin", HOME: home },
      stdout: "pipe",
      stderr: "pipe"
    })
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect(stderr).not.toContain("Executable not found")
    expect(exitCode).toBe(0)
    const latest = JSON.parse(readFileSync(join(workspace, "out", "latest.json"), "utf8")) as { results: ReadonlyArray<Row> }
    expect(latest.results.map((r) => [r.repo, r.verdict])).toEqual([["lib", "pass"], ["lost", "error"]])
    expect(latest.results[0]!.notes.some((n) => n.startsWith("repo: checked origin/HEAD at "))).toBe(true)
    expect(latest.results[1]!.reason).toContain("git fetch origin failed")
    expect(stdout).toContain("| lost | error |")
    // The local checkout is never moved.
    expect(spawnSync("git", ["rev-parse", "HEAD"], { cwd: local, encoding: "utf8" }).stdout).toBe(localHead)
  }, 60_000)

  test.concurrent("--workspace with no value is a usage error, and the --dry-run after it never lets gh run", async () => {
    const dir = mkdtempSync(join(WORK, "sweep-args-"))
    const list = join(dir, "list.json")
    writeFileSync(list, JSON.stringify({ rows: [] }))
    // A stand-in gh that records each call and reports no issues.
    const bin = join(dir, "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${join(dir, "gh-calls.txt")}"\necho "[]"\n`, { mode: 0o755 })
    const child = Bun.spawn([process.execPath, SWEEP, "--out", join(dir, "out"), "--repos", list, "--workspace", "--dry-run"], {
      cwd: WORK,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: mkdtempSync(join(WORK, "home-")) },
      stdout: "pipe",
      stderr: "pipe"
    })
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
    expect(existsSync(join(dir, "gh-calls.txt"))).toBe(false)
    expect(exitCode).toBe(2)
    expect(stderr).toContain("--workspace needs a dir")
  }, 60_000)

  /** Run the sweep as a dry run over `rows` and give the results. */
  const drySweep = async (workspace: string, rows: ReadonlyArray<unknown>, path = "/usr/bin:/bin") => {
    const list = join(workspace, "list.json")
    writeFileSync(list, JSON.stringify({ rows }))
    const child = Bun.spawn([process.execPath, SWEEP, "--out", join(workspace, "out"), "--repos", list, "--workspace", workspace, "--dry-run"], {
      cwd: WORK,
      env: { PATH: path, HOME: mkdtempSync(join(WORK, "home-")) },
      stdout: "pipe",
      stderr: "pipe"
    })
    expect(await child.exited).toBe(0)
    return (JSON.parse(readFileSync(join(workspace, "out", "latest.json"), "utf8")) as { results: ReadonlyArray<Row> }).results
  }
  const breakAdd = (dir: string) => {
    writeFileSync(join(dir, "add.ts"), "export const add = (a: number, b: number): number => a - b\n")
    git(dir, "commit", "-q", "-am", "break")
  }

  test.concurrent("it fetches a no-code row, so a zero-key.json of another kind is checked at the newest commit", async () => {
    const workspace = mkdtempSync(join(WORK, "sweep-nocode-"))
    const upstream = repoAt(workspace, "upstream", "clean-lib")
    git(workspace, "clone", "-q", upstream, "lib")
    breakAdd(upstream)
    mkdirSync(join(workspace, "docs"))
    const results = await drySweep(workspace, [{ repo: "lib", kind: "no-code" }, { repo: "docs", kind: "no-code" }])
    // docs is a plain folder with no origin: still a pass.
    expect(results.map((r) => [r.repo, r.kind, r.verdict])).toEqual([["lib", "library-cli", "fail"], ["docs", "no-code", "pass"]])
  }, 60_000)

  test.concurrent.each([
    ["a full clone", [], "main"],
    ["a single-branch clone", ["--single-branch"], "main"],
    ["a branch name with a no-break space", ["--single-branch"], "release\u00a0stable"]
  ])("after origin renames its default branch, each sweep checks the newest commit of the new one: %s", async (_name, cloneArgs, renamed) => {
    const workspace = mkdtempSync(join(WORK, "sweep-rename-"))
    const upstream = repoAt(workspace, "upstream", "clean-lib")
    git(upstream, "branch", "-m", "main", "master")
    git(workspace, "clone", "-q", ...cloneArgs, upstream, "lib")
    // The old branch stays for the first sweep, and is gone for the last one.
    git(upstream, "checkout", "-q", "-b", renamed)
    breakAdd(upstream)
    const verdict = async () => (await drySweep(workspace, [{ repo: "lib", kind: "library-cli" }]))[0]!.verdict
    expect(await verdict()).toBe("fail")
    git(upstream, "revert", "--no-edit", "HEAD")
    expect(await verdict()).toBe("pass")
    git(upstream, "branch", "-D", "master")
    expect(await verdict()).toBe("pass")
  }, 60_000)

  /** An upstream with a passing `release` branch as its default, and a clone of it. */
  const releaseClone = () => {
    const workspace = mkdtempSync(join(WORK, "sweep-release-"))
    const upstream = repoAt(workspace, "upstream", "clean-lib")
    git(upstream, "checkout", "-q", "-b", "release")
    git(workspace, "clone", "-q", upstream, "lib")
    return { workspace, upstream, rows: [{ repo: "lib", kind: "library-cli" }] }
  }

  test.concurrent("with fetch.prune, a new default branch can take the old name as its folder", async () => {
    const { workspace, upstream, rows } = releaseClone()
    git(join(workspace, "lib"), "config", "fetch.prune", "true")
    git(upstream, "branch", "-m", "release", "release/v2")
    breakAdd(upstream)
    expect((await drySweep(workspace, rows))[0]!.verdict).toBe("fail")
  }, 60_000)

  test.concurrent("when origin does not say its default branch, the row is an error, not a check of old commits", async () => {
    const { workspace, rows } = releaseClone()
    // A git whose ls-remote fails and whose other commands work.
    const bin = join(workspace, "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = ls-remote ] && exit 128; done\nexec /usr/bin/git "$@"\n`, { mode: 0o755 })
    const [row] = await drySweep(workspace, rows, `${bin}:/usr/bin:/bin`)
    expect(row!.verdict).toBe("error")
    expect(row!.reason).toContain("git ls-remote origin failed")
  }, 60_000)

  test.concurrent("with a detached HEAD at origin, it checks the branch that HEAD is on", async () => {
    const { workspace, upstream, rows } = releaseClone()
    git(upstream, "checkout", "-q", "main")
    git(join(workspace, "lib"), "remote", "set-head", "origin", "main")
    git(upstream, "checkout", "-q", "release")
    breakAdd(upstream)
    git(upstream, "checkout", "-q", "--detach")
    expect((await drySweep(workspace, rows))[0]!.verdict).toBe("fail")
  }, 60_000)

  test.concurrent("a detached HEAD at origin on a commit that the clone does not have is an error, not a check of an old branch", async () => {
    const workspace = mkdtempSync(join(WORK, "sweep-detached-"))
    const upstream = repoAt(workspace, "upstream", "clean-lib")
    git(upstream, "branch", "release")
    git(workspace, "clone", "-q", "--single-branch", upstream, "lib")
    const sweep = async () => (await drySweep(workspace, [{ repo: "lib", kind: "library-cli" }]))[0]!
    // The default branch goes to release and back, so the clone keeps an old origin/release.
    for (const branch of ["release", "main"]) {
      git(upstream, "checkout", "-q", branch)
      git(upstream, "commit", "-q", "--allow-empty", "-m", `on ${branch}`)
      expect((await sweep()).verdict).toBe("pass")
    }
    git(upstream, "checkout", "-q", "release")
    breakAdd(upstream)
    git(upstream, "checkout", "-q", "--detach")
    const row = await sweep()
    expect(row.verdict).toBe("error")
    expect(row.reason).toContain("the HEAD of origin")
  }, 60_000)

  test.concurrent("when git is killed while the sweep reads the fetched members.json, the row is an error", async () => {
    const workspace = mkdtempSync(join(WORK, "sweep-killed-"))
    const upstream = repoAt(workspace, "upstream", "clean-lib", (dir) => writeFileSync(join(dir, "members.json"), "[]"))
    git(workspace, "clone", "-q", upstream, "ws")
    const row = { repo: "ws", kind: "library-cli", workspace: { root: "ws", inputs: [] } }
    expect((await drySweep(workspace, [row]))[0]!.verdict).toBe("pass")
    const [killed] = await drySweep(workspace, [row], brokenGit(workspace, "*:members.json"))
    expect(killed!.verdict).toBe("error")
  }, 60_000)

  test.concurrent("it does not fetch a row for another platform, and the audit reports that row skipped", async () => {
    const workspace = mkdtempSync(join(WORK, "sweep-platform-"))
    // No checkout exists for the row: a fetch would fail.
    const other = process.platform === "linux" ? "darwin" : "linux"
    const list = join(workspace, "list.json")
    writeFileSync(list, JSON.stringify({ rows: [{ repo: "mac-only", kind: "library-cli", platforms: [other] }] }))
    const child = Bun.spawn([process.execPath, SWEEP, "--out", join(workspace, "out"), "--repos", list, "--workspace", workspace, "--dry-run"], {
      cwd: WORK,
      env: { PATH: "/usr/bin:/bin", HOME: mkdtempSync(join(WORK, "home-")) },
      stdout: "pipe",
      stderr: "pipe"
    })
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
    expect(exitCode).toBe(0)
    expect(stderr).not.toContain("git fetch")
    const latest = JSON.parse(readFileSync(join(workspace, "out", "latest.json"), "utf8")) as { results: ReadonlyArray<Row> }
    expect(latest.results.map((r) => [r.repo, r.verdict, r.reason])).toEqual([["mac-only", "skipped", `platform: runs only on ${other}`]])
  }, 60_000)

  test.concurrent("it fetches the workspace members that the fetched members.json names, and reports a named member with no checkout as error", async () => {
    const workspace = mkdtempSync(join(WORK, "sweep-ws-"))
    const up = join(workspace, "up")
    mkdirSync(up)
    const make = (name: string, files: Record<string, string>) => {
      const dir = join(up, name)
      mkdirSync(dir)
      for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text)
      commitAll(dir)
      return dir
    }
    // Upstream: ws lists only alpha; alpha's test needs gamma; gamma is good.
    const upWs = make("ws", { "members.json": JSON.stringify([{ dir: "alpha" }]), ".gitignore": "/alpha/\n/gamma/\n" })
    make("alpha", {
      "alpha.test.ts": "import { expect, test } from \"bun:test\"\nimport { ok } from \"../gamma/gamma.ts\"\ntest(\"gamma is ok\", () => expect(ok).toBe(true))\n"
    })
    const upGamma = make("gamma", { "gamma.ts": "export const ok = true\n" })
    // Local checkouts, cloned now: their origin refs hold this state.
    git(workspace, "clone", "-q", upWs, "ws")
    const ws = join(workspace, "ws")
    for (const name of ["alpha", "gamma"]) git(ws, "clone", "-q", join(up, name), name)
    // Upstream moves on: ws adds gamma to its members, and gamma breaks alpha's test.
    writeFileSync(join(upWs, "members.json"), JSON.stringify([{ dir: "alpha" }, { dir: "gamma" }]))
    git(upWs, "commit", "-q", "-am", "add gamma")
    writeFileSync(join(upGamma, "gamma.ts"), "export const ok = false\n")
    git(upGamma, "commit", "-q", "-am", "break")

    const list = join(workspace, "list.json")
    writeFileSync(list, JSON.stringify({ rows: [{ repo: "ws/alpha", kind: "library-cli", config: { install: ["true"], test: ["bun test alpha.test.ts"] }, workspace: { root: "ws", inputs: [] } }] }))
    const sweep = async () => {
      const child = Bun.spawn([process.execPath, SWEEP, "--out", join(workspace, "out"), "--repos", list, "--workspace", workspace, "--dry-run"], {
        cwd: WORK,
        env: { PATH: "/usr/bin:/bin", HOME: mkdtempSync(join(WORK, "home-")) },
        stdout: "pipe",
        stderr: "pipe"
      })
      expect(await child.exited).toBe(0)
      return (JSON.parse(readFileSync(join(workspace, "out", "latest.json"), "utf8")) as { results: ReadonlyArray<Row> }).results[0]!
    }
    // gamma is fetched because the fetched members.json names it, so its broken commit is checked.
    expect((await sweep()).verdict).toBe("fail")

    // The fetched members.json names delta, which has no local checkout.
    writeFileSync(join(upWs, "members.json"), JSON.stringify([{ dir: "alpha" }, { dir: "gamma" }, { dir: "delta" }]))
    git(upWs, "commit", "-q", "-am", "add delta")
    const missing = await sweep()
    expect(missing.verdict).toBe("error")
    expect(missing.reason).toContain("member delta")
    expect(missing.reason).toContain("no local git checkout")
  }, 60_000)
})
