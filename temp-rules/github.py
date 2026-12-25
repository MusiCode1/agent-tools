"""The stores on GitHub, through the gh login of this machine.

Writing through the API leaves every checkout alone, and one commit carries the
whole change of a store.
"""

import base64
import json
import subprocess


READ = """
query($owner: String!, $name: String!, $ref: String!, $tree: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { target { oid } }
    object(expression: $tree) { ... on Tree { entries { name object { ... on Blob { text } } } } }
  }
}"""
COMMIT = """
mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}"""


class GitHubError(RuntimeError):
    """GitHub did not accept the request."""


class BranchMoved(GitHubError):
    """Someone pushed between the read and the commit."""


def _graphql(query, variables):
    try:
        result = subprocess.run(
            ["gh", "api", "graphql", "--input", "-"], input=json.dumps({"query": query, "variables": variables}),
            capture_output=True, text=True, timeout=30,
        )
        answer = json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise GitHubError(str(error)) from error
    except ValueError as error:
        raise GitHubError(result.stderr.strip() or "תשובה לא מובנת מ־gh") from error
    if answer.get("errors") or "data" not in answer:
        errors = answer.get("errors") or [answer]
        message = "; ".join(str(error.get("message")) for error in errors)
        raise (BranchMoved if any(error.get("type") == "STALE_DATA" for error in errors) else GitHubError)(message)
    return answer["data"]


def read(store):
    """The head of the branch, and the directives in it by identifier."""
    owner, name = store["github"].split("/")
    repository = _graphql(READ, {
        "owner": owner, "name": name, "ref": f"refs/heads/{store['branch']}", "tree": f"{store['branch']}:{store['dir']}",
    })["repository"]
    entries = (repository["object"] or {}).get("entries", [])
    return repository["ref"]["target"]["oid"], {
        entry["name"][:-3]: entry["object"]["text"] for entry in entries
        if entry["name"].endswith(".md") and entry["name"] != "README.md"
    }


def update(store, message, change):
    """Commit what change(files) returns, on top of whatever is there."""
    headline, _, body = message.partition("\n\n")
    failure = None
    for _ in range(4):
        head, files = read(store)
        write, delete = change(files)
        if not write and not delete:
            return  # also after a commit whose answer was lost on the way
        if failure and not isinstance(failure, BranchMoved):
            break
        try:
            _graphql(COMMIT, {"input": {
                "branch": {"repositoryNameWithOwner": store["github"], "branchName": store["branch"]},
                "expectedHeadOid": head,
                "message": {"headline": headline, "body": body},
                "fileChanges": {
                    "additions": [{
                        "path": f"{store['dir']}/{identifier}.md",
                        "contents": base64.b64encode(content.encode()).decode(),
                    } for identifier, content in write.items()],
                    "deletions": [{"path": f"{store['dir']}/{identifier}.md"} for identifier in delete],
                },
            }})
            return
        except GitHubError as error:
            failure = error
    raise failure
