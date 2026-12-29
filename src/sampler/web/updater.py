"""Updates for the Windows and Mac apps, from the GitHub releases.

At start-up the app asks GitHub for the latest release, once. If it's newer, the page offers to
update: the new app is downloaded next to the running one and checked against the checksum the
release build published with it. Restarting then swaps it in and starts the new one; the old one
is renamed (chop.ai.old.exe, chop.ai.old.app) and the new one deletes it once the old has quit.

- Windows: chop.ai.exe. Windows won't let a running program be overwritten, but it does let it
  be renamed.
- Mac: chop.ai-mac.zip holds chop.ai.app, unpacked with ditto (which keeps the bundle's links
  and signature) into chop.ai.app.download/ first. An app macOS runs from a quarantine copy
  ("App Translocation": opened straight from Downloads, never moved) can't replace itself;
  it's asked to be moved to Applications first.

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
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

API = os.environ.get("CHOP_UPDATE_API", "https://api.github.com/repos/mdjoseph/chop.ai/releases/latest")
MAC = sys.platform == "darwin"
ASSET = "chop.ai-mac.zip" if MAC else "chop.ai.exe"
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
    if getattr(sys, "frozen", False):
        if sys.platform == "win32":
            return Path(sys.executable).resolve()
        if MAC:   # .../chop.ai.app/Contents/MacOS/chop.ai
            bundle = Path(sys.executable).resolve().parents[2]
            return bundle if bundle.suffix == ".app" else None
    return None


def _bundle(app: Path) -> bool:
    return app.suffix == ".app"


def _program(app: Path) -> Path:
    """What to start: the file itself, or the program inside a Mac app."""
    return app / "Contents" / "MacOS" / app.stem if _bundle(app) else app


def _blocked(app: Path) -> str | None:
    """Why this app can't replace itself, if it can't."""
    if "/AppTranslocation/" in str(app):
        return "Move chop.ai to your Applications folder, open it from there, then update"
    if not os.access(app.parent, os.W_OK):
        return f"chop.ai can't write to {app.parent}; download the update from the release page instead"
    return None


def enabled() -> bool:
    return not disabled and exe() is not None and _version(current()) is not None


def _download_path(app: Path) -> Path:
    """Where the new app is put together: the new .exe itself, or a folder holding the new .app."""
    return app.with_name(app.name + ".download")


def _zip_path(app: Path) -> Path:
    return app.with_name(app.name + ".download.zip")


def _remove(p: Path) -> None:
    if p.is_dir() and not p.is_symlink():
        shutil.rmtree(p)
    elif p.exists() or p.is_symlink():
        p.unlink()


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
        leftovers = [p for p in (_old_path(app), _download_path(app), _zip_path(app)) if p.exists()]
        if not leftovers:
            return
        for p in leftovers:
            if p != _old_path(app) and _state["state"] in ("downloading", "ready"):
                continue
            try:
                _remove(p)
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
        except OSError:
            return
        if _zombie(pid):   # quit but not yet reaped by its parent: gone too
            return
        time.sleep(0.2)


def _zombie(pid: int) -> bool:
    try:
        with open(f"/proc/{pid}/stat") as f:
            return f.read().rsplit(")", 1)[-1].split()[0] == "Z"
    except OSError:   # no /proc (a Mac)
        try:
            return subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True,
                                  timeout=5).stdout.strip().startswith("Z")
        except (OSError, subprocess.SubprocessError):
            return False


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
        why = _blocked(exe())
        if why:
            _state.update(state="error", error=why)
            raise RuntimeError(why)
        _state.update(state="downloading", fraction=0.0, error=None)
    threading.Thread(target=_download, daemon=True).start()


def _get(url: str):
    return urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": HEADERS["User-Agent"]}), timeout=60)


def _download() -> None:
    app = exe()
    dest = _zip_path(app) if _bundle(app) else _download_path(app)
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
        if _bundle(app):
            _unpack(dest, _download_path(app), app.name)
            dest.unlink()
        elif sys.platform != "win32":
            dest.chmod(0o755)
        _set(state="ready", fraction=1.0)
    except Exception as e:
        for p in (dest, _download_path(app)):
            try:
                _remove(p)
            except OSError:
                pass
        _set(state="error", error=f"update failed: {e}")


def _unpack(zip_file: Path, into: Path, name: str) -> None:
    """The release's zip holds one chop.ai.app: unpack it with ditto, as Finder would."""
    _remove(into)
    r = subprocess.run(["ditto", "-x", "-k", str(zip_file), str(into)], capture_output=True, text=True, timeout=600)
    if r.returncode:
        raise RuntimeError(f"couldn't unpack it: {r.stderr.strip() or r.returncode}")
    if not _program(into / name).is_file():
        raise RuntimeError(f"the download has no {name} in it")
    # downloaded by the app itself, it isn't quarantined; make sure, so it opens without asking
    subprocess.run(["xattr", "-dr", "com.apple.quarantine", str(into)], capture_output=True, timeout=120)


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
    if _bundle(app):
        new = new / app.name
    try:
        if old.exists():
            _retry(lambda: _remove(old))   # left over from an earlier update
        _retry(lambda: app.rename(old))
        try:
            _retry(lambda: new.rename(app))
        except OSError:
            _retry(lambda: old.rename(app))
            raise
        if _bundle(app):
            _remove(_download_path(app))   # the folder it came in, empty now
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
    subprocess.Popen([str(_program(app)), *args], env=env, creationflags=flags, cwd=str(app.parent),
                     stdin=subprocess.DEVNULL, start_new_session=sys.platform != "win32")
    # answer the page first, then go
    threading.Thread(target=lambda: (time.sleep(0.5), os._exit(0)), daemon=True).start()
