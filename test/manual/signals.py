#!/usr/bin/env python3
"""Press Ctrl-C (or Ctrl-Z) in BrushJS or ShlJS again and again, at a terminal.

For faults that come once in some hundred or thousand times, which `npm test`
does not see. README.md, in this folder, says how to use it. Linux and macOS.
"""
import argparse, collections, os, pty, select, shutil, signal, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
PROMPT = "brush$ "
SHELL = "OUTER> "

# Each line writes @N, waits, and then does what Ctrl-C has to prevent. The ''
# keep the text that the terminal echoes apart from the output.
LINES = {
    "plain": "echo @''{n}; sleep 5; echo =''late{n}",
    "subst": "echo @''{n}; x=$(sleep 5; echo =''late{n} >&2)",
    "pipe": "echo @''{n}; {{ sleep 5; echo =''late{n} >&2; }} | cat",
    "assign": "late=; echo @''{n}; sleep 5; late==''late{n}",
    "redirect": "echo @''{n}; sleep 5; > {file}",
    "read": "late=; echo @''{n}; read v < <(sleep 5); late==''late{n}",
    "nested": "echo @''{n}; read v < <(read w < <(sleep 5); echo $w); echo x > {file}",
    "wait": "echo @''{n}; sleep 5 & wait; echo x > {file}",
}
FORMS = [*LINES, "stop"]


class Ended(Exception):
    pass


