/**
 * The child environment. The child gets only PATH, a fresh HOME, a fresh TMPDIR, CI=1, and
 * toolchain locations that hold no secrets. Nothing else from the caller's environment passes.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { delimiter, dirname, join } from "node:path"

/** The only names a child environment can hold. */
export const ALLOWED_ENV_NAMES = [
  "PATH",
  "HOME",
  "TMPDIR",
  "CI",
  "PLAYWRIGHT_BROWSERS_PATH",
  "RUSTUP_HOME",
  "CARGO_HOME"
] as const

/** Vite 7 and other current tools need this Node or newer. */
export const MIN_NODE: Version = [20, 19, 0]

export type Version = readonly [number, number, number]

/** What the tool learned about the caller's machine at start. Read once, at the CLI edge. */
export interface Host {
  readonly path: string
  readonly home: string
  readonly platform: NodeJS.Platform
  /** The caller's own toolchain settings, when set. */
  readonly playwrightBrowsersPath: string | undefined
  readonly rustupHome: string | undefined
  readonly cargoHome: string | undefined
  /** The directory of the running bun, so `bun` resolves even when PATH lacks it. */
  readonly runtimeDir: string | undefined
}

/** `v20.19.1` or `20.19.1` as a Version, or undefined. */
export const parseVersion = (text: string): Version | undefined => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

export const compareVersions = (a: Version, b: Version): number =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

export interface NodeCandidate {
  readonly dir: string
  readonly version: Version
}

/** The newest candidate at or above MIN_NODE, or undefined. */
export const pickNode = (candidates: ReadonlyArray<NodeCandidate>): NodeCandidate | undefined =>
  candidates
    .filter((c) => compareVersions(c.version, MIN_NODE) >= 0)
    .reduce<NodeCandidate | undefined>((best, c) => (best && compareVersions(best.version, c.version) >= 0 ? best : c), undefined)

/** Every Node on the caller's PATH and under ~/.nvm/versions/node. */
export const findNodes = (host: Host): ReadonlyArray<NodeCandidate> => {
  const found: Array<NodeCandidate> = []
  for (const dir of host.path.split(delimiter).filter(Boolean)) {
    const node = join(dir, "node")
    if (!existsSync(node)) continue
    const run = spawnSync(node, ["--version"], { encoding: "utf8", timeout: 5000, env: { PATH: host.path } })
    const version = run.status === 0 ? parseVersion(run.stdout) : undefined
    if (version) found.push({ dir, version })
  }
  const nvm = join(host.home, ".nvm", "versions", "node")
  if (existsSync(nvm)) {
    for (const name of readdirSync(nvm)) {
      const version = parseVersion(name)
      const dir = join(nvm, name, "bin")
      if (version && existsSync(join(dir, "node"))) found.push({ dir, version })
    }
  }
  return found
}

/** The child PATH: the chosen Node first, then the caller's PATH, then the running bun's directory. */
export const buildPath = (callerPath: string, nodeDir: string | undefined, runtimeDir: string | undefined): string => {
  const dirs = [nodeDir, ...callerPath.split(delimiter), runtimeDir].filter((d): d is string => Boolean(d))
  return [...new Set(dirs)].join(delimiter)
}

/** The real Playwright browser cache for this platform. */
export const playwrightCache = (host: Host): string | undefined => {
  if (host.playwrightBrowsersPath) return host.playwrightBrowsersPath
  if (host.platform === "darwin") return join(host.home, "Library", "Caches", "ms-playwright")
  if (host.platform === "linux") return join(host.home, ".cache", "ms-playwright")
  return undefined
}

export interface ChildEnv {
  readonly env: Readonly<Record<string, string>>
  readonly notes: ReadonlyArray<string>
}

/** The whole child environment, with notes on what was picked. Never holds a caller value beyond the allowed names. */
export const buildChildEnv = (host: Host, home: string, tmp: string, nodes: ReadonlyArray<NodeCandidate>): ChildEnv => {
  const notes: Array<string> = []
  const node = pickNode(nodes)
  if (node) notes.push(`node ${node.version.join(".")} from ${node.dir}`)
  else notes.push(`no Node >= ${MIN_NODE.join(".")} found; PATH order kept`)
  const env: Record<string, string> = {
    PATH: buildPath(host.path, node?.dir, host.runtimeDir),
    HOME: home,
    TMPDIR: tmp,
    CI: "1"
  }
  const browsers = playwrightCache(host)
  if (browsers && existsSync(browsers)) env.PLAYWRIGHT_BROWSERS_PATH = browsers
  const rustup = host.rustupHome ?? join(host.home, ".rustup")
  if (existsSync(rustup)) env.RUSTUP_HOME = rustup
  const cargo = host.cargoHome ?? join(host.home, ".cargo")
  if (existsSync(cargo)) {
    env.CARGO_HOME = cargo
    if (existsSync(join(cargo, "credentials.toml")) || existsSync(join(cargo, "credentials"))) {
      notes.push("warning: CARGO_HOME holds a cargo credentials file; the child can read it")
    }
  }
  return { env, notes }
}

/** The directory of the running executable, when it is bun. */
export const bunDir = (execPath: string): string | undefined =>
  /(^|[\\/])bun(\.exe)?$/.test(execPath) ? dirname(execPath) : undefined
