# zero-key-check

Runs a repo with an empty environment and no secrets in HOME, and checks it by repo kind.
It answers one question: does this repo work for someone who has none of your keys?

## What it checks

The child process gets only these variables:

- `PATH`, with the newest Node >= 20.19 first (from your PATH or `~/.nvm/versions/node`).
- `HOME` and `TMPDIR`, both fresh temp dirs that are removed after the check.
- `CI=1`.
- `PLAYWRIGHT_BROWSERS_PATH`, `RUSTUP_HOME` and `CARGO_HOME`, set to the real toolchain dirs when they exist.

By default the check clones the repo's HEAD into a temp dir (`git clone --local --no-hardlinks`), runs the install command, then runs the kind's check.
For a project in a monorepo subdir, the check clones the git toplevel and works in the same subdir of the clone.
The clone never sees untracked files. The check also deletes every `.env*` file or symlink in the clone (in any letter case, so `.ENV` too), at any depth and inside `node_modules` too, before and after install. It lists the deleted paths, never the values.
The kind and commands come from the committed `zero-key.json` in the clone, not from uncommitted edits.
`bun` commands run with `--no-env-file`.
Git commands that the check starts get the same empty environment, with fsmonitor and hooks off.

| Kind | Runs | Passes when |
|---|---|---|
| `app` | install, then dev | the health URL answers HTTP 200 within the timeout (default 60 s) |
| `app` with `desktop: true` | install, then test | the test command exits 0. The app is never started |
| `library-cli` | install, then test | the test command exits 0 |
| `central-service` | install, then the start command twice | see [Central services](#central-services) |
| `no-code` | nothing | always, with a note |

Safety rules:

- If an app's health URL already answers, the result is `port-busy` and the app is not started.
- Each command runs in its own process group. The check kills that group at the end, and nothing else.
- The check never prints environment values.

## Central services

A central service holds vendor keys, so it must refuse to start without them.
`requiredKeys` is required for this kind. The check never reads the output to find key names.
It runs the start command (the last `dev` command) two times, each in a 30 s window:

1. **No keys.** It must exit non-zero within the window. Still running, or exit 0, is a fail.
2. **Fake keys.** Each `requiredKeys` name is set to `zkc-fake-<NAME>`. It must not fail the same way.
   - Pass: it still runs at the end of the window.
   - Pass: it exits with a different exit code than run 1.
   - Pass: it lasts at least 2 s longer than run 1, for example when fake keys clear startup and a vendor call fails later.
   - Fail: anything else. Then the service fails the same way with fake keys, so a missing key is not the cause.

The check stops each run's whole process group, so a server from run 2 does not stay up.

## Add `zero-key.json`

Put a `zero-key.json` at the repo root. Only `kind` is required.

```json
{
  "kind": "app",
  "install": ["bun install"],
  "dev": ["bun dev"],
  "test": ["bun test"],
  "health": { "url": "http://localhost:5173", "timeoutSec": 60 },
  "requiredKeys": ["DEEPGRAM_API_KEY"],
  "desktop": false
}
```

Defaults: install `bun install`, dev `bun dev`, test `bun test`, health timeout 60 s.
With more than one `dev` command, the last one is the long-running one.
An empty list for a step that the kind runs (for example `"test": []` on a library) is a config error.
`--kind` on the command line overrides `kind` in the file.

## Local use

```sh
bun install
bun src/cli.ts ../my-repo                    # fresh copy, kind from zero-key.json
bun src/cli.ts ../my-repo --kind library-cli # kind from the flag
bun src/cli.ts ../my-repo --in-place         # no clone and no install; refuses any .env* file or symlink anywhere, node_modules too
bun src/cli.ts --audit audit.json            # rows: [{ "repo": "codebases/x/y", "kind": "app" }], relative to ~/workspace
bun src/cli.ts ../my-repo --json             # machine-readable result
```

From another directory, without a clone of this repo in your PATH:

```sh
bunx --bun --package file:/path/to/zero-key-check zero-key-check ../my-repo
```

Exit codes: `0` all passed, `1` a check failed or could not run, `2` bad arguments, `3` only busy ports.

## GitHub Action

This repo must be public, so that repos in another org (Codecaine-AI and Lascari-AI) can use it.

In a Codecaine-AI or Lascari-AI repo, add `.github/workflows/zero-key.yml`:

```yaml
name: zero-key
on: [push, pull_request]
permissions:
  contents: read
jobs:
  zero-key:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Codecaine-AI/zero-key-check@v1
        with:
          kind: library-cli # optional; leave it out to read zero-key.json
```

Or call the reusable workflow:

```yaml
jobs:
  zero-key:
    uses: Codecaine-AI/zero-key-check/.github/workflows/zero-key.yml@v1
    with:
      kind: app
```

Inputs: `path` (default `.`, can be a subdir such as `packages/api` in a monorepo) and `kind` (optional).

## Development

```sh
bun install
bun test
```

The tests copy each repo under `fixtures/` to a temp dir, make it a git repo, and run the CLI on it.
