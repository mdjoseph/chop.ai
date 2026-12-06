"""End-to-end check of the self-update (src/sampler/web/updater.py) with a built app: a fake
GitHub release offers "v9.9.9" (the same file), the app downloads it, checks it, swaps itself
and restarts; then the new app must answer, and the old file must be gone.
Standard library only, so it runs with any Python next to the built file.

usage: python tools/update_test.py PATH_TO_APP WORK_DIR [--port 8791]

The app is copied into WORK_DIR first, since updating renames files next to it. Off Windows
(where an unbundled app can't update itself) PATH_TO_APP can be a script that starts chop-ui:
it's run with CHOP_UPDATE_TEST_EXE pointing at the copy.
"""

from __future__ import annotations

import hashlib
import http.server
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

FAKE = "v9.9.9"


def call(base: str, path: str, data: bytes | None = None, timeout: float = 30):
    with urllib.request.urlopen(urllib.request.Request(base + path, data=data), timeout=timeout) as r:
        return json.loads(r.read())


def fake_github(app_bytes: bytes) -> tuple[http.server.ThreadingHTTPServer, str]:
    digest = hashlib.sha256(app_bytes).hexdigest()

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            base = f"http://127.0.0.1:{self.server.server_port}"
            if self.path == "/releases/latest":
                body = json.dumps({"tag_name": FAKE, "html_url": base + "/release", "assets": [
                    {"name": "chop.ai.exe", "size": len(app_bytes), "browser_download_url": base + "/dl/chop.ai.exe"},
                    {"name": "chop.ai.exe.sha256", "size": 80, "browser_download_url": base + "/dl/chop.ai.exe.sha256"},
                ]}).encode()
            elif self.path == "/dl/chop.ai.exe":
                body = app_bytes
            elif self.path == "/dl/chop.ai.exe.sha256":
                body = f"{digest}  chop.ai.exe\n".encode()
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_port}/releases/latest"


def wait_for(what: str, test, timeout: float):
    end = time.time() + timeout
    while time.time() < end:
        try:
            r = test()
            if r:
                return r
        except OSError:
            pass
        time.sleep(1)
    raise SystemExit(f"FAIL: {what} (waited {timeout:.0f}s)")


def status_when(base: str, ok):
    """A test for wait_for: the app's update status, once ok(status) holds."""
    def test():
        st = call(base, "/api/update")
        return st if ok(st) else None
    return test


def main() -> int:
    src, work = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    port = int(sys.argv[sys.argv.index("--port") + 1]) if "--port" in sys.argv else 8791
    base = f"http://127.0.0.1:{port}"
    shutil.rmtree(work, ignore_errors=True)
    (work / "app").mkdir(parents=True)
    app = work / "app" / src.name
    shutil.copy2(src, app)
    data = app.read_bytes()
    srv, api = fake_github(data)

    env = dict(os.environ, CHOP_UPDATE_API=api, CHOP_UPDATE_TEST_VERSION="v0.0.1")
    if sys.platform != "win32":
        env["CHOP_UPDATE_TEST_EXE"] = str(app)
    t0 = time.time()
    first = subprocess.Popen([str(app), "--no-browser", "--port", str(port),
                              "--library", str(work / "library"), "--out", str(work / "kits")], env=env)
    new_pid = None
    try:
        u = wait_for("the app to start and check for updates",
                     status_when(base, lambda st: st["state"] != "checking"), 240)
        print(f"started in {time.time() - t0:.0f}s: {u}", flush=True)
        assert u["enabled"] and u["available"] and u["latest"] == FAKE, f"no update offered: {u}"
        old_pid = u["pid"]

        call(base, "/api/update/download", b"")
        u = wait_for("the download", status_when(base, lambda st: st["state"] in ("ready", "error")), 300)
        assert u["state"] == "ready", f"download failed: {u}"
        print("downloaded and checked", flush=True)

        call(base, "/api/update/restart", b"")
        t1 = time.time()
        first.wait(30)   # the old app quits (and is reaped, so it doesn't linger as a zombie)
        u = wait_for("the new app to answer", status_when(base, lambda st: st["pid"] != old_pid), 240)
        new_pid = u["pid"]
        print(f"restarted in {time.time() - t1:.0f}s: {u}", flush=True)
        assert u["current"] != "v0.0.1", "the new app still has the old app's version"

        old, dl = app.with_name(f"{app.stem}.old{app.suffix}"), app.with_name(app.name + ".download")
        wait_for("the old app's file to be deleted", lambda: not old.exists() and not dl.exists(), 90)
        assert hashlib.sha256(app.read_bytes()).digest() == hashlib.sha256(data).digest(), "the app isn't the downloaded file"
        assert call(base, "/api/songs")["songs"] == [], "the new app doesn't work"
        print(f"PASS in {time.time() - t0:.0f}s")
        return 0
    finally:
        srv.shutdown()
        if new_pid:
            try:
                os.kill(new_pid, signal.SIGTERM)
            except OSError:
                pass
        if first.poll() is None:
            first.terminate()


if __name__ == "__main__":
    raise SystemExit(main())