class Terminal:
    def __init__(self, argv, cwd, env):
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(cwd)
            os.execvpe(argv[0], argv, env)
        self.text = ""
        self.at = 0

    def read(self, seconds):
        if select.select([self.fd], [], [], seconds)[0]:
            try:
                data = os.read(self.fd, 9999)
            except OSError:  # Linux: the program has ended
                data = b""
            if not data:
                raise Ended
            self.text += data.decode(errors="replace").replace("\r", "")

    def until(self, wanted, seconds):
        end = time.time() + seconds
        while True:
            i = self.text.find(wanted, self.at)
            if i >= 0:
                self.at = i + len(wanted)
                return True
            if time.time() >= end:
                return False
            self.read(0.02)

    def wait(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            self.read(0.01)

    def send(self, text):
        try:
            os.write(self.fd, text.encode())
        except OSError:
            raise Ended

    def close(self):
        """Gives the status of the program, which is killed if it still runs."""
        end = time.time() + 1
        pid = 0
        while pid == 0 and time.time() < end:
            pid, status = os.waitpid(self.pid, os.WNOHANG)
            time.sleep(0.01)
        if pid == 0:
            os.kill(self.pid, signal.SIGKILL)
        # First, as on macOS a shell does not end while its output is unread.
        os.close(self.fd)
        if pid == 0:
            status = os.waitpid(self.pid, 0)[1]
        return os.waitstatus_to_exitcode(status)


def start(command, env, stop):
    if not stop:
        t = Terminal(command, env["HOME"], env)
    else:  # Ctrl-Z needs a shell with job control around it, as at a terminal
        t = Terminal(["bash", "--norc", "-i"], env["HOME"], {**env, "PS1": SHELL})
        t.until(SHELL, 5)
        t.send(" ".join("'%s'" % a for a in command) + "\r")
    if not t.until(PROMPT, 10):
        sys.exit("no prompt of brush mode:\n" + t.text)
    t.wait(0.3)
    return t


def ctrl_c(t, form, n, delay, file):
    """Gives what went wrong, or "ok"."""
    begin = t.at = len(t.text)
    t.send(LINES[form].format(n=n, file=file) + "\r")
    if not t.until("@%d\n" % n, 5):
        return "did not start"
    time.sleep(delay)
    pressed = time.time()
    t.send("\x03")
    if not t.until(PROMPT, 7) or time.time() - pressed > 3:
        return "Ctrl-C lost"
    t.wait(0.02)
    t.send("echo $late=''st$?,%d\r" % n)
    status = t.until("=st130,%d\n" % n, 3)
    t.until(PROMPT, 3)
    if "=late" in t.text[begin:] or os.path.exists(file):
        if os.path.exists(file):
            os.remove(file)
        return "rest ran"
    return "ok" if status else "wrong status"


def ctrl_z(t, n, delay):
    t.at = len(t.text)
    t.send("echo @''%d; sleep 1; echo =''r$?,%d\r" % (n, n))
    if not t.until("@%d\n" % n, 5):
        return "did not start"
    time.sleep(delay)
    t.send("\x1a")
    if not t.until("=r148,%d\n" % n, 0.8):
        return "Ctrl-Z lost"
    t.send("fg; echo =''f$?,%d\r" % n)
    good = t.until("=f0,%d\n" % n, 3)
    t.until(PROMPT, 3)
    return "ok" if good else "fg failed"


def run(command, form, seconds, env):
    """Repeats one form for some time, and prints the counts."""
    stop = form == "stop"
    counts, first = collections.Counter(), {}
    file = os.path.join(env["HOME"], "late")
    end = time.time() + seconds
    t = start(command, env, stop)
    n, fresh = 0, True
    while time.time() < end:
        begin = len(t.text)
        # The faults come some ms after the command before has ended or started.
        # A Ctrl-Z while a program is starting is lost, on main too, and the
        # first command takes longer to start.
        delay = (0.4 if fresh else 0.15 + n % 5 * 0.03) if stop else n % 12 / 1000
        fresh = False
        try:
            result = ctrl_z(t, n, delay) if stop else ctrl_c(t, form, n, delay, file)
        except Ended:
            result = "ended"
        counts[result] += 1
        if result != "ok":
            first.setdefault(result, "%.0f ms: %r" % (delay * 1000, t.text[begin:][-300:]))
            status = t.close()
            if result == "ended":
                first[result] += " status %d" % status
            t, fresh = start(command, env, stop), True
        n += 1
    t.close()
    lines = ["%-9s %s" % (form, dict(counts))]
    lines += ["    first %s, at %s" % x for x in first.items()]
    # In one piece, as the forms run at the same time.
    os.write(1, ("\n".join(lines) + "\n").encode())
    return set(counts) == {"ok"}


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("forms", nargs="*", metavar="FORM", help="of %s (default: all)" % ", ".join(FORMS))
    p.add_argument("--brushjs", metavar="DIR", default=REPO, help="the clone of BrushJS (default: this one)")
    p.add_argument("--shljs", metavar="DIR", help="run ShlJS of this clone, in brush mode, with the addon built in the clone of BrushJS")
    p.add_argument("--seconds", type=float, default=50, help="how long (default: 50)")
    p.add_argument("--jobs", type=int, default=8, help="how many at the same time (default: 8)")
    a = p.parse_args()
    forms = a.forms or FORMS
    if set(forms) - set(FORMS):
        p.error("FORM is one of " + ", ".join(FORMS))
    while len(forms) < a.jobs:
        forms = forms + forms[: a.jobs - len(forms)]

    env = {**os.environ, "TERM": "dumb"}
    if a.shljs:
        ext = "dylib" if sys.platform == "darwin" else "so"
        addon = os.path.join(os.path.abspath(a.brushjs), "brush/target/release/libshljs_brush." + ext)
        if not os.path.exists(addon):
            sys.exit("no built addon (npm run build-brush): " + addon)
        env["SHLJS_BRUSH"] = addon
        command = ["node", os.path.join(os.path.abspath(a.shljs), "bin/shljs.js"), "--brush"]
    else:
        command = ["node", os.path.join(os.path.abspath(a.brushjs), "bin/brushjs.js")]

    # Not the history and the rc files of the user.
    root = tempfile.mkdtemp(prefix="brushjs-signals-")

    def homes(name):
        home = os.path.join(root, name)
        os.mkdir(home)
        return {**env, "HOME": home, "XDG_CONFIG_HOME": home + "/config", "XDG_STATE_HOME": home + "/state"}

    good, waiting, children = True, list(enumerate(forms)), {}
    try:
        start(command, homes("first"), False).close()  # ends here without an addon
        while waiting or children:
            while waiting and len(children) < a.jobs:
                i, form = waiting.pop(0)
                own = homes(str(i))
                pid = os.fork()
                if pid == 0:
                    ok = False
                    try:
                        ok = run(command, form, a.seconds, own)
                    except SystemExit as e:
                        print(e, file=sys.stderr)
                    finally:
                        os._exit(0 if ok else 1)
                children[pid] = form
            pid, status = os.wait()
            del children[pid]
            good = good and status == 0
    finally:
        shutil.rmtree(root, ignore_errors=True)
    sys.exit(0 if good else 1)


main()
