# zero-key-check

Runs a repo with an empty environment and no secrets in HOME, and checks it by repo kind.
It answers one question: does this repo work for someone who has none of your keys?

## What it checks

The child process gets only these variables:

- `PATH`, with the newest Node >= 20.19 first (from your PATH or `~/.nvm/versions/node`).
- `HOME` and `TMPDIR`, both fresh temp dirs that are removed after the check. If a command leaves something there that cannot be removed, the result notes the path.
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
| any kind, row with `exception` | nothing | never: the verdict is `skipped`, with the row's reason |

Safety rules:

- If the health URL of an app or a central service already answers, or another listener holds its host and port, the result is `port-busy` and nothing is started. `port-busy` is never a pass. An audit whose only misses are busy ports exits `3`, and one that also has a fail or an error exits `1`.
  - Known limit: a `localhost` URL counts as held when either `127.0.0.1` or `::1` is held. So a service that binds only `127.0.0.1` is reported `port-busy` while something else holds `::1` on that port. Write the literal address in the URL to avoid this.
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

## The central list: `repos.json`

`repos.json` at this repo's root names every in-scope repo. There is no per-repo CI gate; a weekly sweep checks the list.
Per-PR CI stays only in knowledge-system and transcriber. token-gateway has no per-PR caller, by design: its row is an exception.

```json
{
  "rows": [
    { "repo": "codebases/lascari-ai/personal-site", "kind": "app",
      "config": { "install": ["npm ci"], "dev": ["npm run dev"], "health": { "url": "http://127.0.0.1:5173/" } } },
    { "repo": "codebases/codecaine/core/canvas", "kind": "library-cli",
      "config": { "test": ["bun run test"] },
      "workspace": { "root": "codebases/codecaine/core", "inputs": [".mirror", "canvas/.mirror"] } },
    { "repo": "codebases/x/y", "kind": "central-service", "exception": { "reason": "health URL unknown" } }
  ]
}
```

- `repo` is relative to the workspace root (`~/workspace`, or `--workspace`).
- `config` holds the same fields as `zero-key.json`. A committed `zero-key.json` in the repo wins over the whole `config`.
- The kind comes from `zero-key.json`, then `config.kind`, then the row's `kind`. `--kind` on the command line overrides all three.
- `exception: { reason }` makes the row report `skipped` with the reason. The row is never run, and never passes or fails.
- `platforms: ["darwin"]` limits a row to those OS platforms. On any other platform the row reports `skipped` with the reason `platform: runs only on darwin`.
- `vendorKeys: { keys, reason }` names vendor keys that an app may still read, with the reason. The row still runs. The check reads no source code, so this field records the decision and adds a note to the result.
- An older audit file (`{ rows: [{ repo, kind }] }`, extra fields ignored) still works with `--audit`.

### Meta-workspace members

A member of a bun meta-workspace (such as `codecaine/core`, whose `members.json` lists separate git repos that core ignores) cannot install alone: its `workspace:*` siblings and its `.mirror/*.tgz` tarballs are not in its own clone.
A row with `"workspace": { "root": "<workspace repo>", "inputs": [...] }` runs the member in a fresh copy of the whole workspace:

1. Clone the workspace repo's HEAD (`git clone --local --no-hardlinks`).
2. Clone each member in the copy's committed `members.json` from its local checkout, at HEAD. Members are shallow clones (`git clone --depth 1` over `file://`), because a member such as docs-system holds about 21 GB of history.
3. Copy each declared input (an ignored path, such as `.mirror`) from the local workspace checkout. The result notes each copied input, because it does not come from git HEAD. `.mirror` comes from a private GitHub release (`bun run mirror`), so a fresh machine must run that first.
4. Delete every `.env*` entry, run `install` at the workspace root of the copy, then run `dev` or `test` in the member's subdir.

The env rules do not change: no `.env` files, and the empty child environment.

## Weekly sweep

`scripts/sweep.ts` runs the audit on `repos.json`, writes the JSON result to a folder, and keeps one GitHub issue in Codecaine-AI/zero-key-check, "Zero-key sweep: failing repos", up to date:

