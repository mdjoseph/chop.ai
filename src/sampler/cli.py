"""chop: dig a song for breaks, melodies, bass lines and vocal phrases, cut for the MPC."""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

from .finder import KINDS


def _ints(s: str) -> list[int]:
    try:
        vals = sorted({int(v) for v in s.split(",") if v.strip()})
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected numbers like 4,8,16, got {s!r}")
    if not vals or any(v < 1 or v > 64 for v in vals):
        raise argparse.ArgumentTypeError("values must be between 1 and 64")
    return vals


def _kinds(s: str) -> list[str]:
    vals = [v.strip() for v in s.split(",") if v.strip()]
    bad = [v for v in vals if v not in KINDS]
    if bad:
        raise argparse.ArgumentTypeError(f"unknown kind {bad}; choose from {', '.join(KINDS)}")
    return vals


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="chop",
        description="Find drum breaks, melodies, bass lines and vocal phrases in a song and chop them for the MPC.",
    )
    ap.add_argument("songs", nargs="+", type=Path, help="audio files (mp3, wav, flac, m4a, ...)")
    ap.add_argument("-o", "--out", type=Path, default=Path.home() / "Music" / "chops", help="output folder (default ~/Music/chops)")
    ap.add_argument("-k", "--kinds", type=_kinds, default=KINDS, help="which samples to look for (default: break,melody,bass,vocals)")
    ap.add_argument("-b", "--max-bars", type=int, choices=[1, 2, 4, 8], default=8,
                    help="longest loop to cut, in bars (default 8)")
    ap.add_argument("--min-bars", type=int, choices=[1, 2, 4, 8], default=1,
                    help="shortest loop to cut, in bars (default 1)")
    ap.add_argument("-c", "--chops", type=_ints, default=None,
                    help="pieces per sample, e.g. 4,8,12,16 (default: by length. Breaks 8; the rest one per beat, 4 to 16)")
    ap.add_argument("-m", "--mode", choices=["grid", "hits", "free"], default="grid",
                    help="grid: even divisions that follow the record's beats (default). "
                         "hits: even spacing, each cut moved onto the nearest hit. "
                         "free: the strongest hits wherever they fall, like chopping by ear")
    ap.add_argument("--no-zero", dest="zero", action="store_false",
                    help="don't move cuts back to where the audio is at 0 (by default every pad starts "
                         "on silence, up to 10 ms early, so it can't click)")
    ap.add_argument("--chop-wavs", action="store_true",
                    help="also write each chop as its own WAV, in a chops folder next to the kit")
    ap.add_argument("-n", "--top", type=int, default=4, help="how many of each kind to keep (default 4)")
    ap.add_argument("-s", "--source", choices=["auto", "mix", "stem"], default="auto",
                    help="auto: off the record when the part plays alone, otherwise from the separated stem")
    ap.add_argument("--cache", type=Path, default=Path.home() / ".cache" / "sampler",
                    help="where stems and beat grids are kept so re-runs are fast")
    args = ap.parse_args(argv)
    if args.min_bars > args.max_bars:
        ap.error("--min-bars is longer than --max-bars")

    # the separation model is public; don't nag about logging in to Hugging Face
    os.environ.setdefault("HF_HUB_VERBOSITY", "error")
    os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")

    from .analysis import analyze, log
    from .export import export
    from .finder import find

    failed = 0
    for song in args.songs:
        if not song.is_file():
            log(f"skip: {song} is not a file")
            failed += 1
            continue
        log(f"\n{song.name}")
        try:
            t = analyze(song, args.cache)
            picks = find(t, args.kinds, args.max_bars, args.top, args.source, args.min_bars)
            d = export(t, picks, args.out, args.chops, args.mode, args.zero, args.chop_wavs)
        except Exception as e:  # keep going through the rest of the batch
            log(f"  failed: {e}")
            failed += 1
            continue
        log(f"  {len(picks)} samples -> {d}")
        print((d / "report.txt").read_text())
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
