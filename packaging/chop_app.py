"""Start-up file for the bundled apps (chop.ai.exe on Windows, chop.ai.app on a Mac): the web
interface with defaults that suit someone who just double-clicked it.

Songs go in ~/Music/chop-library, kits to ~/Music/chops, stems are cached in ~/.cache/sampler.
The separation and beat models download on the first song (about 150 MB, once).
Any chop-ui option still works from a terminal, e.g. `chop.ai.exe --port 8800`.

On Windows the console window shows the address and progress; closing it quits. A Mac app has
no window: it sits in the menu bar as "chop" (Open chop.ai, Show log, Quit) and writes what the
Windows console would show to ~/Library/Logs/chop.ai.log.
"""

import multiprocessing
import os
import sys
import threading
from pathlib import Path

MAC = sys.platform == "darwin"
LOG = Path.home() / "Library" / "Logs" / "chop.ai.log"


def _port() -> int:
    a = sys.argv
    return int(a[a.index("--port") + 1]) if "--port" in a[:-1] else 8765


def _menu_bar(serve) -> None:
    """The Mac app: a "chop" item in the menu bar while the server runs in the background.
    Quits when the server stops (e.g. chop.ai was already running: that one's page opens)."""
    import webbrowser

    from AppKit import (NSAlert, NSApplication, NSApplicationActivationPolicyAccessory, NSMenu, NSMenuItem,
                        NSStatusBar, NSVariableStatusItemLength, NSWorkspace)
    from Foundation import NSURL, NSObject
    from PyObjCTools import AppHelper

    url = f"http://127.0.0.1:{_port()}/"

    class Menu(NSObject):
        def openPage_(self, _):
            webbrowser.open(url)

        def showLog_(self, _):
            NSWorkspace.sharedWorkspace().openURL_(NSURL.fileURLWithPath_(str(LOG)))

        def quit_(self, _):
            os._exit(0)

        # opening the app again while it runs (Finder, Spotlight, the Dock): show the page
        def applicationShouldHandleReopen_hasVisibleWindows_(self, _app, _visible):
            webbrowser.open(url)
            return True

    def stopped(message: str | None) -> None:
        if message:
            alert = NSAlert.alloc().init()
            alert.setMessageText_("chop.ai stopped")
            alert.setInformativeText_(message)
            NSApplication.sharedApplication().activateIgnoringOtherApps_(True)
            alert.runModal()
        os._exit(1 if message else 0)

    def run_server() -> None:
        try:
            serve()
            message = None
        except SystemExit as e:
            message = None if e.code in (None, 0) else f"It exited with code {e.code}. The log has the details."
        except BaseException as e:   # noqa: BLE001 - whatever it was, say so instead of vanishing
            import traceback

            traceback.print_exc()
            message = f"{type(e).__name__}: {e}"
        AppHelper.callAfter(stopped, message)

    app = NSApplication.sharedApplication()
    app.setActivationPolicy_(NSApplicationActivationPolicyAccessory)   # no Dock icon, no main menu
    menu_target = Menu.alloc().init()
    app.setDelegate_(menu_target)
    item = NSStatusBar.systemStatusBar().statusItemWithLength_(NSVariableStatusItemLength)
    item.button().setTitle_("chop")
    item.button().setToolTip_(f"chop.ai on {url}")
    menu = NSMenu.alloc().init()
    for entry in (("Open chop.ai", "openPage:", "o"), ("Show log", "showLog:", ""), None, ("Quit chop.ai", "quit:", "q")):
        if entry is None:
            menu.addItem_(NSMenuItem.separatorItem())
            continue
        mi = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(*entry)
        mi.setTarget_(menu_target)
        menu.addItem_(mi)
    item.setMenu_(menu)
    _menu_bar.keep = (menu_target, item, menu)   # AppKit holds these weakly
    threading.Thread(target=run_server, daemon=True).start()
    AppHelper.runEventLoop(installInterrupt=False)


def main() -> None:
    multiprocessing.freeze_support()
    frozen = getattr(sys, "frozen", False)
    if MAC and frozen:
        # no console: what it would show goes to a log, started afresh each time
        LOG.parent.mkdir(parents=True, exist_ok=True)
        sys.stdout = sys.stderr = open(LOG, "w", buffering=1, encoding="utf-8", errors="replace")
    for stream in (sys.stdout, sys.stderr):   # a Windows console can't show every song title's letters
        if stream is not None and hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    if frozen:
        # numba (used by librosa) caches compiled code next to its source by default, which is a
        # temporary folder in a bundled app; keep the cache somewhere that lasts
        os.environ.setdefault("NUMBA_CACHE_DIR", str(Path.home() / ".cache" / "sampler" / "numba"))
    if "--library" not in sys.argv:
        library = Path.home() / "Music" / "chop-library"
        library.mkdir(parents=True, exist_ok=True)
        sys.argv += ["--library", str(library)]

    from sampler.web.server import main as serve

    if MAC and frozen and not os.environ.get("CHOP_NO_MENU_BAR"):
        try:
            import AppKit  # noqa: F401
        except ImportError as e:
            print(f"no menu bar ({e}); running without it")
        else:
            try:
                return _menu_bar(serve)
            except Exception as e:   # no menu bar to be had (no one logged in?): carry on without it
                print(f"no menu bar ({type(e).__name__}: {e}); running without it")

    try:
        serve()
    except Exception as e:  # keep the window open so the message can be read
        print(f"\nchop.ai stopped: {type(e).__name__}: {e}")
        if frozen and sys.platform == "win32":
            input("Press Enter to close.")
        raise


if __name__ == "__main__":
    main()
