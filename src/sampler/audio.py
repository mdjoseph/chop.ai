"""Audio file I/O. Everything inside the app is float32, stereo, shape (2, n), 44.1 kHz."""

from __future__ import annotations

import functools
import shutil
import subprocess
from pathlib import Path

import numpy as np
import soundfile as sf

SR = 44100


@functools.cache
def ffmpeg() -> str:
    """ffmpeg on the PATH if there is one, otherwise the copy that comes with imageio-ffmpeg
    (so Windows needs no separate install)."""
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg
    except ImportError:
        raise RuntimeError("ffmpeg is needed to read songs: install it, or `pip install imageio-ffmpeg`") from None
    return imageio_ffmpeg.get_ffmpeg_exe()


def load(path: str | Path) -> np.ndarray:
    """Decode any format ffmpeg understands (mp3, m4a, flac, wav, ...) to stereo float32 at SR."""
    cmd = [ffmpeg(), "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "2", "-ar", str(SR), "-"]
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg could not read {path}:\n{proc.stderr.decode(errors='replace')}")
    x = np.frombuffer(proc.stdout, dtype=np.float32)
    if x.size == 0:
        raise RuntimeError(f"{path} decoded to no audio")
    return x.reshape(-1, 2).T.copy()


def write(path: str | Path, audio: np.ndarray, subtype: str = "PCM_24") -> None:
    """Write a WAV the MPC can load. Scales down only if the audio would clip."""
    peak = float(np.abs(audio).max()) if audio.size else 0.0
    if peak > 0.999:
        audio = audio * (0.999 / peak)
    sf.write(str(path), audio.T, SR, subtype=subtype)


def read_cached(path: Path) -> np.ndarray:
    x, sr = sf.read(str(path), dtype="float32", always_2d=True)
    assert sr == SR, f"{path} is {sr} Hz, expected {SR}"
    return x.T.copy()
