import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { type AddressInfo, connect, createServer, type Server } from "node:net"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Effect } from "effect"
import { ALLOWED_ENV_NAMES, pickNode, type NodeCandidate } from "../src/env.ts"
import { OutputLog, portHeld, runStep } from "../src/process.ts"

const ROOT = join(import.meta.dir, "..")
const CLI = join(ROOT, "src", "cli.ts")
const WORK = mkdtempSync(join(realpathSync(tmpdir()), "zkc-test-"))
afterAll(() => rmSync(WORK, { recursive: true, force: true }))

/** The caller's env plus keys a leaky tool would pass on. The child must see none of them. */
const PARENT_ENV = { ...process.env, OPENAI_API_KEY: "parent-leak", DEEPGRAM_API_KEY: "parent-leak", ZKC_CANARY: "1" }

const git = (cwd: string, ...args: Array<string>) => {
  const run = spawnSync("git", ["-c", "user.name=zkc", "-c", "user.email=zkc@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" })
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`)
}

/** A git repo made from fixtures/<name>, committed, in a fresh temp dir. `before` adds files to commit with it, even ignored ones. */
const fixtureRepo = (name: string, before?: (dir: string) => void): string => {
  const dir = mkdtempSync(join(WORK, `${name}-`))
  cpSync(join(ROOT, "fixtures", name), dir, { recursive: true })
  before?.(dir)
  git(dir, "init", "-q", "-b", "main")
  git(dir, "add", "-A", "-f")
  git(dir, "commit", "-q", "-m", "fixture")
  return dir
}

interface Result {
  readonly verdict: string
  readonly reason: string
  readonly outputTail: ReadonlyArray<string>
}

/** Runs the CLI as a caller would. Async, so a server in this test process can still answer. */
const runCli = async (...args: Array<string>) => {
  const child = Bun.spawn(["bun", CLI, ...args, "--json"], { cwd: WORK, env: PARENT_ENV, stdout: "pipe", stderr: "pipe" })
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
  return { exitCode, stdout, json: JSON.parse(stdout) as Result & { notes: ReadonlyArray<string>; results?: ReadonlyArray<Result & { repo: string }> } }
}

describe("verdicts by kind, fresh-copy mode", () => {
  test.concurrent.each([
    ["clean-app", "pass", 0],
    ["key-app", "fail", 1],
    ["clean-lib", "pass", 0],
    ["key-lib", "fail", 1]
  ])("%s -> %s", async (fixture, verdict, exitCode) => {
    const run = await runCli(fixtureRepo(fixture))
    expect(run.json.verdict).toBe(verdict)
    expect(run.exitCode).toBe(exitCode)
  }, 30_000)

  test.concurrent("leaky-env fails: the untracked .env never reaches the fresh copy", async () => {
    const repo = fixtureRepo("leaky-env")
    writeFileSync(join(repo, ".env"), "OPENAI_API_KEY=fixture\n")
    const run = await runCli(repo)
    expect(run.json.verdict).toBe("fail")
    expect(run.json.outputTail.join("\n")).toContain("OPENAI_API_KEY is missing")
  }, 30_000)

  test.concurrent("leaky-env in place is refused because of the untracked .env", async () => {
    const repo = fixtureRepo("leaky-env")
    writeFileSync(join(repo, ".env"), "OPENAI_API_KEY=fixture\n")
    const run = await runCli(repo, "--in-place")
    expect(run.json.verdict).toBe("fail")
    expect(run.json.reason).toContain("env files in the repo: .env")
  })

  test.concurrent("a tracked .env is deleted from the fresh copy before install, by name and never by value", async () => {
    const repo = fixtureRepo("env-file-lib", (dir) => writeFileSync(join(dir, ".env"), "ZKC_FIXTURE_KEY=tracked-secret-value\n"))
    const run = await runCli(repo)
    expect(run.json.verdict).toBe("fail")
    expect(run.json.notes).toContain("deleted from the fresh copy: .env")
    expect(run.stdout).not.toContain("tracked-secret-value")
  })

  test.concurrent.each([
    ["a tracked .env", (dir: string) => writeFileSync(join(dir, ".env"), "ZKC_FIXTURE_KEY=x\n"), () => {}],
    ["an untracked .env symlink", () => {}, (dir: string) => {
      writeFileSync(join(WORK, "outside-secret.txt"), "ZKC_FIXTURE_KEY=x\n")
      symlinkSync(join(WORK, "outside-secret.txt"), join(dir, ".env"))
    }]
  ])("in place, a repo with %s is refused", async (_name, beforeCommit, afterCommit) => {
    const repo = fixtureRepo("env-file-lib", beforeCommit)
    afterCommit(repo)
    const run = await runCli(repo, "--in-place")
    expect(run.json.verdict).toBe("fail")
    expect(run.json.reason).toContain("env files in the repo: .env")
  })

  test.concurrent("a tracked .env under a vendored node_modules is deleted from the fresh copy and refused in place", async () => {
    const repo = fixtureRepo("vendor-env-lib", (dir) => {
      mkdirSync(join(dir, "vendor", "node_modules", "fixture"), { recursive: true })
      writeFileSync(join(dir, "vendor", "node_modules", "fixture", ".env"), "ZKC_FIXTURE_KEY=vendored-secret-value\n")
    })
    const fresh = await runCli(repo)
    expect(fresh.json.verdict).toBe("fail")
    expect(fresh.json.notes).toContain("deleted from the fresh copy: vendor/node_modules/fixture/.env")
    expect(fresh.stdout).not.toContain("vendored-secret-value")
    const inPlace = await runCli(repo, "--in-place")
    expect(inPlace.json.verdict).toBe("fail")
    expect(inPlace.json.reason).toContain("vendor/node_modules/fixture/.env")
    expect(inPlace.json.reason).toContain("without --in-place")
  })

  test.concurrent("central-service passes: it fails fast with no keys and serves with fake keys, and its server is stopped after", async () => {
    const run = await runCli(fixtureRepo("central-service"), "--central-window-ms", "3000")
    expect(run.json.verdict).toBe("pass")
    expect(run.exitCode).toBe(0)
    // A TCP connect, not HTTP: a listener that still accepts must not pass as closed because it answers slowly.
    // A host firewall can drop a connect to a closed loopback port instead of refusing it, so bound the wait.
    expect(await tcpState("127.0.0.1", 47814)).toBe("closed")
  }, 30_000)

  test.concurrent("a tracked .ENV counts as an env file: deleted from the fresh copy and refused in place", async () => {
    const repo = fixtureRepo("env-file-lib", (dir) => writeFileSync(join(dir, ".ENV"), "ZKC_FIXTURE_KEY=upper-secret-value\n"))
    const fresh = await runCli(repo)
    expect(fresh.json.verdict).toBe("fail")
    expect(fresh.json.notes).toContain("deleted from the fresh copy: .ENV")
    expect(fresh.stdout).not.toContain("upper-secret-value")
    const inPlace = await runCli(repo, "--in-place")
    expect(inPlace.json.verdict).toBe("fail")
    expect(inPlace.json.reason).toContain("env files in the repo: .ENV")
  })

  test.concurrent.each([
    ["packages/clean-lib", "clean-lib", "pass"],
    ["packages/key-lib", "key-lib", "fail"],
    ["..tools/clean-lib", "clean-lib", "pass"]
  ])("fresh copy of a monorepo subdir: %s -> %s", async (subdir, fixture, verdict) => {
    const mono = mkdtempSync(join(WORK, "mono-"))
    cpSync(join(ROOT, "fixtures", fixture), join(mono, subdir), { recursive: true })
    writeFileSync(join(mono, "README.md"), "monorepo\n")
    git(mono, "init", "-q", "-b", "main")
    git(mono, "add", "-A")
    git(mono, "commit", "-q", "-m", "monorepo")
    const run = await runCli(join(mono, subdir))
    expect(run.json.verdict).toBe(verdict)
    expect(run.json.reason).not.toContain("git clone failed")
  })

  test.concurrent("a subdir that is a symlink in HEAD is refused: the check never runs outside the clone", async () => {
    // HEAD holds packages/app as a symlink to a dir outside the repo. The working tree has a real dir there.
    const outside = mkdtempSync(join(WORK, "outside-"))
    cpSync(join(ROOT, "fixtures", "clean-lib"), outside, { recursive: true })
    writeFileSync(join(outside, ".env"), "OPENAI_API_KEY=fixture\n")
    const mono = mkdtempSync(join(WORK, "mono-link-"))
    mkdirSync(join(mono, "packages"), { recursive: true })
    symlinkSync(outside, join(mono, "packages", "app"))
    git(mono, "init", "-q", "-b", "main")
    git(mono, "add", "-A")
    git(mono, "commit", "-q", "-m", "symlinked subdir")
    rmSync(join(mono, "packages", "app"))
    cpSync(join(ROOT, "fixtures", "clean-lib"), join(mono, "packages", "app"), { recursive: true })
    const run = await runCli(join(mono, "packages", "app"))
    expect(run.json.verdict).toBe("error")
    expect(run.json.reason).toContain("not a real directory in the committed HEAD")
  })

  test.concurrent("central-no-failfast fails: with no keys it still runs at the end of the window", async () => {
    const run = await runCli(fixtureRepo("central-no-failfast"), "--central-window-ms", "1500")
    expect(run.json.verdict).toBe("fail")
    expect(run.json.reason).toContain("must fail fast")
  }, 30_000)

  test.concurrent("central-missing-required is a config error: a central service must list requiredKeys", async () => {
    const run = await runCli(fixtureRepo("central-missing-required"))
    expect(run.json.verdict).toBe("error")
    expect(run.json.reason).toContain("requiredKeys")
  })

  test.concurrent("an empty test list is a config error, not a pass", async () => {
    const run = await runCli(fixtureRepo("empty-test-lib"))
    expect(run.json.verdict).toBe("error")
    expect(run.json.reason).toContain("test")
  })

  test.concurrent("the kind comes from the committed zero-key.json, not an uncommitted edit", async () => {
    const repo = fixtureRepo("key-lib")
    writeFileSync(join(repo, "zero-key.json"), JSON.stringify({ kind: "no-code" }))
    const run = await runCli(repo)
    expect(run.json.verdict).toBe("fail")
  })

  // Plain, not concurrent: these compare how long two runs took, so nothing else may run beside them.
  test("central-late-vendor-fail passes: with a fake key it clears startup and exits with the same code over 2 s later", async () => {
    const run = await runCli(fixtureRepo("central-late-vendor-fail"), "--central-window-ms", "10000")
    expect(run.json.verdict).toBe("pass")
  }, 30_000)

  test.each([
    ["bun", "bun run start-bun"],
    ["npm", "npm run start-npm"]
  ])("central-db-error fails through %s: it fails the same way with fake keys, though its script names the key", async (_runner, start) => {
    const repo = fixtureRepo("central-db-error", (dir) =>
      writeFileSync(join(dir, "zero-key.json"), JSON.stringify({ kind: "central-service", dev: [start], requiredKeys: ["DEEPGRAM_API_KEY"] })))
    const run = await runCli(repo, "--central-window-ms", "3000")
    expect(run.json.verdict).toBe("fail")
    expect(run.json.reason).toContain("fails the same way with fake keys")
  })
})

test.concurrent("git commands the check starts never run the repo's fsmonitor hook with the caller's env", async () => {
  const repo = fixtureRepo("fsmonitor-lib")
  git(repo, "config", "core.fsmonitor", join(repo, "monitor.sh"))
  writeFileSync(join(repo, "ok.test.ts"), "import { test } from \"bun:test\"\ntest(\"edited\", () => {})\n")
  const run = await runCli(repo)
  expect(run.json.verdict).toBe("pass")
  const saw = join(repo, "monitor-saw-env.txt")
  expect(existsSync(saw) ? readFileSync(saw, "utf8") : "").not.toContain("ZKC_CANARY")
})

test.concurrent("the child gets only the allowed env names and a fresh, empty, temp HOME that is removed after", async () => {
  const run = await runCli(fixtureRepo("env-probe"))
  expect(run.json.verdict).toBe("pass")
  const line = run.json.outputTail.find((l) => l.startsWith("ZKC_PROBE "))
  const probe = JSON.parse(line!.slice("ZKC_PROBE ".length)) as { names: Array<string>; home: string; homeEntries: Array<string> }
  const extra = probe.names.filter((name) => !(ALLOWED_ENV_NAMES as ReadonlyArray<string>).includes(name))
  expect(extra).toEqual([])
  expect(probe.names).toEqual(expect.arrayContaining(["PATH", "HOME", "TMPDIR", "CI"]))
  expect(probe.home.startsWith(join(realpathSync("/tmp"), "zkc-"))).toBe(true)
  expect(probe.home).not.toBe(homedir())
  expect(probe.homeEntries).toEqual([])
  expect(existsSync(probe.home)).toBe(false)
})

// Plain, not concurrent: these two hold port 47811, which the clean-app fixture binds.
test("an app whose health URL already answers is reported port-busy, not started, and the other server keeps running", async () => {
  const other = Bun.serve({ hostname: "127.0.0.1", port: 47811, fetch: () => new Response("someone else") })
  try {
    const run = await runCli(fixtureRepo("clean-app"))
    expect(run.json.verdict).toBe("port-busy")
    expect(run.exitCode).toBe(3)
    expect(await (await fetch("http://127.0.0.1:47811/")).text()).toBe("someone else")
  } finally {
    other.stop(true)
  }
})

test("a listener on the health URL's host and port that never answers HTTP makes the row port-busy, and it keeps running", async () => {
  // A raw TCP listener on the app's own address: the health probe gets no answer, but the app could not bind.
  const other = Bun.listen({ hostname: "127.0.0.1", port: 47811, socket: { data: () => {} } })
  try {
    const run = await runCli(fixtureRepo("clean-app"))
    expect(run.json.verdict).toBe("port-busy")
    expect(run.json.reason).toContain("are held by another listener")
  } finally {
    other.stop(true)
  }
}, 30_000)

test("a listener that never answers HTTP on a central service's health port makes the row port-busy, and nothing is started", async () => {
  const other = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } })
  try {
    const started = join(WORK, "central-started")
    const run = await runCli(fixtureRepo("central-service", (dir) => {
      writeFileSync(join(dir, "server.ts"), readFileSync(join(dir, "server.ts"), "utf8").replaceAll("47814", String(other.port)))
      writeFileSync(join(dir, "zero-key.json"), JSON.stringify({
        kind: "central-service",
        dev: [`touch ${started}; bun server.ts`],
        health: { url: `http://127.0.0.1:${other.port}/` },
        requiredKeys: ["DEEPGRAM_API_KEY"]
      }))
    }), "--central-window-ms", "3000")
    expect(run.json.verdict).toBe("port-busy")
    expect(run.json.reason).toContain("are held by another listener")
    // Not a pass: the caller sees exit code 3.
    expect(run.exitCode).toBe(3)
    expect(existsSync(started)).toBe(false)
  } finally {
    other.stop(true)
  }
}, 30_000)

