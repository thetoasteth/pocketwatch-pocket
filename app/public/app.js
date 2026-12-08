import { createFormDraftStore, getFieldKey } from "./form-state.js";

const state = {
  view: "cockpit",
  sampleMode: false,
  selectedValidator: null,
  selectedGroup: "all",
  snapshot: null,
  lastSnapshotReceivedAt: null,
  connectionError: null,
};

const formDrafts = createFormDraftStore();
let latestSnapshotReq = 0;
let snapshotInFlight = 0;

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fmtNum(val, decimals = 0) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  return Number(val).toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function getCurrencySymbol() {
  return state.snapshot?.beacon?.clock?.currencySymbol || "ETH";
}

function fmtEth(val, decimals = 4) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  return `${Number(val).toFixed(decimals)} ${getCurrencySymbol()}`;
}

function fmtSignedEth(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const sign = val > 0 ? "+" : "";
  return `${sign}${Number(val).toFixed(4)} ${getCurrencySymbol()}`;
}

function fmtBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = Number(bytes);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 ? 1 : 2)} ${units[i]}`;
}

function fmtBps(bps) {
  if (bps === null || bps === undefined || !Number.isFinite(Number(bps))) return "—";
  if (bps >= 1e9) return `${(bps / 1e9).toFixed(2)} Gbps`;
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} Mbps`;
  if (bps >= 1e3) return `${(bps / 1e3).toFixed(0)} Kbps`;
  return `${Math.round(bps)} bps`;
}

function fmtByteRate(bytesPerSec) {
  if (bytesPerSec === null || bytesPerSec === undefined || !Number.isFinite(Number(bytesPerSec))) return "—";
  return `${fmtBytes(bytesPerSec)}/s`;
}

function fmtLatency(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return "—";
  const v = Number(sec);
  if (v < 1) return `${Math.round(v * 1000)} ms`;
  return `${v.toFixed(2)} s`;
}

function fmtClockOffset(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return "";
  const ms = Number(sec) * 1000;
  const sign = ms >= 0 ? "+" : "";
  if (Math.abs(ms) >= 1000) return `${sign}${(ms / 1000).toFixed(2)} s`;
  return `${sign}${ms.toFixed(1)} ms`;
}

function fmtTemp(c) {
  if (c === null || c === undefined || !Number.isFinite(Number(c))) return "—";
  return `${Number(c).toFixed(0)}°C`;
}

