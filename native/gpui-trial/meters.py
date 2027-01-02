"""What a clock and sound bars cost: python3 meters.py <none|gpui|native> <pictures a second>"""
import os, re, subprocess, sys, time
kind, rate = sys.argv[1:]
app = subprocess.Popen([os.environ.get("BIN", "target/release/gpui-trial"), "--meters"], env={**os.environ, "METERS": kind, "RATE": rate}, stdout=None if os.environ.get("HIDE") else subprocess.DEVNULL)
server = subprocess.run(["pgrep", "-x", "WindowServer"], capture_output=True, text=True).stdout.split()[0]
def seconds(pid):
    parts = subprocess.run(["ps", "-o", "time=", "-p", str(pid)], capture_output=True, text=True).stdout.strip().split(":")
    return sum(float(p) * 60 ** i for i, p in enumerate(reversed(parts)))
def memory():
    text = subprocess.run(["footprint", str(app.pid)], capture_output=True, text=True).stdout
    found = re.search(r"Footprint: ([\d.]+) (KB|MB)", text)
    if not found: sys.exit("the app has ended")
    return f"{found[1]} {found[2]}"
try:
    time.sleep(6)
    before, start = (seconds(app.pid), seconds(server)), time.time()
    seen = []
    for _ in range(5):
        time.sleep(1.7)
        seen.append(memory())
    spent = time.time() - start
    print(f"{kind:<7} {rate:>3} a second   memory {seen}   processor {100 * (seconds(app.pid) - before[0]) / spent:.1f} %, window server {100 * (seconds(server) - before[1]) / spent:.1f} %", flush=True)
finally:
    app.kill()
