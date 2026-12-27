import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PROBE = ROOT / "scripts" / "probe-packaged-backend.py"


def run_probe(backend):
    return subprocess.run(
        [sys.executable, "-B", str(PROBE), str(backend)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=100,
    )


def test_every_module_of_the_backend_loads():
    result = run_probe(ROOT / "backend")
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip().endswith("backend modules load")


def test_modules_that_do_not_load_are_named_and_scripts_beside_the_probe_do_not_help(tmp_path):
    (tmp_path / "good.py").write_text("import json\n", encoding="utf-8")
    package = tmp_path / "library"
    package.mkdir()
    (package / "__init__.py").write_text("", encoding="utf-8")
    (package / "missing.py").write_text("import a_package_that_is_not_there\n", encoding="utf-8")
    (package / "ends.py").write_text("raise SystemExit(0)\n", encoding="utf-8")
    # scripts/ holds a file of this name. The installed app does not.
    (package / "beside.py").write_text("import pip_audit_inventory\n", encoding="utf-8")

    result = run_probe(tmp_path)

    assert result.returncode == 1
    assert [line.split(":")[0] for line in result.stderr.splitlines()] == [
        "library.beside",
        "library.ends",
        "library.missing",
    ]
    assert not list(tmp_path.rglob("__pycache__"))


def test_a_folder_without_modules_is_a_failure(tmp_path):
    assert run_probe(tmp_path).returncode == 1
