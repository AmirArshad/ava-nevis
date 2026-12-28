"""Print the Python test files of one share, so that several jobs can divide the tests between them.

    python scripts/python_test_share.py 1 2    (the first of two halves)

The sorted files are dealt out in turn. Slow files often have similar names, so each share gets some.
"""

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TEST_DIR = "tests/python"


def test_files(root=ROOT):
    """Every file that pytest collects: its own name patterns, because pytest.ini sets no others."""
    folder = Path(root, TEST_DIR)
    found = {path for pattern in ("test_*.py", "*_test.py") for path in folder.rglob(pattern)}
    return sorted(path.relative_to(root).as_posix() for path in found)


def share_of(files, number, total):
    share = files[number - 1::total] if 1 <= number <= total else []
    if not share:
        raise SystemExit(f"There are no test files for share {number} of {total}.")
    return share


if __name__ == "__main__":
    print("\n".join(share_of(test_files(), *map(int, sys.argv[1:]))))