/** "open" when a TCP connect to host:port is accepted within 2 s, else "closed". */
const tcpState = (host: string, port: number) =>
  new Promise<"open" | "closed">((resolve) => {
    const socket = connect({ host, port })
    const done = (state: "open" | "closed") => {
      socket.destroy()
      resolve(state)
    }
    socket.setTimeout(2000, () => done("closed"))
    socket.once("connect", () => done("open"))
    socket.once("error", () => done("closed"))
  })

describe("portHeld binds the host and port of the health URL", () => {
  /** A raw TCP listener on `host`, on a port the OS picks. */
  const listenOn = (host: string) =>
    new Promise<Server>((resolve, reject) => {
      const server = createServer()
      server.once("error", reject)
      server.listen({ host, port: 0, exclusive: true }, () => resolve(server))
    })
  const portOf = (server: Server) => (server.address() as AddressInfo).port

  test("a listener on the same address holds it", async () => {
    const other = await listenOn("127.0.0.1")
    try {
      expect(await Effect.runPromise(portHeld(new URL(`http://127.0.0.1:${portOf(other)}/`)))).toBe(true)
    } finally {
      other.close()
    }
  })

  test("a listener on 127.0.0.1 holds a localhost health URL", async () => {
    const other = await listenOn("127.0.0.1")
    try {
      expect(await Effect.runPromise(portHeld(new URL(`http://localhost:${portOf(other)}/`)))).toBe(true)
    } finally {
      other.close()
    }
  })

  test("a raw wildcard IPv4 listener holds a localhost health URL", async () => {
    const other = await listenOn("0.0.0.0")
    try {
      expect(await Effect.runPromise(portHeld(new URL(`http://localhost:${portOf(other)}/`)))).toBe(true)
      expect(await Effect.runPromise(portHeld(new URL(`http://127.0.0.1:${portOf(other)}/`)))).toBe(true)
    } finally {
      other.close()
    }
  })

  test("a listener on another address does not hold it", async () => {
    const other = await listenOn("127.0.0.1")
    try {
      expect(await Effect.runPromise(portHeld(new URL(`http://[::1]:${portOf(other)}/`)))).toBe(false)
    } finally {
      other.close()
    }
  })
})

