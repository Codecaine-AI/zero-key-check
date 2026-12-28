"""Exercise both dispatches against an in-memory GitHub. No network or credentials."""

import base64
import hashlib
import io
import json
import re
import unittest
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from scripts import weekly_report as report

ROOT = Path(__file__).resolve().parents[1]
SHA = "a" * 40
BOT = "lascari-fleet[bot]"
REPO = "Codecaine-AI/zero-key-check"
TITLE = "Zero-key sweep: failing repos"
BRANCH = "zero-key-receipts"
ACTOR = dict(login="github-actions[bot]", id=41898282, type="Bot")
ACTIONS = {"__typename": "Bot", "login": "github-actions", "databaseId": 41898282}
KEY = "weekly-2026-12-28"
CLAIM, RECEIPT = f"claims/{KEY}.json", f"receipts/{KEY}.json"
AT = "2026-12-28T12:10:00.000Z"
NOW = int(datetime.fromisoformat(AT).timestamp())
ID = "0123456789abcdef" * 2
PREFIX = "proofs/" + ID
PROOF = {"proofId": ID, "reviewedSha": SHA}
PROOF_TITLE = "CP3 disposable zero-key proof " + ID
ENV = dict(
    GITHUB_EVENT_NAME="repository_dispatch",
    GITHUB_REPOSITORY=REPO,
    GITHUB_REF="refs/heads/main",
    GITHUB_REF_PROTECTED="true",
    GITHUB_RUN_ATTEMPT="1",
    GITHUB_RUN_ID="1001",
    GITHUB_ACTOR=BOT,
    GITHUB_TRIGGERING_ACTOR=BOT,
    GITHUB_ACTOR_ID="7331",
    FLEET_ID="7331",
    GITHUB_SHA=SHA,
    GITHUB_WORKFLOW_SHA=SHA,
    REVIEWED_SHA=SHA,
    WEEKLY_ENABLED="true",
    PROOF_ENABLED="",
)
APPROVED = dict(
    ENV,
    WEEKLY_ENABLED="false",
    PROOF_ENABLED="true",
    PROOF_ID=ID,
    PROOF_START=str(NOW),
    PROOF_EXPIRES=str(NOW + 900),
)
ERRORS = (ValueError, KeyError, TypeError, TimeoutError, OSError, IndexError)


