# Run a command on a terminal of its own and type one answer when it asks: `terminal.py <answer> cmd...`
import os, pty, sys

answer, command = sys.argv[1], sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(command[0], command)
seen, typed = b"", False
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    seen += chunk
    os.write(1, chunk)
    if not typed and seen.rstrip().endswith((b"[y/N]", b"):")):
        os.write(fd, answer.encode() + b"\n")
        typed = True
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