test.concurrent("a malformed health URL fails only its row with an error, and the other rows still run", async () => {
  const workspace = mkdtempSync(join(WORK, "workspace-"))
  cpSync(fixtureRepo("clean-app", (dir) => rmSync(join(dir, "zero-key.json"))), join(workspace, "bad-url"), { recursive: true })
  cpSync(fixtureRepo("clean-lib"), join(workspace, "lib"), { recursive: true })
  const audit = join(workspace, "audit.json")
  writeFileSync(audit, JSON.stringify({ rows: [{ repo: "bad-url", config: { kind: "app", health: { url: "http://127.0.0.1:notaport/" } } }, { repo: "lib", kind: "library-cli" }] }))
  const run = await runCli("--audit", audit, "--workspace", workspace)
  expect(run.json.results!.map((r) => [r.repo, r.verdict])).toEqual([["bad-url", "error"], ["lib", "pass"]])
  expect(run.json.results![0]!.reason).toContain("not a valid http or https URL")
})

test.concurrent("--ref origin-default checks out the fetched default branch of a shallow checkout", async () => {
  const upstream = fixtureRepo("clean-lib", (dir) => writeFileSync(join(dir, "add.ts"), "export const add = (a: number, b: number): number => a - b\n"))
  const local = join(mkdtempSync(join(WORK, "shallow-")), "lib")
  git(WORK, "clone", "-q", "--depth", "1", pathToFileURL(upstream).href, local)
  writeFileSync(join(upstream, "add.ts"), "export const add = (a: number, b: number): number => a + b\n")
  git(upstream, "commit", "-q", "-am", "fix")
  git(local, "fetch", "-q", "--depth", "1", "origin")
  // The local HEAD still holds the bug; only origin/main, which no local branch holds, has the fix.
  expect((await runCli(local)).json.verdict).toBe("fail")
  const run = await runCli(local, "--ref", "origin-default")
  expect(run.json.reason).not.toContain("cannot check out")
  expect(run.json.verdict).toBe("pass")
}, 60_000)

