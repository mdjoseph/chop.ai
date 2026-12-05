"""Cut a loop into pieces for the pads."""

from __future__ import annotations

import librosa
import numpy as np

from .attacks import AttackFinder, tidy_cuts
from .audio import SR

FADE_OUT = int(0.003 * SR)   # 3 ms tail fade so slices don't click when cut off
ZC_REACH = int(0.002 * SR)   # look back up to 2 ms for a zero crossing
ZERO_REACH = int(0.010 * SR)  # "on 0": look back up to 10 ms for a point where the audio is silent
QUIET = 10 ** (-54 / 20)      # a start this close to zero (-54 dB) doesn't click


def grid_points(beat_samples: np.ndarray, n: int) -> np.ndarray:
    """n even divisions of the loop that follow the drummer: each division is placed between
    the actual detected beats, so a loop that drifts a little stays on its own groove.
    12 pieces over 4 beats = 8th-note triplets; 16 = 16ths."""
    m = len(beat_samples) - 1  # beats in the loop
    pos = np.arange(n) * m / n
    return np.round(np.interp(pos, np.arange(m + 1), beat_samples)).astype(int)


def _onsets(y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Every attack in the loop (sample position, strength), placed to the sample."""
    hop = 128
    env = librosa.onset.onset_strength(y=y, sr=SR, hop_length=hop)
    peaks = librosa.onset.onset_detect(onset_envelope=env, sr=SR, hop_length=hop, units="frames")
    if not len(peaks):
        return np.array([], int), np.array([])
    finder = AttackFinder(y)
    pos = []
    for p in peaks:
        a = finder.near(int(p * hop), int(0.015 * SR))
        pos.append(a if a is not None else int(p * hop))
    return np.array(pos), env[peaks]


def hit_points(y: np.ndarray, n: int, grid: np.ndarray) -> np.ndarray:
    """n cuts spread like the even grid, each moved onto the strongest hit near it, so every
    pad gets a hit instead of a slice starting mid-note. A division with no hit near it keeps
    its grid position."""
    pos, strength = _onsets(y)
    div = len(y) / n
    points = [0]
    for g in grid[1:]:
        near = (np.abs(pos - g) <= 0.4 * div) & (pos > points[-1] + 0.25 * div)
        points.append(int(pos[near][np.argmax(strength[near])]) if near.any() else int(g))
    return np.array(points)


def free_points(y: np.ndarray, n: int, grid: np.ndarray) -> np.ndarray:
    """n cuts on the strongest attacks wherever they fall, like chopping by ear.
    Fills in from the even grid if the loop has fewer than n clear hits."""
    if n <= 1:
        return np.array([0])
    starts, strength = _onsets(y)
    length = len(y)
    min_gap = length / (n * 2.5)
    chosen = [0]
    for i in np.argsort(-strength):
        p = int(starts[i])
        if p > length - min_gap:
            continue
        if all(abs(p - c) >= min_gap for c in chosen):
            chosen.append(p)
        if len(chosen) == n:
            break
    if len(chosen) < n:
        # take grid points that sit furthest from the cuts we already have
        spare = sorted(grid, key=lambda g: -min(abs(g - c) for c in chosen))
        for g in spare:
            if len(chosen) == n:
                break
            if all(abs(g - c) >= min_gap / 2 for c in chosen):
                chosen.append(int(g))
    return np.array(sorted(chosen))


def snap_to_zero(y: np.ndarray, points: np.ndarray) -> np.ndarray:
    out = points.copy()
    for i, p in enumerate(points):
        if p <= 0:
            continue
        lo = max(p - ZC_REACH, 1)
        seg = y[lo:p + 1]
        flips = np.where(np.signbit(seg[:-1]) != np.signbit(seg[1:]))[0]
        if len(flips):
            out[i] = lo + flips[-1] + 1  # the crossing nearest to (and before) the cut
    return out


def quiet_point(x: np.ndarray, p: int, lo: int = 0) -> int:
    """The nearest frame at or before p where every channel is at zero (within QUIET), looking
    back up to ZERO_REACH but not before lo; if there's none, the quietest frame there.
    Starting a pad on it means the waveform starts from 0, so it can't click. Never later than
    p, so a pad never starts after its hit. x: (channels, frames)."""
    a = max(p - ZERO_REACH, lo, 0)
    if p <= a or p >= x.shape[1]:
        return p
    level = np.abs(x[:, a:p + 1]).max(0)
    quiet = np.flatnonzero(level <= QUIET)
    if len(quiet):
        return a + int(quiet[-1])
    return p - int(np.argmin(level[::-1]))   # the quietest; the latest one if there are ties


def fade_tail(x: np.ndarray) -> np.ndarray:
    x = x.copy()
    k = min(FADE_OUT, x.shape[1])
    if k:
        x[:, -k:] *= np.linspace(1.0, 0.0, k, dtype=np.float32)
    return x


def chop(loop: np.ndarray, beat_samples: np.ndarray, n: int, mode: str, zero: bool = False) -> list[tuple[int, int]]:
    """Where to cut the loop into n pieces: (start, end) frames of each piece, in pad order.
    Every cut sits on a zero crossing, so a piece stopping at the next cut doesn't click.
    zero ("on 0"): every cut sits where both channels are at 0, found up to 10 ms earlier.
    loop: (2, len). beat_samples: beat positions inside the loop, first is 0, last is len."""
    y = loop.mean(0)
    grid = grid_points(beat_samples, n)
    points = {"hits": hit_points, "free": free_points}[mode](y, n, grid) if mode != "grid" else grid
    points = np.array(tidy_cuts(y, [int(p) for p in points], len(y)))
    if zero:
        for i in range(1, len(points)):
            points[i] = quiet_point(loop, int(points[i]), int(points[i - 1]) + 1)
    else:
        points = snap_to_zero(y, points)
    points[0] = 0
    edges = [int(p) for p in points] + [loop.shape[1]]
    return [(a, b) for a, b in zip(edges[:-1], edges[1:]) if b > a]
