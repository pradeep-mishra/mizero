import fcntl, json, os, pty, select, signal, struct, sys, termios, time

spec = json.loads(sys.argv[1])


def size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def flags(fd):
    iflag, oflag, cflag, lflag, _, _, cc = termios.tcgetattr(fd)
    count = lambda v: v if isinstance(v, int) else ord(v)
    return {
        "opost": bool(oflag & termios.OPOST),
        "onlcr": bool(oflag & termios.ONLCR),
        "icrnl": bool(iflag & termios.ICRNL),
        "ixon": bool(iflag & termios.IXON),
        "isig": bool(lflag & termios.ISIG),
        "icanon": bool(lflag & termios.ICANON),
        "echo": bool(lflag & termios.ECHO),
        "cs8": cflag & termios.CSIZE == termios.CS8,
        "vmin": count(cc[termios.VMIN]),
        "vtime": count(cc[termios.VTIME]),
    }


extra = spec.get("extra")
if extra:
    if extra == "pipe":
        extra_fd, extra_slave = os.pipe()
    else:
        extra_fd, extra_slave = os.openpty()
        size(extra_slave, spec["rows"], spec["cols"])
pid, fd = pty.fork()
if pid == 0:
    size(0, spec["rows"], spec["cols"])
    if extra:
        for target in [0] if extra == "stdin" else [1, 2]:
            os.dup2(extra_slave, target)
        os.close(extra_slave)
        os.close(extra_fd)
    os.execvp(spec["bin"], [spec["bin"]] + spec.get("args", []))
if extra:
    os.close(extra_slave)
key_fd = extra_fd if extra == "stdin" else fd
out_fd = extra_fd if extra in ("stdout", "pipe") else fd
snapshots = []

rec = b""
marks = []
mark_times = []
chunks = []
steps = spec["steps"]
last = time.time()
seen_at = None
file_at = None
start = last
deadline = last + spec["timeoutMs"] / 1000
hung_up = False
exit_ms = None
status = None


echo_wait = None
scan_from = 0
seen_end = 0


def pump(timeout):
    global rec, echo_wait
    if out_fd is None:
        time.sleep(timeout)
        return None
    if not select.select([out_fd], [], [], timeout)[0]:
        return None
    try:
        data = os.read(out_fd, 65536)
    except OSError:
        data = b""
    if data:
        rec += data
        chunks.append([len(rec), time.time() - start])
        if echo_wait:
            echo_wait["got"] = True
            echo_wait["last"] = time.time()
        sys.stdout.buffer.write(data)
        sys.stdout.flush()
    return data


while time.time() < deadline:
    if echo_wait and (time.time() - echo_wait["since"] >= 3 or (echo_wait["got"] and time.time() - echo_wait["last"] >= echo_wait["ms"] / 1000)):
        echo_wait = None
    if echo_wait is None and len(marks) < len(steps):
        s = steps[len(marks)]
        if "until" in s and seen_at is None:
            found = rec.find(s["until"].encode(), scan_from)
            if found >= 0:
                seen_at = time.time()
                seen_end = found + len(s["until"].encode())
        if "waitFile" in s and file_at is None and os.path.exists(s["waitFile"]):
            file_at = time.time()
        ready = ("until" not in s or seen_at is not None) and ("waitFile" not in s or file_at is not None)
        since = max((seen_at if "until" in s else last) or 0, file_at or 0)
        if ready and time.time() - since >= s.get("after", 0) / 1000:
            while pump(0):
                pass
            marks.append(len(rec))
            plain = not any(k in s for k in ("send", "sendHex", "cols", "rows", "signal", "closeExtra", "echo", "hangup", "termios"))
            scan_from = seen_end if "until" in s and not s.get("after") and plain else len(rec)
            mark_times.append(time.time() - start)
            last = time.time()
            seen_at = None
            file_at = None
            if len(marks) == len(steps):
                deadline = min(deadline, max(start + spec.get("tailMs", spec["timeoutMs"]) / 1000, last + 5))
            if "cols" in s or "rows" in s:
                for target in [fd, extra_fd] if extra in ("stdin", "stdout") else [fd]:
                    size(target, s.get("rows", spec["rows"]), s.get("cols", spec["cols"]))
            if s.get("termios"):
                snapshots.append(flags(key_fd))
            if "signal" in s:
                os.kill(pid, s["signal"])
            if s.get("closeExtra"):
                os.close(extra_fd)
                key_fd = fd if key_fd == extra_fd else key_fd
                out_fd = None if out_fd == extra_fd else out_fd
            if "echo" in s:
                echo_wait = {"ms": s["echo"], "got": False, "last": time.time(), "since": time.time()}
            if "send" in s:
                os.write(key_fd, s["send"].encode())
            if "sendHex" in s:
                os.write(key_fd, bytes.fromhex(s["sendHex"]))
            if s.get("hangup"):
                hung_up = True
                os.close(fd)
                break
            continue
    if pump(0.02) == b"":
        break
    if out_fd is None:
        done, code = os.waitpid(pid, os.WNOHANG)
        if done:
            status = code
            break

if hung_up:
    waited = time.time()
    while status is None and time.time() - waited < 5:
        done, code = os.waitpid(pid, os.WNOHANG)
        if done:
            status = code
            exit_ms = round((time.time() - waited) * 1000)
        else:
            time.sleep(0.02)
exited = status is not None
attr = None if hung_up else termios.tcgetattr(fd)
if not exited:
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass
    if not hung_up:
        os.close(fd)
    status = os.waitpid(pid, 0)[1]
result = {"chunks": chunks, "exit": os.waitstatus_to_exitcode(status), "marks": marks, "markTimes": mark_times, "exited": exited, "exitMs": exit_ms, "elapsedMs": round((time.time() - start) * 1000), "icanon": False, "echo": False, "termios": snapshots}
if attr:
    result["icanon"] = bool(attr[3] & termios.ICANON)
    result["echo"] = bool(attr[3] & termios.ECHO)
sys.stderr.write(json.dumps(result) + "\n")