test.concurrent("a repo with no zero-key.json and no --kind is an error that says how to add one", async () => {
  const repo = fixtureRepo("clean-lib", (dir) => rmSync(join(dir, "zero-key.json")))
  const run = await runCli(repo)
  expect(run.json.verdict).toBe("error")
  expect(run.json.reason).toContain("add zero-key.json at the repo root")
  expect((await runCli(repo, "--kind", "library-cli")).json.verdict).toBe("pass")
})

test.concurrent("--audit checks each row relative to the workspace and exits 1 when a row fails", async () => {
  const workspace = mkdtempSync(join(WORK, "workspace-"))
  cpSync(fixtureRepo("clean-lib"), join(workspace, "codebases", "clean-lib"), { recursive: true })
  cpSync(fixtureRepo("key-lib"), join(workspace, "codebases", "key-lib"), { recursive: true })
  mkdirSync(join(workspace, "codebases", "docs"))
  const audit = join(workspace, "audit.json")
  writeFileSync(audit, JSON.stringify({ rows: [{ repo: "codebases/clean-lib", kind: "library-cli", note: "x" }, { repo: "codebases/key-lib", kind: "library-cli" }, { repo: "codebases/docs", kind: "no-code" }] }))
  const run = await runCli("--audit", audit, "--workspace", workspace)
  expect(run.exitCode).toBe(1)
  expect(run.json.results!.map((r) => [r.repo, r.verdict])).toEqual([
    ["codebases/clean-lib", "pass"],
    ["codebases/key-lib", "fail"],
    ["codebases/docs", "pass"]
  ])
})

