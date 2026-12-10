# Docker deployment

The Docker Compose deployment runs three isolated services:

- `web`: the lightweight market-terminal HTTP server and static frontend.
- `gateway`: QuantGlass API/control plane.
- `kronos`: the single Kronos-small forecasting worker, CPU-only.

Only the web port is published to the host. Gateway and worker ports are available only on the private Compose network.

## Requirements

- Docker Engine with Compose v2
- ARM64 (Oracle Ampere A1) or AMD64
- At least 8 GB RAM recommended for the Kronos CPU worker; inference latency depends on CPU and request parameters.

## Start

```bash
cp .env.example .env
docker compose build
docker compose up -d
docker compose ps
```

Open `http://HOST:4173` (or the port configured by `WEB_PORT`).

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

The default limits target a 2 OCPU / 12 GB ARM64 VPS: web 0.50 CPU / 1.5 GB RAM, Gateway 0.25 CPU / 1.5 GB RAM, and Kronos 1.25 CPU / 5 GB RAM. Adjust these limits in `compose.yaml` for the target host. The web service starts even if AI services are still initializing.

## Notes

- This deployment is CPU-only and does not install CUDA packages.
- The web container does not spawn or terminate AI subprocesses; Compose owns the gateway and worker lifecycle.
- The initial image build downloads PyTorch and the upstream Kronos source/model artifacts. First startup may take longer while model weights are downloaded.
- The upstream model source is cloned from its default branch during image build; pin a reviewed commit before using this image as a long-lived production artifact.