- Fail or error rows: it opens the issue, or updates (and reopens) the one that exists. The body lists each row's repo, verdict, reason and last output line, and each not-checked row under "Not checked".
- No fail or error rows, but a row was not checked (`port-busy`): the run is incomplete. It leaves the issue as it is and prints that the run was incomplete.
- No fail or error rows, and every row checked: it closes the open issue with a comment.

```sh
bun scripts/sweep.ts --out ~/.local/state/zero-key-sweep            # run the audit, then open, update or close the issue
bun scripts/sweep.ts --out /tmp/zks --dry-run                        # print the issue body; never call gh
bun scripts/sweep.ts --out /tmp/zks --repos other.json --workspace ~/workspace
```

`gh` and `git fetch` run with the caller's environment and auth. Only the checked repos run with the empty environment.

Refresh: before the audit, the sweep fetches origin and its default branch in each row's checkout, and points `origin/HEAD` at it. So a renamed default branch is followed, also in a single-branch clone. When origin names no default branch (a detached HEAD), the row is checked only if the fetched default branch is at origin's HEAD commit, else it reports `error`. For a `workspace` row, it fetches the workspace repo first, then each member that the fetched `members.json` names, so it refreshes the same members the audit copies.
It fetches a `no-code` row only when the row has an `origin`.
The audit then runs with `--ref origin-default`: each fresh copy checks out the fetched default branch (`origin/HEAD`, else `origin/main`, else `origin/master`), not the local HEAD.
The sweep never changes, pulls or resets a local checkout. A row whose fetch fails, or whose fetched `members.json` names a member with no local checkout, is not audited, and reports `error` with the reason.
The sweep starts the audit with its own Bun (`process.execPath`), so it does not need `bun` on PATH.

### Dispatch reporters (disabled by default)

Neither reporter starts an audit or replaces the timer. Leave both repository flags unset or `false` pending separate approval.
Both reporters require protected `main`, the first attempt and `lascari-fleet[bot]` as sender, actor and triggering actor.
Pin its numeric ID in `ZERO_KEY_FLEET_ID`. The two `report` jobs share one concurrency group. Enabling both blocks both.

| Dispatch | Required repository flag | Accepted client payload |
|---|---|---|
| [Weekly report](.github/workflows/weekly-report.yml) | `ZERO_KEY_WEEKLY_ENABLED` | Exactly `slot`, `ranAt`, `rawReport`, `checker`, `rows`, `expires`, `digest`. Pin the reviewed main commit as `ZERO_KEY_CHECKER_SHA` and on the sender. |
| [One-time proof](.github/workflows/weekly-proof.yml) | `ZERO_KEY_PROOF_ENABLED` | Only `proofId` and `reviewedSha`. The protected `zero-key-proof` environment must require manual approval of that run. |

For `zero-key-weekly-v3`, the writer checks 31 ordered rows against the pinned manifest and the Chicago Monday 06:00 window.
It reserves `claims/weekly-YYYY-MM-DD.json` and writes `receipts/weekly-YYYY-MM-DD.json` after verifying the outcome.
The sender encodes `ranAt` as UTC with whole seconds and the suffix `.000Z` before hashing.
An exact completed duplicate can only read. It stops if the receipt is no longer the branch tip. A claim without its result stops processing.

For `zero-key-proof-v3`, reserve four variables **only in the protected environment**.
Use a fresh 32-character lowercase hex `ZERO_KEY_PROOF_ID`, reviewed `ZERO_KEY_PROOF_SHA`,
and Unix seconds `ZERO_KEY_PROOF_START` and `ZERO_KEY_PROOF_EXPIRES` at most 900 seconds apart.
[The shared writer](scripts/weekly_report.py) creates one new issue with a fixed proof title, edits it, closes it, reopens it and closes it again.
It uses synthetic rows and writes only `proofs/<id>/{claim,step-1…step-5,done}.json`.
The final file binds the issue number to five ordered pairs of commit ID and SHA-256 of the exact step file.

