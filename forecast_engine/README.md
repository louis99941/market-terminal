# Forecast Engine (QuantGlass single-model Docker profile)

Optional AI probabilistic forecasting subsystem for `market-terminal`. The Docker profile runs a FastAPI control-plane gateway and one isolated Kronos-small worker.

## Bundled Models & Port Map

| Service | Environment | Port | Models |
| :--- | :--- | :---: | :--- |
| Gateway Control Plane | `.venv-gateway` | `8000` | Routing, DuckDB cache, VRAM arbiter |
| Kronos Worker | `.venv-kronos` | `8004` | `kronos-small` (`NeoQuasar/Kronos-small`) |

## Setup

**Windows (PowerShell):**

```powershell
# CUDA 12.6 (default)
.\scripts\setup_models.ps1

# CPU-only
.\scripts\setup_models.ps1 -CpuOnly
```

**macOS / Linux:**

```bash
# CUDA 12.6 (default on Linux)
chmod +x ./scripts/setup_models.sh
./scripts/setup_models.sh

# CPU-only (recommended for macOS)
./scripts/setup_models.sh --cpu-only
```

Both scripts clone `shiyu-coder/Kronos` into `third_party/Kronos`, provision `.venv-gateway`, `.venv-trainable`, `.venv-kronos`, and `.venv-autogluon` (using `uv` if available, falling back to `python -m venv` + `pip`), and verify imports.

To launch the services from the repository root, use `start_models.bat` (Windows) or `./start_models.sh` (macOS/Linux).

## Documentation

See [docs/forecast-engine.md](../docs/forecast-engine.md) for full architecture, API endpoints, and model parameters.


## Docker profile

The `docker` branch ships a three-container deployment with the web service, Gateway, and a CPU-only Kronos-small worker. The deployment uses the Compose service DNS name `kronos` for the worker endpoint and persists DuckDB and model cache data in named volumes.

See [../docs/docker.md](../docs/docker.md). The legacy multi-worker setup scripts remain available for non-Docker development, but the Docker registry and frontend expose Kronos-small only.
