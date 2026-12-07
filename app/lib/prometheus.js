// Read-only client for the local PocketWatch Prometheus service.
import { parseClientVersion } from "./releases.js";

const DEFAULT_TIMEOUT_MS = 6000;
const RUNTIME_INFO_METRICS = new Set([
  "go_info",
  "jvm_info",
  "nodejs_version_info",
  "python_info",
  "ruby_info",
  "dotnet_info",
  "dotnet_build_info",
  "rust_info",
  "rustc_info",
  "process_runtime_info",
]);
const FS_FILTER =
  'job="node_exporter",fstype!~"tmpfs|overlay|squashfs|ramfs|devtmpfs|nsfs|fuse.*",mountpoint!~"/var/snap.*|/snap.*|/run.*|/var/lib/docker.*|/var/lib/containers.*"';
const NET_FILTER = 'job="node_exporter",device!~"lo|veth.*|docker.*|br-.*|cni.*"';
const DISK_FILTER = 'job="node_exporter",device!~"loop.*|ram.*"';

async function fetchJson(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export function createEmptyPrometheusSnapshot({ connected = false, error = null } = {}) {
  return {
    connected,
    error,
    fetchedAt: new Date().toISOString(),
    targets: [],
    execution: {
      up: null,
      version: null,
      clientHint: null,
      headBlock: null,
      blocksPerMin: null,
      peers: null,
      txPoolPending: null,
      txPoolQueued: null,
      blockExecSec: null,
      memoryBytes: null,
    },
    consensus: {
      up: null,
      version: null,
      clientHint: null,
      headSlot: null,
      slotLag: null,
      finalizedEpoch: null,
      peers: null,
      synced: null,
      memoryBytes: null,
    },
    validatorClient: {
      up: null,
      memoryBytes: null,
      activeValidators: null,
    },
    mevBoost: {
      up: null,
      memoryBytes: null,
    },
    host: {
      cpuPct: null,
      cpuIowaitPct: null,
      cpuCores: null,
      load1: null,
      load5: null,
      load15: null,
      ramPct: null,
      ramUsedBytes: null,
      ramTotalBytes: null,
      swapUsedBytes: null,
      swapTotalBytes: null,
      diskMaxPct: null,
      diskReadIops: null,
      diskWriteIops: null,
      diskReadBps: null,
      diskWriteBps: null,
      uptimeSec: null,
      clockSynced: null,
      clockOffsetSec: null,
      tempMaxC: null,
      temps: [],
      netRxBps: null,
      netTxBps: null,
      projectedMonthlyBytes: null,
      filesystems: [],
      cpuSparkline: [],
      ramSparkline: [],
      diskIopsSparkline: [],
      netSparkline: [],
    },
  };
}

function summarizeTempSensors(hwmonResults = [], thermalResults = []) {
  const pickPreferredSensor = (rows) => {
    // Prefer temp1 (Package / Composite sensor) when present to avoid noisy secondary core/controller spikes.
    const primary = rows.find((r) => String(r.metric?.sensor || "") === "temp1");
    if (primary) return Number(primary.value?.[1]);
    return Math.max(...rows.map((r) => Number(r.value?.[1])));
  };

  const validHwmon = hwmonResults.filter((r) => {
    const c = Number(r.value?.[1]);
    return Number.isFinite(c) && c > 0 && c < 150;
  });

  const cpuRows = validHwmon.filter((r) => {
    const chip = String(r.metric?.chip || "").toLowerCase();
    return chip.includes("coretemp") || chip.includes("k10temp") || chip.includes("zenpower") || chip.includes("cpu");
  });
  const nvmeRows = validHwmon.filter((r) =>
    String(r.metric?.chip || "").toLowerCase().includes("nvme"),
  );

  const out = [];
  if (cpuRows.length) {
    out.push({ label: "CPU", celsius: Math.round(pickPreferredSensor(cpuRows) * 10) / 10 });
  }
  if (nvmeRows.length) {
    out.push({ label: "NVMe", celsius: Math.round(pickPreferredSensor(nvmeRows) * 10) / 10 });
  }

  // Fallback to thermal_zone only when no dedicated CPU hwmon sensor was found
  if (!out.length) {
    const validThermal = thermalResults.filter((r) => {
      const c = Number(r.value?.[1]);
      return Number.isFinite(c) && c > 0 && c < 150;
    });
    const pkg = validThermal.find((r) =>
      String(r.metric?.type || "").toLowerCase().includes("x86_pkg"),
    );
    const chosen = pkg || validThermal[0];
    if (chosen) {
      out.push({
        label: pkg ? "CPU" : "System",
        celsius: Math.round(Number(chosen.value[1]) * 10) / 10,
      });
    }
  }

  return out;
}

function mergeFilesystems(pctRows = [], sizeRows = [], availRows = [], derivRows = []) {
  const indexByKey = (rows) => {
    const map = new Map();
    for (const r of rows) {
      const mount = r.metric?.mountpoint || "/";
      const dev = r.metric?.device || "";
      const val = Number(r.value?.[1]);
      if (Number.isFinite(val)) {
        map.set(`${mount}::${dev}`, val);
      }
    }
    return map;
  };

  const sizeMap = indexByKey(sizeRows);
  const availMap = indexByKey(availRows);
  const derivMap = indexByKey(derivRows);

  const byDeviceOrMount = new Map();
  for (const f of pctRows) {
    const mountpoint = f.metric?.mountpoint || "/";
    const device = f.metric?.device || "";
    const key = `${mountpoint}::${device}`;
    const usedPct = Number(f.value?.[1]);
    if (!Number.isFinite(usedPct)) continue;

    const sizeBytes = sizeMap.has(key) ? sizeMap.get(key) : null;
    const availBytes = availMap.has(key) ? availMap.get(key) : null;
    const usedBytes =
      sizeBytes !== null && availBytes !== null ? Math.max(0, sizeBytes - availBytes) : null;

    // deriv(avail_bytes[6h]) is negative when disk is filling up
    const availDerivBps = derivMap.has(key) ? derivMap.get(key) : null;
    const growthBytesPerDay =
      availDerivBps !== null && availDerivBps < 0 ? Math.abs(availDerivBps) * 86400 : null;
    let daysUntilFull = null;
    if (
      availBytes !== null &&
      availBytes > 0 &&
      growthBytesPerDay !== null &&
      growthBytesPerDay >= 10 * 1024 * 1024
    ) {
      const est = availBytes / growthBytesPerDay;
      if (Number.isFinite(est) && est > 0 && est < 3650) {
        daysUntilFull = Math.round(est);
      }
    }

    const entry = {
      mountpoint,
      device,
      usedPct,
      sizeBytes,
      availBytes,
      usedBytes,
      growthBytesPerDay,
      daysUntilFull,
    };

    // Deduplicate bind-mounts pointing at the same block device (prefer shortest primary mountpoint like "/")
    const dedupeKey = device || mountpoint;
    const existing = byDeviceOrMount.get(dedupeKey);
    if (!existing || mountpoint.length < existing.mountpoint.length) {
      byDeviceOrMount.set(dedupeKey, entry);
    }
  }

  return [...byDeviceOrMount.values()].sort((a, b) => b.usedPct - a.usedPct);
}

export function extractClientVersion(infoRows = [], { expectedLayer = null } = {}) {
  let fallback = null;
  let anyClientMatch = null;

  for (const row of infoRows) {
    const metric = row.metric || {};
    const metricName = String(metric.__name__ || "");
    const rawVer = String(metric.version || metric.client_version || "").trim();
    if (!rawVer) continue;

    // Skip language/runtime info metrics (go_info, jvm_info, nodejs_version_info, etc.)
    // unless their version string actually names a known Ethereum client.
    if (RUNTIME_INFO_METRICS.has(metricName) && !parseClientVersion(rawVer)) continue;

    const hintTokens = [metric.client, metric.name, metricName.replace(/_/g, " ")]
      .filter(Boolean)
      .join(" ")
      .trim();
    const parsed = parseClientVersion(rawVer, hintTokens);
    if (parsed) {
      if (!expectedLayer || parsed.layer === expectedLayer) {
        return { version: rawVer, clientHint: parsed.clientId };
      }
      if (!anyClientMatch) {
        anyClientMatch = { version: rawVer, clientHint: parsed.clientId };
      }
      continue;
    }

    if (!fallback) {
      const hint = String(metric.client || metric.name || metricName.split("_")[0] || "").trim();
      fallback = { version: rawVer, clientHint: hint || null };
    }
  }

  return anyClientMatch || fallback || { version: null, clientHint: null };
}

export function createPrometheusClient({
  baseUrl = "http://prometheus:9090",
  fetchImpl = fetchJson,
} = {}) {
  const root = String(baseUrl || "http://prometheus:9090").replace(/\/+$/, "");

  async function queryInstant(expr) {
    const url = `${root}/api/v1/query?query=${encodeURIComponent(expr)}`;
    const payload = await fetchImpl(url);
    if (payload?.status !== "success") {
      throw new Error(payload?.error || "Prometheus query failed");
    }
    return payload.data?.result || [];
  }

  async function queryScalar(expr) {
    try {
      const results = await queryInstant(expr);
      if (!results.length) return null;
      const val = Number(results[0]?.value?.[1]);
      return Number.isFinite(val) ? val : null;
    } catch {
      return null;
    }
  }

  async function queryRange(expr, { windowSec = 3600, stepSec = 120 } = {}) {
    try {
      const end = Math.floor(Date.now() / 1000);
      const start = end - windowSec;
      const url = `${root}/api/v1/query_range?query=${encodeURIComponent(expr)}&start=${start}&end=${end}&step=${stepSec}`;
      const payload = await fetchImpl(url);
      if (payload?.status !== "success") return [];
      const series = payload.data?.result?.[0]?.values || [];
      return series
        .map(([ts, v]) => ({ ts: Number(ts) * 1000, value: Number(v) }))
        .filter((p) => Number.isFinite(p.value));
    } catch {
      return [];
    }
  }

  async function getTargets() {
    const payload = await fetchImpl(`${root}/api/v1/targets?state=active`);
    if (payload?.status !== "success") {
      throw new Error(payload?.error || "Failed to fetch Prometheus targets");
    }
    const active = payload.data?.activeTargets || [];
    return active.map((t) => ({
      job: t.labels?.job || "unknown",
      component: t.labels?.component || t.labels?.job || "unknown",
      node: t.labels?.node || "local-validator",
      instance: t.labels?.instance || t.scrapeUrl || "",
      health: t.health || "unknown",
      lastScrape: t.lastScrape || null,
      lastScrapeDuration: Number(t.lastScrapeDuration || 0),
      lastError: t.lastError || "",
    }));
  }

  async function collectSnapshot() {
    try {
      const targets = await getTargets();

      const [
        elUp,
        elInfoRows,
        elHeadBlock,
        elBlocksPerMin,
        elPeers,
        elTxPending,
        elTxQueued,
        elBlockExecSec,
        elMemoryBytes,
        clUp,
        clInfoRows,
        clHeadSlot,
        clSlotLag,
        clFinalizedEpoch,
        clPeers,
        clSynced,
        clMemoryBytes,
        vcUp,
        vcMemoryBytes,
        vcActiveValidators,
        mevUp,
        mevMemoryBytes,
        hostCpuPct,
        hostCpuIowaitPct,
        hostCpuCores,
        hostLoad1,
        hostLoad5,
        hostLoad15,
        hostRamPct,
        hostRamTotalBytes,
        hostRamAvailBytes,
        hostSwapTotalBytes,
        hostSwapFreeBytes,
        hostDiskMaxPct,
        hostDiskReadIops,
        hostDiskWriteIops,
        hostDiskReadBps,
        hostDiskWriteBps,
        hostUptimeSec,
        hostClockSynced,
        hostClockOffsetSec,
        hostHwmonTemps,
        hostThermalTemps,
        hostNetRxBps,
        hostNetTxBps,
        fsPctRows,
        fsSizeRows,
        fsAvailRows,
        fsDerivRows,
        cpuSparkline,
        ramSparkline,
        diskIopsSparkline,
        netSparkline,
      ] = await Promise.all([
        queryScalar('max(up{job="execution"})'),
        queryInstant('{job="execution",__name__=~".*(info|version).*"}').catch(() => []),
        queryScalar(
          'max(chain_head_block{job="execution"} or reth_blockchain_tree_canonical_chain_height{job="execution"} or nethermind_blocks{job="execution"} or ethereum_blockchain_height{job="execution"})',
        ),
        queryScalar(
          'max((rate(chain_head_block{job="execution"}[5m]) or rate(reth_blockchain_tree_canonical_chain_height{job="execution"}[5m]) or rate(nethermind_blocks{job="execution"}[5m]) or rate(ethereum_blockchain_height{job="execution"}[5m])) * 60)',
        ),
        queryScalar(
          'max(p2p_peers{job="execution"} or reth_network_connected_peers{job="execution"} or nethermind_sync_peers{job="execution"} or ethereum_peer_count{job="execution"})',
        ),
        queryScalar(
          'max(txpool_pending{job="execution"} or reth_transaction_pool_pending_pool_transactions{job="execution"} or nethermind_txpool_pending{job="execution"} or besu_transaction_pool_transactions{job="execution"})',
        ),
        queryScalar(
          'max(txpool_queued{job="execution"} or reth_transaction_pool_queued_pool_transactions{job="execution"} or nethermind_txpool_queued{job="execution"})',
        ),
        queryScalar(
          'max((chain_execution{job="execution",quantile="0.95"} / 1e9) or (engine_newpayload_execution_time{job="execution",quantile="0.95"} / 1e9) or (nethermind_block_processing_time_ms{job="execution"} / 1000) or reth_blockchain_tree_block_execution_seconds{job="execution"})',
        ),
        queryScalar(
          'max(process_resident_memory_bytes{job="execution"} or go_memstats_sys_bytes{job="execution"} or system_memory_used{job="execution"} or go_memstats_alloc_bytes{job="execution"} or jvm_memory_bytes_used{job="execution",area="heap"} or dotnet_total_memory_bytes{job="execution"})',
        ),
        queryScalar('max(up{job="consensus"})'),
        queryInstant('{job="consensus",__name__=~".*(info|version).*"}').catch(() => []),
        queryScalar('max(beacon_head_slot{job="consensus"})'),
        queryScalar(
          'clamp_min(max(slotclock_present_slot{job="consensus"} or beacon_clock_time_slot{job="consensus"} or beacon_clock_slot{job="consensus"} or beacon_slot{job="consensus"}) - max(beacon_head_slot{job="consensus"}), 0)',
        ),
        queryScalar('max(beacon_finalized_epoch{job="consensus"})'),
        queryScalar(
          'max(libp2p_peers{job="consensus"} or beacon_peers{job="consensus"} or p2p_peer_count{job="consensus",state="Connected"} or beacon_peer_count{job="consensus"} or nbc_peers{job="consensus"})',
        ),
        queryScalar(
          'max(sync_eth2_synced{job="consensus"} or (1 - beacon_syncing{job="consensus"}) or (1 - beacon_node_syncing{job="consensus"}))',
        ),
        queryScalar(
          'max(process_resident_memory_bytes{job="consensus"} or go_memstats_sys_bytes{job="consensus"} or jvm_memory_bytes_used{job="consensus",area="heap"})',
        ),
        queryScalar('max(up{job="validator"})'),
        queryScalar(
          'max(process_resident_memory_bytes{job="validator"} or go_memstats_sys_bytes{job="validator"} or jvm_memory_bytes_used{job="validator",area="heap"})',
        ),
        queryScalar(
          'max(vc_validators_active_count or validator_local_count or validator_monitor_validators_total or vc_indices_count)',
        ),
        queryScalar('max(up{job="mev_boost"})'),
        queryScalar(
          'max(process_resident_memory_bytes{job="mev_boost"} or go_memstats_sys_bytes{job="mev_boost"})',
        ),
        queryScalar(
          '100 - (avg(rate(node_cpu_seconds_total{job="node_exporter",mode="idle"}[5m])) * 100)',
        ),
        queryScalar(
          'avg(rate(node_cpu_seconds_total{job="node_exporter",mode="iowait"}[5m])) * 100',
        ),
        queryScalar('count(node_cpu_seconds_total{job="node_exporter",mode="idle"})'),
        queryScalar('max(node_load1{job="node_exporter"})'),
        queryScalar('max(node_load5{job="node_exporter"})'),
        queryScalar('max(node_load15{job="node_exporter"})'),
        queryScalar(
          'max((1 - (node_memory_MemAvailable_bytes{job="node_exporter"} / node_memory_MemTotal_bytes{job="node_exporter"})) * 100)',
        ),
        queryScalar('max(node_memory_MemTotal_bytes{job="node_exporter"})'),
        queryScalar('max(node_memory_MemAvailable_bytes{job="node_exporter"})'),
        queryScalar('max(node_memory_SwapTotal_bytes{job="node_exporter"})'),
        queryScalar('max(node_memory_SwapFree_bytes{job="node_exporter"})'),
        queryScalar(
          `max(100 - ((node_filesystem_avail_bytes{${FS_FILTER}} / node_filesystem_size_bytes{${FS_FILTER}}) * 100))`,
        ),
        queryScalar(`sum(rate(node_disk_reads_completed_total{${DISK_FILTER}}[5m]))`),
        queryScalar(`sum(rate(node_disk_writes_completed_total{${DISK_FILTER}}[5m]))`),
        queryScalar(`sum(rate(node_disk_read_bytes_total{${DISK_FILTER}}[5m]))`),
        queryScalar(`sum(rate(node_disk_written_bytes_total{${DISK_FILTER}}[5m]))`),
        queryScalar(
          'max(node_time_seconds{job="node_exporter"} - node_boot_time_seconds{job="node_exporter"})',
        ),
        queryScalar('max(node_timex_sync_status{job="node_exporter"})'),
        queryScalar('max(node_timex_offset_seconds{job="node_exporter"})'),
        queryInstant('node_hwmon_temp_celsius{job="node_exporter"}').catch(() => []),
        queryInstant('node_thermal_zone_temp{job="node_exporter"}').catch(() => []),
        queryScalar(`sum(rate(node_network_receive_bytes_total{${NET_FILTER}}[5m]) * 8)`),
        queryScalar(`sum(rate(node_network_transmit_bytes_total{${NET_FILTER}}[5m]) * 8)`),
        queryInstant(
          `100 - ((node_filesystem_avail_bytes{${FS_FILTER}} / node_filesystem_size_bytes{${FS_FILTER}}) * 100)`,
        ).catch(() => []),
        queryInstant(`node_filesystem_size_bytes{${FS_FILTER}}`).catch(() => []),
        queryInstant(`node_filesystem_avail_bytes{${FS_FILTER}}`).catch(() => []),
        queryInstant(`deriv(node_filesystem_avail_bytes{${FS_FILTER}}[6h])`).catch(() => []),
        queryRange(
          '100 - (avg(rate(node_cpu_seconds_total{job="node_exporter",mode="idle"}[5m])) * 100)',
          { windowSec: 3600, stepSec: 180 },
        ),
        queryRange(
          'max((1 - (node_memory_MemAvailable_bytes{job="node_exporter"} / node_memory_MemTotal_bytes{job="node_exporter"})) * 100)',
          { windowSec: 3600, stepSec: 180 },
        ),
        queryRange(
          `sum(rate(node_disk_reads_completed_total{${DISK_FILTER}}[5m])) + sum(rate(node_disk_writes_completed_total{${DISK_FILTER}}[5m]))`,
          { windowSec: 3600, stepSec: 180 },
        ),
        queryRange(
          `sum(rate(node_network_receive_bytes_total{${NET_FILTER}}[5m]) * 8) + sum(rate(node_network_transmit_bytes_total{${NET_FILTER}}[5m]) * 8)`,
          { windowSec: 3600, stepSec: 180 },
        ),
      ]);

      const elVer = extractClientVersion(elInfoRows, { expectedLayer: "execution" });
      const clVer = extractClientVersion(clInfoRows, { expectedLayer: "consensus" });
      const ramUsedBytes =
        hostRamTotalBytes !== null && hostRamAvailBytes !== null
          ? Math.max(0, hostRamTotalBytes - hostRamAvailBytes)
          : null;
      const swapUsedBytes =
        hostSwapTotalBytes !== null && hostSwapFreeBytes !== null
          ? Math.max(0, hostSwapTotalBytes - hostSwapFreeBytes)
          : null;
      const temps = summarizeTempSensors(hostHwmonTemps, hostThermalTemps);
      const tempMaxC = temps.length ? temps[0].celsius : null;
      const projectedMonthlyBytes =
        hostNetRxBps !== null || hostNetTxBps !== null
          ? (((hostNetRxBps || 0) + (hostNetTxBps || 0)) / 8) * 86400 * 30
          : null;

      return {
        connected: true,
        error: null,
        fetchedAt: new Date().toISOString(),
        targets,
        execution: {
          up: elUp === null ? null : elUp >= 1,
          version: elVer.version,
          clientHint: elVer.clientHint,
          headBlock: elHeadBlock,
          blocksPerMin: elBlocksPerMin,
          peers: elPeers,
          txPoolPending: elTxPending,
          txPoolQueued: elTxQueued,
          blockExecSec: elBlockExecSec,
          memoryBytes: elMemoryBytes,
        },
        consensus: {
          up: clUp === null ? null : clUp >= 1,
          version: clVer.version,
          clientHint: clVer.clientHint,
          headSlot: clHeadSlot,
          slotLag: clSlotLag,
          finalizedEpoch: clFinalizedEpoch,
          peers: clPeers,
          synced: clSynced === null ? null : clSynced >= 1,
          memoryBytes: clMemoryBytes,
        },
        validatorClient: {
          up: vcUp === null ? null : vcUp >= 1,
          memoryBytes: vcMemoryBytes,
          activeValidators: vcActiveValidators,
        },
        mevBoost: {
          up: mevUp === null ? null : mevUp >= 1,
          memoryBytes: mevMemoryBytes,
        },
        host: {
          cpuPct: hostCpuPct,
          cpuIowaitPct: hostCpuIowaitPct,
          cpuCores: hostCpuCores,
          load1: hostLoad1,
          load5: hostLoad5,
          load15: hostLoad15,
          ramPct: hostRamPct,
          ramUsedBytes,
          ramTotalBytes: hostRamTotalBytes,
          swapUsedBytes,
          swapTotalBytes: hostSwapTotalBytes,
          diskMaxPct: hostDiskMaxPct,
          diskReadIops: hostDiskReadIops,
          diskWriteIops: hostDiskWriteIops,
          diskReadBps: hostDiskReadBps,
          diskWriteBps: hostDiskWriteBps,
          uptimeSec: hostUptimeSec,
          clockSynced: hostClockSynced === null ? null : hostClockSynced >= 1,
          clockOffsetSec: hostClockOffsetSec,
          tempMaxC,
          temps,
          netRxBps: hostNetRxBps,
          netTxBps: hostNetTxBps,
          projectedMonthlyBytes,
          filesystems: mergeFilesystems(fsPctRows, fsSizeRows, fsAvailRows, fsDerivRows),
          cpuSparkline,
          ramSparkline,
          diskIopsSparkline,
          netSparkline,
        },
      };
    } catch (err) {
      return createEmptyPrometheusSnapshot({
        connected: false,
        error: err.message || "Unable to reach Prometheus",
      });
    }
  }

  return {
    queryInstant,
    queryScalar,
    queryRange,
    getTargets,
    collectSnapshot,
  };
}