function fmtDuration(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return "—";
  const s = Math.max(0, Math.floor(Number(sec)));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function fmtCompactCount(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "—";
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(0)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return fmtNum(n);
}

function getRemainingSweepSeconds(nextSweep) {
  if (!nextSweep || !Number.isFinite(Number(nextSweep.etaSeconds))) return null;
  const elapsedSec = state.lastSnapshotReceivedAt
    ? Math.max(0, Math.floor((Date.now() - state.lastSnapshotReceivedAt) / 1000))
    : 0;
  return Math.max(0, Math.round(Number(nextSweep.etaSeconds) - elapsedSec));
}

function fmtSweepEta(nextSweep) {
  const rem = getRemainingSweepSeconds(nextSweep);
  if (rem === null) return "—";
  if (rem <= 60) return "< 1m";
  return `~${fmtDuration(rem)}`;
}

function renderNextSweepCell(nextSweep) {
  if (!nextSweep) return `<span class="card-sub">—</span>`;
  const sym = getCurrencySymbol();
  if (!nextSweep.eligible) {
    if (nextSweep.reason === "compounding") {
      return `<span class="card-sub" title="0x02 compounding validator — rewards auto-compound up to 2,048 ${esc(sym)} with no automatic partial sweeps">Compounding</span>`;
    }
    if (nextSweep.reason === "bls_credentials") {
      return `<span class="card-sub" title="Legacy 0x00 BLS credentials are skipped by automatic withdrawal sweeps">0x00 (none)</span>`;
    }
    if (nextSweep.reason === "below_max_effective_balance") {
      return `<span class="card-sub" title="Effective balance must recover to 32 ${esc(sym)} before automatic partial sweeps resume">Below 32 eff.</span>`;
    }
    if (nextSweep.reason === "withdrawn") {
      return `<span class="card-sub">Withdrawn</span>`;
    }
    if (nextSweep.reason === "pending") {
      return `<span class="card-sub">Pending</span>`;
    }
    return `<span class="card-sub">—</span>`;
  }
  const rem = getRemainingSweepSeconds(nextSweep);
  if (rem === null) {
    return `<span class="card-sub" title="Waiting for sweep cursor &amp; registry sample">Estimating…</span>`;
  }
  const imminent = rem <= 3600;
  const label = fmtSweepEta(nextSweep);
  const kindPrefix = nextSweep.kind === "full" ? "Full · " : "";
  const tipParts = [
    `${nextSweep.kind === "full" ? "Full" : "Partial"} sweep est. ${fmtShortTime(nextSweep.etaTimestamp)}`,
    nextSweep.estimatedSlot ? `Slot #${fmtNum(nextSweep.estimatedSlot)}` : null,
    Number.isFinite(nextSweep.validatorsAhead)
      ? `~${fmtNum(nextSweep.validatorsAhead)} sweepable ahead`
      : null,
    nextSweep.sweepableExcessEth > 0
      ? `~${fmtEth(nextSweep.sweepableExcessEth, 4)} currently accrued`
      : null,
  ].filter(Boolean);
  return `<span class="mono ${imminent ? "text-ok" : ""}" title="${esc(tipParts.join(" · "))}">${esc(kindPrefix)}${esc(label)}</span>`;
}

function renderNextSweepKpi(active) {
  const ns = active?.nextSweep;
  const sym = getCurrencySymbol();
  let valueHtml = "—";
  let valueClass = "";
  let subHtml = "Waiting for Beacon API";

  if (ns) {
    if (!ns.eligible) {
      if (ns.reason === "compounding") {
        valueHtml = "Compounding";
        subHtml = `0x02 · sweeps above 2,048 ${esc(sym)}`;
      } else if (ns.reason === "bls_credentials") {
        valueHtml = "Ineligible";
        subHtml = "Upgrade 0x00 credentials";
      } else if (ns.reason === "below_max_effective_balance") {
        valueHtml = "Paused";
        subHtml = `Effective balance &lt; 32 ${esc(sym)}`;
      } else if (ns.reason === "withdrawn") {
        valueHtml = "Withdrawn";
        subHtml = "Balance fully swept";
      } else if (ns.reason === "pending") {
        valueHtml = "Pending";
        subHtml = "Awaiting activation";
      } else {
        subHtml = "Not eligible";
      }
    } else {
      const rem = getRemainingSweepSeconds(ns);
      if (rem === null) {
        valueHtml = "Estimating…";
        subHtml = "Sampling sweep queue";
      } else {
        valueHtml = esc(fmtSweepEta(ns));
        if (rem <= 3600) valueClass = "text-ok";
        const parts = [
          ns.kind === "full" ? "Full" : null,
          `Est. ${fmtShortTime(ns.etaTimestamp)}`,
          ns.sweepableExcessEth > 0 ? fmtEth(ns.sweepableExcessEth, 4) : null,
        ].filter(Boolean);
        subHtml = esc(parts.join(" · "));
      }
    }
  }

  return `
    <div class="val-kpi">
      <div class="kpi-label">Next Sweep</div>
      <div class="kpi-value val-kpi-value ${valueClass}">${valueHtml}</div>
      <div class="card-sub mono">${subHtml}</div>
    </div>
  `;
}

function renderSweepForecastBar({ sweepContext = null, validator = null, validators = [] } = {}) {
  const sym = getCurrencySymbol();

  if (validator) {
    const ns = validator.nextSweep;
    if (!ns) return "";
    if (!ns.eligible) {
      let note = "";
      if (ns.reason === "compounding") {
        note = `0x02 compounding validator — rewards compound automatically up to 2,048 ${sym} without automatic partial sweeps.`;
      } else if (ns.reason === "bls_credentials") {
        note = "Legacy 0x00 BLS withdrawal credentials are skipped by the automatic withdrawal sweep until updated to 0x01 or 0x02.";
      } else if (ns.reason === "below_max_effective_balance") {
        note = `Effective balance is below 32 ${sym} — automatic partial sweeps resume once effective balance recovers to 32 ${sym}.`;
      } else if (ns.reason === "withdrawn") {
        note = "Validator balance has been fully withdrawn.";
      }
      return note ? `<div class="sweep-forecast"><div class="card-sub">${esc(note)}</div></div>` : "";
    }

    const rem = getRemainingSweepSeconds(ns);
    if (rem === null) {
      return `<div class="sweep-forecast"><div class="card-sub">Estimating next automatic sweep position from the Beacon chain…</div></div>`;
    }

    const pct = Number.isFinite(ns.progressPct) ? Math.max(0, Math.min(100, ns.progressPct)) : 0;
    const metaParts = [
      `Queue ${pct.toFixed(0)}%`,
      Number.isFinite(ns.validatorsAhead) ? `~${fmtCompactCount(ns.validatorsAhead)} sweepable ahead` : null,
      Number.isInteger(sweepContext?.cursorValidatorIndex)
        ? `Cursor #${fmtNum(sweepContext.cursorValidatorIndex)}`
        : null,
      Number.isFinite(ns.cycleDurationSeconds)
        ? `~${fmtDuration(ns.cycleDurationSeconds)} cycle`
        : null,
    ].filter(Boolean);

    return `
      <div class="sweep-forecast">
        <div class="sweep-forecast-head">
          <div>
            <strong>Next ${ns.kind === "full" ? "Full" : "Partial"} Sweep:</strong>
            <span class="mono ${rem <= 3600 ? "text-ok" : ""}" style="margin-left:4px">${esc(fmtSweepEta(ns))}</span>
            ${ns.sweepableExcessEth > 0 ? `<span class="card-sub mono" style="margin-left:6px">(~${esc(fmtEth(ns.sweepableExcessEth, 4))} accrued)</span>` : ""}
          </div>
          <div class="card-sub mono">Est. ${esc(fmtShortTime(ns.etaTimestamp))} · slot #${fmtNum(ns.estimatedSlot)}</div>
        </div>
        <div class="bar-track sweep-track">
          <div class="bar-fill sweep-fill" style="width:${pct.toFixed(1)}%"></div>
        </div>
        <div class="card-sub mono sweep-meta">${esc(metaParts.join(" · "))}</div>
      </div>
    `;
  }

  if (!sweepContext?.available) return "";

  const eligibleNext = (validators || [])
    .filter((v) => v.nextSweep?.eligible && Number.isFinite(Number(v.nextSweep.etaSeconds)))
    .sort((a, b) => Number(a.nextSweep.etaSeconds) - Number(b.nextSweep.etaSeconds))[0];

  const nextSummary = eligibleNext
    ? {
        validatorIndex: eligibleNext.index,
        kind: eligibleNext.nextSweep.kind,
        etaSeconds: eligibleNext.nextSweep.etaSeconds,
        etaTimestamp: eligibleNext.nextSweep.etaTimestamp,
        sweepableExcessEth: eligibleNext.nextSweep.sweepableExcessEth,
      }
    : sweepContext.nextWatchedSweep || null;

  const cursorParts = [
    `Cursor #${fmtNum(sweepContext.cursorValidatorIndex)} / ~${fmtCompactCount(sweepContext.totalValidators)}`,
    Number.isFinite(sweepContext.estimatedSweepableValidators)
      ? `~${fmtCompactCount(sweepContext.estimatedSweepableValidators)} sweepable`
      : null,
    Number.isFinite(sweepContext.cycleDurationSeconds)
      ? `~${fmtDuration(sweepContext.cycleDurationSeconds)} cycle`
      : null,
  ].filter(Boolean);

  return `
    <div class="sweep-forecast sweep-forecast-fleet">
      <div class="sweep-forecast-left">
        ${
          nextSummary
            ? `<span class="pill gold">Next Est. Sweep</span>
               <button type="button" class="sweep-val-link mono" data-select-val="${esc(nextSummary.validatorIndex)}">#${esc(nextSummary.validatorIndex)}</button>
               <span class="mono">${esc(fmtSweepEta(nextSummary))}</span>
               <span class="card-sub mono">(${esc(fmtShortTime(nextSummary.etaTimestamp))}${nextSummary.sweepableExcessEth > 0 ? ` · ~${esc(fmtEth(nextSummary.sweepableExcessEth, 4))}` : ""})</span>`
            : `<span class="card-sub">No watched validators currently queued for automatic sweeps.</span>`
        }
      </div>
      <div class="card-sub mono">${esc(cursorParts.join(" · "))}</div>
    </div>
  `;
}

function fmtShortTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function shortHex(hex, head = 8, tail = 6) {
  const s = String(hex || "");
  if (s.length <= head + tail + 3) return s || "—";
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

let toastTimer = null;
function showToast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function renderSparkline(points, { color = "#e5a93b", min = null, max = null } = {}) {
  if (!points || points.length < 2) {
    return `<div class="card-sub">Collecting samples…</div>`;
  }
  const vals = points.map((p) => p.value);
  const lo = min !== null ? min : Math.min(...vals);
  const hi = max !== null ? max : Math.max(...vals);
  const span = hi - lo || 1;
  const w = 260;
  const h = 54;
  const pad = 4;

  const coords = vals.map((v, i) => {
    const x = pad + (i / (vals.length - 1)) * (w - pad * 2);
    const y = h - pad - ((v - lo) / span) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const area = `${pad},${h - pad} ${coords.join(" ")} ${w - pad},${h - pad}`;
  return `
    <svg class="sparkline" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
      <polygon points="${area}" fill="${color}" fill-opacity="0.12"></polygon>
      <polyline points="${coords.join(" ")}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></polyline>
    </svg>
  `;
}

function computeEpochEfficiencyClient(a) {
  if (!a || a.status === "leak" || a.status === "unknown") return null;
  if (a.status === "missed") return 0;
  if (Number.isFinite(Number(a.efficiencyPct))) return Number(a.efficiencyPct);
  if (Number.isFinite(Number(a.idealRewardGwei)) && Number(a.idealRewardGwei) > 0) {
    return Math.min(100, Math.max(0, (Number(a.rewardGwei || 0) / Number(a.idealRewardGwei)) * 100));
  }
  const w = (a.sourceHit ? 14 : 0) + (a.targetHit ? 26 : 0) + (a.headHit ? 14 : 0);
  return (w / 54) * 100;
}

function formatVoteMark(hit) {
  if (hit === true) return "✓";
  if (hit === false) return "✕";
  return "—";
}

function renderAttestationRibbon(attestations = []) {
  if (!attestations.length) {
    return `<span class="card-sub">No epoch history yet</span>`;
  }
  const cells = attestations
    .slice(-32)
    .map((a) => {
      const votes =
        a.status === "missed"
          ? "missed"
          : a.status === "leak"
            ? "inactivity leak (no penalty)"
            : a.status === "unknown"
              ? "no reward data"
              : `S${formatVoteMark(a.sourceHit)} T${formatVoteMark(a.targetHit)} H${formatVoteMark(a.headHit)}`;
      const eff = computeEpochEfficiencyClient(a);
      const effText = eff !== null ? ` (${eff.toFixed(1)}%)` : "";
      const tip = `Epoch ${a.epoch} · ${a.status.toUpperCase()}${effText} · ${votes} · Reward: ${fmtNum(a.rewardGwei)} Gwei`;
      return `<span class="tick ${esc(a.status)}" title="${esc(tip)}"></span>`;
    })
    .join("");
  return `<div class="ribbon" aria-label="Recent epoch attestations">${cells}</div>`;
}

function statusPill(status) {
  const s = String(status || "unknown").toLowerCase();
  if (s.includes("active")) return `<span class="pill green">Active</span>`;
  if (s.includes("pending")) return `<span class="pill sky">Pending</span>`;
  if (s.includes("slash")) return `<span class="pill red">Slashed</span>`;
  if (s.includes("exit") || s.includes("withdraw")) return `<span class="pill amber">Exited</span>`;
  return `<span class="pill">${esc(status)}</span>`;
}

function severityPill(sev) {
  if (sev === "critical") return `<span class="pill red">Critical</span>`;
  if (sev === "warning") return `<span class="pill amber">Warning</span>`;
  if (sev === "resolved") return `<span class="pill green">Resolved</span>`;
  return `<span class="pill sky">Info</span>`;
}

function updateTopBar(snap) {
  const beacon = snap.beacon || {};
  const prom = snap.prometheus || {};
  const alerts = snap.alerts?.active || [];

  $("#hdr-node").textContent = snap.nodeLabel || "local-validator";
  $("#hdr-sample-badge").classList.toggle("hidden", !snap.sample);

  const finDot = $("#hdr-fin-dot");
  if (beacon.finality) {
    $("#hdr-finalized").textContent = fmtNum(beacon.finality.finalizedEpoch);
    $("#hdr-fin-gap").textContent = `gap ${beacon.finality.gap}`;
    finDot.className = `dot ${beacon.finality.healthy ? "ok" : "warn"}`;
  } else {
    $("#hdr-finalized").textContent = "—";
    $("#hdr-fin-gap").textContent = "";
    finDot.className = "dot";
  }

  // Rail connection pills
  const promDot = $("#dot-prom");
  const promState = $("#state-prom");
  if (prom.connected) {
    const downCount = (prom.targets || []).filter((t) => t.health === "down").length;
    promDot.className = `dot ${downCount > 0 ? "warn" : "ok"}`;
    promState.textContent = downCount > 0 ? `${downCount} down` : `${prom.targets.length} up`;
  } else {
    promDot.className = "dot err";
    promState.textContent = "offline";
  }

  const beaconDot = $("#dot-beacon");
  const beaconState = $("#state-beacon");
  if (beacon.connected) {
    beaconDot.className = `dot ${beacon.node?.isSyncing ? "warn" : "ok"}`;
    beaconState.textContent = beacon.node?.isSyncing ? "syncing" : "live";
  } else if (beacon.configured) {
    beaconDot.className = "dot err";
    beaconState.textContent = "error";
  } else {
    beaconDot.className = "dot";
    beaconState.textContent = "not set";
  }

  $("#nav-val-count").textContent = String((beacon.validators || []).length);
  const unackedCount = alerts.filter((a) => !a.acknowledged).length;
  const alertCountEl = $("#nav-alert-count");
  alertCountEl.textContent = String(unackedCount);
  alertCountEl.classList.toggle("hidden", unackedCount === 0);
}

function fmtElapsedShort(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

function updateStaleBanner() {
  const banner = $("#stale-banner");
  const chainStats = $(".chain-stats");
  if (!banner) return;

  if (state.sampleMode || !state.snapshot) {
    banner.classList.add("hidden");
    banner.classList.remove("crit");
    chainStats?.classList.remove("is-stale");
    return;
  }

  const now = Date.now();
  const pollMs = Number(state.snapshot.pollIntervalMs || 15000);
  const staleThresholdMs = Math.max(90 * 1000, pollMs * 5);
  const clientAgeMs = state.lastSnapshotReceivedAt ? now - state.lastSnapshotReceivedAt : 0;
  const backendTs = state.snapshot.snapshotAt ? Date.parse(state.snapshot.snapshotAt) : NaN;
  const backendAgeMs = Number.isFinite(backendTs) ? Math.max(0, now - backendTs) : 0;

  if (state.connectionError || (state.lastSnapshotReceivedAt && clientAgeMs > 60 * 1000)) {
    const ageNote = state.lastSnapshotReceivedAt
      ? `Last update ${fmtElapsedShort(clientAgeMs)} ago`
      : "No response yet";
    const errNote = state.connectionError ? ` · ${state.connectionError}` : "";
    banner.className = "stale-bar crit";
    banner.innerHTML = `
      <div>
        <strong>Connection to PocketWatch lost — displayed data may be stale.</strong>
        <span class="mono">(${esc(ageNote)}${esc(errNote)})</span>
      </div>
      <button class="btn btn-sm" id="btn-retry-stale" type="button">Retry Now</button>
    `;
    $("#btn-retry-stale")?.addEventListener("click", () => loadSnapshot(true));
    chainStats?.classList.add("is-stale");
    return;
  }

  if (Number.isFinite(backendTs) && backendAgeMs > staleThresholdMs) {
    banner.className = "stale-bar";
    banner.innerHTML = `
      <div>
        <strong>Telemetry refresh is stale.</strong>
        Backend last completed a poll <span class="mono">${esc(fmtElapsedShort(backendAgeMs))} ago</span>.
      </div>
      <button class="btn btn-sm" id="btn-retry-stale" type="button">Refresh Now</button>
    `;
    $("#btn-retry-stale")?.addEventListener("click", () => loadSnapshot(true));
    chainStats?.classList.add("is-stale");
    return;
  }

  banner.classList.add("hidden");
  banner.classList.remove("crit");
  chainStats?.classList.remove("is-stale");
}

function getAllGroupNames(snap) {
  const names = new Set();
  for (const v of snap?.beacon?.validators || []) {
    if (v.group) names.add(v.group);
  }
  for (const g of Object.values(snap?.settings?.validatorGroups || {})) {
    if (g) names.add(g);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

function getValidatorGroupCounts(validators = []) {
  const counts = new Map();
  let ungrouped = 0;
  for (const v of validators) {
    if (v.group) {
      counts.set(v.group, (counts.get(v.group) || 0) + 1);
    } else {
      ungrouped += 1;
    }
  }
  return { counts, ungrouped };
}

function filterValidatorsByGroup(validators = [], selectedGroup = "all") {
  if (!selectedGroup || selectedGroup === "all") return validators;
  if (selectedGroup === "__ungrouped__") return validators.filter((v) => !v.group);
  return validators.filter((v) => v.group === selectedGroup);
}

function renderGroupFilterBar(validators = [], { showSummary = false } = {}) {
  const { counts, ungrouped } = getValidatorGroupCounts(validators);
  if (counts.size === 0) return "";

  const groups = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  const validSelections = new Set(["all", ...groups, ...(ungrouped > 0 ? ["__ungrouped__"] : [])]);
  if (!validSelections.has(state.selectedGroup)) {
    state.selectedGroup = "all";
  }

  const filtered = filterValidatorsByGroup(validators, state.selectedGroup);
  let summaryHtml = "";
  if (showSummary && state.selectedGroup !== "all" && filtered.length > 0) {
    const bal = filtered.reduce((acc, v) => acc + (v.balanceEth || 0), 0);
    const effs = filtered.map((v) => v.effectivenessPct).filter((x) => x !== null);
    const avg = effs.length ? `${(effs.reduce((a, b) => a + b, 0) / effs.length).toFixed(1)}% eff` : "—";
    const d24 = filtered.some((v) => v.delta24hEth !== null)
      ? fmtSignedEth(filtered.reduce((acc, v) => acc + (v.delta24hEth || 0), 0))
      : "—";
    summaryHtml = `<div class="group-summary mono">${filtered.length} val · ${fmtEth(bal, 4)} · ${avg} · 24h ${d24}</div>`;
  }

  return `
    <div class="group-filter-row">
      <div class="group-chips" role="group" aria-label="Filter validators by group">
        <button type="button" class="group-chip ${state.selectedGroup === "all" ? "active" : ""}" data-filter-group="all">All (${validators.length})</button>
        ${groups
          .map(
            (g) =>
              `<button type="button" class="group-chip ${state.selectedGroup === g ? "active" : ""}" data-filter-group="${esc(g)}">${esc(g)} (${counts.get(g)})</button>`,
          )
          .join("")}
        ${
          ungrouped > 0
            ? `<button type="button" class="group-chip ${state.selectedGroup === "__ungrouped__" ? "active" : ""}" data-filter-group="__ungrouped__">Ungrouped (${ungrouped})</button>`
            : ""
        }
      </div>
      ${summaryHtml}
    </div>`;
}

function updateChronometerTick() {
  const clock = state.snapshot?.beacon?.clock;
  const genesis = clock?.genesisTime || 1606824023;
  const secondsPerSlot = Number(clock?.secondsPerSlot) > 0 ? Number(clock.secondsPerSlot) : 12;
  const slotsPerEpoch = Number(clock?.slotsPerEpoch) > 0 ? Number(clock.slotsPerEpoch) : 32;
  const nowSec = Math.floor(Date.now() / 1000);
  const elapsed = Math.max(0, nowSec - genesis);
  const slot = Math.floor(elapsed / secondsPerSlot);
  const epoch = Math.floor(slot / slotsPerEpoch);
  const slotInEpoch = slot % slotsPerEpoch;
  const secInSlot = elapsed % secondsPerSlot;

  $("#hdr-slot").textContent = fmtNum(slot);
  $("#hdr-epoch").textContent = fmtNum(epoch);
  $("#hdr-slot-in-epoch").textContent = `${slotInEpoch}/${slotsPerEpoch}`;
  $("#slot-bar").style.width = `${(((secInSlot + 1) / secondsPerSlot) * 100).toFixed(1)}%`;
  $("#epoch-bar").style.width = `${(((slotInEpoch + 1) / slotsPerEpoch) * 100).toFixed(1)}%`;
  updateStaleBanner();
}

const VIEW_TITLES = {
  cockpit: "Cockpit",
  validators: "Validators",
  node: "Node & Host",
  alerts: "Alerts",
  setup: "Setup",
};

function renderWithdrawalsCard(
  withdrawals = [],
  {
    title = "Withdrawal Sweeps",
    limit = 10,
    clickableValidators = false,
    emptyMessage = "No withdrawal sweeps recorded yet.",
    actionHtml = "",
    sweepContext = null,
    validator = null,
    validators = [],
  } = {},
) {
  const totalGwei = withdrawals.reduce((acc, w) => acc + (Number(w.amountGwei) || 0), 0);
  const summaryPill = withdrawals.length
    ? `<span class="pill green mono">${fmtEth(totalGwei / 1e9, 5)} · ${withdrawals.length} observed</span>`
    : "";
  const forecastHtml = renderSweepForecastBar({ sweepContext, validator, validators });

  return `
    <section class="card">
      <div class="card-header">
        <h2 class="card-title">${esc(title)}</h2>
        <div class="form-row" style="align-items:center">
          ${summaryPill}
          ${actionHtml}
        </div>
      </div>
      ${forecastHtml}
      ${
        withdrawals.length
          ? `<div class="table-wrap">
              <table>
                <thead><tr><th>Slot</th><th>Validator</th><th>Amount</th><th>Recipient</th><th>Time</th></tr></thead>
                <tbody>
                  ${withdrawals
                    .slice(0, limit)
                    .map(
                      (w) => `
                    <tr${clickableValidators ? ` class="clickable" data-select-val="${esc(w.validatorIndex)}"` : ""}>
                      <td class="mono">${fmtNum(w.slot)}</td>
                      <td class="mono">#${esc(w.validatorIndex)}</td>
                      <td class="mono">${fmtEth(w.amountGwei / 1e9, 5)}</td>
                      <td class="mono card-sub">${esc(shortHex(w.address, 10, 6))}</td>
                      <td class="card-sub">${fmtShortTime(w.timestamp)}</td>
                    </tr>`,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
          : `<div class="card-sub">${esc(emptyMessage)}</div>`
      }
    </section>
  `;
}

function renderCockpit(snap) {
  const beacon = snap.beacon || {};
  const prom = snap.prometheus || {};
  const updates = snap.updates || {};
  const availableUpdates = [updates.consensus, updates.execution].filter((u) => u?.updateAvailable);
  const validators = beacon.validators || [];
  const activeAlerts = snap.alerts?.active || [];
  const unackedAlerts = activeAlerts.filter((a) => !a.acknowledged);
  const nonSelfTargets = (prom.targets || []).filter((t) => t.job !== "prometheus");

  const needsSetup = !snap.sample && !beacon.configured && nonSelfTargets.length === 0;

  const totalBalance = validators.reduce((acc, v) => acc + (v.balanceEth || 0), 0);
  const total24h = validators.reduce((acc, v) => acc + (v.delta24hEth || 0), 0);
  const has24h = validators.some((v) => v.delta24hEth !== null);
  const effVals = validators.map((v) => v.effectivenessPct).filter((x) => x !== null);
  const avgEff = effVals.length
    ? (effVals.reduce((a, b) => a + b, 0) / effVals.length).toFixed(1)
    : null;
  const aprVals = validators.map((v) => v.estimatedAprPct).filter((x) => x !== null);
  const avgApr = aprVals.length
    ? (aprVals.reduce((a, b) => a + b, 0) / aprVals.length).toFixed(2)
    : null;
  const syncCount = (beacon.syncCommittee?.watchedInCommittee || []).length;
  const nextProposal = (beacon.proposals || []).find((p) => p.status === "scheduled");

  return `
    ${
      unackedAlerts.length
        ? `<div class="banner ${
            unackedAlerts.some((a) => a.severity === "critical")
              ? "crit"
              : unackedAlerts.some((a) => a.severity === "warning")
                ? "warn"
                : "gold"
          }">
            <div>
              <strong>${unackedAlerts.length} active alert${unackedAlerts.length > 1 ? "s" : ""}:</strong>
              ${esc(unackedAlerts[0].title)}
            </div>
            <div class="form-row">
              <button class="btn btn-sm" id="btn-ack-banner">Acknowledge</button>
              <button class="btn btn-sm" data-nav="alerts">Inspect Alerts</button>
            </div>
          </div>`
        : ""
    }

    ${
      availableUpdates.length
        ? `<div class="banner update">
            <div class="banner-lead">
              <span class="pill sky">Update Available</span>
              <span>
                ${availableUpdates
                  .map(
                    (u) =>
                      `<span class="mono">${esc(u.displayName)} ${esc(u.currentVersion)} → <strong>${esc(u.latestVersion)}</strong></span>`,
                  )
                  .join('<span class="dot-sep" aria-hidden="true">·</span>')}
              </span>
            </div>
            <div class="form-row">
              ${availableUpdates
                .map(
                  (u) =>
                    `<a class="btn btn-gold btn-sm" href="${esc(u.releaseUrl)}" target="_blank" rel="noopener">${esc(u.displayName)} Release Notes ↗</a>`,
                )
                .join("")}
            </div>
          </div>`
        : ""
    }

    ${
      needsSetup
        ? `<div class="banner gold">
            <div>
              <strong>Ready to connect your validator.</strong>
              Prometheus is running cleanly. Add your read-only Beacon API URL (<code>:5052</code>) or client metrics URLs in Setup — or preview the full console with sample data.
            </div>
            <div class="form-row">
              <button class="btn btn-gold btn-sm" id="btn-enable-sample">Preview Sample Data</button>
              <button class="btn btn-sm" data-nav="setup">Open Setup</button>
            </div>
          </div>`
        : ""
    }

    <section class="kpi-grid">
      <div class="card">
        <div class="kpi-label">Fleet Efficiency</div>
        <div class="kpi-value">${avgEff !== null ? `${avgEff}%` : "—"}</div>
        <div class="kpi-foot">
          <span>${validators.length} watched validator${validators.length === 1 ? "" : "s"}</span>
          ${
            syncCount > 0
              ? `<span class="pill sky">Sync Committee (${syncCount})</span>`
              : ""
          }
        </div>
      </div>

      <div class="card">
        <div class="kpi-label">Total Staked Balance</div>
        <div class="kpi-value">${validators.length ? fmtEth(totalBalance, 4) : "—"}</div>
        <div class="kpi-foot">
          <span>24h: <strong class="mono">${has24h ? fmtSignedEth(total24h) : "—"}</strong></span>
          ${avgApr ? `<span class="pill green">~${avgApr}% APR</span>` : ""}
        </div>
      </div>

      <div class="card">
        <div class="kpi-label">Node Sync &amp; Peers</div>
        <div class="kpi-value">${
          beacon.connected
            ? beacon.node?.isSyncing
              ? "Syncing"
              : "Synced"
            : prom.consensus?.synced === true
              ? "Synced"
              : "—"
        }</div>
        <div class="kpi-foot mono">
          <span>CL peers: ${fmtNum(prom.consensus?.peers)}</span>
          <span>·</span>
          <span>EL peers: ${fmtNum(prom.execution?.peers)}</span>
        </div>
      </div>

      <div class="card">
        <div class="kpi-label">Host Hardware</div>
        <div class="kpi-value">${
          prom.host?.diskMaxPct !== null && prom.host?.diskMaxPct !== undefined
            ? `${prom.host.diskMaxPct.toFixed(1)}% <span class="card-sub">disk</span>`
            : "—"
        }</div>
        <div class="kpi-foot mono">
          <span>CPU ${prom.host?.cpuPct !== null && prom.host?.cpuPct !== undefined ? `${prom.host.cpuPct.toFixed(0)}%` : "—"}</span>
          <span>·</span>
          <span>RAM ${prom.host?.ramPct !== null && prom.host?.ramPct !== undefined ? `${prom.host.ramPct.toFixed(0)}%` : "—"}</span>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Validator Watchlist &amp; 32-Epoch Attestation Ribbon</h2>
          <div class="card-sub">Click any validator row to open its full attestation ledger, rewards, and withdrawal profile.</div>
        </div>
        <button class="btn btn-sm" data-nav="validators">Manage Watchlist</button>
      </div>
      ${
        validators.length
          ? `${renderGroupFilterBar(validators, { showSummary: true })}
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Validator</th>
                    <th>Status</th>
                    <th>Balance / Eff.</th>
                    <th>Type</th>
                    <th>Next Sweep</th>
                    <th>Efficiency</th>
                    <th>Recent 32 Epochs</th>
                    <th>24h Delta</th>
                  </tr>
                </thead>
                <tbody>
                  ${filterValidatorsByGroup(validators, state.selectedGroup)
                    .map(
                      (v) => `
                    <tr class="clickable" data-select-val="${esc(v.index)}">
                      <td class="mono">
                        <strong>#${esc(v.index)}</strong>
                        ${v.group ? `<span class="pill group-pill" style="margin-left:6px">${esc(v.group)}</span>` : ""}
                        ${v.inSyncCommittee ? `<span class="pill sky" style="margin-left:6px">Sync</span>` : ""}
                      </td>
                      <td>${statusPill(v.status)}</td>
                      <td class="mono">${fmtEth(v.balanceEth, 4)} <span class="card-sub">/ ${fmtNum(v.effectiveBalanceEth)}</span></td>
                      <td><span class="pill ${v.withdrawalType?.code === "0x02" ? "gold" : ""}">${esc(v.withdrawalType?.code || "—")}</span></td>
                      <td>${renderNextSweepCell(v.nextSweep)}</td>
                      <td class="mono">${v.effectivenessPct !== null ? `${v.effectivenessPct.toFixed(1)}%` : "—"}</td>
                      <td>${renderAttestationRibbon(v.attestations)}</td>
                      <td class="mono">${fmtSignedEth(v.delta24hEth)}</td>
                    </tr>`,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
          : `<div class="card-sub">No validators tracked yet. Add validator indices or <code>0x</code> pubkeys under <strong>Validators</strong> and connect your read-only Beacon API (<code>:5052</code>) in <strong>Setup</strong>.</div>`
      }
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Proposals &amp; Upcoming Duties</h2>
          ${
            nextProposal
              ? `<span class="pill sky mono">Next slot #${fmtNum(nextProposal.slot)}</span>`
              : `<span class="card-sub">Current epoch</span>`
          }
        </div>
        ${
          (beacon.proposals || []).length
            ? `<div class="table-wrap">
                <table>
                  <thead>
                    <tr><th>Slot</th><th>Validator</th><th>Status</th><th>Time</th></tr>
                  </thead>
                  <tbody>
                    ${beacon.proposals
                      .slice(0, 8)
                      .map(
                        (p) => `
                      <tr>
                        <td class="mono">${fmtNum(p.slot)}</td>
                        <td class="mono">#${esc(p.validatorIndex)}</td>
                        <td><span class="pill ${p.status === "proposed" ? "green" : p.status === "scheduled" ? "sky" : "red"}">${esc(p.status)}</span></td>
                        <td class="card-sub">${fmtShortTime(p.timestamp)}</td>
                      </tr>`,
                      )
                      .join("")}
                  </tbody>
                </table>
              </div>`
            : `<div class="card-sub">No proposal duties observed yet for watched validators.</div>`
        }
      </div>

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Scrape Targets &amp; Grafana Dashboards</h2>
          <a class="btn btn-sm" href="/grafana/" target="_blank" rel="noopener">Open Grafana ↗</a>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Job</th><th>Target</th><th>Health</th><th>Latency</th></tr>
            </thead>
            <tbody>
              ${(prom.targets || [])
                .map(
                  (t) => `
                <tr>
                  <td class="mono">${esc(t.job)}</td>
                  <td class="mono card-sub">${esc(t.instance)}</td>
                  <td><span class="pill ${t.health === "up" ? "green" : "red"}">${esc(t.health.toUpperCase())}</span></td>
                  <td class="mono card-sub">${(t.lastScrapeDuration * 1000).toFixed(0)} ms</td>
                </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      </div>
    </section>

    ${renderWithdrawalsCard(beacon.withdrawals || [], {
      limit: 10,
      clickableValidators: true,
      emptyMessage: "No withdrawal sweeps observed yet for watched validators.",
      actionHtml: `<button class="btn btn-sm" data-nav="validators">Inspect Validators</button>`,
      sweepContext: beacon.withdrawalSweep || null,
      validators: filterValidatorsByGroup(validators, state.selectedGroup),
    })}
  `;
}

function renderValidatorWatchlistPills(snap) {
  const watchlist = snap.settings?.validators || [];
  const groups = snap.settings?.validatorGroups || {};
  if (!watchlist.length) return "";
  return `<div class="val-watchlist-pills">
    ${watchlist
      .map((id) => {
        const g = groups[id] || "";
        return `
      <span class="pill mono">
        ${esc(id.startsWith("0x") ? shortHex(id) : `#${id}`)}${g ? ` <span class="card-sub">· ${esc(g)}</span>` : ""}
        <button type="button" class="pill-remove" data-remove-val="${esc(id)}" title="Remove" aria-label="Remove ${esc(id)}">×</button>
      </span>`;
      })
      .join("")}
  </div>`;
}

function renderValidatorDetailRegion(snap) {
  const allValidators = snap.beacon?.validators || [];
  const withdrawals = snap.beacon?.withdrawals || [];
  const groupBar = renderGroupFilterBar(allValidators);
  const validators = filterValidatorsByGroup(allValidators, state.selectedGroup);

  if (!state.selectedValidator && validators.length > 0) {
    state.selectedValidator = validators[0].index;
  }
  const active =
    validators.find((v) => v.index === state.selectedValidator) ||
    validators[0] ||
    allValidators[0] ||
    null;

  if (!active) {
    const watchlist = snap.settings?.validators || [];
    if (watchlist.length > 0 && !snap.beacon?.configured) {
      return `
        <div class="banner gold">
          <div>
            <strong>${watchlist.length} validator${watchlist.length === 1 ? "" : "s"} in your watchlist, but Beacon API URL is not configured.</strong>
            <div class="card-sub" style="margin-top:4px">
              Set <code>BEACON_API_URL</code> in Pockets Runtime Variables or in <strong>Setup</strong> (e.g. <code>http://&lt;node-ip&gt;:3500</code> for Prysm, or <code>:5052</code> for Lighthouse, Teku, Nimbus, and Lodestar) to load balances, attestations, and withdrawal sweep estimates.
            </div>
          </div>
          <div class="form-row">
            <button class="btn btn-gold btn-sm" data-nav="setup">Open Setup</button>
          </div>
        </div>`;
    }
    if (watchlist.length > 0 && snap.beacon?.configured && !snap.beacon?.connected) {
      return `
        <div class="banner warn">
          <div>
            <strong>Waiting for Beacon API${snap.beacon?.error ? `: ${esc(snap.beacon.error)}` : "…"}</strong>
            <div class="card-sub" style="margin-top:4px">
              ${watchlist.length} validator${watchlist.length === 1 ? "" : "s"} queued in watchlist. Verify your Beacon Node REST API URL in <strong>Setup</strong>.
            </div>
          </div>
          <div class="form-row">
            <button class="btn btn-sm" data-nav="setup">Open Setup</button>
          </div>
        </div>`;
    }
    if (watchlist.length > 0 && snap.beacon?.connected) {
      return `<div class="card"><div class="card-sub">Connected to Beacon API, but none of the ${watchlist.length} watched validator ID${watchlist.length === 1 ? "" : "s"} were returned by the node. Verify the validator indices and network.</div></div>`;
    }
    return `<div class="card"><div class="card-sub">Add a validator above and configure your read-only Beacon API URL in <strong>Setup</strong> (or enable <strong>Sample Preview</strong>) to inspect per-validator metrics.</div></div>`;
  }

  const validatorWithdrawals = withdrawals.filter(
    (w) => String(w.validatorIndex) === String(active.index),
  );
  const existingGroups = getAllGroupNames(snap);

  return `${groupBar}<div class="split-view">
      <div class="card val-picker-card">
        <div class="card-header">
          <h2 class="card-title">Tracked (${validators.length})</h2>
        </div>
        <div class="val-list">
          ${validators
            .map(
              (v) => `
            <button type="button" class="val-card ${v.index === active.index ? "selected" : ""}" data-pick-val="${esc(v.index)}" aria-pressed="${v.index === active.index ? "true" : "false"}">
              <div class="val-card-top">
                <strong class="mono">#${esc(v.index)}</strong>
                ${statusPill(v.status)}
              </div>
              ${v.group ? `<div class="card-sub" style="text-align:left;margin-top:2px">${esc(v.group)}</div>` : ""}
              <div class="val-card-top val-card-meta mono">
                <span>${fmtEth(v.balanceEth, 4)}</span>
                <span>${v.effectivenessPct !== null ? `${v.effectivenessPct.toFixed(1)}%` : "—"}</span>
              </div>
            </button>`,
            )
            .join("")}
        </div>
      </div>

      <div class="val-detail-stack">
        <div class="card">
          <div class="card-header val-detail-head">
            <div class="val-detail-id">
              <h2 class="card-title mono">Validator #${esc(active.index)}</h2>
              <div class="card-sub mono val-pubkey">${esc(shortHex(active.pubkey, 16, 12))}</div>
            </div>
            <div class="val-badges">
              ${active.group ? `<span class="pill group-pill">${esc(active.group)}</span>` : ""}
              ${statusPill(active.status)}
              ${active.inSyncCommittee ? `<span class="pill sky">In Sync Committee</span>` : ""}
              <span class="pill gold">${esc(active.withdrawalType?.label || "—")}</span>
            </div>
          </div>

          <div class="val-kpis">
            <div class="val-kpi">
              <div class="kpi-label">Balance</div>
              <div class="kpi-value val-kpi-value">${fmtEth(active.balanceEth, 4)}</div>
              <div class="card-sub mono">Effective: ${fmtNum(active.effectiveBalanceEth)} ${esc(getCurrencySymbol())}</div>
            </div>
            <div class="val-kpi">
              <div class="kpi-label">Attestation Efficiency (32 ep)</div>
              <div class="kpi-value val-kpi-value">${active.effectivenessPct !== null ? `${active.effectivenessPct.toFixed(1)}%` : "—"}</div>
              <div class="card-sub mono">Consecutive misses: ${active.consecutiveMisses}</div>
            </div>
            <div class="val-kpi val-kpi-delta">
              <div class="kpi-label">24h / 7d Delta</div>
              <div class="kpi-value val-kpi-value">${fmtSignedEth(active.delta24hEth)}</div>
              <div class="card-sub mono">7d: ${fmtSignedEth(active.delta7dEth)} ${active.estimatedAprPct ? `· ~${active.estimatedAprPct}% APR` : ""}</div>
            </div>
            ${renderNextSweepKpi(active)}
          </div>

          <div class="val-spark-section">
            <div class="kpi-label val-spark-label">Balance Trajectory</div>
            ${renderSparkline(
              (active.balanceHistory || []).map((b) => ({ ts: b.ts, value: b.balanceGwei / 1e9 })),
              { color: "#22c55e" },
            )}
          </div>

          <div class="val-meta">
            <div class="card-sub">Withdrawal address: <span class="mono">${esc(shortHex(active.withdrawalAddress, 12, 8))}</span></div>
            <div class="card-sub">Activation epoch: <span class="mono">${esc(active.activationEpoch || "—")}</span></div>
          </div>
          <form class="val-group-editor" id="form-val-group" data-val-index="${esc(active.index)}" data-val-pubkey="${esc(active.pubkey || "")}">
            <span class="card-sub">Group:</span>
            <input type="text" id="input-val-group" list="val-group-options" maxlength="40" value="${esc(active.group || "")}" placeholder="e.g. Home NUC" />
            <button class="btn btn-sm" type="submit">Save Group</button>
            ${active.group ? `<button class="btn btn-sm btn-subtle" type="button" id="btn-clear-val-group">Clear</button>` : ""}
          </form>
          <datalist id="val-group-options">
            ${existingGroups.map((g) => `<option value="${esc(g)}"></option>`).join("")}
          </datalist>
        </div>

        <div class="card">
          <div class="card-header val-ledger-head">
            <h2 class="card-title">Attestation Epoch Ledger</h2>
            ${renderAttestationRibbon(active.attestations)}
          </div>
          ${
            (active.attestations || []).length
              ? `<div class="table-wrap">
                  <table>
                    <thead>
                      <tr><th>Epoch</th><th>Outcome</th><th>Source</th><th>Target</th><th>Head</th><th>Efficiency</th><th>Reward</th></tr>
                    </thead>
                    <tbody>
                      ${[...active.attestations]
                        .reverse()
                        .slice(0, 16)
                        .map(
                          (a) => {
                            const eff = computeEpochEfficiencyClient(a);
                            const pillClass =
                              a.status === "optimal"
                                ? "green"
                                : a.status === "suboptimal"
                                  ? "amber"
                                  : a.status === "leak"
                                    ? "sky"
                                    : a.status === "unknown"
                                      ? ""
                                      : "red";
                            return `
                        <tr>
                          <td class="mono">${fmtNum(a.epoch)}</td>
                          <td><span class="pill ${pillClass}">${esc(a.status)}</span></td>
                          <td>${formatVoteMark(a.sourceHit)}</td>
                          <td>${formatVoteMark(a.targetHit)}</td>
                          <td>${formatVoteMark(a.headHit)}</td>
                          <td class="mono">${eff !== null ? `${eff.toFixed(1)}%` : "—"}</td>
                          <td class="mono">${fmtNum(a.rewardGwei)} Gwei</td>
                        </tr>`;
                          },
                        )
                        .join("")}
                    </tbody>
                  </table>
                </div>`
              : `<div class="card-sub">Waiting for completed epoch attestation rewards from your Beacon API.</div>`
          }
        </div>

        ${renderWithdrawalsCard(validatorWithdrawals, {
          limit: 10,
          emptyMessage: `No withdrawal sweeps recorded yet for validator #${active.index}.`,
          sweepContext: snap.beacon?.withdrawalSweep || null,
          validator: active,
        })}
      </div>
    </div>`;
}

function renderValidators(snap) {
  const existingGroups = getAllGroupNames(snap);
  return `
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Validator Watchlist</h2>
          <div class="card-sub">Track validator indices or <code>0x</code> pubkeys — enter one or paste multiple separated by commas, spaces, or newlines (stored locally in PocketWatch).</div>
        </div>
      </div>
      <form id="form-add-val" class="form-row val-add-form">
        <div class="field">
          <input type="text" id="input-add-val" placeholder="e.g. 482910, 482911, 482912 or 0x... pubkeys" required />
        </div>
        <div class="field val-group-field">
          <input type="text" id="input-add-val-group" list="val-add-group-options" maxlength="40" placeholder="Group (optional)" />
          <datalist id="val-add-group-options">
            ${existingGroups.map((g) => `<option value="${esc(g)}"></option>`).join("")}
          </datalist>
        </div>
        <button class="btn btn-gold" type="submit">Add Validators</button>
      </form>
      <div id="val-watchlist-pills">${renderValidatorWatchlistPills(snap)}</div>
    </section>

    <div id="val-detail-region">${renderValidatorDetailRegion(snap)}</div>
  `;
}

// Split a formatted value like "11.4 GB" or "26.4%" into a number with a smaller unit.
function withUnit(text) {
  const s = String(text ?? "—");
  const m = s.match(/^(.*\d)\s*([^\d\s].*)$/);
  return m ? `${esc(m[1])}<small class="kpi-unit">${esc(m[2])}</small>` : esc(s);
}

const STATUS_RANK = { none: 0, ok: 1, warn: 2, err: 3 };

function statusDot(level, label) {
  return `<span class="status-dot ${level}" role="img" aria-label="${esc(label)}" title="${esc(label)}"></span>`;
}

function nodeKpi(label, valueHtml, hint = "", valueClass = "") {
  return `
    <div class="nkpi">
      <div class="kpi-label">${label}</div>
      <div class="nkpi-val ${valueClass}">${valueHtml}</div>
      ${hint ? `<div class="nkpi-hint mono">${hint}</div>` : ""}
    </div>`;
}

function clientIdentity(rawVersion, update, hint = "") {
  const raw = String(rawVersion || update?.rawVersion || "").trim();
  const parts = raw.split("/").filter(Boolean);
  const name = update?.displayName || (parts.length > 1 ? parts[0] : "") || hint || "";
  let ver = update?.currentVersion || (parts.length > 1 ? parts[1] : parts[0]) || "";
  if (/^\d/.test(ver)) ver = `v${ver}`;
  return { name, versionText: [name, ver].filter(Boolean).join(" "), raw };
}

function renderUpdateStatus(update) {
  if (!update || !update.latestVersion) return "";
  if (update.updateAvailable) {
    return `<a class="node-update-link" href="${esc(update.releaseUrl)}" target="_blank" rel="noopener" title="New stable release available on GitHub">${esc(update.latestVersion)} available ↗</a>`;
  }
  return `<span class="card-sub" title="Running latest stable release (${esc(update.latestVersion)})">✓ Up to date</span>`;
}

function renderNodeCardHead({ title, client = "", level = "none", label = "Unknown", issues = [], href, aside = "" }) {
  return `
    <div class="card-header node-card-head">
      <div class="node-card-title">
        ${statusDot(level, label)}
        <h2 class="card-title">${title}</h2>
        ${client ? `<span class="node-client">${esc(client)}</span>` : ""}
        ${issues.join("")}
      </div>
      <div class="node-card-aside">
        ${aside}
        <a class="node-grafana-link" href="${href}" target="_blank" rel="noopener">Grafana ↗</a>
      </div>
    </div>`;
}

function renderNodeCardFoot(identity, update) {
  if (!identity.versionText && !update) return "";
  return `
    <div class="node-card-foot">
      <span class="card-sub mono" title="${esc(identity.raw)}">${esc(identity.versionText || "—")}</span>
      ${renderUpdateStatus(update)}
    </div>`;
}

function renderNode(snap) {
  const prom = snap.prometheus || {};
  const beacon = snap.beacon || {};
  const updates = snap.updates || {};
  const el = prom.execution || {};
  const cl = prom.consensus || {};
  const vc = prom.validatorClient || {};
  const mev = prom.mevBoost || {};
  const host = prom.host || {};
  const isNum = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
  const sep = '<span class="dot-sep" aria-hidden="true">·</span>';

  // ---- Execution status: healthy = dot only; problems also get a text pill ----
  let elLevel = "none";
  let elLabel = "No data";
  const elIssues = [];
  if (beacon.node?.elOffline) {
    elLevel = "err";
    elLabel = "EL offline";
    elIssues.push(`<span class="pill red">EL Offline</span>`);
  } else if (el.up === true) {
    elLevel = "ok";
    elLabel = "Up";
  } else if (el.up === false) {
    elLevel = "err";
    elLabel = "Down";
    elIssues.push(`<span class="pill red">Down</span>`);
  }

  // ---- Consensus status ----
  let clLevel = "none";
  let clLabel = "No data";
  const clIssues = [];
  const bumpCl = (level, label, pill) => {
    if (STATUS_RANK[level] > STATUS_RANK[clLevel]) {
      clLevel = level;
      clLabel = label;
    }
    if (pill) clIssues.push(pill);
  };
  if (beacon.connected) {
    if (beacon.node?.isSyncing) bumpCl("warn", "Syncing", `<span class="pill amber">Syncing</span>`);
    else bumpCl("ok", "Synced");
    if (beacon.node?.isOptimistic) bumpCl("warn", "Optimistic", `<span class="pill amber">Optimistic</span>`);
    if (beacon.node?.elOffline) bumpCl("err", "EL offline", `<span class="pill red">EL Offline</span>`);
  } else if (cl.synced === true) {
    bumpCl("ok", "Synced");
  } else if (cl.synced === false) {
    bumpCl("warn", "Syncing", `<span class="pill amber">Syncing</span>`);
  } else if (cl.up === false) {
    bumpCl("err", "Down", `<span class="pill red">Down</span>`);
  }

  const headSlot = beacon.node?.headSlot ?? cl.headSlot;
  const slotLag = beacon.node?.syncDistance ?? cl.slotLag;
  const finalizedEpoch = beacon.finality?.finalizedEpoch ?? cl.finalizedEpoch;
  const finalityGap = beacon.finality?.gap ?? null;

  const elId = clientIdentity(el.version, updates.execution, el.clientHint);
  const clRawVersion =
    beacon.node?.version && beacon.node.version !== "Unknown" ? beacon.node.version : cl.version;
  const clId = clientIdentity(clRawVersion, updates.consensus, cl.clientHint);

  // ---- Sidecars as KPI cells ----
  let vcCell;
  if (vc.up === true) {
    vcCell = isNum(vc.activeValidators)
      ? nodeKpi("Validator client", `${fmtNum(vc.activeValidators)}<small class="kpi-unit">active</small>`, vc.memoryBytes ? fmtBytes(vc.memoryBytes) : "")
      : nodeKpi("Validator client", "Up", vc.memoryBytes ? fmtBytes(vc.memoryBytes) : "", "text-ok");
  } else if (vc.up === false) {
    vcCell = nodeKpi("Validator client", "Down", "", "text-err");
  } else {
    vcCell = nodeKpi("Validator client", "—", "Not monitored");
  }

  let mevCell;
  if (mev.up === true) mevCell = nodeKpi("MEV-Boost", "Up", mev.memoryBytes ? fmtBytes(mev.memoryBytes) : "", "text-ok");
  else if (mev.up === false) mevCell = nodeKpi("MEV-Boost", "Down", "", "text-err");
  else mevCell = nodeKpi("MEV-Boost", "—", "Not monitored");

  // ---- Host health ----
  const warnPct = Number(snap.settings?.rules?.diskWarningPct ?? 85);
  const critPct = Math.max(90, warnPct);
  const filesystems = host.filesystems || [];
  const hasHost =
    isNum(host.cpuPct) || isNum(host.ramPct) || isNum(host.uptimeSec) || filesystems.length > 0;
  const highDrift = isNum(host.clockOffsetSec) && Math.abs(host.clockOffsetSec) >= 0.25;
  const tempWarn = (t) => (t.label === "NVMe" ? t.celsius >= 70 : t.celsius >= 85);

  let hostLevel = hasHost ? "ok" : "none";
  const hostReasons = [];
  const bumpHost = (level, reason) => {
    if (STATUS_RANK[level] > STATUS_RANK[hostLevel]) hostLevel = level;
    hostReasons.push({ level, reason });
  };
  if (hasHost) {
    if (host.clockSynced === false) bumpHost("err", "Clock unsynced");
    else if (highDrift) bumpHost("warn", "Clock drift");
    filesystems.forEach((f) => {
      if (f.usedPct >= critPct) bumpHost("err", `${f.mountpoint} ${f.usedPct.toFixed(0)}% full`);
      else if (f.usedPct >= warnPct) bumpHost("warn", `${f.mountpoint} ${f.usedPct.toFixed(0)}% full`);
    });
    (host.temps || []).filter(tempWarn).forEach((t) => bumpHost("warn", `${t.label} hot`));
  }
  const hostLabel = !hasHost ? "No data" : hostReasons.length ? hostReasons.map((r) => r.reason).join(", ") : "Healthy";
  const hostIssues = hostReasons
    .slice(0, 2)
    .map((r) => `<span class="pill ${r.level === "err" ? "red" : "amber"}">${esc(r.reason)}</span>`);

  // ---- Host metric values ----
  const pct = (v) => (isNum(v) ? withUnit(`${Number(v).toFixed(1)}%`) : "—");

  const nowrap = (text) => `<span class="nowrap">${text}</span>`;

  const cpuHint = [
    isNum(host.cpuIowaitPct) ? nowrap(`${host.cpuIowaitPct.toFixed(1)}% iowait`) : null,
    host.cpuCores ? nowrap(`${fmtNum(host.cpuCores)} cores`) : null,
  ].filter(Boolean).join(sep);

  const ramHint = [
    isNum(host.ramUsedBytes) && isNum(host.ramTotalBytes) ? nowrap(`${fmtBytes(host.ramUsedBytes)} / ${fmtBytes(host.ramTotalBytes)}`) : null,
    host.swapTotalBytes > 0 && host.swapUsedBytes > 0 ? nowrap(`swap ${fmtBytes(host.swapUsedBytes)}`) : null,
  ].filter(Boolean).join(sep);

  const diskVal =
    isNum(host.diskReadIops) || isNum(host.diskWriteIops)
      ? `${fmtNum(host.diskReadIops, 0)} / ${fmtNum(host.diskWriteIops, 0)}<small class="kpi-unit">IOPS</small>`
      : "—";
  const diskHint =
    isNum(host.diskReadBps) || isNum(host.diskWriteBps)
      ? `${nowrap(`${fmtByteRate(host.diskReadBps)} r`)}${sep}${nowrap(`${fmtByteRate(host.diskWriteBps)} w`)}`
      : "";

  let netVal = "—";
  if (isNum(host.netRxBps) || isNum(host.netTxBps)) {
    const [rxN, rxU] = fmtBps(host.netRxBps).split(" ");
    const [txN, txU] = fmtBps(host.netTxBps).split(" ");
    netVal =
      rxU && rxU === txU
        ? `${esc(rxN)}↓ ${esc(txN)}↑<small class="kpi-unit">${esc(rxU)}</small>`
        : `${withUnit(fmtBps(host.netRxBps))}↓ ${withUnit(fmtBps(host.netTxBps))}↑`;
  }
  const netHint = host.projectedMonthlyBytes ? `~${fmtBytes(host.projectedMonthlyBytes)}/mo est.` : "RX / TX";

  const hostMetric = (label, valueHtml, hint, sparkHtml) => `
    <div class="host-metric">
      ${nodeKpi(label, valueHtml, hint)}
      <div class="host-spark">${sparkHtml}</div>
    </div>`;

  const loadStr = isNum(host.load1)
    ? `${host.load1.toFixed(2)} <span class="card-sub">/</span> ${isNum(host.load5) ? host.load5.toFixed(2) : "—"} <span class="card-sub">/</span> ${isNum(host.load15) ? host.load15.toFixed(2) : "—"}`
    : "—";

  const tempStr = (host.temps || [])
    .map((t) => `<span class="${tempWarn(t) ? "text-warn" : ""}">${esc(t.label)} ${fmtTemp(t.celsius)}</span>`)
    .join(sep);

  let clockStr = "—";
  if (host.clockSynced === false) clockStr = `<span class="text-err">Unsynced</span>`;
  else if (host.clockSynced === true || isNum(host.clockOffsetSec)) {
    const off = fmtClockOffset(host.clockOffsetSec);
    clockStr = `<span class="${highDrift ? "text-warn" : ""}">${esc(off || "—")}</span>${host.clockSynced === true ? ` <span class="card-sub">· synced</span>` : ""}`;
  }

  const fsRows = filesystems
    .map((f) => {
      const used = Math.min(100, Math.max(0, f.usedPct));
      const fill = f.usedPct >= critPct ? "red" : f.usedPct >= warnPct ? "amber" : "";
      const meta = [
        isNum(f.availBytes) && isNum(f.sizeBytes) ? `${fmtBytes(f.availBytes)} free of ${fmtBytes(f.sizeBytes)}` : null,
        isNum(f.daysUntilFull) ? `~${fmtNum(f.daysUntilFull)}d runway` : null,
      ].filter(Boolean).join(sep);
      const device = String(f.device || "").replace(/^\/dev\//, "");
      return `
        <div class="fs-row">
          <div class="fs-meta">
            <span class="mono">${esc(f.mountpoint)} <span class="card-sub" title="${esc(f.device)}">${esc(device)}</span></span>
            <span class="mono">${f.usedPct.toFixed(1)}%</span>
          </div>
          <div class="bar-track fs-track">
            <div class="bar-fill ${fill}" style="width:${used.toFixed(1)}%"></div>
            <span class="fs-threshold" style="left:${Math.min(100, warnPct)}%" title="Alert at ${warnPct}%"></span>
          </div>
          ${meta ? `<div class="card-sub mono fs-sub">${meta}</div>` : ""}
        </div>`;
    })
    .join("");

  const hostBody = hasHost
    ? `
      <div class="host-metrics">
        ${hostMetric("CPU", pct(host.cpuPct), cpuHint, renderSparkline(host.cpuSparkline, { color: "#e5a93b", min: 0, max: 100 }))}
        ${hostMetric("Memory", pct(host.ramPct), ramHint, renderSparkline(host.ramSparkline, { color: "#38bdf8", min: 0, max: 100 }))}
        ${hostMetric("Disk I/O", diskVal, diskHint, renderSparkline(host.diskIopsSparkline, { color: "#a78bfa", min: 0 }))}
        ${hostMetric("Network", netVal, netHint, renderSparkline(host.netSparkline, { color: "#22c55e", min: 0 }))}
      </div>
      <div class="host-lower">
        <div>
          <div class="host-section-label">Filesystems <span class="host-section-note">· alert at ${esc(warnPct)}%</span></div>
          ${fsRows || `<div class="card-sub">No filesystems reported.</div>`}
        </div>
        <div class="host-system">
          <div class="host-section-label">System</div>
          <dl class="host-dl">
            <dt>Load 1 / 5 / 15</dt><dd class="mono">${loadStr}</dd>
            <dt>Uptime</dt><dd class="mono">${fmtDuration(host.uptimeSec)}</dd>
            <dt>Temperatures</dt><dd class="mono">${tempStr || "—"}</dd>
            <dt>Clock offset</dt><dd class="mono">${clockStr}</dd>
          </dl>
        </div>
      </div>`
    : `<div class="card-sub">Configure <code>NODE_EXPORTER_URL</code> in Pockets Runtime variables to monitor host CPU, RAM, NVMe storage, and network I/O.</div>`;

  return `
    <section class="grid-2 node-clients">
      <div class="card node-card">
        ${renderNodeCardHead({
          title: "Execution",
          client: elId.name,
          level: elLevel,
          label: elLabel,
          issues: elIssues,
          href: "/grafana/d/pocketwatch-execution",
        })}
        <div class="node-kpis">
          ${nodeKpi("Head block", fmtNum(el.headBlock))}
          ${nodeKpi("Block rate", isNum(el.blocksPerMin) ? `${el.blocksPerMin.toFixed(1)}<small class="kpi-unit">/min</small>` : "—")}
          ${nodeKpi("Peers", fmtNum(el.peers))}
          ${nodeKpi("Exec latency p95", withUnit(fmtLatency(el.blockExecSec)))}
          ${nodeKpi("TxPool", fmtNum(el.txPoolPending), isNum(el.txPoolQueued) ? `${fmtNum(el.txPoolQueued)} queued` : "")}
          ${nodeKpi("Memory", withUnit(fmtBytes(el.memoryBytes)))}
        </div>
        ${renderNodeCardFoot(elId, updates.execution)}
      </div>

      <div class="card node-card">
        ${renderNodeCardHead({
          title: "Consensus",
          client: clId.name,
          level: clLevel,
          label: clLabel,
          issues: clIssues,
          href: "/grafana/d/pocketwatch-validator-consensus",
        })}
        <div class="node-kpis">
          ${nodeKpi(
            "Head slot",
            fmtNum(headSlot),
            isNum(slotLag) ? (slotLag === 0 ? "0 behind" : `${fmtNum(slotLag)} slot${slotLag === 1 ? "" : "s"} behind`) : "",
          )}
          ${nodeKpi("Finalized epoch", fmtNum(finalizedEpoch), finalityGap !== null ? `gap ${esc(finalityGap)}` : "")}
          ${nodeKpi("Peers", fmtNum(cl.peers))}
          ${nodeKpi("Memory", withUnit(fmtBytes(cl.memoryBytes)))}
          ${vcCell}
          ${mevCell}
        </div>
        ${renderNodeCardFoot(clId, updates.consensus)}
      </div>
    </section>

    <section class="card node-card host-card">
      ${renderNodeCardHead({
        title: "Host",
        level: hostLevel,
        label: hostLabel,
        issues: hostIssues,
        href: "/grafana/d/pocketwatch-host-system",
        aside: hasHost ? `<span class="card-sub">Last 1h</span>` : "",
      })}
      ${hostBody}
    </section>
  `;
}

function renderChannelBadge(configured, preview) {
  if (!configured) return "";
  return preview
    ? `<span class="pill green">Configured (${esc(preview)})</span>`
    : `<span class="pill green">Configured</span>`;
}

function renderHeartbeatBadge(channels = {}, heartbeat = {}) {
  if (!channels.heartbeatConfigured && !heartbeat?.configured) return "";
  if (heartbeat?.ok === true && heartbeat.lastPingAt) {
    const age = fmtElapsedShort(Math.max(0, Date.now() - Date.parse(heartbeat.lastPingAt)));
    return `<span class="pill green" title="Last heartbeat succeeded (${esc(channels.heartbeatPreview || "")})">Healthy · ${esc(age)} ago</span>`;
  }
  if (heartbeat?.ok === false) {
    return `<span class="pill red" title="${esc(heartbeat.lastError || "Heartbeat failed")}">Failed (${esc(heartbeat.lastError || "error")})</span>`;
  }
  return renderChannelBadge(true, channels.heartbeatPreview);
}

function renderAlertsLive(snap) {
  const active = snap.alerts?.active || [];
  const unackedCount = active.filter((a) => !a.acknowledged).length;
  const incidents = snap.alerts?.incidents || [];

  return `
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Active Alerts (${active.length})</h2>
          ${
            unackedCount > 0
              ? `<button class="btn btn-sm" id="btn-ack-alerts">Acknowledge All</button>`
              : active.length > 0
                ? `<span class="pill">All Acknowledged</span>`
                : ""
          }
        </div>
        ${
          active.length
            ? active
                .map(
                  (a) => `
                <div class="rule-row">
                  <div>
                    <div style="display:flex;align-items:center;gap:8px;margin-bottom:3px;flex-wrap:wrap">
                      ${severityPill(a.severity)}
                      ${a.acknowledged ? `<span class="pill">Acknowledged</span>` : ""}
                      ${a.pendingRetryChannels?.length ? `<span class="pill amber" title="${esc(a.lastDeliveryError || "Delivery failed; retry scheduled")}">Retry Pending</span>` : ""}
                      <strong>${esc(a.title)}</strong>
                    </div>
                    <div class="card-sub">${esc(a.message)}</div>
                    ${a.pendingRetryChannels?.length && a.lastDeliveryError ? `<div class="card-sub" style="color:var(--amber);margin-top:3px">Delivery retry pending (${esc(a.lastDeliveryError)})</div>` : ""}
                  </div>
                  <div class="card-sub mono">${fmtShortTime(a.triggeredAt)}</div>
                </div>`,
                )
                .join("")
            : `<div class="card-sub">All monitored validator and node conditions are currently healthy.</div>`
        }
      </div>

      <div class="card">
        <div class="card-header">
          <h2 class="card-title">Incident Log</h2>
          ${incidents.length ? `<button class="btn btn-sm btn-subtle" id="btn-clear-incidents">Clear</button>` : ""}
        </div>
        ${
          incidents.length
            ? `<div class="table-wrap">
                <table>
                  <thead><tr><th>Severity</th><th>Event</th><th>Time</th></tr></thead>
                  <tbody>
                    ${incidents
                      .slice(0, 15)
                      .map(
                        (ev) => `
                      <tr>
                        <td>${severityPill(ev.severity)}</td>
                        <td style="white-space:normal">${esc(ev.title)}</td>
                        <td class="card-sub mono">${fmtShortTime(ev.timestamp)}</td>
                      </tr>`,
                      )
                      .join("")}
                  </tbody>
                </table>
              </div>`
            : `<div class="card-sub">No alert incidents recorded yet.</div>`
        }
      </div>
  `;
}

function renderAlerts(snap) {
  const rules = snap.settings?.rules || {};
  const channels = snap.settings?.channels || {};

  return `
    <section id="alerts-live-section" class="grid-2">
      ${renderAlertsLive(snap)}
    </section>

    <section class="grid-2">
      <form class="card" id="form-rules">
        <div class="card-header">
          <h2 class="card-title">Alert Rules &amp; Thresholds</h2>
          <button class="btn btn-gold btn-sm" type="submit">Save Rules</button>
        </div>

        <div class="rule-row">
          <label class="rule-check"><input type="checkbox" name="nodeUnreachableEnabled" ${rules.nodeUnreachableEnabled ? "checked" : ""}/> Beacon / Prometheus unreachable (polls)</label>
          <input class="rule-num" type="number" name="nodeUnreachablePolls" min="1" max="20" value="${esc(rules.nodeUnreachablePolls ?? 3)}" />
        </div>
        <div class="rule-row">
          <label class="rule-check"><input type="checkbox" name="missedAttestationsEnabled" ${rules.missedAttestationsEnabled ? "checked" : ""}/> Consecutive missed attestations</label>
          <input class="rule-num" type="number" name="missedAttestationsStreak" min="1" max="32" value="${esc(rules.missedAttestationsStreak ?? 2)}" />
        </div>
        <div class="rule-row">
          <label class="rule-check"><input type="checkbox" name="missedProposalEnabled" ${rules.missedProposalEnabled ? "checked" : ""}/> Missed block proposal</label>
          <span class="card-sub">Immediate</span>
        </div>
        <div class="rule-row">
          <label class="rule-check"><input type="checkbox" name="syncCommitteeEnabled" ${rules.syncCommitteeEnabled ? "checked" : ""}/> Sync committee assignment</label>
          <span class="card-sub">Notify once / period</span>
        </div>
        <div class="rule-row">
          <label class="rule-check"><input type="checkbox" name="targetDownEnabled" ${rules.targetDownEnabled ? "checked" : ""}/> Prometheus scrape target down</label>
          <span class="card-sub">Critical</span>
        </div>
        <div class="rule-row">
          <label class="rule-check"><input type="checkbox" name="nodeSyncingEnabled" ${rules.nodeSyncingEnabled ? "checked" : ""}/> Beacon node syncing / EL offline</label>
          <span class="card-sub">&gt; 4 slots</span>
        </div>
        <div class="rule-row">
          <label class="rule-check"><input type="checkbox" name="highDiskEnabled" ${rules.highDiskEnabled ? "checked" : ""}/> Host NVMe disk usage (%)</label>
          <input class="rule-num" type="number" name="diskWarningPct" min="50" max="99" value="${esc(rules.diskWarningPct ?? 85)}" />
        </div>
        <div class="rule-row">
          <label class="rule-check"><input type="checkbox" name="lowPeersEnabled" ${rules.lowPeersEnabled ? "checked" : ""}/> Minimum consensus / execution peers</label>
          <div style="display:flex;gap:6px">
            <input class="rule-num" type="number" name="minConsensusPeers" min="1" max="200" value="${esc(rules.minConsensusPeers ?? 10)}" title="Min CL peers" />
            <input class="rule-num" type="number" name="minExecutionPeers" min="1" max="200" value="${esc(rules.minExecutionPeers ?? 5)}" title="Min EL peers" />
          </div>
        </div>
        <div class="rule-row">
          <label class="rule-check"><input type="checkbox" name="finalityDelayEnabled" ${rules.finalityDelayEnabled ? "checked" : ""}/> Finality gap threshold (epochs)</label>
          <input class="rule-num" type="number" name="maxFinalityGap" min="1" max="32" value="${esc(rules.maxFinalityGap ?? 2)}" />
        </div>
        <div class="rule-row">
          <label class="rule-check"><input type="checkbox" name="clientUpdateEnabled" ${rules.clientUpdateEnabled ? "checked" : ""}/> Client software updates (GitHub check)</label>
          <span class="card-sub">Notify once / release</span>
        </div>
        <div class="rule-row">
          <span class="card-sub">Repeat cooldown (minutes)</span>
          <input class="rule-num" type="number" name="cooldownMinutes" min="1" max="1440" value="${esc(rules.cooldownMinutes ?? 30)}" />
        </div>
        <div class="rule-row">
          <span class="card-sub">Heartbeat ping interval (minutes)</span>
          <input class="rule-num" type="number" name="heartbeatIntervalMinutes" min="1" max="1440" value="${esc(rules.heartbeatIntervalMinutes ?? 5)}" />
        </div>
      </form>

      <form class="card" id="form-channels">
        <div class="card-header">
          <h2 class="card-title">Notification Channels</h2>
          <div class="form-row">
            <button class="btn btn-sm" type="button" id="btn-test-alert">Send Test</button>
            <button class="btn btn-gold btn-sm" type="submit">Save Channels</button>
          </div>
        </div>
        <div class="card-sub" style="margin-bottom:12px">
          Prefer Pockets secret <code>Runtime variables</code> (<code>ALERT_WEBHOOK_URL</code>, <code>NTFY_URL</code>, <code>TELEGRAM_BOT_TOKEN</code>, <code>HEARTBEAT_URL</code>) to keep credentials out of <code>/data/state.json</code> backups. Values entered here are saved in <code>/data/state.json</code> and masked in the UI.
        </div>

        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="field">
            <label>Discord or Generic Webhook URL <span id="badge-webhook">${renderChannelBadge(channels.webhookConfigured, channels.webhookPreview)}</span></label>
            <input type="url" name="webhookUrl" placeholder="https://discord.com/api/webhooks/..." autocomplete="off" />
          </div>
          <div class="field">
            <label>ntfy Topic URL <span id="badge-ntfy">${renderChannelBadge(channels.ntfyConfigured, channels.ntfyPreview)}</span></label>
            <input type="url" name="ntfyUrl" placeholder="https://ntfy.sh/your-private-topic" autocomplete="off" />
          </div>
          <div class="form-row">
            <div class="field">
              <label>Telegram Bot Token <span id="badge-telegram">${renderChannelBadge(channels.telegramConfigured)}</span></label>
              <input type="password" name="telegramBotToken" placeholder="123456:ABC-DEF..." autocomplete="off" />
            </div>
            <div class="field">
              <label>Telegram Chat ID</label>
              <input type="text" name="telegramChatId" value="${esc(channels.telegramChatId || "")}" placeholder="-1001234567890" />
            </div>
          </div>
          <div class="field">
            <label>Dead-Man's-Switch Heartbeat URL <span id="badge-heartbeat">${renderHeartbeatBadge(channels, snap.heartbeat)}</span></label>
            <div class="form-row">
              <input type="url" name="heartbeatUrl" placeholder="https://hc-ping.com/... or Uptime Kuma push URL" autocomplete="off" />
              <button class="btn btn-sm" type="button" id="btn-test-heartbeat">Ping Now</button>
            </div>
            <div class="card-sub" style="margin-top:4px">Pinged periodically while PocketWatch is alive so an external monitor alerts you if this host goes offline.</div>
          </div>
        </div>
      </form>
    </section>
  `;
}

function renderSetup(snap) {
  const settings = snap.settings || {};

  return `
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Beacon Node REST API Connection (Read-Only)</h2>
          <div class="card-sub">Powers per-validator attestation ribbons, duties, sync committees, balances, and withdrawals. Never enter Keymanager (<code>5062</code>) or Engine API (<code>8551</code>).</div>
        </div>
      </div>
      <form id="form-beacon-url" class="form-row">
        <div class="field">
          <label>Beacon REST API URL (e.g. <code>http://100.64.0.10:5052</code>)</label>
          <input type="url" id="input-beacon-url" value="${esc(settings.beaconApiUrl || "")}" placeholder="http://100.64.0.10:5052" />
        </div>
        <div style="display:flex;align-items:flex-end;gap:8px">
          <button class="btn btn-gold" type="submit">Save &amp; Connect</button>
        </div>
      </form>
    </section>

    <section class="card">
      <div class="card-header">
        <h2 class="card-title">Safe Read-Only Client Flags (Bind to Tailscale or LAN IP Only)</h2>
      </div>
      <div class="grid-2">
        <div>
          <div class="kpi-label" style="margin-bottom:6px">Execution Clients (EL_METRICS_URL)</div>
          <div class="code-block">Geth:       --metrics --metrics.addr &lt;IP&gt; --metrics.port 6060
            → http://&lt;IP&gt;:6060/debug/metrics/prometheus

Reth:       --metrics &lt;IP&gt;:9001
            → http://&lt;IP&gt;:9001/metrics

Nethermind: --Metrics.Enabled true --Metrics.ExposeHost &lt;IP&gt; --Metrics.ExposePort 6060
            → http://&lt;IP&gt;:6060/metrics

Besu:       --metrics-enabled --metrics-host=&lt;IP&gt; --metrics-port=9545
            → http://&lt;IP&gt;:9545/metrics</div>
        </div>
        <div>
          <div class="kpi-label" style="margin-bottom:6px">Consensus &amp; Beacon API (CL_METRICS_URL / BEACON_API_URL)</div>
          <div class="code-block">Lighthouse: --metrics --metrics-address &lt;IP&gt; --metrics-port 5054
            --http --http-address &lt;IP&gt; --http-port 5052

Prysm:      --monitoring-host &lt;IP&gt; --monitoring-port 8080
            --grpc-gateway-host &lt;IP&gt; --grpc-gateway-port 3500

Teku:       --metrics-enabled=true --metrics-interface=&lt;IP&gt; --metrics-port=8008
            --rest-api-enabled=true --rest-api-interface=&lt;IP&gt; --rest-api-port=5051

Nimbus:     --metrics --metrics-address=&lt;IP&gt; --metrics-port=8008
            --rest --rest-address=&lt;IP&gt; --rest-port=5052

Lodestar:   --metrics --metrics.address &lt;IP&gt; --metrics.port 8008
            --rest --rest.address &lt;IP&gt; --rest.port 9596

Host:       node_exporter --web.listen-address=&lt;IP&gt;:9100</div>
        </div>
      </div>
    </section>
  `;
}

function scrollSelectedValidatorIntoView() {
  const list = $("#val-detail-region .val-list");
  const selected = list?.querySelector(".val-card.selected");
  if (!list || !selected) return;
  if (list.scrollWidth > list.clientWidth) {
    selected.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

function updateValidatorsInPlace(snap) {
  const pillsEl = $("#val-watchlist-pills");
  const detailEl = $("#val-detail-region");
  if (!pillsEl || !detailEl) return false;
  pillsEl.innerHTML = renderValidatorWatchlistPills(snap);
  const editingGroup =
    detailEl.contains(document.activeElement) && document.activeElement?.id === "input-val-group";
  if (!editingGroup) {
    const prevList = detailEl.querySelector(".val-list");
    const prevScrollLeft = prevList ? prevList.scrollLeft : 0;
    detailEl.innerHTML = renderValidatorDetailRegion(snap);
    const nextList = detailEl.querySelector(".val-list");
    if (nextList && prevScrollLeft > 0) {
      nextList.scrollLeft = prevScrollLeft;
    }
  }
  bindValidatorDynamicHandlers();
  return true;
}

function updateAlertsInPlace(snap) {
  const liveEl = $("#alerts-live-section");
  if (!liveEl) return false;
  liveEl.innerHTML = renderAlertsLive(snap);
  bindAlertsLiveHandlers();

  const channels = snap.settings?.channels || {};
  const webhookBadge = $("#badge-webhook");
  const ntfyBadge = $("#badge-ntfy");
  const telegramBadge = $("#badge-telegram");
  const heartbeatBadge = $("#badge-heartbeat");
  if (webhookBadge) webhookBadge.innerHTML = renderChannelBadge(channels.webhookConfigured, channels.webhookPreview);
  if (ntfyBadge) ntfyBadge.innerHTML = renderChannelBadge(channels.ntfyConfigured, channels.ntfyPreview);
  if (telegramBadge) telegramBadge.innerHTML = renderChannelBadge(channels.telegramConfigured);
  if (heartbeatBadge) heartbeatBadge.innerHTML = renderHeartbeatBadge(channels, snap.heartbeat);

  formDrafts.syncFormValues($("#form-rules"), snap.settings?.rules || {}, {
    activeElement: document.activeElement,
  });
  formDrafts.syncFormValues(
    $("#form-channels"),
    { telegramChatId: channels.telegramChatId || "" },
    {
      activeElement: document.activeElement,
      skipKeys: ["webhookUrl", "ntfyUrl", "telegramBotToken", "heartbeatUrl"],
    },
  );
  return true;
}

function updateSetupInPlace(snap) {
  const form = $("#form-beacon-url");
  if (!form) return false;
  formDrafts.syncFormValues(
    form,
    { "input-beacon-url": snap.settings?.beaconApiUrl || "" },
    { activeElement: document.activeElement },
  );
  return true;
}

function render() {
  if (!state.snapshot) return;
  updateTopBar(state.snapshot);
  updateStaleBanner();

  const main = $("#main-content");
  if (main.dataset.renderedView === state.view) {
    if (state.view === "validators" && updateValidatorsInPlace(state.snapshot)) return;
    if (state.view === "alerts" && updateAlertsInPlace(state.snapshot)) return;
    if (state.view === "setup" && updateSetupInPlace(state.snapshot)) return;
  }

  if (state.view === "cockpit") main.innerHTML = renderCockpit(state.snapshot);
  else if (state.view === "validators") main.innerHTML = renderValidators(state.snapshot);
  else if (state.view === "node") main.innerHTML = renderNode(state.snapshot);
  else if (state.view === "alerts") main.innerHTML = renderAlerts(state.snapshot);
  else if (state.view === "setup") main.innerHTML = renderSetup(state.snapshot);

  main.dataset.renderedView = state.view;
  bindViewHandlers();
  formDrafts.restoreWithin(main);
  if (state.view === "validators") scrollSelectedValidatorIntoView();
}

function setView(view) {
  state.view = view;
  $("#hdr-title").textContent = VIEW_TITLES[view] || "PocketWatch";
  $$(".nav-item, .mobile-tab").forEach((el) => {
    el.classList.toggle("active", el.dataset.view === view);
  });
  render();
}

function bindGroupFilterHandlers(scope = document) {
  scope.querySelectorAll("[data-filter-group]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedGroup = btn.dataset.filterGroup || "all";
      render();
    });
  });
}

function bindValidatorDynamicHandlers() {
  const detailRegion = $("#val-detail-region");
  if (detailRegion) bindGroupFilterHandlers(detailRegion);

  $$("#val-detail-region [data-pick-val]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedValidator = btn.dataset.pickVal;
      render();
      scrollSelectedValidatorIntoView();
    });
  });

  const saveGroup = async (index, pubkey, nextGroup) => {
    try {
      if (state.sampleMode) {
        const v = (state.snapshot?.beacon?.validators || []).find((x) => String(x.index) === String(index));
        if (v) v.group = nextGroup;
        render();
        showToast(nextGroup ? `Assigned to group "${nextGroup}"` : "Group cleared");
        return;
      }
      const res = await api(`/api/validators/${encodeURIComponent(index)}/group`, {
        method: "PUT",
        body: JSON.stringify({ group: nextGroup, pubkey }),
      });
      if (state.snapshot?.settings && res.validatorGroups) {
        state.snapshot.settings.validatorGroups = res.validatorGroups;
      }
      const v = (state.snapshot?.beacon?.validators || []).find((x) => String(x.index) === String(index));
      if (v) v.group = res.group || "";
      render();
      showToast(res.group ? `Assigned to group "${res.group}"` : "Group cleared");
    } catch (err) {
      showToast(err.message);
    }
  };

  $("#form-val-group")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const input = $("#input-val-group");
    await saveGroup(form.dataset.valIndex, form.dataset.valPubkey || "", input.value.trim());
  });

  $("#btn-clear-val-group")?.addEventListener("click", async () => {
    const form = $("#form-val-group");
    if (!form) return;
    await saveGroup(form.dataset.valIndex, form.dataset.valPubkey || "", "");
  });

  $$("#val-watchlist-pills [data-remove-val]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const res = await api(`/api/validators/${encodeURIComponent(btn.dataset.removeVal)}`, {
          method: "DELETE",
        });
        if (state.snapshot?.settings && Array.isArray(res.validators)) {
          state.snapshot.settings.validators = res.validators;
          if (res.validatorGroups) state.snapshot.settings.validatorGroups = res.validatorGroups;
          render();
        }
        showToast("Validator removed");
        await loadSnapshot(true);
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

async function acknowledgeAlerts() {
  try {
    if (state.sampleMode) {
      for (const a of state.snapshot?.alerts?.active || []) {
        a.acknowledged = true;
      }
      render();
      showToast("Alerts acknowledged");
      return;
    }
    const res = await api("/api/alerts/acknowledge", { method: "POST" });
    if (state.snapshot?.alerts && Array.isArray(res.active)) {
      state.snapshot.alerts.active = res.active;
      render();
    }
    showToast("Alerts acknowledged");
    await loadSnapshot();
  } catch (err) {
    showToast(err.message);
  }
}

function bindAlertsLiveHandlers() {
  $("#btn-ack-alerts")?.addEventListener("click", acknowledgeAlerts);

  $("#btn-clear-incidents")?.addEventListener("click", async () => {
    try {
      if (state.sampleMode) {
        if (state.snapshot?.alerts) state.snapshot.alerts.incidents = [];
        render();
        showToast("Incident log cleared");
        return;
      }
      await api("/api/alerts/incidents", { method: "DELETE" });
      showToast("Incident log cleared");
      await loadSnapshot();
    } catch (err) {
      showToast(err.message);
    }
  });
}

function bindViewHandlers() {
  $$("[data-nav]").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.nav));
  });

  if (state.view !== "validators") {
    bindGroupFilterHandlers($("#main-content"));
  }

  $("#btn-ack-banner")?.addEventListener("click", acknowledgeAlerts);

  $("#btn-enable-sample")?.addEventListener("click", () => {
    setSampleMode(true);
  });

  $$("[data-select-val]").forEach((row) => {
    row.addEventListener("click", () => {
      state.selectedValidator = row.dataset.selectVal;
      setView("validators");
    });
  });

  bindValidatorDynamicHandlers();
  bindAlertsLiveHandlers();

  $("#input-add-val")?.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text");
    if (!text || !/[\r\n]/.test(text)) return;
    e.preventDefault();
    const normalized = text
      .split(/[\r\n]+/)
      .map((line) => line.trim())
      .filter(Boolean)
      .join(", ");
    const input = e.currentTarget;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const sepBefore = before && !/[\s,;]$/.test(before) ? ", " : "";
    const sepAfter = after && !/^[\s,;]/.test(after) ? ", " : "";
    input.value = `${before}${sepBefore}${normalized}${sepAfter}${after}`;
    const caret = before.length + sepBefore.length + normalized.length;
    input.setSelectionRange?.(caret, caret);
    formDrafts.recordField(input);
  });

  $("#form-add-val")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("#input-add-val");
    const groupInput = $("#input-add-val-group");
    const submittedValue = input.value;
    const submittedGroup = groupInput ? groupInput.value.trim() : "";
    try {
      const res = await api("/api/validators", {
        method: "POST",
        body: JSON.stringify({
          validators: submittedValue.trim(),
          ...(submittedGroup ? { group: submittedGroup } : {}),
        }),
      });
      if (input.value === submittedValue) {
        input.value = "";
        if (groupInput) groupInput.value = "";
        formDrafts.clearForm("form-add-val");
      }
      if (state.snapshot?.settings && Array.isArray(res.validators)) {
        state.snapshot.settings.validators = res.validators;
        if (res.validatorGroups) state.snapshot.settings.validatorGroups = res.validatorGroups;
        render();
      }
      const addedCount = Array.isArray(res.added) ? res.added.length : 1;
      const skippedCount = Array.isArray(res.skipped) ? res.skipped.length : 0;
      if (addedCount > 0 && skippedCount > 0) {
        showToast(
          `Added ${addedCount} validator${addedCount === 1 ? "" : "s"} (${skippedCount} already tracked)`,
        );
      } else if (addedCount > 0) {
        showToast(
          addedCount === 1
            ? "Validator added to watchlist"
            : `Added ${addedCount} validators to watchlist`,
        );
      } else if (skippedCount > 0) {
        showToast(
          skippedCount === 1
            ? "Validator is already in watchlist"
            : "All entered validators are already in watchlist",
        );
      }
      await loadSnapshot(true);
    } catch (err) {
      showToast(err.message);
    }
  });

  $("#form-beacon-url")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("#input-beacon-url");
    const submittedValue = input.value;
    try {
      const updated = await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ beaconApiUrl: submittedValue.trim() }),
      });
      const savedUrl = updated?.beaconApiUrl || "";
      input.defaultValue = savedUrl;
      formDrafts.clearForm("form-beacon-url");
      if (input.value === submittedValue) {
        input.value = savedUrl;
      } else {
        formDrafts.recordField(input);
      }
      showToast("Beacon API URL saved");
      await loadSnapshot(true);
    } catch (err) {
      showToast(err.message);
    }
  });

  $("#form-rules")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const submittedValues = {};
    for (const el of form.querySelectorAll("input, textarea, select")) {
      const key = getFieldKey(el);
      if (!key) continue;
      submittedValues[key] = el.type === "checkbox" || el.type === "radio" ? el.checked : el.value;
    }
    const rules = {
      nodeUnreachableEnabled: fd.get("nodeUnreachableEnabled") === "on",
      nodeUnreachablePolls: Number(fd.get("nodeUnreachablePolls")),
      missedAttestationsEnabled: fd.get("missedAttestationsEnabled") === "on",
      missedAttestationsStreak: Number(fd.get("missedAttestationsStreak")),
      missedProposalEnabled: fd.get("missedProposalEnabled") === "on",
      syncCommitteeEnabled: fd.get("syncCommitteeEnabled") === "on",
      targetDownEnabled: fd.get("targetDownEnabled") === "on",
      nodeSyncingEnabled: fd.get("nodeSyncingEnabled") === "on",
      lowPeersEnabled: fd.get("lowPeersEnabled") === "on",
      minConsensusPeers: Number(fd.get("minConsensusPeers")),
      minExecutionPeers: Number(fd.get("minExecutionPeers")),
      highDiskEnabled: fd.get("highDiskEnabled") === "on",
      diskWarningPct: Number(fd.get("diskWarningPct")),
      finalityDelayEnabled: fd.get("finalityDelayEnabled") === "on",
      maxFinalityGap: Number(fd.get("maxFinalityGap")),
      clientUpdateEnabled: fd.get("clientUpdateEnabled") === "on",
      cooldownMinutes: Number(fd.get("cooldownMinutes")),
      heartbeatIntervalMinutes: Number(fd.get("heartbeatIntervalMinutes")),
    };
    try {
      const updated = await api("/api/settings", { method: "PUT", body: JSON.stringify({ rules }) });
      const savedRules = updated?.rules || rules;
      formDrafts.clearForm("form-rules");
      for (const el of form.querySelectorAll("input, textarea, select")) {
        const key = getFieldKey(el);
        if (!key || !(key in savedRules)) continue;
        if (el.type === "checkbox" || el.type === "radio") {
          el.defaultChecked = Boolean(savedRules[key]);
          if (el.checked === submittedValues[key]) {
            el.checked = el.defaultChecked;
          } else {
            formDrafts.recordField(el);
          }
        } else {
          el.defaultValue = String(savedRules[key]);
          if (el.value === submittedValues[key]) {
            el.value = el.defaultValue;
          } else {
            formDrafts.recordField(el);
          }
        }
      }
      showToast("Alert rules updated");
      await loadSnapshot();
    } catch (err) {
      showToast(err.message);
    }
  });

  $("#form-channels")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const channels = {};
    const webhookUrl = String(fd.get("webhookUrl") || "").trim();
    const ntfyUrl = String(fd.get("ntfyUrl") || "").trim();
    const telegramBotToken = String(fd.get("telegramBotToken") || "").trim();
    const telegramChatId = String(fd.get("telegramChatId") || "").trim();
    const heartbeatUrl = String(fd.get("heartbeatUrl") || "").trim();

    if (webhookUrl) channels.webhookUrl = webhookUrl;
    if (ntfyUrl) channels.ntfyUrl = ntfyUrl;
    if (telegramBotToken) channels.telegramBotToken = telegramBotToken;
    if (heartbeatUrl) channels.heartbeatUrl = heartbeatUrl;
    channels.telegramChatId = telegramChatId;

    const submittedRaw = {
      webhookUrl: form.elements.webhookUrl?.value ?? "",
      ntfyUrl: form.elements.ntfyUrl?.value ?? "",
      telegramBotToken: form.elements.telegramBotToken?.value ?? "",
      telegramChatId: form.elements.telegramChatId?.value ?? "",
      heartbeatUrl: form.elements.heartbeatUrl?.value ?? "",
    };

    try {
      const updated = await api("/api/settings", { method: "PUT", body: JSON.stringify({ channels }) });
      formDrafts.clearForm("form-channels");
      for (const name of ["webhookUrl", "ntfyUrl", "telegramBotToken", "heartbeatUrl"]) {
        const input = form.elements[name];
        if (!input) continue;
        if (input.value === submittedRaw[name]) {
          input.value = "";
        } else {
          formDrafts.recordField(input);
        }
      }
      const chatInput = form.elements.telegramChatId;
      if (chatInput) {
        chatInput.defaultValue = updated?.channels?.telegramChatId || "";
        if (chatInput.value === submittedRaw.telegramChatId) {
          chatInput.value = chatInput.defaultValue;
        } else {
          formDrafts.recordField(chatInput);
        }
      }
      showToast("Alert channels saved");
      await loadSnapshot();
    } catch (err) {
      showToast(err.message);
    }
  });

  $("#btn-test-alert")?.addEventListener("click", async () => {
    try {
      const res = await api("/api/alerts/test", { method: "POST" });
      const okCount = (res.deliveries || []).filter((d) => d.ok).length;
      showToast(`Test notification sent (${okCount}/${res.deliveries.length} delivered)`);
      await loadSnapshot();
    } catch (err) {
      showToast(err.message);
    }
  });

  $("#btn-test-heartbeat")?.addEventListener("click", async () => {
    try {
      if (state.sampleMode) {
        showToast("Sample preview: heartbeat ping simulated");
        return;
      }
      const res = await api("/api/heartbeat/test", { method: "POST" });
      if (res.ok) {
        showToast("Heartbeat ping succeeded");
      } else {
        showToast(`Heartbeat ping failed (${res.heartbeat?.lastError || "error"})`);
      }
      await loadSnapshot();
    } catch (err) {
      showToast(err.message);
    }
  });
}

async function loadSnapshot(forceRefresh = false, { background = false } = {}) {
  if (background && snapshotInFlight > 0) return;
  const reqId = ++latestSnapshotReq;
  snapshotInFlight += 1;
  try {
    let nextSnapshot;
    if (forceRefresh && !state.sampleMode) {
      nextSnapshot = await api("/api/refresh", { method: "POST" });
    } else {
      nextSnapshot = await api(`/api/snapshot${state.sampleMode ? "?sample=1" : ""}`);
    }
    if (reqId !== latestSnapshotReq) return;
    state.snapshot = nextSnapshot;
    state.lastSnapshotReceivedAt = Date.now();
    state.connectionError = null;
    render();
  } catch (err) {
    if (reqId === latestSnapshotReq) {
      state.connectionError = err.message || "Unable to reach PocketWatch";
      updateStaleBanner();
      showToast(err.message);
    }
  } finally {
    snapshotInFlight = Math.max(0, snapshotInFlight - 1);
  }
}

$("#main-content").addEventListener("input", (e) => {
  formDrafts.recordField(e.target);
});

$("#main-content").addEventListener("change", (e) => {
  formDrafts.recordField(e.target);
});

$$(".nav-item[data-view], .mobile-tab[data-view]").forEach((el) => {
  el.addEventListener("click", () => setView(el.dataset.view));
});

function setSampleMode(enabled) {
  state.sampleMode = Boolean(enabled);
  state.selectedValidator = null;
  const toggle = $("#toggle-sample");
  if (toggle) toggle.checked = state.sampleMode;
  loadSnapshot();
}

$("#toggle-sample")?.addEventListener("change", (e) => {
  setSampleMode(e.target.checked);
});

updateChronometerTick();
setInterval(updateChronometerTick, 1000);
loadSnapshot();
setInterval(() => {
  if (!state.sampleMode) loadSnapshot(false, { background: true });
}, 15000);
