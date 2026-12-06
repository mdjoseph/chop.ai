"""Updates for the Windows app (chop.ai.exe), from the GitHub releases.

At start-up the app asks GitHub for the latest release, once. If it's newer, the page offers to
update: the new chop.ai.exe is downloaded next to the running one and checked against the
checksum the release build published with it. Restarting then swaps the files and starts the
new one. Windows won't let a running program be overwritten, but it does let it be renamed,
so the old one becomes chop.ai.old.exe and the new one deletes it once the old one has quit.

Only a release build knows its version (the build writes sampler/_build.py), so a build from
source, or one made off a branch, never updates itself. `--no-update-check` (or the environment
variable CHOP_NO_UPDATE_CHECK=1) turns the check off.

For tests: CHOP_UPDATE_API points the check at another server, CHOP_UPDATE_TEST_VERSION
stands in for the build's version (the restarted app doesn't get it), CHOP_UPDATE_TEST_EXE
stands in for the running exe on a machine that isn't running a bundled one.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

API = os.environ.get("CHOP_UPDATE_API", "https://api.github.com/repos/mdjoseph/chop.ai/releases/latest")
ASSET = "chop.ai.exe"
SUM = ASSET + ".sha256"
HEADERS = {"User-Agent": "chop.ai-updater", "Accept": "application/vnd.github+json"}

_lock = threading.Lock()
_state: dict = {"state": "idle", "latest": None, "available": False, "fraction": 0.0, "error": None, "page": None}
_assets: dict[str, dict] = {}
disabled = bool(os.environ.get("CHOP_NO_UPDATE_CHECK"))


def current() -> str:
    """This build's release tag ("v0.3.0"), or "" when it isn't a release build."""
    test = os.environ.get("CHOP_UPDATE_TEST_VERSION")
    if test:
        return test
    try:
        from .._build import RELEASE  # written by the release build
    except ImportError:
        return ""
    return RELEASE


def _version(tag: str | None) -> tuple[int, int, int] | None:
    m = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", tag or "")
    return tuple(map(int, m.groups())) if m else None  # type: ignore[return-value]


def exe() -> Path | None:
    """The running app's file, when it's one that can update itself."""
    test = os.environ.get("CHOP_UPDATE_TEST_EXE")
    if test:
        return Path(test).resolve()
    if getattr(sys, "frozen", False) and sys.platform == "win32":
        return Path(sys.executable).resolve()
    return None


def enabled() -> bool:
    return not disabled and exe() is not None and _version(current()) is not None


def _download_path(app: Path) -> Path:
    return app.with_name(app.name + ".download")


def _old_path(app: Path) -> Path:
    return app.with_name(f"{app.stem}.old{app.suffix}")


def status() -> dict:
    with _lock:
        return {"enabled": enabled(), "current": current(), "pid": os.getpid(), **_state}


def _set(**kw) -> None:
    with _lock:
        _state.update(kw)


# ------------------------------------------------------------------ start-up

def start() -> None:
    """Tidy up after an update, then look for a newer release in the background."""
    app = exe()
    if app is None:
        return
    threading.Thread(target=_tidy, args=(app,), daemon=True).start()
    if enabled():
        threading.Thread(target=check, daemon=True).start()


def _tidy(app: Path) -> None:
    # the old app may take a moment to quit and let go of its file
    for _ in range(90):
        leftovers = [p for p in (_old_path(app), _download_path(app)) if p.exists()]
        if not leftovers:
            return
        for p in leftovers:
            if p == _download_path(app) and _state["state"] in ("downloading", "ready"):
                continue
            try:
                p.unlink()
            except OSError:
                pass
        time.sleep(1)


def wait_for_exit(pid: int, timeout: float = 30) -> None:
    """After a restart: wait for the old app to quit, so its port is free."""
    end = time.time() + timeout
    if sys.platform == "win32":
        import ctypes

        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x00100000, False, pid)   # SYNCHRONIZE
        if h:
            k.WaitForSingleObject(h, int(timeout * 1000))
            k.CloseHandle(h)
        return
    while time.time() < end:
        try:
            os.kill(pid, 0)
            with open(f"/proc/{pid}/stat") as f:   # quit but not yet reaped by its parent: gone too
                if f.read().rsplit(")", 1)[-1].split()[0] == "Z":
                    return
        except OSError:
            return
        time.sleep(0.2)


# ------------------------------------------------------------------ check, download, restart

def check() -> None:
    _set(state="checking", error=None)
    try:
        with urllib.request.urlopen(urllib.request.Request(API, headers=HEADERS), timeout=15) as r:
            rel = json.load(r)
        assets = {a["name"]: a for a in rel.get("assets", []) if a.get("state", "uploaded") == "uploaded"}
        latest = rel.get("tag_name")
        newer = (_version(latest) or (0, 0, 0)) > (_version(current()) or (0, 0, 0))
        with _lock:
            _assets.clear()
            _assets.update(assets)
        # both files must be there: a release still being uploaded isn't offered yet
        _set(state="idle", latest=latest, page=rel.get("html_url"), available=newer and ASSET in assets and SUM in assets)
    except Exception as e:   # offline, rate-limited, GitHub down: just don't offer anything
        _set(state="idle", available=False, error=f"couldn't check for updates: {e}")


def download() -> None:
    with _lock:
        if _state["state"] in ("downloading", "ready", "restarting"):
            return
        if not (_state["available"] and enabled()):
            raise RuntimeError("there's no update to download")
        _state.update(state="downloading", fraction=0.0, error=None)
    threading.Thread(target=_download, daemon=True).start()


def _get(url: str):
    return urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": HEADERS["User-Agent"]}), timeout=60)


def _download() -> None:
    app = exe()
    dest = _download_path(app)
    try:
        with _get(_assets[SUM]["browser_download_url"]) as r:
            want = r.read().decode("ascii", "replace").split()[0].lower()
        if not re.fullmatch(r"[0-9a-f]{64}", want):
            raise RuntimeError("the release's checksum file is damaged")
        size = int(_assets[ASSET].get("size") or 0)
        h, got = hashlib.sha256(), 0
        with _get(_assets[ASSET]["browser_download_url"]) as r, open(dest, "wb") as f:
            size = size or int(r.headers.get("Content-Length") or 0)
            while chunk := r.read(1 << 20):
                f.write(chunk)
                h.update(chunk)
                got += len(chunk)
                if size:
                    _set(fraction=round(min(got / size, 1.0), 3))
        if h.hexdigest() != want:
            raise RuntimeError("the download doesn't match the release's checksum")
        if sys.platform != "win32":
            dest.chmod(0o755)
        _set(state="ready", fraction=1.0)
    except Exception as e:
        try:
            dest.unlink()
        except OSError:
            pass
        _set(state="error", error=f"update failed: {e}")


def _retry(f, tries: int = 20) -> None:
    """Windows Defender holds a new .exe open for a moment while it scans it: try again."""
    for i in range(tries):
        try:
            return f()
        except PermissionError:
            if i == tries - 1:
                raise
            time.sleep(0.25)


def restart() -> None:
    """Swap in the downloaded app and start it; this one quits a moment later."""
    app = exe()
    with _lock:
        if _state["state"] != "ready" or app is None:
            raise RuntimeError("the update isn't downloaded yet")
        _state["state"] = "restarting"
    new, old = _download_path(app), _old_path(app)
    try:
        if old.exists():
            _retry(old.unlink)   # left over from an earlier update
        _retry(lambda: app.rename(old))
        try:
            _retry(lambda: new.rename(app))
        except OSError:
            _retry(lambda: old.rename(app))
            raise
    except OSError as e:
        _set(state="error", error=f"couldn't replace {app.name} ({e}); download it from the release page instead")
        raise RuntimeError(_state["error"]) from e

    args, skip = [], False
    for a in sys.argv[1:]:   # the same options, minus the last update's
        if skip:
            skip = False
        elif a == "--after-update":
            skip = True
        else:
            args.append(a)
    if "--no-browser" not in args:
        args.append("--no-browser")   # the open page reloads itself
    args += ["--after-update", str(os.getpid())]
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("_PYI_") and k not in ("_MEIPASS2", "CHOP_UPDATE_TEST_VERSION")}
    env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"   # a fresh app, not a child of this one
    flags = subprocess.CREATE_NEW_CONSOLE if sys.platform == "win32" else 0
    subprocess.Popen([str(app), *args], env=env, creationflags=flags, cwd=str(app.parent),
                     stdin=subprocess.DEVNULL, start_new_session=sys.platform != "win32")
    # answer the page first, then go
    threading.Thread(target=lambda: (time.sleep(0.5), os._exit(0)), daemon=True).start()
