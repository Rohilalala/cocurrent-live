import subprocess, sys
S="apps/server/src/"; M="apps/server/migrations/0022_deletion.sql"
def cut(f, a, b=""):
    return (f, a, b)
muts = [
 ("1 undo keeps approved pairings", cut(S+"delete-cli.ts", "pairings: await rows(\n      `SELECT a.id", "pairings: await rows(\n      `SELECT a.id WHERE false --")),
 ("2 devices view shows marked person's", cut(M, "     AND NOT EXISTS (SELECT 1 FROM cocurrent_deletions d\n                      WHERE d.undone_at IS NULL AND d.subject_id = x.user_id);", ";")),
 ("3 memberships view shows marked person's", cut(M, "     AND NOT EXISTS (SELECT 1 FROM cocurrent_deletions d\n                      WHERE d.undone_at IS NULL AND d.subject_id = m.user_id);", ";")),
 ("4 database allows content purge after 1 day", cut(M, "d.marked_at <= now() - interval '30 days')", "d.marked_at <= now() - interval '1 day')")),
 ("5 purge removes any listed path shape", cut(S+"delete-cli.ts", "!ENTRY.test(entry) || ", "")),
 ("6 company mark signs out the operator", cut(S+"delete-cli.ts", "AND user_id NOT IN (SELECT id FROM pilot_users WHERE is_product_admin)", "")),
 ("7 person purge keeps settings history", cut(S+"delete-cli.ts", "SET before = '{}'::jsonb, after = '{}'::jsonb\n      WHERE scope = 'user'", "SET before = before\n      WHERE scope = 'user'")),
 ("8 person purge keeps team manager rows", cut(S+"delete-cli.ts", 'await db.query("DELETE FROM pilot_team_managers WHERE user_id = $1", [user]);', "")),
 ("9 person purge leaves access requests pending", cut(S+"delete-cli.ts", "WHERE user_id = $1 AND state = 'pending'`", "WHERE user_id = $1 AND state = 'none'`")),
 ("10 restore undo ignores mark time", cut("infra/backup.sh", "AND d.purged_at IS NULL AND d.marked_at <= r.b::timestamptz", "AND d.purged_at IS NULL")),
 ("11 person purge skips sole-holder check", cut(S+"delete-cli.ts", "if (!replaying) await assertNotSoleHolder(db, id, apply);", "")),
]
T=["test/deletion.integration.ts","test/deletion-restore.integration.ts"]
def tests():
    return subprocess.run(["pnpm","--filter","@cocurrent/server","exec","vitest","run","--project","integration",*T],capture_output=True,text=True,timeout=400)
r=tests(); print("BREAK 0 baseline", "PASS" if r.returncode==0 else "FAIL", flush=True)
if r.returncode: print(r.stdout[-6000:])
for name,(f,a,b) in muts:
    src=open(f).read()
    if src.count(a)!=1: print("BREAK",name,"NOT APPLIED",src.count(a),flush=True); continue
    open(f,"w").write(src.replace(a,b))
    try:
        r=tests()
        fails=[l.strip() for l in r.stdout.splitlines()+r.stderr.splitlines() if "FAIL" in l][:3]
        print("BREAK",name,"CAUGHT" if r.returncode else "SURVIVED",fails,flush=True)
    except subprocess.TimeoutExpired: print("BREAK",name,"TIMEOUT",flush=True)
    finally: open(f,"w").write(src)
