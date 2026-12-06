"""Start-up file for the bundled app (chop.ai.exe on Windows): the web interface with
defaults that suit someone who just double-clicked it.

Songs go in ~/Music/chop-library, kits to ~/Music/chops, stems are cached in ~/.cache/sampler.
The separation and beat models download on the first song (about 150 MB, once).
Any chop-ui option still works from a terminal, e.g. `chop.ai.exe --port 8800`.
"""

import multiprocessing
import os
import sys
from pathlib import Path


def main() -> None:
    multiprocessing.freeze_support()
    for stream in (sys.stdout, sys.stderr):   # a Windows console can't show every song title's letters
        if stream is not None and hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    if getattr(sys, "frozen", False):
        # numba (used by librosa) caches compiled code next to its source by default, which is a
        # temporary folder in a bundled app; keep the cache somewhere that lasts
        os.environ.setdefault("NUMBA_CACHE_DIR", str(Path.home() / ".cache" / "sampler" / "numba"))
    if "--library" not in sys.argv:
        library = Path.home() / "Music" / "chop-library"
        library.mkdir(parents=True, exist_ok=True)
        sys.argv += ["--library", str(library)]

    from sampler.web.server import main as serve

    try:
        serve()
    except Exception as e:  # keep the window open so the message can be read
        print(f"\nchop.ai stopped: {type(e).__name__}: {e}")
        if getattr(sys, "frozen", False):
            input("Press Enter to close.")
        raise


if __name__ == "__main__":
    main()
