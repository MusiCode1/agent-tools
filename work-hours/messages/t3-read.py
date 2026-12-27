"""Print the user messages that T3 Code keeps on this machine, as JSON lines. SINCE and UNTIL are set above this text before it runs."""
import json, os, sqlite3

db = sqlite3.connect("file:" + os.path.expanduser("~/.t3/userdata/statev2.sqlite") + "?mode=ro", uri=True)
projects = dict(db.execute("select project_id, title from projection_projects"))
count = 0
for mid, thread, at, payload, title, project in db.execute(
    """select m.message_id, m.thread_id, m.created_at, m.payload_json, t.title, t.project_id
    from orchestration_v2_projection_messages m left join orchestration_v2_projection_threads t on t.thread_id = m.thread_id
    where m.role = 'user' and m.created_at >= ? and m.created_at < ? order by m.created_at""", (SINCE, UNTIL)):
    p = json.loads(payload)
    print(json.dumps({"id": mid, "thread": thread, "at": at, "title": title or "", "project": projects.get(project, project) or "", "text": (p.get("text") or "")[:900],
                      "createdBy": p.get("createdBy") or "", "origin": p.get("creationSource") or "", "automatic": bool(p.get("notification") or p.get("idleCompaction"))}))
    count += 1
print(json.dumps({"done": count}))
