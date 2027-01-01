# Contributing

Thanks for helping improve AvaNevis. Please describe the problem and the platforms affected in an issue or pull request. A security or privacy problem goes to a private place instead: see [SECURITY.md](SECURITY.md). For substantial changes, discuss the approach before implementation.

## Development setup

Install Node dependencies with `npm ci` and create a repository-local Python 3.14 virtual environment named `.venv`. Install the platform requirements and development requirements into it:

```bash
python3.14 -m venv .venv
./.venv/bin/python -m pip install -r requirements-linux.txt -r requirements-dev.txt
npm start
```

On macOS use `requirements-macos.txt`. On Windows use `py -3.14 -m venv .venv`, then `.\.venv\Scripts\python -m pip install -r requirements-windows.txt -r requirements-dev.txt`. Native audio capture requires a desktop session. See the [build instructions](docs/development/BUILD_INSTRUCTIONS.md) and [testing guide](docs/development/TESTING.md) for platform prerequisites.

## Checks

Run `npm test` for JavaScript regression and syntax checks, `npm run test:python` for Python regression tests, and `npm run test:all` for the full pre-PR gate. Hardware and desktop acceptance are manual. Consult the [testing guide](docs/development/TESTING.md) and relevant checklists before making platform claims.

Read the applicable [development contracts](docs/README.md#canonical-contracts) before changing recording, persistence, local AI, packaging, macOS audio, or IPC behavior. Keep recordings and personal data out of the repository, and never commit secrets. Third-party contributions and dependencies must respect their applicable licenses.
