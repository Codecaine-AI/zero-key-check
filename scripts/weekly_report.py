"""GitHub Actions writer for the v3 weekly report and the isolated one-issue proof."""

import base64
import datetime as dt
import hashlib
import http.client
import json
import os
import re
import sys
import time
from collections import Counter
from pathlib import Path
from zoneinfo import ZoneInfo

REPO = "Codecaine-AI/zero-key-check"
TITLE = "Zero-key sweep: failing repos"
WEEKLY = "zero-key-weekly-v3"
PROOF = "zero-key-proof-v3"
BRANCH = "zero-key-receipts"
FLEET = "lascari-fleet[bot]"
# REST appends [bot] to the GraphQL login for this same account.
ACTIONS = {"__typename": "Bot", "login": "github-actions", "databaseId": 41898282}
REST_AUTHOR = {"type": "Bot", "login": "github-actions[bot]", "id": 41898282}
REST_COMMITTER = {"type": "User", "login": "web-flow", "id": 19864447}
SHA = "[a-f0-9]{40}"
HEX = "[a-f0-9]{64}"
ZONE = ZoneInfo("America/Chicago")
MANIFEST = "4c31ef899e392e06a1d7a4dfe038562de825f63f11c4e4eb5d92184de1625871"


def require(ok):
    if not ok:
        raise ValueError("unverified report")


def positive(n):
    return type(n) is int and 0 < n <= 2147483647


