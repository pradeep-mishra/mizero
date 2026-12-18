import os, signal, sys

command = sys.argv[1:]
status_read, status_write = os.pipe()
go_read, go_write = os.pipe()
signal.signal(signal.SIGTTOU, signal.SIG_IGN)
first = os.fork()
if first == 0:
    os.setpgid(0, 0)
    if os.fork() == 0:
        os.read(go_read, 1)
        child = os.fork()
        if child == 0:
            signal.signal(signal.SIGTTOU, signal.SIG_DFL)
            os.execvp(command[0], command)
        os.write(status_write, str(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])).encode())
        os._exit(0)
    os._exit(0)
os.waitpid(first, 0)
os.tcsetpgrp(0, first)
signal.signal(signal.SIGUSR1, lambda *_: os.tcsetpgrp(0, os.getpgrp()))
os.write(go_write, b"g")
os.close(status_write)
code = b""
while True:
    part = os.read(status_read, 16)
    if not part:
        break
    code += part
sys.exit(int(code or b"255"))
