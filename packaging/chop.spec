# PyInstaller recipe for the one-file app: pyinstaller packaging/chop.spec
# Builds dist/chop.ai.exe on Windows (dist/chop.ai elsewhere). See .github/workflows/windows.yml.
from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules

datas, binaries, hidden = [], [], []
for pkg in ("demucs", "beat_this", "librosa", "imageio_ffmpeg", "soundfile", "sampler"):
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hidden += h
datas += collect_data_files("librosa", include_py_files=False, includes=["**/*.pyi"])
hidden += collect_submodules("uvicorn") + ["multipart", "python_multipart"]

a = Analysis(
    ["chop_app.py"],
    pathex=["../src"],
    datas=datas,
    binaries=binaries,
    hiddenimports=hidden,
    excludes=["tkinter", "matplotlib", "IPython", "jupyter", "notebook", "pytest"],
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    name="chop.ai",
    console=True,          # the window shows the address and progress; closing it quits
    upx=False,
)
