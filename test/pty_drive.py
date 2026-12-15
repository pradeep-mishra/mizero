import fcntl, json, os, pty, select, signal, struct, sys, termios, time

spec = json.loads(sys.argv[1])


def size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


pid, fd = pty.fork()
if pid == 0:
    size(0, spec["rows"], spec["cols"])
    os.execvp(spec["bin"], [spec["bin"]] + spec.get("args", []))

rec = b""
marks = []
chunks = []
steps = spec["steps"]
last = time.time()
seen_at = None
start = last
deadline = last + spec["timeoutMs"] / 1000


def pump(timeout):
    global rec
    if not select.select([fd], [], [], timeout)[0]:
        return None
    try:
        data = os.read(fd, 65536)
    except OSError:
        data = b""
    if data:
        rec += data
        chunks.append([len(rec), time.time() - start])
        sys.stdout.buffer.write(data)
        sys.stdout.flush()
    return data


while time.time() < deadline:
    if len(marks) < len(steps):
        s = steps[len(marks)]
        if "until" in s and seen_at is None and s["until"].encode() in rec[marks[-1] if marks else 0:]:
            seen_at = time.time()
        ready = "until" not in s or seen_at is not None
        since = seen_at if "until" in s else last
        if ready and time.time() - since >= s.get("after", 0) / 1000:
            while pump(0):
                pass
            marks.append(len(rec))
            last = time.time()
            seen_at = None
            if "cols" in s or "rows" in s:
                size(fd, s.get("rows", spec["rows"]), s.get("cols", spec["cols"]))
            if "send" in s:
                os.write(fd, s["send"].encode())
            continue
    if pump(0.02) == b"":
        break

try:
    os.killpg(pid, signal.SIGKILL)
except OSError:
    pass
status = os.waitpid(pid, 0)[1]
attr = termios.tcgetattr(fd)
sys.stderr.write(json.dumps({"chunks": chunks, "exit": os.waitstatus_to_exitcode(status), "marks": marks, "icanon": bool(attr[3] & termios.ICANON), "echo": bool(attr[3] & termios.ECHO)}) + "\n")
