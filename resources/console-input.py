"""Anvil Windows debug console notifications (loaded only into this GDB session)."""
import gdb
import os
import subprocess
import threading

script = os.path.join(os.path.dirname(__file__), "raise-console.js")
title = os.path.basename(os.path.dirname(script)) + "\\program.exe"
wscript = os.path.join(os.environ["SystemRoot"], "System32", "wscript.exe")

# Keep all GDB calls on its own thread. The timer only launches a window request.
pending = set()


class PendingRead(gdb.FinishBreakpoint):
    def __init__(self):
        super().__init__(gdb.newest_frame(), internal=True)
        self.silent = True
        self.timer = threading.Timer(0.35, self.show)
        self.timer.daemon = True
        pending.add(self)
        self.timer.start()

    def show(self):
        try:
            subprocess.Popen([wscript, "//B", "//Nologo", script, title],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
        except OSError:
            pass

    def cancel(self):
        self.timer.cancel()
        pending.discard(self)

    def stop(self):
        self.cancel()
        return False

    def out_of_scope(self):
        self.cancel()


class ConsoleRead(gdb.Breakpoint):
    def __init__(self, symbol, check_fd):
        super().__init__("*'" + symbol + "'", internal=True)
        self.check_fd = check_fd
        self.silent = True

    def stop(self):
        try:
            if self.check_fd:
                frame = gdb.newest_frame()
                arch = frame.architecture().name()
                if "x86-64" in arch:
                    fd = int(frame.read_register("ecx"))
                elif arch.startswith("i386"):
                    fd = int(gdb.parse_and_eval("*(unsigned int *)($esp + 4)"))
                else:
                    return False
                if fd != 0:
                    return False
            PendingRead()
        except (gdb.error, RuntimeError, ValueError):
            pass
        return False


def cancel_pending(event):
    for read in list(pending):
        read.cancel()


gdb.events.exited.connect(cancel_pending)
gdb.events.stop.connect(cancel_pending)


def library_loaded(event):
    module = os.path.splitext(os.path.basename(event.new_objfile.filename))[0].lower()
    if module in ("ucrtbase", "ucrtbased", "msvcrt"):
        functions = ("_read", "_getch", "_getwch")
    elif module == "kernelbase":
        functions = ("ReadConsoleA", "ReadConsoleW", "ReadConsoleInputA", "ReadConsoleInputW")
    else:
        return
    for name in functions:
        try:
            # Break at the export address, before the prologue changes arguments.
            ConsoleRead(module + "!" + name, name == "_read")
        except gdb.error:
            pass  # Export names vary across CRT versions.


gdb.events.new_objfile.connect(library_loaded)
