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

const PRYSM_GAUGES = [
  "validator_balance",
  "validator_correctly_voted_source",
  "validator_correctly_voted_target",
  "validator_correctly_voted_head",
];

// Prysm updates these four gauges together during the last slot of epoch N,
// reporting votes for N-1. Scrape timestamps alone cannot establish that an
// unchanged gauge was updated. Require a change across the reporting window.
function readPerformance(series, boundary, slotSec, margin) {
  const before = series[0].filter(([ts]) => ts >= boundary - slotSec - margin && ts < boundary - slotSec).at(-1);
  const after = series[0].filter(([ts]) => ts >= boundary && ts <= boundary + margin).at(-1);
  if (!before || !after) return null;
  const sample = (ts) => series.map((points) => {
    const value = points.find(([time]) => time === ts)?.[1];
    return value == null || value === "" ? NaN : Number(value);
  });
  const a = sample(before[0]);
  const b = sample(after[0]);
  const valid = ([balance, ...votes]) => Number.isSafeInteger(Math.round(balance * 1e9))
    && balance > 0 && votes.every((v) => v === 0 || v === 1);
  if (!valid(a) || !valid(b) || a.every((v, i) => v === b[i])) return null;
  return b;
}

export function createPrometheusClient({
  baseUrl = "http://prometheus:9090",
  fetchImpl = fetchJson,
  nowImpl = Date.now,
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

  // An instant vector may silently reuse minutes-old samples. Only accept the
  // latest successful scrape of one target, including its original timestamps.
  function latestScrape(rows, job, since = 0) {
    const series = rows.filter((s) => s.metric?.job === job);
    const up = series.filter((s) => s.metric.__name__ === "up");
    const [ts, ok] = up[0]?.values?.at(-1) || [];
    const age = nowImpl() / 1000 - ts;
    if (up.length !== 1 || !up[0].metric.instance || Number(ok) !== 1 ||
        !Number.isFinite(age) || age < -2 || age > 45 || ts < since) return [];
    return series.filter((s) => s.metric.instance === up[0].metric.instance &&
      s.values?.at(-1)?.[0] === ts);
  }

  async function beaconSignals() {
    const names = [
      "up", "beacon_head_slot", "beacon_clock_time_slot", "head_finalized_epoch",
      "beacon_finalized_epoch", "beacon_current_justified_epoch", "beacon_syncing",
      "beacon_node_syncing", "sync_eth2_synced", "forkchoice_updated_valid_node_count",
      "(new_payload|forkchoice_updated)_(optimistic|invalid)_node_count",
      "process_resident_memory_bytes", "node_memory_MemAvailable_bytes",
      "node_memory_MemTotal_bytes", "prysm_version", ".*_build_info",
    ];
    const rows = await queryInstant(`{job=~"consensus|node_exporter",__name__=~"${names.join("|")}"}[45s]`);
    const cl = latestScrape(rows, "consensus");
    const host = latestScrape(rows, "node_exporter");
    const gauge = (samples, name, offset = -1) => {
      const found = samples.filter((s) => s.metric.__name__ === name);
      const raw = found[0]?.values.at(offset)?.[1];
      return found.length === 1 && raw != null && raw !== "" && Number.isSafeInteger(Number(raw)) && Number(raw) >= 0
        ? Number(raw) : null;
    };
    // Prysm has counters for Engine API results, not gauges for the two
    // execution flags. Compare the same two scrapes, rejecting resets and gaps.
    const up = cl.find((s) => s.metric.__name__ === "up")?.values;
    const [ts] = up?.at(-1) || [];
    const [prev, wasUp] = up?.at(-2) || [];
    const delta = (name) => {
      const series = cl.find((s) => s.metric.__name__ === name);
      const a = gauge(cl, name, -2);
      const b = gauge(cl, name);
      return a != null && b != null && series.values.at(-2)[0] === prev ? b - a : NaN;
    };
    const advancing = Number(wasUp) === 1 && ts > prev && ts - prev <= 30 &&
      delta("beacon_head_slot") > 0 && delta("forkchoice_updated_valid_node_count") > 0 &&
      ["new_payload_optimistic", "new_payload_invalid", "forkchoice_updated_optimistic",
        "forkchoice_updated_invalid"].every((prefix) => delta(prefix + "_node_count") === 0) &&
      !cl.some(({ metric, values }) => {
        const name = metric.__name__;
        if (name === "sync_eth2_synced") return Number(values.at(-1)[1]) !== 1;
        return ["beacon_syncing", "beacon_node_syncing"].includes(name) && Number(values.at(-1)[1]) !== 0;
      });
    const info = extractClientVersion(cl, { expectedLayer: "consensus" });
    const parsed = parseClientVersion(info.version, info.clientHint);
    return {
      advancing,
      sampledAt: ts,
      clockSlot: gauge(cl, "beacon_clock_time_slot"),
      head: gauge(cl, "beacon_head_slot"),
      finalized: gauge(cl, "head_finalized_epoch"),
      processedFinalized: gauge(cl, "beacon_finalized_epoch"),
      justified: gauge(cl, "beacon_current_justified_epoch"),
      version: parsed?.layer === "consensus" ? info.version : null,
      rss: gauge(cl, "process_resident_memory_bytes"),
      available: gauge(host, "node_memory_MemAvailable_bytes"),
      total: gauge(host, "node_memory_MemTotal_bytes"),
    };
  }

  async function validatorCommittee(pubkeys, periodStart) {
    const keys = pubkeys.map((key) => String(key).toLowerCase());
    if (!keys.length || keys.some((key) => !/^0x[0-9a-f]{96}$/.test(key))) return null;
    const members = new Set();
    for (let i = 0; i < keys.length; i += 32) {
      const batch = keys.slice(i, i + 32);
      const rows = await queryInstant(`{job="validator",__name__=~"up|validator_in_sync_committee",pubkey=~"(?i)(${batch.join("|")})?"}[45s]`);
      const samples = latestScrape(rows, "validator", periodStart);
      for (const key of batch) {
        const found = samples.filter((s) => s.metric.__name__ === "validator_in_sync_committee" &&
          s.metric.pubkey?.toLowerCase() === key);
        const value = found[0]?.values.at(-1)[1];
        if (found.length !== 1 || !["0", "1"].includes(value)) return null;
        if (value === "1") members.add(key);
      }
    }
    return members;
  }

  // Raw range vectors preserve original scrape timestamps (no PromQL lookback
  // interpolation). Restrict the query to watched full pubkeys and two updates.
  async function validatorPerformance(pubkeys, clock) {
    const keys = [...new Set(pubkeys.map((k) => String(k).toLowerCase())
      .filter((k) => /^0x[0-9a-f]{96}$/.test(k)))];
    const results = new Map();
    const epochSec = clock.secondsPerSlot * clock.slotsPerEpoch;
    const boundary = clock.genesisTime + clock.epoch * epochSec;
    const margin = Math.min(60, Math.floor(epochSec / 3));
    const duration = epochSec + clock.secondsPerSlot + 2 * margin + 1;
    if (clock.epoch < 2 || duration > 1800) return results;
    for (let i = 0; i < keys.length; i += 32) {
      const batch = keys.slice(i, i + 32);
      const expr = `{job="validator",__name__=~"${PRYSM_GAUGES.join("|")}",pubkey=~"(?i)${batch.join("|")}"}[${duration}s]`;
      const url = `${root}/api/v1/query?time=${boundary + margin}&query=${encodeURIComponent(expr)}`;
      const payload = await fetchImpl(url);
      if (payload?.status !== "success" || payload.data?.resultType !== "matrix") break;
      const byKey = new Map();
      for (const { metric, values } of payload.data.result) {
        const key = String(metric?.pubkey || "").toLowerCase();
        if (!batch.includes(key) || metric.job !== "validator") continue;
        const entry = byKey.get(key) || { instance: metric.instance, gauges: new Map() };
        if (entry.instance !== metric.instance || entry.gauges.has(metric.__name__)) entry.ambiguous = true;
        entry.gauges.set(metric.__name__, values);
        byKey.set(key, entry);
      }
      for (const [key, entry] of byKey) {
        const series = PRYSM_GAUGES.map((name) => entry.gauges.get(name));
        if (entry.ambiguous || !series.every(Array.isArray)) continue;
        const current = readPerformance(series, boundary, clock.secondsPerSlot, margin);
        if (!current) continue;
        const previous = readPerformance(series, boundary - epochSec, clock.secondsPerSlot, margin);
        const [balance, source, target, head] = current;
        results.set(key, {
          epoch: clock.epoch - 2,
          sourceHit: source === 1, targetHit: target === 1, headHit: head === 1,
          // Includes all consensus balance movements, not just attestation rewards.
          balanceDeltaGwei: previous ? Math.round(balance * 1e9) - Math.round(previous[0] * 1e9) : null,
        });
      }
    }
    return results;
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
    beaconSignals,
    validatorCommittee,
    validatorPerformance,
    queryInstant,
    queryScalar,
    queryRange,
    getTargets,
    collectSnapshot,
  };
}