def pack(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")


def digest(obj):
    return hashlib.sha256(pack(obj)).hexdigest()


def names():
    manifest = Path(__file__).resolve().parents[1] / "repos.json"
    repos = [r["repo"] for r in json.loads(manifest.read_bytes())["rows"]]
    require(len(repos) == 31 and digest(repos) == MANIFEST)
    return repos


def validate_rows(rows):
    require(type(rows) is list and len(rows) == 31)
    for i, (row, name) in enumerate(zip(rows, names(), strict=True)):
        require(type(row) is list and len(row) == 4 and row[0] == name)
        _, v, reason, tail = row
        require(v in ("fail", "error", "port-busy", "pass", "skipped") and (v == "skipped") == (i in (5, 11)))
        if v in ("pass", "skipped"):
            require(reason == tail == "")
        else:
            require(re.fullmatch("sha256-" + HEX, reason))
            require(tail == "" or (v != "port-busy" and re.fullmatch("sha256-" + HEX, tail)))


def validate(mode, event, env):
    """Bind the fixed entry point, installation sender, reviewed code and independent clock."""
    sender, repo, p = event["sender"], event["repository"], event["client_payload"]
    require(env["GITHUB_EVENT_NAME"] == "repository_dispatch" and type(p) is dict)
    require(env["GITHUB_REPOSITORY"] == repo["full_name"] == REPO)
    require(env["GITHUB_REF"] == "refs/heads/main" and repo["default_branch"] == "main")
    require(env["GITHUB_REF_PROTECTED"] == "true" and env["GITHUB_RUN_ATTEMPT"] == "1")
    require(sender["type"] == "Bot" and positive(sender["id"]))
    require(str(sender["id"]) == env["GITHUB_ACTOR_ID"] == env["FLEET_ID"])
    require(sender["login"] == env["GITHUB_ACTOR"] == env["GITHUB_TRIGGERING_ACTOR"] == FLEET)
    sha = env["REVIEWED_SHA"]
    require(re.fullmatch(SHA, sha) and sha == env["GITHUB_SHA"] == env["GITHUB_WORKFLOW_SHA"])
    weekly, proof = env["WEEKLY_ENABLED"], env["PROOF_ENABLED"]
    if mode == "proof":
        require(event["action"] == PROOF and proof == "true" and weekly in ("", "false"))
        require(p == {"proofId": env["PROOF_ID"], "reviewedSha": sha})
        require(re.fullmatch("[1-9][0-9]{0,19}", env["GITHUB_RUN_ID"]))
        require(re.fullmatch("[a-f0-9]{32}", p["proofId"]))
        start, end = env["PROOF_START"], env["PROOF_EXPIRES"]
        require(all(re.fullmatch("[1-9][0-9]{9}", s) for s in (start, end)))
        require(0 < int(end) - int(start) <= 900)
        return int(start), int(end)

    require(mode == "weekly" and event["action"] == WEEKLY and weekly == "true" and proof in ("", "false"))
    require(set(p) == {"slot", "ranAt", "rawReport", "checker", "rows", "expires", "digest"})
    require(p["checker"] == sha and len(pack(p)) <= 12288 and re.fullmatch(HEX, p["rawReport"]))
    require(p["digest"] == digest({k: v for k, v in p.items() if k != "digest"}))
    validate_rows(p["rows"])
    day = dt.date.fromisoformat(p["slot"])
    require(day.isoformat() == p["slot"] and day.weekday() == 0)
    due = dt.datetime.combine(day, dt.time(6), ZONE)
    at = dt.datetime.strptime(p["ranAt"], "%Y-%m-%dT%H:%M:%S.000Z").replace(tzinfo=dt.timezone.utc)
    require(at.isoformat(timespec="milliseconds").replace("+00:00", "Z") == p["ranAt"])
    require(type(p["expires"]) is int and due.timestamp() <= at.timestamp())
    require(
        p["expires"] <= min(time.time() + 300, at.timestamp() + 21600, (due + dt.timedelta(days=7)).timestamp())
    )
    return at.timestamp(), p["expires"]


class GitHub:
    def __init__(self, start, end):
        self.start, self.end = start, end
        self.check_time()

    def check_time(self):
        require(self.start <= time.time() < self.end)

    def request(self, path, data=None, *, create=False):
        # One request. Never follow a redirect, retry or log response data.
        url = path if path == "/graphql" else "/repos/" + REPO + path
        method = "PUT" if create else "GET" if data is None else "POST"
        conn = http.client.HTTPSConnection("api.github.com", timeout=12)
        try:
            self.check_time()
            conn.request(
                method,
                url,
                None if data is None else pack(data),
                {
                    "Authorization": "Bearer " + os.environ["TOKEN"],
                    "User-Agent": "zero-key-reporter",
                    "Accept": "application/vnd.github+json",
                    "Content-Type": "application/json",
                    "X-GitHub-Api-Version": "2022-11-28",
                },
            )
            response = conn.getresponse()
            require(response.status == (201 if create else 200) and not response.getheader("Link"))
            obj = json.load(response)
            self.check_time()
            return obj
        finally:
            conn.close()

    def graphql(self, query, **variables):
        response = self.request("/graphql", {"query": query, "variables": variables})
        require(set(response) == {"data"})
        return response["data"]


class Ledger:
    """One linear series of create-only commits. The branch must already exist."""

    def __init__(self, api, event):
        self.api, self.event = api, event
        self.head = self.tip()

    def tip(self):
        ref = self.api.request(f"/git/ref/heads/{BRANCH}")
        require(ref["ref"] == "refs/heads/" + BRANCH and ref["object"]["type"] == "commit")
        sha = ref["object"]["sha"]
        require(re.fullmatch(SHA, sha))
        return sha

    def history(self, path):
        return self.api.request(f"/commits?sha={self.head}&path={path}&per_page=2")

    def contents(self, path, ref, blob):
        f = self.api.request(f"/contents/{path}?ref={ref}")
        require(f["type"] == "file" and f["path"] == path and f["encoding"] == "base64")
        require(not ({"target", "submodule_git_url"} & f.keys()))
        raw = base64.b64decode(f["content"].replace("\n", ""), validate=True)
        require(type(f["size"]) is int and len(raw) == f["size"] <= 1024)
        require(f["sha"] == blob == hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest())
        return raw

    def read(self, path, *, parent=None, optional=False):
        history = self.history(path)
        if optional and history == []:
            return None
        require(type(history) is list and len(history) == 1)
        sha = history[0]["sha"]
        require(re.fullmatch(SHA, sha))
        record = self.api.request(f"/commits/{sha}")
        require(record["sha"] == sha and len(record["parents"]) == 1)
        previous = record["parents"][0]["sha"]
        require(re.fullmatch(SHA, previous) and (parent is None or previous == parent))
        commit = record["commit"]
        require(commit["message"] == self.event + " " + path)
        signature = commit["verification"]
        require(signature["verified"] is True and signature["reason"] == "valid")
        require(all(type(signature[k]) is str and signature[k] for k in ("signature", "payload")))
        for role, identity in (("author", REST_AUTHOR), ("committer", REST_COMMITTER)):
            require(pack({key: record[role][key] for key in identity}) == pack(identity))
        (change,) = record["files"]
        require(change["filename"] == path and change["status"] == "added")
        raw = self.contents(path, sha, change["sha"])
        value = json.loads(raw)
        require(type(value) is dict and pack(value) == raw == self.contents(path, BRANCH, change["sha"]))
        require(self.tip() == self.head)
        return sha, value

    def publish(self, path, obj):
        require(len(pack(obj)) <= 1024 and self.tip() == self.head)
        reply = self.api.request(
            "/contents/" + path,
            {
                "branch": BRANCH,
                "message": self.event + " " + path,
                "content": base64.b64encode(pack(obj)).decode("ascii"),
            },
            create=True,
        )
        previous, self.head = self.head, reply["commit"]["sha"]
        require(re.fullmatch(SHA, self.head) and self.head != previous and reply["content"]["path"] == path)
        sha, value = self.read(path, parent=previous)
        require(sha == self.head and pack(value) == pack(obj))
        return sha


def render(p, action):
    at, rows = p["ranAt"], p["rows"]
    c = Counter(r[1] for r in rows)
    count = c["fail"] + c["error"]
    if action == "Close":
        return (
            f"The zero-key sweep of {at} found no failing or error rows and checked every row "
            f"({c['pass']} pass, {c['skipped']} skipped). Closing."
        )
    require(count)
    lines = [
        f"The weekly zero-key sweep found {count} failing or error row(s) in repos.json.",
        "",
        f"Run: {at}. Totals: {c['pass']} pass, {c['fail']} fail, {c['error']} error, "
        f"{c['port-busy']} port-busy, {c['skipped']} skipped.",
        "",
        "| repo | verdict | reason | last output line |",
        "|---|---|---|---|",
        *(f"| {r} | {v} | {reason} | {tail} |" for r, v, reason, tail in rows if v in ("fail", "error")),
        "",
    ]
    if c["port-busy"]:
        lines.extend(
            [
                "Not checked (this run is incomplete for these rows):",
                "",
                "| repo | verdict | reason |",
                "|---|---|---|",
                *(f"| {r} | {v} | {reason} |" for r, v, reason, _ in rows if v == "port-busy"),
                "",
            ]
        )
    lines += [
        "The sweep updates this issue each run, and closes it only when no row fails and every row was checked. "
        "To fix a row, fix the repo, or change its row in repos.json.",
    ]
    return "\n".join(lines)


# Query repository issues only. Avoid search indexing, pull requests and pagination races.
QUERY = """
query Sweep($n:Int!, $detail:Boolean!) {
  repository(owner:"Codecaine-AI", name:"zero-key-check") {
    id nameWithOwner hasIssuesEnabled
    issues(first:100, states:[OPEN,CLOSED]) { totalCount nodes { id number title state updatedAt } }
    issue(number:$n) @include(if:$detail) {
      __typename id number title url state updatedAt body lastEditedAt editor { ...who } author { ...who }
      comments(first:100) { totalCount nodes {
        url body isMinimized lastEditedAt editor { ...who } author { ...who }
      } }
      timelineItems(last:1, itemTypes:[CLOSED_EVENT,REOPENED_EVENT]) {
        nodes {
          __typename
          ... on ClosedEvent { id actor { ...who } }
          ... on ReopenedEvent { id actor { ...who } }
        }
      }
    }
  }
}
fragment who on Actor { __typename login ... on Bot { databaseId } }
"""
CREATE = """mutation Create($repo:ID!, $title:String!, $body:String!) {
  createIssue(input:{repositoryId:$repo, title:$title, body:$body}) { issue { id number } }
}"""
EDIT = """mutation Edit($id:ID!, $body:String!) {
  updateIssue(input:{id:$id, state:OPEN, body:$body}) { issue { id state body } }
}"""
COMMENT = """mutation Comment($id:ID!, $body:String!) {
  addComment(input:{subjectId:$id, body:$body}) { commentEdge { node { url body } } }
}"""
CLOSE = """mutation Close($id:ID!) {
  updateIssue(input:{id:$id, state:CLOSED}) { issue { id state body } }
}"""


def complete(connection):
    nodes = connection["nodes"]
    require(type(nodes) is list and type(connection["totalCount"]) is int)
    require(len(nodes) == connection["totalCount"] <= 100)
    return nodes


def decide(p, state):
    verdicts = {r[1] for r in p["rows"]}
    if verdicts & {"fail", "error"}:
        return {"OPEN": "Update", "CLOSED": "Reopen", "ABSENT": "Create"}[state]
    if "port-busy" in verdicts:
        return "Incomplete"
    return "Close" if state == "OPEN" else "Nothing"


def verify_comment(x, text):
    comment = x["comments"]["nodes"][-1]
    require(comment["author"] == ACTIONS and comment["body"] == text and comment["isMinimized"] is False)
    require(comment["editor"] is None and comment["lastEditedAt"] is None)
    return comment


def verify_final(x, action, text):
    if action == "Close":
        verify_comment(x, text)
    elif action in ("Create", "Update", "Reopen"):
        require(x["body"] == text)
        if action == "Create":
            require(not x["comments"]["nodes"] and not x["timelineItems"]["nodes"])
            require(x["author"] == ACTIONS and x["editor"] is None and x["lastEditedAt"] is None)
        else:
            require(x["editor"] == ACTIONS and x["lastEditedAt"])
    if action in ("Close", "Reopen"):
        (event,) = x["timelineItems"]["nodes"]
        require(event["actor"] == ACTIONS)
        require(event["__typename"] == ("ClosedEvent" if action == "Close" else "ReopenedEvent"))


def observe(api, number=None):
    repo = api.graphql(QUERY, n=number or 1, detail=number is not None)["repository"]
    require(repo["nameWithOwner"] == REPO and repo["hasIssuesEnabled"] is True)
    require(type(repo["id"]) is str and repo["id"])
    entries = complete(repo["issues"])
    inventory = {e["number"]: e for e in entries}
    require(len(inventory) == len({e["id"] for e in entries}) == len(entries))
    for e in entries:
        require(positive(e["number"]) and all(type(e[k]) is str and e[k] for k in ("id", "updatedAt")))
        require(type(e["title"]) is str and e["state"] in ("OPEN", "CLOSED"))
    if number is None:
        require("issue" not in repo)
        return repo["id"], inventory, None
    x = repo["issue"]
    require(x["__typename"] == "Issue" and positive(x["number"]) and x["number"] == number)
    require(inventory[number] == {k: x[k] for k in ("id", "number", "title", "state", "updatedAt")})
    require(x["url"] == f"https://github.com/{REPO}/issues/{number}" and type(x["body"]) is str)
    require({"author", "editor", "lastEditedAt"} <= x.keys())
    comments = complete(x["comments"])
    require(len({c["url"] for c in comments}) == len(comments))
    for c in comments:
        require(re.fullmatch(re.escape(x["url"]) + "#issuecomment-[1-9][0-9]*", c["url"]))
        require(type(c["body"]) is str)
    events = x["timelineItems"]["nodes"]
    require(type(events) is list and len(events) <= 1)
    for item in events:
        require(item["id"] and item["__typename"] in ("ClosedEvent", "ReopenedEvent"))
    return repo["id"], inventory, x


class Target:
    """Pin one repository and issue. Every mutation must explain the next observation."""

    def __init__(self, api, title, *, closed=None):
        self.api, self.title = api, title
        self.repo, self.inventory, _ = observe(api)
        matches = [n for n, e in self.inventory.items() if e["title"] == title]
        opened = [n for n in matches if self.inventory[n]["state"] == "OPEN"]
        require(len(opened) <= 1)
        if title != TITLE:
            require(not matches and len(self.inventory) < 100)
        if closed is not None:  # A completed Close may have closed an older open issue.
            require(not opened and closed in matches)
        self.number = closed or max(opened or matches, default=None)
        self.issue = None
        self.refresh()

    @property
    def state(self):
        return self.issue["state"] if self.issue else "ABSENT"

    def refresh(self, changed=None):
        repo, seen, x = observe(self.api, self.number)
        require(repo == self.repo)
        if changed is None:
            require(seen == self.inventory and (self.issue is None or x == self.issue))
        else:
            # This includes every production issue's identity and revision during proof.
            def others(entries):
                return {k: v for k, v in entries.items() if k != self.number}

            require(others(seen) == others(self.inventory) and x["id"] == changed)
            if self.issue:
                require(x["author"] == self.issue["author"])
        if x:
            require(x["title"] == self.title)
            if self.title != TITLE:
                require(x["author"] == ACTIONS)
        self.inventory, self.issue = seen, x

    def reconcile(self, ledger, p, expected):
        self.refresh()
        before = self.issue
        action = decide(p, self.state)
        require(action == expected)
        if action in ("Nothing", "Incomplete"):
            return
        text = render(p, action)

        def write(query, **variables):
            require(ledger.tip() == ledger.head)
            return self.api.graphql(query, **variables)

        if action == "Create":
            require(len(self.inventory) < 100)
            new = write(CREATE, repo=self.repo, title=self.title, body=text)["createIssue"]["issue"]
            self.number = new["number"]
            require(positive(self.number) and self.number not in self.inventory)
            require(new["id"] and all(e["id"] != new["id"] for e in self.inventory.values()))
            self.refresh(new["id"])
            require(self.state == "OPEN")
        else:
            uid = before["id"]
            comments = before["comments"]["nodes"]
            timeline = before["timelineItems"]
            if action == "Close":
                require(len(comments) < 100)
                added = write(COMMENT, id=uid, body=text)["addComment"]["commentEdge"]["node"]
                self.refresh(uid)
                mid = self.issue
                comment = verify_comment(mid, text)
                require(added == {"body": text, "url": comment["url"]})
                comments = [*comments, comment]
                require(mid["comments"]["nodes"] == comments)
                require(mid == dict(before, comments=mid["comments"], updatedAt=mid["updatedAt"]))
                result = write(CLOSE, id=uid)
                state, body = "CLOSED", before["body"]
            else:
                result = write(EDIT, id=uid, body=text)
                state, body = "OPEN", text
            require(result["updateIssue"]["issue"] == {"id": uid, "state": state, "body": body})
            self.refresh(uid)
            x = self.issue
            require(self.state == state and x["body"] == body and x["comments"]["nodes"] == comments)
            if action == "Update":
                require(x["timelineItems"] == timeline)
            elif timeline["nodes"]:
                require(x["timelineItems"]["nodes"][0]["id"] != timeline["nodes"][0]["id"])
        verify_final(self.issue, action, text)


def weekly(api, p):
    ledger = Ledger(api, WEEKLY)
    key = "weekly-" + p["slot"]
    reservation, result = f"claims/{key}.json", f"receipts/{key}.json"
    identity = {"key": key, "digest": p["digest"]}
    existing = ledger.read(reservation, optional=True)
    if existing is not None:
        # A claim alone may mean a partial write. Never resume it.
        sha, claim = existing
        tip, done = ledger.read(result, parent=sha)
        n, state = claim["number"], claim["state"]
        require(tip == ledger.head and claim == dict(identity, number=n, state=state))
        require(state in ("OPEN", "CLOSED", "ABSENT") and (n is None if state == "ABSENT" else positive(n)))
        action = decide(p, state)
        target = Target(api, TITLE, closed=n if action == "Close" else None)
        final = {"Create": "OPEN", "Update": "OPEN", "Reopen": "OPEN", "Close": "CLOSED"}.get(action, state)
        require(target.state == final and (action == "Create" or target.number == n))
        require(pack(done) == pack(dict(identity, number=target.number, state=final, action=action)))
        if action not in ("Nothing", "Incomplete"):
            verify_final(target.issue, action, render(p, action))
        require(ledger.tip() == tip)
        return

    require(ledger.read(result, optional=True) is None)
    target = Target(api, TITLE)
    action = decide(p, target.state)
    if action == "Create":
        require(len(target.inventory) < 100)
    claim = dict(identity, number=target.number, state=target.state)
    sha = ledger.publish(reservation, claim)
    target.reconcile(ledger, p, action)
    require(ledger.read(reservation) == (sha, claim))
    target.refresh()
    return ledger.publish(result, dict(identity, number=target.number, state=target.state, action=action))


def fixture(step):
    rows = [[name, "skipped" if i in (5, 11) else "pass", "", ""] for i, name in enumerate(names())]
    verdicts = {1: ["fail"], 2: ["error", "port-busy"], 4: ["fail"]}.get(step, [])
    for i, verdict in enumerate(verdicts):
        rows[i][1:3] = [verdict, "sha256-" + digest([step, verdict])]
    validate_rows(rows)
    at = dt.datetime.fromtimestamp(time.time(), dt.timezone.utc).isoformat(timespec="milliseconds")
    return {"ranAt": at.replace("+00:00", "Z"), "rows": rows}


def proof(api, p, run_id, sender):
    ledger = Ledger(api, PROOF)
    prefix = "proofs/" + p["proofId"]
    require(ledger.history(prefix) == [])
    target = Target(api, "CP3 disposable zero-key proof " + p["proofId"])
    claim = dict(
        p,
        start=api.start,
        expires=api.end,
        runUrl=f"https://github.com/{REPO}/actions/runs/{run_id}",
        sender={"login": FLEET, "id": sender["id"]},
    )
    claim_sha = ledger.publish(prefix + "/claim.json", claim)
    steps = []
    first_close = None
    for step, action in enumerate(("Create", "Update", "Close", "Reopen", "Close"), 1):
        case = fixture(step)
        if step == 3:
            first_close = case["ranAt"]
        if step == 5:
            require(case["ranAt"] > first_close)
        target.reconcile(ledger, case, action)
        x = target.issue
        result = dict(
            p,
            step=step,
            digest=digest(case),
            ranAt=case["ranAt"],
            action=action,
            state=target.state,
            number=target.number,
            issueId=x["id"],
            issueUrl=x["url"],
        )
        if action in ("Close", "Reopen"):
            result["eventActor"] = x["timelineItems"]["nodes"][0]["actor"]
        if action == "Close":
            result["comment"] = x["comments"]["nodes"][-1]["url"]
        sha = ledger.publish(f"{prefix}/step-{step}.json", result)
        steps.append([sha, digest(result)])

    def verify_chain():
        require(ledger.read(prefix + "/claim.json") == (claim_sha, claim))
        previous = claim_sha
        for i, (sha, expected) in enumerate(steps, 1):
            actual, value = ledger.read(f"{prefix}/step-{i}.json", parent=previous)
            require(actual == sha and digest(value) == expected)
            previous = sha
        target.refresh()
        require(ledger.tip() == ledger.head)

    verify_chain()
    tip = ledger.publish(prefix + "/done.json", dict(p, number=target.number, steps=steps))
    verify_chain()
    return tip


def main(mode, event, env):
    api = GitHub(*validate(mode, event, env))
    if mode == "proof":
        tip = proof(api, event["client_payload"], env["GITHUB_RUN_ID"], event["sender"])
    else:
        tip = weekly(api, event["client_payload"])
    api.check_time()
    return tip


def cli(mode):
    with open(os.environ["GITHUB_EVENT_PATH"], "rb") as stream:
        event = json.load(stream)
    # Check the runner's output file before any writes. A duplicate has no new tip.
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="ascii") as output:
        tip = main(mode, event, os.environ)
        if tip is not None:
            require(re.fullmatch(SHA, tip))
            output.write(f"receipt_sha={tip}\n")


if __name__ == "__main__":
    try:
        cli(sys.argv[1])
    except Exception:
        sys.exit("Report held. Inspect the run, claim, results and issue. Do not replay.")
