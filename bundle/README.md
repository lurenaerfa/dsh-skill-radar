# @local/dsh-teleprompter

Local-first DSH teleprompter bundle. See [docs/DETAIL.md](docs/DETAIL.md) for functionality, capability index sources, privacy, configuration, and verification.

## Install (local directory)

From a DSH profile manager UI: **Plugins → Add plugin** and select this directory.

Or with the DSH CLI against an isolated/test profile:

```powershell
$env:DSH_HOME = '<isolated-dsh-home>'
dsh plugin --profile <test-profile> add "<absolute path to this bundle directory>"
```

The package declares `engines.dsh: ^0.3.0-rc.4` and has no runtime npm dependencies beyond the DSH installation and browser-provided React.
