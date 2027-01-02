"""One run of the trial: python3 measure.py <library> <ffmpeg> <name> [NAME=value ...] [--maximized]"""
import os, re, subprocess, sys
library, ffmpeg, name, *rest = sys.argv[1:]
env = {**os.environ, "TRIAL_FFMPEG": ffmpeg, **dict(r.split("=", 1) for r in rest if "=" in r and not r.startswith("-"))}
flags = [r for r in rest if r.startswith("-")]
app = subprocess.Popen([os.environ.get("BIN", "target/release/gpui-trial"), library, "--measure", *flags], env=env, stdout=subprocess.PIPE, text=True)
KEYS = {"IOSurface": "surf", "MALLOC_SMALL": "small", "MALLOC_TINY": "tiny", "MALLOC_LARGE": "large", "IOAccelerator (graphics)": "ioacc",
        "Owned physical footprint (unmapped) (graphics)": "driver", "Owned physical footprint (unmapped)": "driver2", "__DATA": "data",
        "page table": "pages", "stack": "stack", "CoreAnimation": "ca", "ColorSync": "cs", "untagged (VM_ALLOCATE)": "vm"}
def read(step):
    text = subprocess.run(["footprint", str(app.pid)], capture_output=True, text=True).stdout
    if step == "end" and os.environ.get("KEEP"): open(os.environ["KEEP"], "w").write(text)
    total = re.search(r"Footprint: ([\d.]+) (KB|MB)", text)
    parts = {}
    for line in text.splitlines():
        m = re.match(r"\s*([\d.]+) (B|KB|MB)\s+\S+ \S+\s+\S+ \S+\s+\d+\s+(.+?)\s*$", line)
        if m:
            value = float(m[1]) * {"B": 1e-6, "KB": 1e-3, "MB": 1}[m[2]]
            key = next((v for k, v in KEYS.items() if m[3] == k or (k.startswith("MALLOC") and m[3].startswith(k))), None)
            if key and value >= 0.5: parts[key] = parts.get(key, 0) + value
    print(f"{name:<22} {step:<10} {total[1] if total else '?':>5} {total[2] if total else ''}  " + " ".join(f"{k} {v:.1f}" for k, v in sorted(parts.items(), key=lambda p: -p[1])), flush=True)
for line in app.stdout:
    line = line.strip()
    if line == "read starting": continue
    if line.startswith("read "):
        for _ in range(4 if line == "read ticking" else 1): read(line[5:])
        if line == "read idle":
            cpu = subprocess.run(["ps", "-o", "time=", "-p", str(app.pid)], capture_output=True, text=True).stdout.strip()
            print(f"{name:<22} processor time so far {cpu}", flush=True)
            if os.environ.get("HEAP"):
                text = subprocess.run(["vmmap", "-summary", str(app.pid)], capture_output=True, text=True).stdout
                open(os.environ["HEAP"], "w").write(text + subprocess.run(["heap", "-s", str(app.pid)], capture_output=True, text=True).stdout)
    else: print(f"{name:<22} {line}", flush=True)
sys.exit(app.wait())