Both reporters need an existing, protected `zero-key-receipts` branch. Only these reviewed workflows may write to it.
They check GitHub’s signature status, the Actions author, the `web-flow` committer, the unique file addition and exact bytes at the commit and branch.
The writer stops on drift, incomplete reads, more than 100 issues or comments, or any uncertain write.
Only a newly verified final commit starts a second job with no permissions or checkout. A duplicate read produces no witness.

The consuming host must verify both the receipt history and GitHub Actions history independently. A claim or receipt alone cannot prove delivery.

1. Check each file's history for a single signed addition. Verify its signing key, identities and exact bytes at that commit and the branch.
   Confirm the issue outcome and the uninterrupted single-parent chain from the trusted prior tip to the current tip.
   Weekly requires the claim followed by the receipt. Proof requires the claim, steps 1 through 5 in order and `done.json`.
2. Verify the repository, expected workflow, `repository_dispatch` event, protected `main`, pinned revision, fleet actor ID and login, and triggering actor.
   Require a successful first attempt of the matching run. For proof, also match the run URL in the claim.
3. Read GitHub's [jobs API](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt) for that same run and attempt.
   Require exactly two completed, successful jobs named `report` and `Verified receipt <sha>`.
   Replace `<sha>` with the full 40 lowercase hex digits of the final receipt or proof commit.

Branch protection and commit metadata do not guarantee exclusive push access. Unauthorized additions can disrupt delivery.
Hold delivery on any unexpected addition, missing evidence or mismatch.
After a proof attempt, disable the proof flag. Preserve the run and any partial issue for read-only review. Never retry or rerun.

### Weekly timer on dev-01 (systemd user units)

dev-01 is Linux. The lead installs these units; this repo does not install them.

`~/.config/systemd/user/zero-key-sweep.service`:

```ini
[Unit]
Description=Zero-key sweep of repos.json
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
# systemd gives user units a minimal PATH. The sweep and its checks need bun, node, git and gh.
# On dev-01 (checked 2026-12-05): bun in ~/.bun/bin, gh in /usr/local/bin (both also linked in ~/.local/bin),
# node 22 and git in /usr/bin. ~/.cargo/bin is for Rust rows (parley); dev-01 has no cargo yet.
Environment=PATH=%h/.bun/bin:%h/.local/bin:%h/.cargo/bin:/usr/local/bin:/usr/bin:/bin
WorkingDirectory=%h/workspace/codebases/codecaine/tools/zero-key-check
ExecStart=%h/.bun/bin/bun scripts/sweep.ts --out %h/.local/state/zero-key-sweep
TimeoutStartSec=6h
```

`~/.config/systemd/user/zero-key-sweep.timer`:

```ini
[Unit]
Description=Weekly zero-key sweep

[Timer]
OnCalendar=Mon *-*-* 06:00:00
Persistent=true
RandomizedDelaySec=15min

[Install]
WantedBy=timers.target
```

```sh
loginctl enable-linger "$USER"   # run user timers without a login session
systemctl --user daemon-reload
systemctl --user enable --now zero-key-sweep.timer
systemctl --user list-timers zero-key-sweep.timer
journalctl --user -u zero-key-sweep.service   # the last run's output
```

`gh auth status` must pass for that user, because the service uses its gh login.

## Local use

```sh
bun install
bun src/cli.ts ../my-repo                    # fresh copy, kind from zero-key.json
bun src/cli.ts ../my-repo --kind library-cli # kind from the flag
bun src/cli.ts ../my-repo --in-place         # no clone and no install; refuses any .env* file or symlink anywhere, node_modules too
bun src/cli.ts --audit repos.json           # each row of the central list, relative to ~/workspace
bun src/cli.ts ../my-repo --json             # machine-readable result
```

From another directory, without a clone of this repo in your PATH:

```sh
bunx --bun --package file:/path/to/zero-key-check zero-key-check ../my-repo
```

Exit codes: `0` all passed (skipped rows count as passed), `1` a check failed or could not run, `2` bad arguments, `3` only busy ports.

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
python3 -B -m unittest discover -s test  # offline dispatch tests, Python 3.11+
```

The Bun tests copy each repo under `fixtures/` to a temp dir, make it a git repo, and run the CLI on it.