describe("runStep reports how the command itself ended", () => {
  const step = (command: string, timeoutMs: number) => Effect.runPromise(runStep(command, WORK, { PATH: process.env.PATH ?? "" }, new OutputLog(), timeoutMs))

  test("a command that exits while a background child holds its output keeps its own exit code", async () => {
    expect((await step("sleep 20 & exit 0", 3000)).exitCode).toBe(0)
    expect((await step("sleep 20 & exit 3", 3000)).exitCode).toBe(3)
  })

  test("a command that runs past the timeout has no exit code", async () => {
    expect((await step("sleep 20", 500)).exitCode).toBeNull()
  })

  test("a command killed by any signal exits with 128 plus the signal number", async () => {
    expect((await step("kill -ABRT $$", 5000)).exitCode).toBe(134)
  })
})

// 2200 ms: the answer arrives while the check pauses between two short probes.
test.each([2200, 3000])("a slow app that needs %i ms for each answer passes within its health timeout", async (ms) => {
  const repo = fixtureRepo("clean-app", (dir) => {
    writeFileSync(join(dir, "server.ts"), `Bun.serve({ hostname: "127.0.0.1", port: 47811, fetch: async () => { await Bun.sleep(${ms}); return new Response("ok") } })\n`)
    writeFileSync(join(dir, "zero-key.json"), JSON.stringify({ kind: "app", dev: ["bun server.ts"], health: { url: "http://127.0.0.1:47811/", timeoutSec: 12 } }))
  })
  const run = await runCli(repo)
  expect(run.json.reason).toContain("answered HTTP 200")
  expect(run.json.verdict).toBe("pass")
}, 30_000)

test("pickNode takes the newest Node at or above 20.19, whatever the PATH order", () => {
  const node = (dir: string, version: NodeCandidate["version"]): NodeCandidate => ({ dir, version })
  expect(pickNode([node("v18", [18, 17, 0]), node("v22", [22, 1, 0]), node("v20.18", [20, 18, 9])])?.dir).toBe("v22")
  expect(pickNode([node("v18", [18, 17, 0]), node("v20.19", [20, 19, 0])])?.dir).toBe("v20.19")
  expect(pickNode([node("v18", [18, 17, 0]), node("v20.18", [20, 18, 0])])).toBeUndefined()
})
