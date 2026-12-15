"""Child-process launcher for the data-science runner.

Invoked by server.py as: python -I /app/executor.py <timeout_secs> <script_path>
Applies basic OS resource limits, then runs the generated script as __main__.
Kept separate so the threaded HTTP server never calls preexec_fn.
"""

import os
import resource
import runpy
import sys


def main() -> None:
    timeout = int(sys.argv[1])
    script_path = sys.argv[2]

    # CPU backstop (the server also enforces a wall-clock timeout and kills the
    # whole process group). A small grace lets Python/Traceback handling finish.
    cpu = timeout + 2
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu + 2))
    # Stdout/stderr are redirected to temp files; cap their size and open FDs.
    resource.setrlimit(resource.RLIMIT_FSIZE, (16 * 1024 * 1024, 16 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_NOFILE, (256, 256))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

    # Keep the child environment/path predictable; do not expose runner internals.
    os.chdir(os.path.dirname(script_path) or "/tmp")
    sys.argv = [script_path]
    runpy.run_path(script_path, run_name="__main__")


if __name__ == "__main__":
    main()
