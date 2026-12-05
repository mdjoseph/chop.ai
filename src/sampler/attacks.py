"""Find the exact sample where a hit starts."""

from __future__ import annotations

import numpy as np
from scipy.signal import butter, sosfiltfilt

from .audio import SR

WIN = int(0.005 * SR)   # compare 5 ms before vs 5 ms after each candidate point
MIN_RATIO = 4.0         # the top end has to jump 6 dB to count as an attack

_SOS = butter(4, 1500, btype="highpass", fs=SR, output="sos")


class AttackFinder:
    """Attacks (stick hits, plucks, key strikes) carry a burst of high end. Low notes ringing
    together beat against each other and pulse in level, which looks like an attack if you
    listen to the full range, so only the top end is used."""

    def __init__(self, mono: np.ndarray):
        y = sosfiltfilt(_SOS, mono.astype(np.float64))
        self.cs = np.concatenate([[0.0], np.cumsum(y * y)])
        self.n = len(y)

    def near(self, pos: int, reach: int) -> int | None:
        """Start of the sharpest attack within `reach` samples of pos, or None if nothing hits."""
        lo, hi = max(pos - reach, WIN), min(pos + reach, self.n - WIN)
        if hi <= lo:
            return None
        a = np.arange(lo, hi)
        ratio = (self.cs[a + WIN] - self.cs[a] + 1e-9) / (self.cs[a] - self.cs[a - WIN] + 1e-9)
        k = int(np.argmax(ratio))
        return int(a[k]) if ratio[k] >= MIN_RATIO else None


HIT_WIN = int(0.004 * SR)     # full-range attack test: 4 ms after vs 4 ms before
PREROLL = int(0.001 * SR)     # start a pad this far ahead of its hit, so the attack is whole
TIDY_BACK = int(0.045 * SR)   # how far before a cut to look for a hit it chopped into
FLAM = int(0.020 * SR)        # bursts this close before a hit are part of it
TIDY_AHEAD = int(0.015 * SR)  # how far after a cut to look for a hit it starts early of


def _attacks(mono: np.ndarray, lo: int, hi: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Full-range attack candidates between lo and hi: (frames, jump ratio, energy after)."""
    lo, hi = max(lo, HIT_WIN), min(hi, len(mono) - HIT_WIN)
    if hi <= lo:
        return np.array([], int), np.array([]), np.array([])
    seg = mono[lo - HIT_WIN:hi + HIT_WIN].astype(np.float64)
    cs = np.concatenate([[0.0], np.cumsum(seg * seg)])
    i = np.arange(HIT_WIN, HIT_WIN + hi - lo)
    after = cs[i + HIT_WIN] - cs[i]
    ratio = (after + 1e-9) / (cs[i] - cs[i - HIT_WIN] + 1e-9)
    ok = (ratio >= MIN_RATIO) & (ratio >= np.r_[0, ratio[:-1]]) & (ratio >= np.r_[ratio[1:], 0])
    k = np.where(ok)[0]
    return lo + k, ratio[k], after[k]


def hit_start(mono: np.ndarray, pos: int, lo: int, hi: int) -> int | None:
    """Where the biggest hit between frames lo and hi begins, over the full frequency range.
    AttackFinder hears only the top end, which puts a kick's start late: a kick is mostly low
    end, so its first 5-15 ms don't register there. This hears the kick from its first cycle.
    A flam or a hit that builds in two bursts starts at its first burst. Returns None when
    nothing in the window jumps by 6 dB."""
    at, ratio, after = _attacks(mono, lo, hi)
    if not len(at):
        return None
    # the loudest one is the hit itself; ghost notes and the ramp-up before it are quieter
    best = np.where(after >= 0.5 * after.max())[0]
    k = best[np.argmax(ratio[best])]
    h, level = int(at[k]), float(after[k])
    first = h
    for _ in range(4):   # walk back through the bursts of the same hit
        pa, _, pe = _attacks(mono, max(h - FLAM, first - FLAM * 3 // 2), h - HIT_WIN // 2)
        keep = pa[pe >= 0.08 * level]
        if not len(keep):
            break
        h = int(keep[0])
    return h


def tidy_cuts(mono: np.ndarray, cuts: list[int], length: int) -> list[int]:
    """Move each cut to just before the hit it belongs to, so a pad never starts partway into
    its hit and the pad before never ends with the start of the next one. Cuts with no clear
    hit near them stay where they are. The first cut (0) is left alone."""
    out = list(cuts)
    for j in range(1, len(cuts)):
        c = cuts[j]
        prev = out[j - 1]
        nxt = cuts[j + 1] if j + 1 < len(cuts) else length
        lo = max(c - TIDY_BACK, prev + (c - prev) // 2)
        hi = min(c + TIDY_AHEAD, c + (nxt - c) // 2)
        h = hit_start(mono, c, lo, hi)
        if h is not None:
            out[j] = max(prev + 1, h - PREROLL)
    return out
