# PyInstaller recipe for the apps: cd packaging && pyinstaller chop.spec
# Windows: dist/chop.ai.exe, one file (.github/workflows/windows.yml).
# Mac: dist/chop.ai.app, a menu bar app (.github/workflows/mac.yml). CHOP_VERSION sets its version.
# Elsewhere: dist/chop.ai, one file.
import os
import sys

from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules

MAC = sys.platform == "darwin"

datas, binaries, hidden = [], [], []
for pkg in ("demucs", "beat_this", "librosa", "imageio_ffmpeg", "soundfile", "sampler"):
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hidden += h
datas += collect_data_files("librosa", include_py_files=False, includes=["**/*.pyi"])
hidden += collect_submodules("uvicorn") + ["multipart", "python_multipart"]
if MAC:
    hidden += ["AppKit", "Foundation", "PyObjCTools.AppHelper"]

a = Analysis(
    ["chop_app.py"],
    pathex=["../src"],
    datas=datas,
    binaries=binaries,
    hiddenimports=hidden,
    excludes=["tkinter", "matplotlib", "IPython", "jupyter", "notebook", "pytest"],
)
pyz = PYZ(a.pure)
if MAC:
    # a folder app: a one-file .app would unpack itself on every start
    exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name="chop.ai", console=False, upx=False,
              argv_emulation=False, target_arch="arm64")
    coll = COLLECT(exe, a.binaries, a.datas, name="chop.ai", upx=False)
    version = os.environ.get("CHOP_VERSION", "0.0.0").lstrip("v") or "0.0.0"
    app = BUNDLE(
        coll,
        name="chop.ai.app",
        bundle_identifier="io.github.mdjoseph.chop",
        version=version,
        info_plist={
            "CFBundleName": "chop.ai",
            "CFBundleDisplayName": "chop.ai",
            "CFBundleShortVersionString": version,
            "LSUIElement": True,              # lives in the menu bar, not the Dock
            "LSMinimumSystemVersion": "14.0",  # what PyTorch's Mac build needs
            "NSHighResolutionCapable": True,
        },
    )
else:
    exe = EXE(
        pyz,
        a.scripts,
        a.binaries,
        a.datas,
        name="chop.ai",
        console=True,          # the window shows the address and progress; closing it quits
        upx=False,
    )
