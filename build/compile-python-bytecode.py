"""Reconcile Linux packaged-Python bytecode to unchecked-hash .pyc files.

Run by build/linux-python-bytecode.js with the bundled interpreter:

    python3 -s -B -P -X pycache_prefix=<empty temp dir> compile-python-bytecode.py <python_root>

with PYTHONHASHSEED=0 and no other PYTHON* variables. For every .py under
<python_root>/lib/python3.13 it compiles the source at optimization level 0 and
writes __pycache__/<stem>.<cache_tag>.pyc as an unchecked-hash pyc (flags 0b01,
source hash from importlib.util.source_hash). Existing files are compared byte
for byte and only rewritten when they differ, so a re-run leaves the tree
untouched. Any other file inside a __pycache__ directory (timestamp-based,
checked-hash, optimized, other cache tags, orphans) is removed. Sourceless
.pyc files outside __pycache__ are a hard error: the build does not create or
expect them.

Determinism: code objects are compiled with a relative co_filename (the import
system rewrites it to the real path at load time), PYTHONHASHSEED=0 fixes the
frozenset constant order, and the pycache prefix keeps this process importing
its own stdlib from source rather than from bytecode in the tree it rewrites.

Sources that fail to compile get no .pyc and are reported in the JSON summary;
the caller decides whether each failure is allowlisted.
"""
import importlib.util
import json
import marshal
import os
import sys

STDLIB_REL = os.path.join("lib", "python3.13")
UNCHECKED_HASH_FLAGS = (0b01).to_bytes(4, "little")


def require_build_flags():
    problems = []
    if not sys.flags.dont_write_bytecode:
        problems.append("run with -B")
    if not sys.pycache_prefix:
        problems.append("run with -X pycache_prefix=<empty temp dir>")
    if sys.flags.hash_randomization:
        problems.append("run with PYTHONHASHSEED=0")
    if sys.implementation.cache_tag is None:
        problems.append("interpreter has no bytecode cache tag")
    if problems:
        raise SystemExit("compile-python-bytecode: " + "; ".join(problems))


def posix_rel(path, root):
    return os.path.relpath(path, root).replace(os.sep, "/")


def expected_pyc_path(source_path):
    directory, name = os.path.split(source_path)
    stem = name[:-3]
    return os.path.join(directory, "__pycache__", f"{stem}.{sys.implementation.cache_tag}.pyc")


def build_pyc(source_bytes, display_name):
    code = compile(source_bytes, display_name, "exec", dont_inherit=True, optimize=0)
    return (
        importlib.util.MAGIC_NUMBER
        + UNCHECKED_HASH_FLAGS
        + importlib.util.source_hash(source_bytes)
        + marshal.dumps(code)
    )


def read_or_none(path):
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except FileNotFoundError:
        return None


def write_atomic(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temp_path = f"{path}.{os.getpid()}.tmp"
    try:
        with open(temp_path, "wb") as handle:
            handle.write(data)
        os.chmod(temp_path, 0o644)
        os.replace(temp_path, path)
    finally:
        if os.path.exists(temp_path):
            os.unlink(temp_path)


def main(argv):
    if len(argv) != 2:
        raise SystemExit("usage: compile-python-bytecode.py <python_root>")
    require_build_flags()
    python_root = os.path.abspath(argv[1])
    stdlib_root = os.path.join(python_root, STDLIB_REL)
    if not os.path.isdir(stdlib_root):
        raise SystemExit(f"compile-python-bytecode: missing {STDLIB_REL} under {python_root}")

    sources = []
    pycache_dirs = []
    sourceless = []
    for current, dirnames, filenames in os.walk(stdlib_root, followlinks=False):
        dirnames.sort()
        if os.path.basename(current) == "__pycache__":
            pycache_dirs.append(current)
            dirnames[:] = []
            continue
        for name in sorted(filenames):
            full_path = os.path.join(current, name)
            if os.path.islink(full_path) or not os.path.isfile(full_path):
                continue
            if name.endswith(".py"):
                sources.append(full_path)
            elif name.endswith(".pyc"):
                sourceless.append(posix_rel(full_path, python_root))
    if sourceless:
        raise SystemExit(
            "compile-python-bytecode: unexpected sourceless .pyc outside __pycache__: "
            + ", ".join(sourceless[:10])
        )

    summary = {
        "magic": importlib.util.MAGIC_NUMBER.hex(),
        "cacheTag": sys.implementation.cache_tag,
        "sources": len(sources),
        "compiled": 0,
        "written": 0,
        "unchanged": 0,
        "removed": 0,
        "pycBytes": 0,
        "failures": [],
    }
    expected = {}
    for source_path in sources:
        rel = posix_rel(source_path, python_root)
        with open(source_path, "rb") as handle:
            source_bytes = handle.read()
        try:
            data = build_pyc(source_bytes, rel)
        except (SyntaxError, ValueError) as error:
            summary["failures"].append({
                "path": rel,
                "error": f"{type(error).__name__}: {error}".splitlines()[0],
            })
            continue
        expected[expected_pyc_path(source_path)] = data
        summary["compiled"] += 1
        summary["pycBytes"] += len(data)

    for pycache_dir in pycache_dirs:
        for name in sorted(os.listdir(pycache_dir)):
            full_path = os.path.join(pycache_dir, name)
            if full_path in expected and os.path.isfile(full_path) and not os.path.islink(full_path):
                continue
            if os.path.isdir(full_path) and not os.path.islink(full_path):
                raise SystemExit(f"compile-python-bytecode: unexpected directory {posix_rel(full_path, python_root)}")
            os.unlink(full_path)
            summary["removed"] += 1

    for pyc_path in sorted(expected):
        data = expected[pyc_path]
        if read_or_none(pyc_path) == data:
            summary["unchanged"] += 1
            continue
        write_atomic(pyc_path, data)
        summary["written"] += 1

    for pycache_dir in pycache_dirs:
        if os.path.isdir(pycache_dir) and not os.listdir(pycache_dir):
            os.rmdir(pycache_dir)

    json.dump(summary, sys.stdout, sort_keys=True)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main(sys.argv)
