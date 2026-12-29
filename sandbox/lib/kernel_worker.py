"""Lightweight persistent Python REPL worker (NDJSON over stdio).

Keeps variables, imports, and DataFrames alive across turns for a session,
streams stdout/stderr live, and automatically captures matplotlib figures
rendered via plt.show() (or left open) as PNG files in the workspace.
"""

import ast
import json
import os
import sys
import traceback

# Isolate the NDJSON protocol pipe on a private FD and redirect OS fd 1 to fd 2
# so subprocesses (`os.system`, `subprocess.run`) or C extensions writing to
# stdout can never corrupt or spoof protocol frames.
_proto_fd = os.dup(1)
os.dup2(2, 1)
REAL_STDOUT = os.fdopen(_proto_fd, "w", buffering=1, encoding="utf-8")
REAL_STDIN = sys.__stdin__

_MAX_STREAM_BYTES = 256 * 1024
_CHUNK_CHARS = 8192

_chart_counter = 0
_current_charts = []
_current_cwd = os.getcwd()
_mpl_hooked = False


def _send(payload: dict) -> None:
    REAL_STDOUT.write(json.dumps(payload, ensure_ascii=False) + "\n")
    REAL_STDOUT.flush()


class _StreamForwarder:
    def __init__(self, stream_type: str, req_id: str) -> None:
        self._type = stream_type
        self._req_id = req_id
        self._sent_bytes = 0
        self._capped = False

    def write(self, data: str) -> int:
        if not data:
            return 0
        text = str(data)
        n = len(text)
        if self._capped:
            return n
        for start in range(0, n, _CHUNK_CHARS):
            piece = text[start : start + _CHUNK_CHARS]
            piece_bytes = len(piece.encode("utf-8"))
            if self._sent_bytes + piece_bytes > _MAX_STREAM_BYTES:
                remaining = max(0, _MAX_STREAM_BYTES - self._sent_bytes)
                if remaining > 0:
                    _send({"type": self._type, "id": self._req_id, "data": piece[:remaining]})
                self._sent_bytes = _MAX_STREAM_BYTES
                self._capped = True
                break
            self._sent_bytes += piece_bytes
            _send({"type": self._type, "id": self._req_id, "data": piece})
        return n

    def flush(self) -> None:
        pass

    def isatty(self) -> bool:
        return False


def _save_open_figures() -> None:
    global _chart_counter
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return
    try:
        fignums = list(plt.get_fignums())
        for num in fignums:
            fig = plt.figure(num)
            _chart_counter += 1
            filename = f"chart_{_chart_counter}.png"
            out_path = os.path.join(_current_cwd, filename)
            fig.savefig(out_path, dpi=150, bbox_inches="tight")
            _current_charts.append(filename)
            plt.close(fig)
    except Exception:
        pass


def _ensure_matplotlib_hook() -> None:
    global _mpl_hooked
    if _mpl_hooked:
        return
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return

    def _hooked_show(*args, **kwargs):
        _save_open_figures()

    plt.show = _hooked_show
    _mpl_hooked = True


def _exec_code(code: str, namespace: dict) -> int:
    try:
        tree = ast.parse(code, filename="<sandbox>", mode="exec")
    except SyntaxError:
        traceback.print_exc()
        return 1

    # If the final statement is a bare expression (like Jupyter), evaluate and
    # print its repr when non-None so quick calculations work naturally.
    last_expr = None
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last_expr = ast.Expression(tree.body.pop().value)

    try:
        if tree.body:
            exec(compile(tree, "<sandbox>", "exec"), namespace)
        _ensure_matplotlib_hook()
        if last_expr is not None:
            val = eval(compile(last_expr, "<sandbox>", "eval"), namespace)
            if val is not None:
                print(repr(val))
        return 0
    except SystemExit as exc:
        if exc.code is None:
            return 0
        if isinstance(exc.code, int):
            return exc.code
        print(str(exc.code), file=sys.stderr)
        return 1
    except BaseException:
        traceback.print_exc()
        return 1


def main() -> None:
    global _current_charts, _current_cwd
    namespace = {"__name__": "__main__"}

    # Pre-hook matplotlib if already present; otherwise hook lazily after import.
    try:
        import matplotlib  # noqa: F401
        matplotlib.use("Agg")
        import matplotlib.pyplot  # noqa: F401
        _ensure_matplotlib_hook()
    except Exception:
        pass

    _send({"type": "ready"})

    for raw_line in REAL_STDIN:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue

        req_id = str(req.get("id", ""))
        code = str(req.get("code", ""))
        cwd = req.get("cwd")
        if cwd and os.path.isdir(cwd):
            os.chdir(cwd)
            _current_cwd = cwd

        _current_charts = []
        old_stdout, old_stderr = sys.stdout, sys.stderr
        sys.stdout = _StreamForwarder("stdout", req_id)
        sys.stderr = _StreamForwarder("stderr", req_id)

        try:
            _ensure_matplotlib_hook()
            exit_code = _exec_code(code, namespace)
            _ensure_matplotlib_hook()
            _save_open_figures()
        finally:
            sys.stdout = old_stdout
            sys.stderr = old_stderr

        _send(
            {
                "type": "done",
                "id": req_id,
                "exitCode": exit_code,
                "capturedCharts": list(_current_charts),
            }
        )


if __name__ == "__main__":
    main()
