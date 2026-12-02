"""Record each standalone ripgrep pass's Windows peak working set on synthetic files."""
import ctypes
from ctypes import wintypes
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

class Counters(ctypes.Structure):
    _fields_ = [("cb", wintypes.DWORD), ("faults", wintypes.DWORD)] + [
        (name, ctypes.c_size_t) for name in (
            "peak", "current", "peak_paged", "paged", "peak_nonpaged",
            "nonpaged", "pagefile", "peak_pagefile")]

query = ctypes.WinDLL("psapi", use_last_error=True).GetProcessMemoryInfo
query.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
rg = Path.home() / ".pi/agent/bin/rg.exe"
results = []
for count in (96, 384):
    with TemporaryDirectory(dir=".") as folder:
        for file, codec, text in [("a控制.c","utf8","控制"),("b模块.c","gbk","模块"),("c数据.c","gb18030","𠀀")]:
            rows = [f"int HIT_{i}; // {text}" for i in range(count)]
            (Path(folder)/file).write_bytes("\r\n".join(rows).encode(codec))
        for encoding in ("utf-8", "gbk", "gb18030"):
            args = [rg, "--json", "--line-number", "--color=never", "--hidden", "--encoding", encoding, "--fixed-strings"]
            for directory in (".git", ".svn", ".hg", "node_modules"):
                args.extend(["--glob", f"!**/{directory}/**"])
            with subprocess.Popen([*args,"--","HIT_",folder], stdout=subprocess.DEVNULL) as process:
                peak = 0
                while process.poll() is None:
                    counters = Counters()
                    counters.cb = ctypes.sizeof(counters)
                    if query(int(process._handle), ctypes.byref(counters), counters.cb):
                        peak = max(peak, counters.peak)
                assert process.returncode == 0 and peak > 0
                results.append(dict(rowsPerFile=count, encoding=encoding, observedPeakBytes=peak))
print(json.dumps(results, indent=2))
