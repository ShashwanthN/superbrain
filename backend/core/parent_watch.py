"""
Stop an analysis when the server process that started it dies.

Its queue row is handed to another process then, and two runs of one link must
not overlap. The server gives the child a pipe as stdin; the pipe closes when
the server process is gone, however it went.
"""

import os
import threading


def exit_when_parent_dies():
    pipe = os.dup(0)
    # Keep the pipe out of reach of input() and of our own subprocesses
    devnull = os.open(os.devnull, os.O_RDONLY)
    os.dup2(devnull, 0)
    os.close(devnull)

    def watch():
        try:
            while os.read(pipe, 1024):
                pass
        except OSError:
            pass
        os._exit(1)

    threading.Thread(target=watch, daemon=True).start()
