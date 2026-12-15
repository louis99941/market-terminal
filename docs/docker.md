# Docker deployment

The Docker Compose deployment can run three isolated services:

- `web`: the lightweight market-terminal HTTP server and static frontend.
- `gateway`: QuantGlass API/control plane.
- `kronos`: the single Kronos-small forecasting worker, CPU-only.

Only the web port is published to the host. Gateway and worker ports are available only on the private Compose network.

## Requirements

- Docker Engine with Compose v2
- ARM64 (Oracle Ampere A1) or AMD64 when building locally
- At least 8 GB RAM recommended for the Kronos CPU worker; inference latency depends on CPU and request parameters.

## Start from source

```bash
cp .env.example .env
docker compose build
docker compose up -d
docker compose ps
```

Open `http://HOST:4173` (or the port configured by `WEB_PORT`).

## Published ARM64 images

The `docker` branch workflow publishes these independent images to GHCR:

- `ghcr.io/louis99941/market-terminal:web-latest`
- `ghcr.io/louis99941/market-terminal:gateway-latest`
- `ghcr.io/louis99941/market-terminal:kronos-latest`

Each service also receives a `*-sha-<commit>` tag for rollback. The architecture is selected by the build workflow, so it is no longer embedded in the image tags.

The Gateway and Kronos images can be pulled and tested independently before connecting them to the existing Web container.

## Logs and updates

```bash
docker compose logs -f web gateway kronos
docker compose pull
docker compose build --pull
docker compose up -d
```

## Persistent data

Compose named volumes preserve the web application's saved state, QuantGlass DuckDB data, and Hugging Face model cache across container recreation.

To remove containers but keep data, run `docker compose down`. To delete all persisted data as well, run `docker compose down -v`.

## Resource tuning

The default limits target a 2 OCPU / 12 GB ARM64 VPS: web 0.50 CPU / 1.5 GB RAM, Gateway 0.25 CPU / 1.5 GB RAM, and Kronos 1.25 CPU / 5 GB RAM. Adjust these limits in `compose.yaml` for the target host. The web service starts independently of AI initialization.

## Notes

- This deployment is CPU-only and does not install CUDA packages.
- The web container does not spawn or terminate AI subprocesses; Docker owns the Gateway and worker lifecycle.
- Kronos source is pinned to a reviewed upstream commit at image build time, making builds reproducible.
- Model weights are downloaded from Hugging Face on the first real prediction and cached under `HF_HOME=/models/huggingface`; the named `kronos_models` volume keeps that cache across container recreation.
- Container health checks confirm that the HTTP services are responsive; they do not load the model or prove inference works. Run a real prediction smoke test before production use.
