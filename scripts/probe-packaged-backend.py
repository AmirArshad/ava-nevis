"""Load every backend module with the Python that runs this file.

    <packaged python> -B scripts/probe-packaged-backend.py <resources>/backend

The package checks run it with the packaged Python: the tests use a full Python, so they do not
notice an import of a package or of a standard module that the installers leave out. Exits with 1
and the name of each module that does not load.
"""

import importlib
import os
import sys

# These load only where their audio package exists. Every other module must load on every system.
ONLY_ON = {
    "audio.windows_recorder": "win32",
    "audio.windows_silent_output": "win32",
}


def list_modules(backend_dir):
    for folder, subfolders, files in os.walk(backend_dir):
        subfolders[:] = sorted(name for name in subfolders if name != "__pycache__")
        for name in sorted(files):
            if name.endswith(".py"):
                relative = os.path.relpath(os.path.join(folder, name), backend_dir)
                module = relative[: -len(".py")].replace(os.sep, ".")
                yield module.removesuffix(".__init__")


def main(backend_dir):
    backend_dir = os.path.abspath(backend_dir)
    # Python puts the folder of this file first. No script beside it may stand in for a module.
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path[:] = [backend_dir] + [
        entry for entry in sys.path if os.path.abspath(entry or os.curdir) not in (here, backend_dir)
    ]
    failures = []
    loaded = 0
    for module in list_modules(backend_dir):
        if ONLY_ON.get(module, sys.platform) != sys.platform:
            continue
        try:
            importlib.import_module(module)
            loaded += 1
        except BaseException as error:  # A module that ends the program on import is a failure too.
            failures.append(f"{module}: {type(error).__name__}: {error}")
    if failures or not loaded:
        print("\n".join(failures) or f"no modules in {backend_dir}", file=sys.stderr)
        return 1
    print(f"{loaded} backend modules load")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
