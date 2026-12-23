# PocketWatch

> [!WARNING]
> **Possible memory pressure on Prysm 7.4.0 with `main`**
>
> A node running Prysm 7.4.0 alongside PocketWatch ran out of memory after Prysm's memory use spiked to about 20 GB. PocketWatch's historical reward requests on `main` may have contributed. The cause is still unconfirmed.
>
> If you're testing PocketWatch with Prysm, see [`feature/reduce-beacon-load`](https://github.com/thetoasteth/pocketwatch-pocket/tree/feature/reduce-beacon-load). It removes historical reward requests and reduces Beacon API polling. **The branch is experimental.** Live-node testing is planned for January 1, 2027.

Read-only Ethereum solo-staking console and validator monitoring stack for [Pockets](https://github.com/runpockets/pockets). Combines a **desktop-first (mobile-friendly) PocketWatch web app** with **Prometheus** scraping, **pre-provisioned Grafana dashboards** (served seamlessly at `/grafana/`), and **self-hosted push alerts**.

<img width="2095" height="1016" alt="Pockets UI" src="https://github.com/user-attachments/assets/6cb4e34b-9167-48e6-a3d6-14bb941add91" />

## Read-Only Safety Guarantees

PocketWatch is designed strictly for **read-only observability**:

- **No validator keys, no keystores, no signing:** PocketWatch only reads Prometheus `/metrics` endpoints and standard read-only Beacon Node REST API endpoints (`/eth/v1/...`).
- **No access to validator signing keys or signing operations:** Nothing in this stack can access keystores, sign attestations, propose blocks, change fee recipients, or alter validator state.
- **No privileged containers or host mounts:** All three services run as non-root users inside an isolated Compose network with bounded memory and TSDB retention (`30d` / `2GB`).
- **No built-in login — relies on Pockets and Tailscale for access control:** PocketWatch does not include its own authentication layer. Pockets serves PocketWatch (and its `/grafana/` subpath proxy) over local loopback and optional private Tailscale Serve HTTPS with no public ports exposed. Do **not** expose PocketWatch (`8080`) directly to a public network or untrusted LAN without an authenticating reverse proxy.

> **Important Security Rules for Your Validator Node**
> - Bind client `--metrics` and Beacon REST API endpoints **only** to your validator's **Tailscale IP (`100.x.y.z`)** or private **LAN IP** — **never** bind to `0.0.0.0` on a public internet-facing host.
> - **Never** expose the Validator Keymanager API (`5062`), Engine API (`8551`), or Execution/Beacon write/admin RPC ports.

## What's Included

1. **PocketWatch Web Console & Alerting Engine (`app/`, entrypoint on port `8080`)**
   - **Live Slot & Epoch Chronometer:** Reads `/eth/v1/config/spec` automatically to adapt slot duration, slots per epoch, sync committee period, and balance units across Ethereum mainnet, testnets, and Gnosis Chain.
   - **Validator Watchlist, Grouping & Attestation Ribbons:** Track validator indices or `0x` pubkeys (including Pectra `0x02` compounding validators) organized into optional custom groups with per-group filtering and summaries, 32-epoch attestation ribbons (inactivity-leak aware), source/target/head vote ledgers, protocol-weighted attestation efficiency %, balance trajectory sparklines, 24h/7d delta, sweep-adjusted APR estimates, upcoming/historical block proposals, sync committee tracking, and observed withdrawal sweeps.
   - **Self-Hosted Push Alerts & Dead-Man's-Switch Heartbeat:** Built-in alert rules with timeouts, per-channel retry on delivery failures, cooldowns, silence-on-acknowledge, source-aware auto-resolution (active alerts stay active instead of falsely resolving if a data source goes offline), incident log, delivery to **Discord**, **ntfy**, **Telegram**, or **generic JSON webhooks**, explicit stale-data/disconnected UI warnings, and an optional external **dead-man's-switch heartbeat** (`HEARTBEAT_URL` for Healthchecks.io, Uptime Kuma, etc.) so you are notified if PocketWatch itself goes offline.
   - **Sample Preview Mode:** Toggle **Sample Preview** in the top bar to explore every view before connecting your live validator.
   - **Built-in `/grafana/` Proxy:** Jump straight into any pre-provisioned Grafana dashboard over the same Pockets URL and Tailscale Serve HTTPS session.

2. **Prometheus (`prom/prometheus:v3.5.0`)**
   - Dynamically renders its scrape configuration at startup from Pockets **Runtime variables**.
   - Accepts full HTTP/HTTPS metrics URLs (including custom paths such as Geth's `/debug/metrics/prometheus`), skips blank variables cleanly, and always self-scrapes Prometheus.
   - Bounded TSDB storage (`--storage.tsdb.retention.time=30d`, `--storage.tsdb.retention.size=2GB`).

3. **Grafana (`grafana/grafana:11.6.0`, mounted at `/grafana/`)**
   - Dark theme enabled, anonymous read-only Viewer access configured (embedding and external telemetry disabled; Pockets handles access and Tailscale Serve).
   - Pre-provisioned local Prometheus datasource (`http://prometheus:9090`) and four dashboards:
     1. **Overview & Setup** — Live scrape target status (`up`), headline node KPIs, scrape latency, and client setup reference.
     2. **Validator & Consensus Overview** — Sync status, head slot lag, finalized epoch, consensus peers, monitored validators, balances, attestations, block proposals, and memory.
     3. **Execution Client Overview** — Head block height, block import rate, execution peers, transaction pool, block execution/scrape latency, DB disk I/O, and memory.
     4. **Host System (`node_exporter`)** — CPU utilization & breakdown, RAM/swap, NVMe/filesystem usage by mountpoint, disk IOPS & throughput, network bandwidth, and uptime.

## Quick Start in Pockets

1. Click **Build & start** in [Pockets](https://github.com/runpockets/pockets). PocketWatch boots immediately into the Cockpit view (with an optional **Sample Preview** toggle).
2. On your Ethereum validator host, enable read-only metrics and/or the read-only Beacon Node REST API bound to your Tailscale or private LAN IP.
3. Configure any combination of these optional **Runtime variables** in Pockets (or enter `BEACON_API_URL`, watched validators, and alert channels directly in the PocketWatch UI):

| Variable | Kind | Required | Default | Example |
| --- | --- | --- | --- | --- |
| `BEACON_API_URL` | plain | No | *(editable in UI)* | `http://100.64.0.10:5052` |
| `VALIDATOR_INDICES` | plain | No | *(editable in UI)* | `482910,619402` |
| `EL_METRICS_URL` | plain | No | *(skipped)* | `http://100.64.0.10:6060/debug/metrics/prometheus` |
| `CL_METRICS_URL` | plain | No | *(skipped)* | `http://100.64.0.10:5054/metrics` |
| `VC_METRICS_URL` | plain | No | *(skipped)* | `http://100.64.0.10:5064/metrics` |
| `NODE_EXPORTER_URL` | plain | No | *(skipped)* | `http://100.64.0.10:9100/metrics` |
| `MEV_BOOST_METRICS_URL` | plain | No | *(skipped)* | `http://100.64.0.10:18551/metrics` |
| `EXECUTION_RPC_URL` | secret | No | *(editable in UI)* | `http://100.64.0.10:8545` |
| `SCRAPE_INTERVAL` | plain | No | `15s` | `15s` |
| `NODE_LABEL` | plain | No | `local-validator` | `home-nuc-1` |
| `ALERT_WEBHOOK_URL` | secret | No | *(editable in UI)* | `https://discord.com/api/webhooks/...` |
| `NTFY_URL` | secret | No | *(editable in UI)* | `https://ntfy.sh/your-private-topic` |
| `TELEGRAM_BOT_TOKEN` | secret | No | *(editable in UI)* | `123456:ABC-DEF...` |
| `TELEGRAM_CHAT_ID` | plain | No | *(editable in UI)* | `-1001234567890` |
| `HEARTBEAT_URL` | secret | No | *(editable in UI)* | `https://hc-ping.com/<uuid>` |

## Enabling Read-Only Metrics & Beacon API by Client

Replace `<NODE_IP>` with your validator's **Tailscale IP** (e.g. `100.64.0.10`) or **private LAN IP** (e.g. `192.168.1.50`).

### Execution Clients (`EL_METRICS_URL`)

- **Geth:** `--metrics --metrics.addr <NODE_IP> --metrics.port 6060` → `http://<NODE_IP>:6060/debug/metrics/prometheus`
- **Reth:** `--metrics <NODE_IP>:9001` → `http://<NODE_IP>:9001/metrics`
- **Nethermind:** `--Metrics.Enabled true --Metrics.ExposeHost <NODE_IP> --Metrics.ExposePort 6060` → `http://<NODE_IP>:6060/metrics`
- **Besu:** `--metrics-enabled --metrics-host=<NODE_IP> --metrics-port=9545` → `http://<NODE_IP>:9545/metrics`

### Consensus & Validator Clients (`CL_METRICS_URL`, `VC_METRICS_URL`, `BEACON_API_URL`)

- **Lighthouse**
  - Beacon Node: `--metrics --metrics-address <NODE_IP> --metrics-port 5054 --validator-monitor-auto --http --http-address <NODE_IP> --http-port 5052`
  - Validator Client: `--metrics --metrics-address <NODE_IP> --metrics-port 5064`
- **Prysm**
  - Beacon Node: `--monitoring-host <NODE_IP> --monitoring-port 8080 --grpc-gateway-host <NODE_IP> --grpc-gateway-port 3500`
  - Validator Client: `--monitoring-host <NODE_IP> --monitoring-port 8081`
- **Teku:** `--metrics-enabled=true --metrics-interface=<NODE_IP> --metrics-port=8008 --rest-api-enabled=true --rest-api-interface=<NODE_IP> --rest-api-port=5051`
- **Nimbus:** `--metrics --metrics-address=<NODE_IP> --metrics-port=8008 --rest --rest-address=<NODE_IP> --rest-port=5052`
- **Lodestar**
  - Beacon Node: `--metrics --metrics.address <NODE_IP> --metrics.port 8008 --rest --rest.address <NODE_IP> --rest.port 9596`
  - Validator Client: `--metrics --metrics.address <NODE_IP> --metrics.port 5064`

### Host System & Optional MEV-Boost

- **`node_exporter` (`NODE_EXPORTER_URL`):** `--web.listen-address=<NODE_IP>:9100` → `http://<NODE_IP>:9100/metrics`
- **MEV-Boost (`MEV_BOOST_METRICS_URL`):** expose metrics on `<NODE_IP>` (e.g. `http://<NODE_IP>:18551/metrics`)

### Optional Execution RPC for Tips & MEV (`EXECUTION_RPC_URL`)

Block proposal consensus rewards and sync committee rewards come from the Beacon API automatically. To also show the execution-layer income of each proposed block (priority fees for locally built blocks, or the builder payment for MEV-Boost blocks), point PocketWatch at your execution client's **read-only** JSON-RPC:

- Enable only the `eth` namespace (Geth/Reth `--http.api eth`, Nethermind `--JsonRpc.EnabledModules Eth`, Besu `--rpc-http-api=ETH`) and bind it to `<NODE_IP>` on your LAN/Tailscale network, firewalled to the PocketWatch host.
- PocketWatch only calls `eth_chainId`, `eth_getBlockByNumber`, and `eth_getBlockReceipts` (falling back to `eth_getTransactionReceipt`), and only for blocks your validators propose.
- Never use the Engine API (`8551`) or its JWT secret — PocketWatch rejects them.

## Mobile & Remote Access via Tailscale Serve

1. Enable Pockets' **Tailscale Serve** toggle (or run `pockets tailscale on`).
2. Open your Pockets URL on desktop or phone — PocketWatch adapts cleanly between desktop sidebar layout and mobile bottom-bar navigation, and `/grafana/` works directly over the same private HTTPS URL.

## Storage & Resource Limits

| Service | Memory Limit | Volume | Backup Policy |
| --- | --- | --- | --- |
| `pocketwatch` | `512m` | `pocketwatch-data` (`/data`) | `auto` (watchlist, alert rules, incident & attestation history) |
| `prometheus` | `1g` | `prometheus-data` (`/prometheus`) | `exclude` (ephemeral TSDB capped at 30d / 2GB) |
| `grafana` | `512m` | `grafana-data` (`/var/lib/grafana`) | `auto` (preserves custom panels & preferences) |

> **Alert Secrets & Backups:** Webhook URLs, ntfy topic URLs, Telegram bot tokens, and heartbeat URLs entered in the PocketWatch web UI are saved in plain text inside `/data/state.json`, which is included in automatic `pocketwatch-data` backups. If you prefer to keep alert credentials out of volume backups, configure them via Pockets secret **Runtime variables** (`ALERT_WEBHOOK_URL`, `NTFY_URL`, `TELEGRAM_BOT_TOKEN`, `HEARTBEAT_URL`) instead.

## Verification & Development

```sh
npm test
pockets validate --json
```
