"""Change a loop's tempo, two ways.

speed:   play it faster or slower, like the record at another speed: the pitch follows the tempo
         (a resample; nothing else changes, so nothing smears).
stretch: keep the pitch. The loop is split at its hits; each hit's first 20 ms is copied as it
         is and lands exactly on its new spot, and only what rings on after it is stretched or
         squeezed (WSOLA: overlapping pieces of the audio, each placed where it lines up best
         with the one before), so drums stay sharp and notes keep their key.

k is the new length over the old: tempo from / tempo to (114 bpm to 90 bpm: k = 1.27, longer).
"""

from __future__ import annotations

import numpy as np
import soxr
from scipy.signal import correlate

from .audio import SR

K_MIN, K_MAX = 0.5, 2.0          # half to double the length
HOLD = int(0.020 * SR)           # the start of each hit, copied as it is
MIN_GAP = int(0.030 * SR)        # hits closer than this count as one
N, HOP, TOL = 1024, 512, 384     # WSOLA piece, step, and how far a piece may move to line up


def new_length(n: int, k: float) -> int:
    return max(1, int(round(n * k)))


def speed(x: np.ndarray, k: float) -> np.ndarray:
    """x: (channels, frames) -> (channels, about frames * k), pitch moved by -12*log2(k) semitones."""
    out = soxr.resample(np.ascontiguousarray(x.T), SR, SR * k, quality="VHQ").T
    return _fit(out.astype(np.float32), new_length(x.shape[1], k))


def stretch(x: np.ndarray, k: float, hits: np.ndarray) -> np.ndarray:
    """x: (channels, frames) -> (channels, frames * k) at the same pitch. hits: sample positions
    of the attacks in x; each starts its own stretch, so it moves but isn't smeared."""
    n = x.shape[1]
    bounds = [0]
    for h in sorted(int(h) for h in hits):
        if MIN_GAP <= h <= n - MIN_GAP and h - bounds[-1] >= MIN_GAP:
            bounds.append(h)
    bounds.append(n)
    total = new_length(n, k)
    targets = [min(total, int(round(b * k))) for b in bounds]
    targets[-1] = total
    out = np.zeros((x.shape[0], total), np.float32)
    for (a, b), (A, B) in zip(zip(bounds[:-1], bounds[1:]), zip(targets[:-1], targets[1:])):
        if B > A:
            out[:, A:B] = _wsola(x[:, a:b], B - A)
    return out


def _fit(x: np.ndarray, n: int) -> np.ndarray:
    if x.shape[1] >= n:
        return x[:, :n]
    return np.pad(x, ((0, 0), (0, n - x.shape[1])))


def _wsola(seg: np.ndarray, length: int) -> np.ndarray:
    """One hit to the next, made `length` frames long. The first HOLD frames map one to one
    (the attack); after that the rest is spread over what's left."""
    ch, n = seg.shape
    hold = min(HOLD, n, length)
    if n <= hold or length <= hold:
        return _fit(seg[:, :length].copy(), length)
    rate = (n - hold) / (length - hold)          # input frames per output frame after the hold
    w = np.hanning(N + 1)[:N].astype(np.float32)
    first = w.copy()
    first[: N // 2] = 1.0   # the piece the hit starts with comes in at full level, not faded in
    mono = seg.mean(0)
    padded = np.pad(seg, ((0, 0), (0, N + TOL)))
    mpad = np.pad(mono, (0, N + 2 * TOL + HOP))
    acc = np.zeros((ch, length + N), np.float32)
    weight = np.zeros(length + N, np.float32)
    prev = None
    for o in range(0, length, HOP):
        p = o if o < hold else hold + (o - hold) * rate
        p = int(round(min(p, n - 1)))
        if prev is None or o < hold:
            q = p                                   # the attack stays exactly where it was
        else:
            lo, hi = max(0, p - TOL), max(0, min(n - 1, p + TOL))
            if hi <= lo:
                q = p
            else:
                ref = mpad[prev + HOP: prev + HOP + N]   # how the last piece would carry on
                c = correlate(mpad[lo: hi + N], ref, mode="valid", method="fft")
                q = lo + int(np.argmax(c[: hi - lo + 1]))
        inside = np.clip(n - q, 0, N)               # nothing from past this hit's end
        win = first if o == 0 else w
        acc[:, o:o + N] += padded[:, q:q + N] * win
        weight[o:o + inside] += win[:inside]
        prev = q
    y = np.where(weight[None, :] > 1e-3, acc / np.maximum(weight, 1e-3)[None, :], 0.0)
    return y[:, :length].astype(np.float32)
