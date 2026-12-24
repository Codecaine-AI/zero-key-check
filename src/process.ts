/**
 * Child processes. Each command runs in its own process group, and the Scope that started it kills
 * that whole group when it closes. The tool never signals a process it did not start.
 */
import { spawn } from "node:child_process"
import { connect, createServer } from "node:net"
import { constants } from "node:os"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"

export class SpawnError extends Data.TaggedError("SpawnError")<{
  readonly command: string
  readonly cause: unknown
}> {}

/** The last lines a group of commands printed, stdout and stderr together. */
export class OutputLog {
  private readonly lines: Array<string> = []
  private partial = ""
  constructor(private readonly keep = 2000) {}
  write(chunk: string): void {
    const parts = (this.partial + chunk).split(/\r?\n/)
    this.partial = parts.pop() ?? ""
    for (const line of parts) this.push(line)
  }
  note(line: string): void {
    this.flush()
    this.push(line)
  }
  flush(): void {
    if (this.partial) this.push(this.partial)
    this.partial = ""
  }
  tail(count: number): ReadonlyArray<string> {
    this.flush()
    return this.lines.slice(-count)
  }
  private push(line: string): void {
    this.lines.push(line)
    if (this.lines.length > this.keep) this.lines.shift()
  }
}

/**
 * A started command. `exited` resolves with the exit code (128 + signal number for a signal) when the command itself ends.
 * `exit` resolves with the same code once its output has closed too, which a child it left in the background can delay.
 */
export interface Running {
  readonly command: string
  readonly pid: number | undefined
  readonly exited: Promise<number>
  readonly exit: Promise<number>
}

const SHELL_META = /[|&;<>()$`\\"'*?[\]#~{}=%\n]/

/**
 * `bun <x>` becomes `bun --no-env-file <x>`, so bun does not load the repo's .env files.
 * Scripts that a package.json script starts can still load them. The fresh copy and the
 * in-place .env refusal cover those.
 */
export const withNoEnvFile = (command: string): string =>
  command.includes("--no-env-file") ? command : command.replace(/(^|[;&|]\s*)bun(?=\s|$)/g, "$1bun --no-env-file")

/** The argv to spawn: the words directly when the command is plain words and the program resolves, else `/bin/sh -c`. */
export const argvFor = (command: string, path: string, cwd: string): ReadonlyArray<string> => {
  const words = command.trim().split(/\s+/)
  const program = words[0] ? Bun.which(words[0], { PATH: path, cwd }) : null
  if (!SHELL_META.test(command) && program) return [program, ...words.slice(1)]
  return ["/bin/sh", "-c", command]
}

const groupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

/** SIGTERM the group this tool started, then SIGKILL whatever is left after 5 s. */
const killGroup = async (running: Running): Promise<void> => {
  const pid = running.pid
  if (pid === undefined || !groupAlive(pid)) return
  try {
    process.kill(-pid, "SIGTERM")
  } catch {
    return
  }
  for (let waited = 0; waited < 5000 && groupAlive(pid); waited += 100) await Bun.sleep(100)
  if (groupAlive(pid)) {
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      // The group ended between the check and the signal.
    }
  }
}

/** Start `command` in a new process group. Closing the Scope kills the group. */
export const start = (
  command: string,
  cwd: string,
  env: Readonly<Record<string, string>>,
  log: OutputLog
): Effect.Effect<Running, SpawnError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: (): Running => {
        const resolved = withNoEnvFile(command)
        const [program, ...args] = argvFor(resolved, env.PATH ?? "", cwd)
        log.note(`$ ${resolved}`)
        const child = spawn(program ?? "/bin/sh", args, { cwd, env: { ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] })
        child.stdout?.setEncoding("utf8").on("data", (chunk: string) => log.write(chunk))
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => log.write(chunk))
        child.on("error", (error) => log.note(`spawn failed: ${error.message}`))
        const codeOn = (event: "exit" | "close") =>
          new Promise<number>((resolve) => {
            child.on("error", () => resolve(127))
            child.on(event, (code: number | null, signal: NodeJS.Signals | null) => resolve(code ?? 128 + (signal ? constants.signals[signal] : 0)))
          })
        return { command: resolved, pid: child.pid, exited: codeOn("exit"), exit: codeOn("close") }
      },
      catch: (cause) => new SpawnError({ command, cause })
    }),
    (running) => Effect.promise(() => killGroup(running))
  )

export interface StepResult {
  readonly command: string
  /** The exit code, or null when the step ran out of time and was killed. */
  readonly exitCode: number | null
  readonly durationMs: number
}

/** How long a step waits for the last output of a command that has exited. A child left in the background can hold it open. */
const DRAIN_MS = 1000

/** Run `command` to its end, or until `timeoutMs`. The group is killed either way. */
export const runStep = (
  command: string,
  cwd: string,
  env: Readonly<Record<string, string>>,
  log: OutputLog,
  timeoutMs: number
): Effect.Effect<StepResult, SpawnError> =>
  Effect.scoped(
    Effect.gen(function*() {
      const started = Date.now()
      const running = yield* start(command, cwd, env, log)
      const code = yield* Effect.promise(() => running.exited).pipe(Effect.timeoutOption(timeoutMs))
      const durationMs = Date.now() - started
      if (Option.isNone(code)) log.note(`timed out after ${Math.round(timeoutMs / 1000)} s`)
      else yield* Effect.promise(() => running.exit).pipe(Effect.timeoutOption(DRAIN_MS))
      return { command: running.command, exitCode: Option.getOrNull(code), durationMs }
    })
  )

/** The HTTP status that `url` answers with, or undefined when nothing answers within `timeoutMs`. */
export const probe = (url: string, timeoutMs = 2000): Effect.Effect<number | undefined> =>
  Effect.tryPromise((signal) => fetch(url, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) })).pipe(
    Effect.tap((response) => Effect.promise(() => response.body?.cancel() ?? Promise.resolve())),
    Effect.map((response) => response.status),
    Effect.orElseSucceed(() => undefined)
  )

/** True when `host:port` cannot be bound because another socket holds it. Other bind errors count as free. */
const bindHeld = (host: string, port: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const server = createServer()
    server.once("error", (error: NodeJS.ErrnoException) => resume(Effect.succeed(error.code === "EADDRINUSE")))
    server.listen({ port, host, exclusive: true }, () => server.close(() => resume(Effect.succeed(false))))
  })

/** True when a TCP connect to `host:port` is accepted within 1 s. It catches a wildcard listener that a bind on macOS misses. */
const connectAccepted = (host: string, port: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const socket = connect({ host, port })
    const done = (accepted: boolean) => {
      socket.destroy()
      resume(Effect.succeed(accepted))
    }
    // A host firewall can drop a connect to a closed port instead of refusing it, so bound the wait.
    socket.setTimeout(1000, () => done(false))
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })

/**
 * True when the health URL's address is already held: a bind on it fails, or a TCP connect to it is accepted. `localhost` can reach either loopback address,
 * so it is held when 127.0.0.1 or ::1 is held. A server that does not answer HTTP can make the app fail with
 * EADDRINUSE. A listener on another address does not count.
 */
export const portHeld = (url: URL): Effect.Effect<boolean> => {
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80))
  // URL keeps an IPv6 host in brackets; listen wants it bare.
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1")
  const hosts = host.toLowerCase() === "localhost" ? ["127.0.0.1", "::1"] : [host]
  return Effect.forEach(hosts, (h) =>
    bindHeld(h, port).pipe(Effect.flatMap((held) => held ? Effect.succeed(true) : connectAccepted(h, port)))
  ).pipe(Effect.map((held) => held.some(Boolean)))
}