def pack(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")


def rehash(p):
    return dict(p, digest=hashlib.sha256(pack({k: v for k, v in p.items() if k != "digest"})).hexdigest())


def payload(*verdicts):
    manifest = json.loads((ROOT / "repos.json").read_text())["rows"]
    rows = [[r["repo"], "skipped" if i in (5, 11) else "pass", "", ""] for i, r in enumerate(manifest)]
    for i, verdict in enumerate(verdicts):
        rows[i][1:] = [verdict, "sha256-" + "c" * 64, "" if verdict == "port-busy" else "sha256-" + "d" * 64]
    return rehash(dict(slot=KEY[7:], ranAt=AT, checker=SHA, rawReport="b" * 64, rows=rows, expires=NOW + 300))


def event(mode, p):
    return dict(
        action=f"zero-key-{mode}-v3",
        repository=dict(full_name=REPO, default_branch="main"),
        sender=dict(login=BOT, id=7331, type="Bot"),
        client_payload=deepcopy(p),
    )


def issue(n, state, title=TITLE, body="original"):
    return dict(
        __typename="Issue",
        id=f"I_{n}",
        number=n,
        title=title,
        state=state,
        url=f"https://github.com/{REPO}/issues/{n}",
        updatedAt="t0",
        body=body,
        editor=None,
        lastEditedAt=None,
        author=None,
        comments=dict(totalCount=0, nodes=[]),
        timelineItems=dict(nodes=[]),
    )


class GitHub:
    """Model the wire calls, including failure after a side effect."""

    def __init__(self, *existing):
        self.issues = {n: issue(n, state) for n, state in existing}
        self.tip = "0" * 40
        self.files, self.history, self.commits = {}, {}, {}
        self.writes, self.calls, self.bodies = [], [], []
        self.after = {}
        self.status, self.link, self.now = {}, None, NOW
        self.lost = self.expire = None

    def run(self, p=PROOF, *, mode="proof", message=None, cli=False, **updates):
        self.mode = mode
        env = dict(APPROVED if mode == "proof" else ENV, **updates)
        with (
            patch.object(report.http.client, "HTTPSConnection", self.connect),
            patch.object(report, "os", SimpleNamespace(environ=dict(env, TOKEN=""))),
            patch.object(report, "time", SimpleNamespace(time=lambda: self.now)),
        ):
            if cli:
                return report.cli(mode)
            return report.main(mode, message or event(mode, p), env)

    def weekly(self, p, **updates):
        return self.run(p, mode="weekly", **updates)

    def connect(self, hostname, timeout):
        assert hostname == "api.github.com" and timeout == 12

        def request(method, path, body, headers):
            self.calls.append((method, path))
            data = json.loads(body) if body else None
            if path == "/graphql":
                assert method == "POST"
                op, obj = self.graph(data)
            else:
                assert path.startswith("/repos/" + REPO + "/")
                op, obj = self.rest(method, path.removeprefix("/repos/" + REPO), data)
            if op == self.lost or (self.lost == len(self.writes) and self.writes[-1] == op):
                raise TimeoutError("lost response")
            self.now += 0.01
            if op == self.expire or (self.expire == len(self.writes) and self.writes[-1] == op):
                self.now = NOW + 900
            reply = deepcopy(obj)
            if op in self.after:
                self.after[op](reply)
            raw = io.BytesIO(pack(reply))
            raw.status = self.status.get(op, 201 if method == "PUT" else 200)
            raw.getheader = lambda name: self.link
            conn.getresponse = lambda: raw

        conn = SimpleNamespace(request=request, close=lambda: None)
        return conn

    def rest(self, method, url, data):
        u = urlsplit(url)
        q = parse_qs(u.query)
        if u.path == f"/git/ref/heads/{BRANCH}":
            assert method == "GET" and not q
            return "tip", dict(ref="refs/heads/" + BRANCH, object=dict(type="commit", sha=self.tip))
        if u.path == "/commits":
            path = q["path"][0]
            ref = q["sha"][0]
            assert ref == self.tip or ref in self.commits
            assert method == "GET" and q == dict(sha=[ref], path=[path], per_page=["2"])
            if path == PREFIX:
                return "history", [h[0] for k, h in self.history.items() if k.startswith(PREFIX + "/") and h][:2]
            return "history", self.history.get(path, [])
        if u.path.startswith("/commits/"):
            assert method == "GET" and not q
            return "commit", self.commits[u.path.split("/")[-1]]
        assert u.path.startswith("/contents/")
        path = u.path.removeprefix("/contents/")
        if self.mode == "proof":
            assert re.fullmatch(PREFIX + r"/(claim|step-[1-5]|done)\.json", path)
        else:
            assert path in (CLAIM, RECEIPT)
        if method == "GET":
            sha = self.history[path][0]["sha"]
            assert q in (dict(ref=[BRANCH]), dict(ref=[sha]))
            raw = self.files[path]
            return "branch" if q["ref"] == [BRANCH] else "file", dict(
                path=path,
                type="file",
                size=len(raw),
                encoding="base64",
                sha=self.commits[sha]["files"][0]["sha"],
                content=base64.encodebytes(raw).decode("ascii"),
            )
        assert method == "PUT" and not q and data.keys() == {"branch", "message", "content"}
        assert data["branch"] == BRANCH and data["message"] == f"zero-key-{self.mode}-v3 " + path
        assert path not in self.files
        raw = base64.b64decode(data["content"], validate=True)
        assert pack(json.loads(raw)) == raw
        self.writes.append(path)
        self.files[path] = raw
        parent, self.tip = self.tip, f"{len(self.writes):040x}"
        blob = hashlib.sha1(b"blob %d\0" % len(raw) + raw).hexdigest()
        self.history[path] = [dict(sha=self.tip)]
        self.commits[self.tip] = dict(
            sha=self.tip,
            parents=[dict(sha=parent)],
            author=deepcopy(ACTOR),
            committer=dict(login="web-flow", id=19864447, type="User"),
            files=[dict(filename=path, status="added", sha=blob)],
            commit=dict(
                message=data["message"],
                verification=dict(verified=True, reason="valid", signature="simulated", payload="simulated"),
            ),
        )
        return path, dict(commit=dict(sha=self.tip), content=dict(path=path))

    def graph(self, data):
        q, v = data["query"], data["variables"]
        if q == report.QUERY:
            assert set(v) == {"n", "detail"}
            nodes = [
                {k: x[k] for k in ("id", "number", "state", "title", "updatedAt")} for x in self.issues.values()
            ]
            repo = dict(
                id="R_repo",
                nameWithOwner=REPO,
                hasIssuesEnabled=True,
                issues=dict(totalCount=len(nodes), nodes=nodes),
            )
            if v["detail"]:
                repo["issue"] = deepcopy(self.issues.get(v["n"]))
            return "observe", dict(data=dict(repository=repo))
        op = next(k for k in ("CREATE", "EDIT", "COMMENT", "CLOSE") if q == getattr(report, k))
        self.writes.append(op)
        if op in ("CREATE", "EDIT"):
            self.bodies.append(v["body"])
        if self.mode == "proof" and op != "CREATE":
            assert v["id"] == "I_201"
        if op == "CREATE":
            assert (
                set(v) == {"repo", "title", "body"}
                and v["repo"] == "R_repo"
                and v["title"] == (TITLE if self.mode == "weekly" else PROOF_TITLE)
            )
            assert 201 not in self.issues
            x = self.issues[201] = issue(201, "OPEN", v["title"], v["body"])
            x["author"] = deepcopy(ACTIONS)
            return op, dict(data=dict(createIssue=dict(issue=dict(id=x["id"], number=201))))
        x = next(obj for obj in self.issues.values() if obj["id"] == v["id"])
        assert set(v) == ({"id"} if op == "CLOSE" else {"id", "body"})
        x["updatedAt"] = str(len(self.writes))
        if op == "COMMENT":
            c = x["comments"]
            c["totalCount"] += 1
            added = dict(url=x["url"] + f"#issuecomment-{c['totalCount']}", body=v["body"])
            c["nodes"].append(
                dict(added, isMinimized=False, author=deepcopy(ACTIONS), editor=None, lastEditedAt=None)
            )
            return op, dict(data=dict(addComment=dict(commentEdge=dict(node=added))))
        state = "CLOSED" if op == "CLOSE" else "OPEN"
        if state != x["state"]:
            x["timelineItems"]["nodes"] = [
                dict(
                    __typename="ClosedEvent" if op == "CLOSE" else "ReopenedEvent",
                    id="event" + str(len(self.writes)),
                    actor=deepcopy(ACTIONS),
                )
            ]
        x["state"] = state
        if op == "EDIT":
            x.update(body=v["body"], lastEditedAt=x["updatedAt"], editor=deepcopy(ACTIONS))
        return op, dict(data=dict(updateIssue=dict(issue=dict(id=x["id"], state=state, body=x["body"]))))


class DispatchTests(unittest.TestCase):
    def test_both_entry_points_require_the_correct_gate_actor_and_reviewed_main(self):
        for mode, env, p in (("weekly", ENV, payload()), ("proof", APPROVED, PROOF)):
            wrong = [{key: "wrong"} for key in env if key != "GITHUB_RUN_ID" or mode == "proof"]
            wrong += [dict(WEEKLY_ENABLED=flag, PROOF_ENABLED=flag) for flag in ("", "false", "true")]
            for changes in wrong:
                with self.subTest(mode=mode, changes=changes):
                    g = GitHub()
                    with self.assertRaises(ERRORS):
                        g.run(p, mode=mode, **changes)
                    self.assertFalse(g.calls)
            for key, value in [("login", "other"), ("type", "User"), ("id", True), ("id", 7332)]:
                g = GitHub()
                e = event(mode, p)
                e["sender"][key] = value
                with self.assertRaises(ERRORS):
                    g.run(mode=mode, message=e)
                self.assertFalse(g.calls)
            other = "proof" if mode == "weekly" else "weekly"
            for e in [event(other, p), event(mode, PROOF if mode == "weekly" else payload())]:
                g = GitHub()
                with self.assertRaises(ERRORS):
                    g.run(mode=mode, message=e)
                self.assertFalse(g.calls)

    def test_only_seven_fields_current_chicago_slot_and_sanitized_manifest(self):
        p = payload("fail", "port-busy")
        invalid = [dict(p, digest="f" * 64)]
        for changes in (
            dict(number=1),
            dict(before={}),
            dict(checker="b" * 40),
            dict(rawReport="x"),
            dict(slot="2026-12-29"),
            dict(ranAt="2026-12-28T11:59:59.000Z"),
            dict(ranAt="2026-12-28T23:00:00.000Z"),
            dict(expires=True),
            dict(expires=NOW),
            dict(expires=NOW + 301),
            dict(rows=p["rows"][:-1]),
            dict(rows=p["rows"][::-1]),
        ):
            invalid.append(rehash(dict(p, **changes)))
        for i, j, value in [
            (0, 0, "../path"),
            (0, 1, "ok"),
            (0, 2, "@person"),
            (0, 3, "$(command)"),
            (0, 3, "a" * 15000),
            (1, 3, "sha256-" + "0" * 64),
            (2, 2, "reason"),
            (5, 1, "pass"),
            (11, 1, "pass"),
            (2, 1, "skipped"),
        ]:
            q = deepcopy(p)
            q["rows"][i][j] = value
            invalid.append(rehash(q))
        for q in invalid:
            g = GitHub()
            with self.assertRaises(ERRORS):
                g.weekly(q)
            self.assertFalse(g.calls)

    def test_local_monday_cutoff_across_both_dst_changes(self):
        for day, hour, following, boundary in [
            ("2027-03-08", 12, "2027-03-15", 11),
            ("2027-11-01", 11, "2027-11-08", 12),
        ]:
            start = int(datetime.fromisoformat(f"{day}T{hour}:00:00Z").timestamp())
            end = int(datetime.fromisoformat(f"{following}T{boundary}:00:00Z").timestamp())
            for now, at, expires, valid in [
                (start, start - 1, start + 120, False),
                (start, start, start + 300, True),
                (start + 21500, start, start + 21601, False),
                (end - 100, end - 150, end, True),
                (end - 100, end - 150, end + 1, False),
            ]:
                ts = datetime.fromtimestamp(at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
                p = rehash(dict(payload(), slot=day, ranAt=ts, expires=expires))
                with patch.object(report, "time", SimpleNamespace(time=lambda: now)):
                    if valid:
                        self.assertEqual(report.validate("weekly", event("weekly", p), ENV), (at, expires))
                    else:
                        with self.assertRaises(ERRORS):
                            report.validate("weekly", event("weekly", p), ENV)

    def test_short_proof_window_and_no_caller_control_of_issue_or_checkout(self):
        for changes in (
            dict(PROOF_START=str(NOW + 1)),
            dict(PROOF_EXPIRES=str(NOW + 901)),
            dict(PROOF_START=str(NOW - 300), PROOF_EXPIRES=str(NOW)),
        ):
            g = GitHub()
            with self.assertRaises(ERRORS):
                g.run(**changes)
            self.assertFalse(g.calls)
        for changes in (
            dict(number=42),
            dict(title=TITLE),
            dict(rows=[]),
            dict(slot=KEY),
            dict(command="touch x"),
            dict(ref="main"),
            dict(proofId="b" * 32),
            dict(reviewedSha="b" * 40),
        ):
            g = GitHub()
            with self.assertRaises(ERRORS):
                g.run(dict(PROOF, **changes))
            self.assertFalse(g.calls)
        for bad in ("", "../receipts", "A" * 32, ID + "\n"):
            g = GitHub()
            with self.assertRaises(ERRORS):
                g.run(dict(PROOF, proofId=bad), PROOF_ID=bad)
            self.assertFalse(g.calls)


class WitnessTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.event = Path(tmp.name) / "event.json"
        self.output = Path(tmp.name) / "output"

    def dispatch(self, g, mode, **updates):
        self.event.write_bytes(pack(event(mode, PROOF if mode == "proof" else payload("fail"))))
        self.output.write_bytes(b"")
        g.run(mode=mode, cli=True, GITHUB_EVENT_PATH=str(self.event), GITHUB_OUTPUT=str(self.output), **updates)

    def test_cli_exports_only_the_new_receipt_or_done_commit(self):
        for mode, final in (("weekly", RECEIPT), ("proof", PREFIX + "/done.json")):
            g = GitHub()
            self.dispatch(g, mode)
            self.assertEqual(g.tip, g.history[final][0]["sha"])
            self.assertEqual(self.output.read_bytes(), f"receipt_sha={g.tip}\n".encode())
            writes = list(g.writes)
            if mode == "weekly":
                self.dispatch(g, mode)
            else:
                with self.assertRaises(ValueError):
                    self.dispatch(g, mode)
            self.assertEqual(g.writes, writes)
            self.assertEqual(self.output.read_bytes(), b"")

    def test_library_never_exports_an_output(self):
        for mode in ("weekly", "proof"):
            g = GitHub()
            p = PROOF if mode == "proof" else payload()
            self.assertEqual(g.run(p, mode=mode, GITHUB_OUTPUT=str(self.output)), g.tip)
            self.assertFalse(self.output.exists())

    def test_no_output_after_uncertain_write_drift_or_failed_guard(self):
        for mode, final in (("weekly", RECEIPT), ("proof", PREFIX + "/done.json")):
            for fault in ("lost", "drift", "rerun"):
                with self.subTest(mode=mode, fault=fault):
                    g = GitHub()
                    if fault == "lost":
                        g.lost = final
                    if fault == "drift":
                        if mode == "proof":
                            g.after[final] = lambda _: g.history[PREFIX + "/step-1.json"].clear()
                        else:
                            g.after[final] = lambda _: setattr(g, "tip", "f" * 40)
                    with self.assertRaises(ERRORS):
                        self.dispatch(g, mode, GITHUB_RUN_ATTEMPT="2" if fault == "rerun" else "1")
                    self.assertEqual(g.writes[-1:], [] if fault == "rerun" else [final])
                    self.assertEqual(self.output.read_bytes(), b"")

    def test_final_clock_check_precedes_output(self):
        for mode in ("weekly", "proof"):
            g = GitHub()
            write = getattr(report, mode)

            def expire(*args):
                tip = write(*args)
                g.now = NOW + 900
                return tip

            with patch.object(report, mode, expire), self.assertRaises(ValueError):
                self.dispatch(g, mode)
            self.assertEqual(self.output.read_bytes(), b"")

    def test_missing_output_path_stops_before_any_request(self):
        g = GitHub()
        self.event.write_bytes(pack(event("proof", PROOF)))
        with self.assertRaises(KeyError):
            g.run(cli=True, GITHUB_EVENT_PATH=str(self.event))
        self.assertFalse(g.calls)

    def test_cli_rejects_malformed_output(self):
        for bad in ("", SHA.upper(), SHA[:-1], SHA + "0", "g" * 40, SHA + "\n", SHA + "\nx=y"):
            with patch.object(report, "main", return_value=bad), self.assertRaises(ValueError):
                self.dispatch(GitHub(), "weekly")
            self.assertEqual(self.output.read_bytes(), b"")


class WeeklyTests(unittest.TestCase):
    def test_exact_receipts_and_read_only_duplicate(self):
        for rows, actions in [
            ((), ("Nothing", "Close", "Nothing")),
            (("port-busy",), ("Incomplete",) * 3),
            (("fail",), ("Create", "Update", "Reopen")),
            (("error", "port-busy"), ("Create", "Update", "Reopen")),
        ]:
            for i, existing in enumerate([[], [(42, "OPEN"), (92, "CLOSED")], [(6, "CLOSED"), (92, "CLOSED")]]):
                g = GitHub(*existing)
                g.issues[150] = issue(150, "OPEN", PROOF_TITLE)
                p, action = payload(*rows), actions[i]
                self.assertEqual(g.weekly(p), g.history[RECEIPT][0]["sha"])
                n = [201 if action == "Create" else None, 42, 92][i]
                state = (
                    "OPEN"
                    if rows and rows[0] in ("fail", "error")
                    else ["ABSENT", "OPEN" if rows else "CLOSED", "CLOSED"][i]
                )
                self.assertEqual(
                    g.files[RECEIPT], pack(dict(key=KEY, digest=p["digest"], action=action, number=n, state=state))
                )
                self.assertEqual(set(g.files), {CLAIM, RECEIPT})
                writes = list(g.writes)
                self.assertIsNone(g.weekly(p))
                self.assertEqual(g.writes, writes)
                self.assertEqual(g.issues[150], issue(150, "OPEN", PROOF_TITLE))

    def test_no_resume_after_lost_response_at_any_write(self):
        for lost, existing, p in [
            (CLAIM, [], payload()),
            ("CREATE", [], payload("fail")),
            ("EDIT", [(1, "CLOSED")], payload("error")),
            ("EDIT", [(1, "OPEN")], payload("fail")),
            ("COMMENT", [(1, "OPEN")], payload()),
            ("CLOSE", [(1, "OPEN")], payload()),
            (RECEIPT, [], payload("fail")),
        ]:
            g = GitHub(*existing)
            g.lost = lost
            with self.assertRaises(TimeoutError):
                g.weekly(p)
            first = list(g.writes)
            self.assertEqual(first[-1], lost)
            g.lost = None
            if lost == RECEIPT:
                self.assertIsNone(g.weekly(p))
            else:
                with self.assertRaises(ERRORS):
                    g.weekly(p)
            self.assertEqual(first, g.writes)

    def test_replay_requires_same_digest_complete_history_and_current_issue(self):
        p = payload("fail")
        for fault in (
            "conflict",
            "issue",
            "missing claim",
            "missing result",
            "multiple",
            "wrong bytes",
            "moved tip",
        ):
            g = GitHub()
            g.weekly(p)
            if fault == "issue":
                g.issues[201]["body"] = "different"
            if fault == "missing claim":
                g.history[CLAIM] = []
            if fault == "missing result":
                g.history[RECEIPT] = []
            if fault == "multiple":
                g.history[RECEIPT] *= 2
            if fault == "wrong bytes":
                g.files[RECEIPT] += b"\n"
            if fault == "moved tip":
                g.tip = "9" * 40
            with self.assertRaises(ERRORS):
                g.weekly(payload("error") if fault == "conflict" else p)
            self.assertEqual(g.writes, [CLAIM, "CREATE", RECEIPT])

    def test_ambiguous_missing_paginated_denied_or_partial_read_holds(self):
        for op, status in [("tip", 404), ("history", 302), ("observe", 403), (CLAIM, 422), (CLAIM, 200)]:
            g = GitHub()
            g.status[op] = status
            with self.assertRaises(ERRORS):
                g.weekly(payload("fail"))
            self.assertEqual(g.writes, [CLAIM] if op == CLAIM else [])

        pages, partial, errors = GitHub(), GitHub(), GitHub()
        pages.link = "more"
        partial.after["observe"] = lambda r: r["data"]["repository"]["issues"].update(totalCount=1)
        errors.after["observe"] = lambda r: r.update(errors=[{}])
        for g in (pages, partial, errors, GitHub((1, "OPEN"), (2, "OPEN"))):
            with self.assertRaises(ERRORS):
                g.weekly(payload("fail"))
            self.assertFalse(g.writes)

    def test_signed_creation_commit_and_exact_contents_at_both_refs(self):
        for op, corrupt in [
            ("commit", lambda r: r["commit"]["verification"].update(verified=False)),
            ("commit", lambda r: r["author"].update(id=7331)),
            ("commit", lambda r: r["committer"].update(id=7331)),
            ("commit", lambda r: r["commit"].update(message="wrong")),
            ("commit", lambda r: r["parents"][0].update(sha="9" * 40)),
            ("commit", lambda r: r["files"][0].update(status="modified")),
            ("commit", lambda r: r["files"].append({})),
            ("commit", lambda r: r["files"][0].update(sha="b" * 40)),
            ("branch", lambda r: r.update(content="e30=")),
            ("file", lambda r: r.update(content="e30=")),
        ]:
            g = GitHub()
            g.after[op] = corrupt
            with self.assertRaises(ERRORS):
                g.weekly(payload("fail"))
            self.assertEqual(g.writes, [CLAIM])

    def test_unverified_comment_must_never_close(self):
        for corrupt in [
            lambda g, x, c, r: c.update(isMinimized=True),
            lambda g, x, c, r: c["author"].update(databaseId=1),
            lambda g, x, c, r: c.update(body="different"),
            lambda g, x, c, r: c.update(lastEditedAt="now"),
            lambda g, x, c, r: x.update(body="different"),
            lambda g, x, c, r: r.update(errors=[{}]),
            lambda g, x, c, r: setattr(g, "now", NOW + 300),
            lambda g, x, c, r: setattr(g, "tip", "f" * 40),
        ]:
            g = GitHub((42, "OPEN"))
            x = g.issues[42]
            g.after["COMMENT"] = lambda r: corrupt(g, x, x["comments"]["nodes"][-1], r)
            with self.assertRaises(ERRORS):
                g.weekly(payload())
            self.assertEqual(g.writes, [CLAIM, "COMMENT"])


class ProofTests(unittest.TestCase):
    def test_receipts_bind_actions_author_and_github_committer(self):
        for role, change in (
            ("committer", ACTOR),
            ("committer", {"id": 19864447.0}),
            ("committer", {"type": "Bot"}),
            ("committer", {"login": "other"}),
            ("author", {"id": 41898282.0}),
            ("author", {"login": "web-flow", "type": "User", "id": 19864447}),
        ):
            with self.subTest(role=role, change=change):
                g = GitHub()
                g.after["commit"] = lambda response: response[role].update(change)
                with self.assertRaises(ValueError):
                    g.run()
                self.assertEqual(g.writes, [PREFIX + "/claim.json"])

    def test_actions_bot_logins_are_specific_to_each_api(self):
        # The same Bot ID has different login strings on the two APIs.
        g = GitHub()
        g.after["commit"] = lambda response: response["author"].update(login="github-actions")
        with self.assertRaises(ValueError):
            g.run()
        self.assertEqual(g.writes, [PREFIX + "/claim.json"])

        g = GitHub()
        g.after["CREATE"] = lambda _: g.issues[201]["author"].update(login="github-actions[bot]")
        with self.assertRaises(ValueError):
            g.run()
        self.assertEqual(g.writes, [PREFIX + "/claim.json", "CREATE"])

    def test_one_new_issue_five_bound_steps_two_distinct_comments_and_no_replay(self):
        g = GitHub((42, "OPEN"), (45, "CLOSED"))
        before = deepcopy(g.issues)
        self.assertEqual(g.run(), g.history[PREFIX + "/done.json"][0]["sha"])
        x = g.issues[201]
        self.assertEqual((x["title"], x["state"]), (PROOF_TITLE, "CLOSED"))
        self.assertEqual({n: g.issues[n] for n in before}, before)
        self.assertEqual(len(set(g.bodies)), 3)
        self.assertIn("| error |", g.bodies[1])
        self.assertIn("| port-busy |", g.bodies[1])
        self.assertEqual(x["body"], g.bodies[2])
        comments = x["comments"]["nodes"]
        self.assertEqual(len({c["body"] for c in comments}), 2)
        self.assertEqual(
            [op for op in g.writes if "/" not in op],
            ["CREATE", "EDIT", "COMMENT", "CLOSE", "EDIT", "COMMENT", "CLOSE"],
        )
        self.assertEqual(len(g.files), 7)
        claim = json.loads(g.files[PREFIX + "/claim.json"])
        self.assertEqual(claim["runUrl"], f"https://github.com/{REPO}/actions/runs/1001")
        self.assertEqual(claim["sender"], dict(login=BOT, id=7331))
        done = json.loads(g.files[PREFIX + "/done.json"])
        self.assertEqual(done, dict(PROOF, number=201, steps=done["steps"]))
        self.assertEqual(len(done["steps"]), 5)
        for step, action in enumerate(("Create", "Update", "Close", "Reopen", "Close"), 1):
            path = f"{PREFIX}/step-{step}.json"
            raw = g.files[path]
            self.assertEqual(done["steps"][step - 1], [g.history[path][0]["sha"], hashlib.sha256(raw).hexdigest()])
            result = json.loads(raw)
            self.assertEqual(
                (
                    result["proofId"],
                    result["reviewedSha"],
                    result["step"],
                    result["action"],
                    result["number"],
                    result["issueId"],
                ),
                (ID, SHA, step, action, 201, x["id"]),
            )
            self.assertEqual(result["issueUrl"], x["url"])
            if action in ("Close", "Reopen"):
                self.assertEqual(result["eventActor"], ACTIONS)
            if action == "Close":
                self.assertEqual(result["comment"], comments[0 if step == 3 else 1]["url"])
        writes = list(g.writes)
        with self.assertRaises(ERRORS):
            g.run()
        self.assertEqual(g.writes, writes)

    def test_prior_use_or_no_room_refuses_even_claim(self):
        for fault in ("open", "closed", "capacity", "history"):
            g = GitHub()
            if fault in ("open", "closed"):
                g.issues[2] = issue(2, fault.upper(), PROOF_TITLE)
            if fault == "capacity":
                g.issues = {i: issue(i, "CLOSED", "other") for i in range(1, 101)}
            if fault == "history":
                g.history[PREFIX + "/old.json"] = [dict(sha=SHA)]
            with self.assertRaises(ERRORS):
                g.run()
            self.assertFalse(g.writes)

    def test_stop_after_each_lost_response_or_expiry_no_resume(self):
        for kind in ("lost", "expire"):
            for index in range(1, 15):
                with self.subTest(kind=kind, index=index):
                    g = GitHub()
                    setattr(g, kind, index)
                    with self.assertRaises(ERRORS):
                        g.run()
                    self.assertEqual(len(g.writes), index)
                    setattr(g, kind, None)
                    g.now = NOW
                    with self.assertRaises(ERRORS):
                        g.run()
                    self.assertEqual(len(g.writes), index)

    def test_recheck_identity_revision_and_production_after_step_one(self):
        step = PREFIX + "/step-1.json"
        for corrupt in [
            lambda g: g.issues[201].update(title=TITLE),
            lambda g: g.issues[201].update(author=None),
            lambda g: g.issues[201].update(number=42),
            lambda g: g.issues[201].update(url=g.issues[42]["url"]),
            lambda g: g.issues[201].update(id="other"),
            lambda g: g.issues[201].update(updatedAt="other"),
            lambda g: g.issues[201].update(body="other"),
            lambda g: g.issues[42].update(updatedAt="other"),
            lambda g: g.history[step].clear(),
            lambda g: setattr(g, "tip", "b" * 40),
        ]:
            g = GitHub((42, "OPEN"))
            g.after[step] = lambda r: corrupt(g)
            with self.assertRaises(ERRORS):
                g.run()
            self.assertEqual(g.writes, [PREFIX + "/claim.json", "CREATE", step])

    def test_prior_comment_event_and_result_must_survive(self):
        for fault in ("event", "actor", "comment", "step"):
            g = GitHub()

            def change(op, r):
                if op == "EDIT" and g.writes.count("EDIT") == 2:
                    x = g.issues[201]
                    if fault == "event":
                        x["timelineItems"]["nodes"] = []
                    if fault == "actor":
                        x["timelineItems"]["nodes"][0]["actor"]["databaseId"] = 1
                    if fault == "comment":
                        x["comments"]["nodes"][0]["body"] = "different"
                if op == PREFIX + "/step-5.json" and fault == "step":
                    g.history[PREFIX + "/step-2.json"] = []
                return r

            for op in ("EDIT", PREFIX + "/step-5.json"):
                g.after[op] = lambda r, op=op: change(op, r)
            with self.assertRaises(ERRORS):
                g.run()
            self.assertNotIn(PREFIX + "/done.json", g.files)
