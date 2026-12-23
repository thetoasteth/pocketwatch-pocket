import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createStore, aggregateDailyRewards } from "./lib/store.js";
import { createPrometheusClient, createEmptyPrometheusSnapshot } from "./lib/prometheus.js";
import { createBeaconClient, computeClockPosition } from "./lib/beacon.js";
import { createExecutionClient } from "./lib/execution.js";
import { createAlertManager, createHeartbeatMonitor } from "./lib/alerts.js";
import { createReleaseChecker } from "./lib/releases.js";
import { buildSampleSnapshot, SAMPLE_PROPOSAL_REWARD } from "./lib/demo.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 64 * 1024;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function isSameOriginMutation(req) {
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  const origin = req.headers.origin;
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  if (origin && host) {
    try {
      const parsedOrigin = new URL(origin);
      if (parsedOrigin.host !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// Deterministic sample attestation records (newest first) used ONLY in Sample Preview mode.
export function buildSampleAttestationRecords(rawId, baseEpoch, total = 160) {
  const all = [];
  for (let i = 0; i < total; i += 1) {
    const epoch = baseEpoch - i - 2;
    const missed =
      rawId === "619402" && (i === 9 || i === 54 || i === 112 || (i >= 160 && i % 211 === 37));
    const late =
      (rawId === "482910" && (i === 14 || i === 71 || (i >= 160 && i % 173 === 29))) ||
      (rawId === "619402" && (i === 4 || i === 21 || i === 88 || (i >= 160 && i % 97 === 13)));
    all.push({
      epoch,
      status: missed ? "missed" : late ? "suboptimal" : "optimal",
      sourceHit: !missed,
      targetHit: !missed,
      headHit: !missed && !late,
      idealRewardGwei: 15420,
      efficiencyPct: missed ? 0 : late ? 74.1 : 100,
      rewardGwei: missed ? -11400 : late ? 11420 : 15420,
    });
  }
  return all;
}

// Sample Preview only: synthesize sync committee rewards and one priced block proposal for
// 482910, matching the sample snapshot's sync duty and proposal.
function addSampleConsensusEarnings(days, ids, nowMs = Date.now()) {
  const DAY = 86_400_000;
  const hasSyncValidator = ids.includes("482910");
  days.forEach((d, i) => {
    const covered = Math.max(0, Math.min(DAY, nowMs - d.startMs));
    if (hasSyncValidator && i >= days.length - 2) d.syncGwei += Math.round(84_000_000 * (covered / DAY));
    if (hasSyncValidator && i === days.length - 1) {
      d.proposals += 1;
      d.proposalGwei += SAMPLE_PROPOSAL_REWARD.clRewardGwei;
      d.elGwei += SAMPLE_PROPOSAL_REWARD.elRewardGwei;
    }
  });
  return days;
}


function parseDailyRewardsQuery(searchParams) {
  const ids = [
    ...new Set(
      String(searchParams.get("ids") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (!ids.length) throw Object.assign(new Error("Provide one or more validator indices"), { statusCode: 400 });
  if (ids.length > 1000) throw Object.assign(new Error("Too many validators (max 1000)"), { statusCode: 400 });
  if (!ids.every((id) => /^\d{1,12}$/.test(id))) {
    throw Object.assign(new Error("Validator indices must be numeric"), { statusCode: 400 });
  }
  const days = Math.min(7, Math.max(1, Math.floor(Number(searchParams.get("days") || 7)) || 7));
  const tz = Math.min(840, Math.max(-840, Math.round(Number(searchParams.get("tz") || 0)) || 0));
  return { ids, days, tz };
}

async function readJsonBody(req) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  if (ct && !ct.includes("application/json")) {
    throw Object.assign(new Error("Content-Type must be application/json"), { statusCode: 415 });
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const resolved = path.resolve(PUBLIC_DIR, rel);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }
  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const isCodeOrHtml = ext === ".html" || ext === ".css" || ext === ".js";
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": isCodeOrHtml ? "no-cache" : "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
  });
}

function proxyToGrafana(req, res, grafanaUrl, httpRequestImpl = http.request) {
  let target;
  try {
    target = new URL(grafanaUrl);
  } catch {
    sendJson(res, 502, { error: "Invalid GRAFANA_URL configuration" });
    return;
  }

  const incomingHost = req.headers["x-forwarded-host"] || req.headers.host || target.host;
  const incomingProto = req.headers["x-forwarded-proto"] || "http";

  const headers = { ...req.headers };
  headers.host = incomingHost;
  headers["x-forwarded-host"] = incomingHost;
  headers["x-forwarded-proto"] = incomingProto;
  headers["x-forwarded-for"] = req.socket?.remoteAddress || "127.0.0.1";

  const proxyReq = httpRequestImpl(
    {
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      path: req.url,
      method: req.method,
      headers,
      timeout: 30000,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(503, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        '<!doctype html><meta charset="utf-8"><title>Grafana Starting</title><body style="font-family:system-ui;background:#090c10;color:#e6edf3;padding:2rem"><h2>Grafana is starting up…</h2><p>The local Grafana container is not accepting requests yet. Refresh in a few seconds or return to <a href="/" style="color:#e5a93b">PocketWatch</a>.</p></body>',
      );
    }
  });

  req.pipe(proxyReq);
}

function proxyGrafanaUpgrade(req, socket, head, grafanaUrl) {
  let target;
  try {
    target = new URL(grafanaUrl);
  } catch {
    socket.destroy();
    return;
  }
  const upstream = net.connect(Number(target.port) || 3000, target.hostname, () => {
    const rawHeaders = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      rawHeaders.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${rawHeaders.join("\r\n")}\r\n\r\n`);
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
}

export function createApp({
  dataDir = process.env.DATA_DIR || "/data",
  prometheusUrl = process.env.PROMETHEUS_URL || "http://prometheus:9090",
  grafanaUrl = process.env.GRAFANA_URL || "http://grafana:3000",
  nodeLabel = process.env.NODE_LABEL || "local-validator",
  pollIntervalMs = Number(process.env.POLL_INTERVAL_MS || 15000),
  env = process.env,
  fetchImpl,
  executionFetchImpl,
  prometheusFetchImpl,
  fetchReleaseImpl,
  httpRequestImpl = http.request,
} = {}) {
  const store = createStore({ dataDir, env });
  const prometheus = createPrometheusClient({
    baseUrl: prometheusUrl,
    ...(prometheusFetchImpl ? { fetchImpl: prometheusFetchImpl } : {}),
  });
  const execution = createExecutionClient({
    getUrl: () => store.getEffectiveExecutionRpcUrl(),
    ...(executionFetchImpl ? { fetchImpl: executionFetchImpl } : {}),
  });
  const beacon = createBeaconClient({
    store, execution,
    beaconSignals: prometheus.beaconSignals,
    validatorCommittee: prometheus.validatorCommittee,
    validatorPerformance: prometheus.validatorPerformance,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  const alertManager = createAlertManager({
    store,
    nodeLabel,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  const heartbeat = createHeartbeatMonitor({
    store,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  const releaseChecker = createReleaseChecker({
    dataDir,
    ...(fetchReleaseImpl ? { fetchReleaseImpl } : {}),
  });

  let latestSnapshot = {
    sample: false,
    snapshotAt: null,
    pollIntervalMs,
    nodeLabel,
    beacon: {
      configured: Boolean(store.getEffectiveBeaconUrl()),
      connected: false,
      error: null,
      fetchedAt: null,
      clock: computeClockPosition(),
      node: null,
      finality: null,
      syncCommittee: { watchedInCommittee: [] },
      withdrawalSweep: null,
      validators: [],
      proposals: store.getState().history.proposals,
      withdrawals: store.getState().history.withdrawals,
    },
    prometheus: createEmptyPrometheusSnapshot(),
    alerts: {
      active: Object.values(store.getState().alerts.active),
      incidents: store.getState().alerts.incidents.slice(0, 100),
    },
    heartbeat: heartbeat.getStatus(),
    updates: {
      consensus: null,
      execution: null,
    },
  };

  let pollInFlight = null;

  async function refresh() {
    if (pollInFlight) return pollInFlight;
    pollInFlight = (async () => {
      try {
        const [promSnap, beaconSnap] = await Promise.all([
          prometheus.collectSnapshot(),
          beacon.collectSnapshot(),
        ]);
        const beaconVersion =
          beaconSnap.node?.version && beaconSnap.node.version !== "Unknown"
            ? beaconSnap.node.version
            : "";
        const updatesSnap = store.getState().rules.clientUpdateEnabled
          ? await releaseChecker.checkStack({
              consensusVersion: beaconVersion || promSnap.consensus?.version || "",
              consensusHint: promSnap.consensus?.clientHint || "",
              executionVersion: promSnap.execution?.version || "",
              executionHint: promSnap.execution?.clientHint || "",
            })
          : { consensus: null, execution: null };
        const alertsSnap = await alertManager.evaluateAndNotify({
          beacon: beaconSnap,
          prometheus: promSnap,
          updates: updatesSnap,
        });
        const heartbeatSnap = await heartbeat.pingIfDue();
        latestSnapshot = {
          sample: false,
          snapshotAt: new Date().toISOString(),
          pollIntervalMs,
          nodeLabel,
          beacon: beaconSnap,
          prometheus: promSnap,
          alerts: alertsSnap,
          heartbeat: heartbeatSnap,
          updates: updatesSnap,
        };
      } finally {
        pollInFlight = null;
      }
      return latestSnapshot;
    })();
    return pollInFlight;
  }

  let pollTimer = null;
  function startPolling() {
    if (pollIntervalMs <= 0) return;
    refresh().catch(() => {});
    pollTimer = setInterval(() => {
      refresh().catch(() => {});
    }, pollIntervalMs);
    if (typeof pollTimer.unref === "function") pollTimer.unref();
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function handleRequest(req, res) {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;

      // Proxy Grafana subpath cleanly
      if (pathname === "/grafana") {
        res.writeHead(302, { Location: "/grafana/" });
        res.end();
        return;
      }
      if (pathname.startsWith("/grafana/")) {
        proxyToGrafana(req, res, grafanaUrl, httpRequestImpl);
        return;
      }

      if (req.method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          service: "pocketwatch",
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/snapshot") {
        const useSample = url.searchParams.get("sample") === "1";
        if (useSample) {
          sendJson(res, 200, {
            ...buildSampleSnapshot({ nodeLabel }),
            settings: store.getSafeSettingsView(),
          });
          return;
        }
        sendJson(res, 200, {
          ...latestSnapshot,
          settings: store.getSafeSettingsView(),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/settings") {
        sendJson(res, 200, store.getSafeSettingsView());
        return;
      }

      if (req.method === "GET" && pathname === "/api/execution/status") {
        if (!execution.isConfigured()) {
          sendJson(res, 200, { configured: false, ok: false });
          return;
        }
        try {
          const chainId = await execution.getChainId();
          const beaconChainId = latestSnapshot.beacon?.connected
            ? Number(latestSnapshot.beacon?.clock?.depositChainId) || null
            : null;
          const mismatch = beaconChainId !== null && Number.isFinite(chainId) && chainId !== beaconChainId;
          sendJson(res, 200, {
            configured: true,
            ok: !mismatch,
            chainId,
            error: mismatch ? `Execution RPC is on chain ${chainId} but the beacon node is on chain ${beaconChainId}` : null,
          });
        } catch (err) {
          sendJson(res, 200, { configured: true, ok: false, error: String(err?.message || err).slice(0, 200) });
        }
        return;
      }

      if (req.method === "GET" && pathname === "/api/validators/rewards/daily") {
        const { ids, days, tz } = parseDailyRewardsQuery(url.searchParams);
        const useSample = url.searchParams.get("sample") === "1";
        const clock = useSample
          ? computeClockPosition()
          : latestSnapshot.beacon?.clock || computeClockPosition();
        const options = {
          genesisTime: clock.genesisTime,
          secondsPerEpoch: (Number(clock.secondsPerSlot) || 12) * (Number(clock.slotsPerEpoch) || 32),
          tzOffsetMinutes: tz,
          days,
        };
        const daysOut = useSample
          ? addSampleConsensusEarnings(
              aggregateDailyRewards(
                ids.map((id) => buildSampleAttestationRecords(id, clock.epoch, 1600)),
                options,
              ),
              ids,
            )
          : store.getDailyAttestationRewards(ids, options);
        sendJson(res, 200, { validators: ids.length, days: daysOut });
        return;
      }

      if (req.method === "GET" && /^\/api\/validators\/[^/]+\/attestations$/.test(pathname)) {
        const rawId = decodeURIComponent(
          pathname.slice("/api/validators/".length, -"/attestations".length),
        ).trim();
        if (!/^\d{1,12}$/.test(rawId)) {
          sendJson(res, 400, { error: "Validator index must be numeric" });
          return;
        }
        const limit = Number(url.searchParams.get("limit") || 50);
        const offset = Number(url.searchParams.get("offset") || 0);
        const filter = url.searchParams.get("filter") || "all";
        if (url.searchParams.get("sample") === "1") {
          const sampleSnap = buildSampleSnapshot({ nodeLabel });
          const all = buildSampleAttestationRecords(rawId, sampleSnap.beacon.clock.epoch, 160);
          const normFilter = filter === "missed" || filter === "issues" ? filter : "all";
          const issuesCount = all.filter((r) => r.status === "missed" || r.status === "suboptimal").length;
          const missedCount = all.filter((r) => r.status === "missed").length;
          const filtered =
            normFilter === "missed"
              ? all.filter((r) => r.status === "missed")
              : normFilter === "issues"
                ? all.filter((r) => r.status === "missed" || r.status === "suboptimal")
                : all;
          const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || 50)));
          const safeOffset = Math.max(0, Math.floor(offset || 0));
          const records = filtered.slice(safeOffset, safeOffset + safeLimit);
          sendJson(res, 200, {
            validatorIndex: rawId,
            filter: normFilter,
            total: filtered.length,
            totalAll: all.length,
            issuesCount,
            missedCount,
            offset: safeOffset,
            limit: safeLimit,
            hasMore: safeOffset + records.length < filtered.length,
            retentionEpochs: 1600,
            records,
          });
          return;
        }
        sendJson(res, 200, store.getAttestationHistory(rawId, { limit, offset, filter }));
        return;
      }

      // Guard all state-changing API routes against CSRF / cross-origin writes
      if (pathname.startsWith("/api/") && req.method !== "GET" && req.method !== "HEAD") {
        if (!isSameOriginMutation(req)) {
          sendJson(res, 403, { error: "Cross-origin write request rejected" });
          return;
        }
      }

      if (req.method === "POST" && pathname === "/api/refresh") {
        const snap = await refresh();
        sendJson(res, 200, { ...snap, settings: store.getSafeSettingsView() });
        return;
      }

      if (req.method === "PUT" && pathname === "/api/settings") {
        const body = await readJsonBody(req);
        const updated = store.updateSettings(body);
        refresh().catch(() => {});
        sendJson(res, 200, updated);
        return;
      }

      if (req.method === "POST" && pathname === "/api/validators") {
        const body = await readJsonBody(req);
        const input = body.validators !== undefined ? body.validators : body.validator;
        const result = store.addValidators(input, { group: body.group });
        refresh().catch(() => {});
        sendJson(res, 200, {
          validators: result.validators,
          validatorGroups: result.validatorGroups,
          added: result.added,
          skipped: result.skipped,
        });
        return;
      }

      if (req.method === "PUT" && pathname === "/api/validators/group") {
        const body = await readJsonBody(req);
        const result = store.setValidatorsGroup(body.validators, body.group ?? "", {
          aliasesById: body.aliases && typeof body.aliases === "object" ? body.aliases : {},
        });
        const updatedSet = new Set(result.updated.map((id) => String(id).toLowerCase()));
        if (Array.isArray(latestSnapshot.beacon?.validators)) {
          for (const v of latestSnapshot.beacon.validators) {
            if (
              updatedSet.has(String(v.index).toLowerCase()) ||
              (v.pubkey && updatedSet.has(v.pubkey.toLowerCase()))
            ) {
              v.group = result.group;
            }
          }
        }
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "PUT" && /^\/api\/validators\/[^/]+\/group$/.test(pathname)) {
        const rawId = decodeURIComponent(
          pathname.slice("/api/validators/".length, -"/group".length),
        );
        const body = await readJsonBody(req);
        const result = store.setValidatorGroup(rawId, body.group ?? "", {
          aliasId: body.pubkey || "",
        });
        if (Array.isArray(latestSnapshot.beacon?.validators)) {
          for (const v of latestSnapshot.beacon.validators) {
            if (
              String(v.index) === String(result.validator) ||
              (v.pubkey && v.pubkey.toLowerCase() === String(result.validator).toLowerCase())
            ) {
              v.group = result.group;
            }
          }
        }
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "DELETE" && pathname.startsWith("/api/validators/")) {
        const id = decodeURIComponent(pathname.slice("/api/validators/".length));
        const list = store.removeValidator(id);
        refresh().catch(() => {});
        sendJson(res, 200, {
          validators: list,
          validatorGroups: { ...store.getState().validatorGroups },
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/heartbeat/test") {
        const status = await heartbeat.sendTestPing();
        latestSnapshot.heartbeat = status;
        sendJson(res, 200, { ok: Boolean(status.ok), heartbeat: status });
        return;
      }

      if (req.method === "POST" && pathname === "/api/alerts/test") {
        const deliveries = await alertManager.sendTestAlert();
        sendJson(res, 200, { ok: true, deliveries });
        return;
      }

      if (req.method === "POST" && pathname === "/api/alerts/acknowledge") {
        const active = alertManager.acknowledgeAll();
        latestSnapshot.alerts.active = active;
        sendJson(res, 200, { active });
        return;
      }

      if (req.method === "DELETE" && pathname === "/api/alerts/incidents") {
        const incidents = alertManager.clearIncidents();
        latestSnapshot.alerts.incidents = incidents;
        sendJson(res, 200, { incidents });
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        serveStatic(req, res, pathname);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const code = err.statusCode || 400;
      sendJson(res, code, { error: err.message || "Request failed" });
    }
  }

  const server = http.createServer(handleRequest);

  server.on("upgrade", (req, socket, head) => {
    if (req.url && req.url.startsWith("/grafana/")) {
      proxyGrafanaUpgrade(req, socket, head, grafanaUrl);
    } else {
      socket.destroy();
    }
  });

  server.on("close", () => {
    stopPolling();
  });

  return {
    server,
    handleRequest,
    store,
    refresh,
    startPolling,
    stopPolling,
  };
}

// Direct entrypoint when invoked as `node server.js`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST || "0.0.0.0";
  const port = Number(process.env.PORT || 8080);
  const app = createApp();
  app.server.listen(port, host, () => {
    app.startPolling();
    process.stdout.write(`PocketWatch listening on http://${host}:${port}\n`);
  });

  const shutdown = () => {
    app.stopPolling();
    app.server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
