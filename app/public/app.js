import { createFormDraftStore, getFieldKey } from "./form-state.js";

const state = {
  view: "cockpit",
  sampleMode: false,
  selectedValidator: null,
  selectedGroup: "all",
  ledgerFilter: "all",
  ledgerCache: {
    key: null,
    loading: false,
    records: [],
    total: 0,
    totalAll: 0,
    issuesCount: 0,
    missedCount: 0,
    hasMore: false,
    retentionEpochs: 1600,
    error: null,
  },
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
  const aheadLabel = Number.isFinite(nextSweep.validatorsAhead)
    ? nextSweep.precision === "exact"
      ? `${fmtNum(nextSweep.validatorsAhead)} sweepable ahead (exact)`
      : nextSweep.precision === "local"
        ? `~${fmtNum(nextSweep.validatorsAhead)} sweepable ahead (local sample)`
        : `~${fmtNum(nextSweep.validatorsAhead)} sweepable ahead`
    : null;
  const tipParts = [
    `${nextSweep.kind === "full" ? "Full" : "Partial"} sweep est. ${fmtShortTime(nextSweep.etaTimestamp)}`,
    nextSweep.estimatedSlot ? `Slot #${fmtNum(nextSweep.estimatedSlot)}` : null,
    aheadLabel,
    Number.isFinite(nextSweep.estimatedPayoutEth) && nextSweep.estimatedPayoutEth > 0
      ? `Est. payout ~${fmtEth(nextSweep.estimatedPayoutEth, 4)} (${fmtEth(nextSweep.sweepableExcessEth, 4)} accrued)`
      : nextSweep.sweepableExcessEth > 0
        ? `${fmtEth(nextSweep.sweepableExcessEth, 4)} accrued so far`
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
  let subTitle = "";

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
        const hasProjected =
          Number.isFinite(ns.estimatedPayoutEth) && ns.estimatedPayoutEth > 0;
        const amountPart = hasProjected
          ? `~${fmtEth(ns.estimatedPayoutEth, 4)}`
          : ns.sweepableExcessEth > 0
            ? `${fmtEth(ns.sweepableExcessEth, 4)} accrued`
            : null;
        const parts = [
          ns.kind === "full" ? "Full" : null,
          `Est. ${fmtShortTime(ns.etaTimestamp)}`,
          amountPart,
        ].filter(Boolean);
        subHtml = esc(parts.join(" · "));
        if (hasProjected && ns.kind === "partial") {
          subTitle = `Projected sweep payout: ~${fmtEth(ns.estimatedPayoutEth, 4)} (${fmtEth(ns.sweepableExcessEth, 4)} accrued so far)`;
        }
      }
    }
  }

  return `
    <div class="val-kpi">
      <div class="kpi-label">Next Sweep</div>
      <div class="kpi-value val-kpi-value ${valueClass}">${valueHtml}</div>
      <div class="card-sub mono"${subTitle ? ` title="${esc(subTitle)}"` : ""}>${subHtml}</div>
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
    const aheadMeta = Number.isFinite(ns.validatorsAhead)
      ? ns.precision === "exact"
        ? `${fmtNum(ns.validatorsAhead)} sweepable ahead (exact)`
        : `~${fmtCompactCount(ns.validatorsAhead)} sweepable ahead`
      : null;
    const sweepRateMeta =
      Number.isFinite(sweepContext?.effectiveSweepPerBlock) &&
      Number.isFinite(sweepContext?.maxWithdrawalsPerPayload) &&
      sweepContext.effectiveSweepPerBlock < sweepContext.maxWithdrawalsPerPayload - 0.5
        ? `~${sweepContext.effectiveSweepPerBlock.toFixed(1)}/${sweepContext.maxWithdrawalsPerPayload} sweeps/blk`
        : null;
    const metaParts = [
      `Queue ${pct.toFixed(0)}%`,
      aheadMeta,
      sweepRateMeta,
      Number.isInteger(sweepContext?.cursorValidatorIndex)
        ? `Cursor #${fmtNum(sweepContext.cursorValidatorIndex)}`
        : null,
      Number.isFinite(ns.cycleDurationSeconds)
        ? `~${fmtDuration(ns.cycleDurationSeconds)} cycle`
        : null,
    ].filter(Boolean);

    const hasProjected =
      Number.isFinite(ns.estimatedPayoutEth) && ns.estimatedPayoutEth > 0;
    const payoutNote = hasProjected
      ? `<span class="card-sub mono" style="margin-left:6px" title="${esc(`${fmtEth(ns.sweepableExcessEth, 4)} currently accrued`)}">(~${esc(fmtEth(ns.estimatedPayoutEth, 4))} est.)</span>`
      : ns.sweepableExcessEth > 0
        ? `<span class="card-sub mono" style="margin-left:6px">(${esc(fmtEth(ns.sweepableExcessEth, 4))} accrued)</span>`
        : "";

    return `
      <div class="sweep-forecast">
        <div class="sweep-forecast-head">
          <div>
            <strong>Next ${ns.kind === "full" ? "Full" : "Partial"} Sweep:</strong>
            <span class="mono ${rem <= 3600 ? "text-ok" : ""}" style="margin-left:4px">${esc(fmtSweepEta(ns))}</span>
            ${payoutNote}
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
        estimatedPayoutEth: eligibleNext.nextSweep.estimatedPayoutEth,
      }
    : sweepContext.nextWatchedSweep || null;

  const fleetRateMeta =
    Number.isFinite(sweepContext.effectiveSweepPerBlock) &&
    Number.isFinite(sweepContext.maxWithdrawalsPerPayload) &&
    sweepContext.effectiveSweepPerBlock < sweepContext.maxWithdrawalsPerPayload - 0.5
      ? `~${sweepContext.effectiveSweepPerBlock.toFixed(1)}/${sweepContext.maxWithdrawalsPerPayload} sweeps/blk`
      : null;
  const cursorParts = [
    `Cursor #${fmtNum(sweepContext.cursorValidatorIndex)} / ~${fmtCompactCount(sweepContext.totalValidators)}`,
    Number.isFinite(sweepContext.estimatedSweepableValidators)
      ? `~${fmtCompactCount(sweepContext.estimatedSweepableValidators)} sweepable`
      : null,
    fleetRateMeta,
    Number.isFinite(sweepContext.cycleDurationSeconds)
      ? `~${fmtDuration(sweepContext.cycleDurationSeconds)} cycle`
      : null,
  ].filter(Boolean);

  const fleetAmountNote =
    nextSummary && Number.isFinite(nextSummary.estimatedPayoutEth) && nextSummary.estimatedPayoutEth > 0
      ? ` · ~${fmtEth(nextSummary.estimatedPayoutEth, 4)} est.`
      : nextSummary && nextSummary.sweepableExcessEth > 0
        ? ` · ${fmtEth(nextSummary.sweepableExcessEth, 4)} accrued`
        : "";

  return `
    <div class="sweep-forecast sweep-forecast-fleet">
      <div class="sweep-forecast-left">
        ${
          nextSummary
            ? `<span class="pill gold">Next Est. Sweep</span>
               <button type="button" class="sweep-val-link mono" data-select-val="${esc(nextSummary.validatorIndex)}">#${esc(nextSummary.validatorIndex)}</button>
               <span class="mono">${esc(fmtSweepEta(nextSummary))}</span>
               <span class="card-sub mono">(${esc(fmtShortTime(nextSummary.etaTimestamp))}${esc(fleetAmountNote)})</span>`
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
  if (!a || a.livenessOnly || a.status === "leak" || a.status === "unknown") return null;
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

function ledgerAmount(row) {
  if (row.voteSource === "prometheus") {
    return Number.isFinite(row.balanceDeltaGwei)
      ? `${row.balanceDeltaGwei > 0 ? "+" : ""}${fmtNum(row.balanceDeltaGwei)} Gwei` : "—";
  }
  return Number.isFinite(row.rewardGwei) ? `${fmtNum(row.rewardGwei)} Gwei reward` : "—";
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
      const tip = a.livenessOnly
        ? `Epoch ${a.epoch} · ${a.status === "live" ? "Participation observed" : "No participation observed"} (lightweight check)`
        : `Epoch ${a.epoch} · ${a.status.toUpperCase()}${effText} · ${votes} · ${a.voteSource === "prometheus" ? "Net balance change " : ""}${ledgerAmount(a)}`;
      return `<span class="tick ${esc(a.status)}" title="${esc(tip)}"></span>`;
    })
    .join("");
  return `<div class="ribbon" aria-label="Recent epoch attestations">${cells}</div>`;
}

function getBeaconSyncSummary(beacon = {}, prom = {}) {
  if (beacon.connected && beacon.node) {
    const node = beacon.node;
    const stalled = Boolean(node.headStale && !node.reportedIsSyncing);
    const slotLag = Math.max(0, Number(node.syncDistance || node.clockSlotLag || 0));
    const secPerSlot = Math.max(1, Number(beacon.clock?.secondsPerSlot || 12));
    const lagDuration = slotLag > 0 ? fmtDuration(slotLag * secPerSlot) : "";

    if (node.elOffline) {
      return { level: "err", kpi: "EL Offline", rail: "EL offline", slotLag, lagDuration, stalled, optimistic: false };
    }
    if (stalled) {
      return { level: "err", kpi: "Stalled", rail: "stalled", slotLag, lagDuration, stalled: true, optimistic: Boolean(node.isOptimistic) };
    }
    if (node.isSyncing) {
      return { level: "warn", kpi: "Syncing", rail: "syncing", slotLag, lagDuration, stalled: false, optimistic: Boolean(node.isOptimistic) };
    }
    if (node.isOptimistic) {
      return { level: "warn", kpi: "Optimistic", rail: "optimistic", slotLag, lagDuration, stalled: false, optimistic: true };
    }
    return { level: "ok", kpi: "Synced", rail: "live", slotLag, lagDuration, stalled: false, optimistic: false };
  }
  if (prom?.consensus?.synced === true) {
    return { level: "ok", kpi: "Synced", rail: null, slotLag: 0, lagDuration: "", stalled: false, optimistic: false };
  }
  if (prom?.consensus?.synced === false) {
    return { level: "warn", kpi: "Syncing", rail: null, slotLag: 0, lagDuration: "", stalled: false, optimistic: false };
  }
  return { level: "none", kpi: "—", rail: null, slotLag: 0, lagDuration: "", stalled: false, optimistic: false };
}

function validatorStatusMeta(validatorOrStatus, beacon = state.snapshot?.beacon) {
  const isObj = Boolean(validatorOrStatus && typeof validatorOrStatus === "object");
  const status = isObj ? validatorOrStatus.status : validatorOrStatus;
  const s = String(status || "unknown").toLowerCase();
  if (s.includes("slash")) {
    return { tone: "red", pillClass: "red", label: "Slashed", isActive: false, title: "Validator has been slashed" };
  }
  if (s.includes("active")) {
    const misses = isObj ? Number(validatorOrStatus.consecutiveMisses || 0) : 0;
    const liveness = isObj
      ? validatorOrStatus.liveness ||
        (misses >= 2 ? "offline" : beacon?.node?.headStale ? "stale" : "online")
      : beacon?.node?.headStale
        ? "stale"
        : "online";
    if (liveness === "unknown" || liveness === "inactive") {
      const unknown = liveness === "unknown";
      return {
        tone: "amber", pillClass: "amber", label: unknown ? "Unverified" : "Inactive", isActive: false,
        title: unknown ? "No recent participation data" : "No activity observed in the latest check",
      };
    }
    if (liveness === "offline") {
      return {
        tone: "red",
        pillClass: "red",
        label: "Offline",
        isActive: false,
        title: `No activity observed for the last ${misses || 2} consecutive epochs`,
      };
    }
    if (liveness === "stale") {
      return {
        tone: "amber",
        pillClass: "amber",
        label: "Stale",
        isActive: false,
        title: "Validator checks are paused. Showing the last known balance.",
      };
    }
    return { tone: "green", pillClass: "green", label: "Active", isActive: true, title: "Active and attesting" };
  }
  if (s.includes("pending")) {
    return { tone: "sky", pillClass: "sky", label: "Pending", isActive: false, title: "Pending activation" };
  }
  if (s.includes("exit") || s.includes("withdraw")) {
    return { tone: "amber", pillClass: "amber", label: "Exited", isActive: false, title: "Exited or withdrawable" };
  }
  return { tone: "muted", pillClass: "", label: String(status || "Unknown"), isActive: false, title: "" };
}

function statusPill(validatorOrStatus, beacon = state.snapshot?.beacon) {
  const meta = validatorStatusMeta(validatorOrStatus, beacon);
  const cls = meta.pillClass ? `pill ${meta.pillClass}` : "pill";
  const titleAttr = meta.title ? ` title="${esc(meta.title)}"` : "";
  return `<span class="${cls}"${titleAttr}>${esc(meta.label)}</span>`;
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
    if (beacon.finality.stale && Number(beacon.finality.clockLagEpochs) > 0) {
      $("#hdr-fin-gap").textContent = `${fmtNum(beacon.finality.clockLagEpochs)} ep behind`;
      finDot.className = `dot ${beacon.finality.clockLagEpochs >= 16 ? "err" : "warn"}`;
    } else {
      $("#hdr-fin-gap").textContent = `gap ${beacon.finality.gap}`;
      finDot.className = `dot ${beacon.finality.healthy ? "ok" : "warn"}`;
    }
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
    const syncInfo = getBeaconSyncSummary(beacon, prom);
    beaconDot.className = `dot ${syncInfo.level}`;
    beaconState.textContent = syncInfo.rail || "live";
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
  if (counts.size === 0) {
    state.selectedGroup = "all";
    return "";
  }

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

// ---------------------------------------------------------------------------
// Validators tab: grouped sidebar, select mode, group picker, group detail
// ---------------------------------------------------------------------------

const UNGROUPED_KEY = "__ungrouped__";
const ALL_VALIDATORS_KEY = "__all__";
const COLLAPSED_GROUPS_STORAGE_KEY = "pocketwatch:collapsedGroups";

function loadCollapsedGroups() {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_GROUPS_STORAGE_KEY) || "[]");
    return new Set(Array.isArray(raw) ? raw.map(String) : []);
  } catch {
    return new Set();
  }
}

function saveCollapsedGroups() {
  try {
    localStorage.setItem(COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify([...valUi.collapsed]));
  } catch {
    // Storage may be unavailable (private mode); collapsing still works for this session.
  }
}

const valUi = {
  groupKey: null, // Group shown in the detail pane (null = a single validator is shown)
  selectMode: false,
  creating: false, // "New group" flow: select mode with a name field
  newName: "",
  checked: new Set(),
  lastChecked: null,
  pickerOpen: false,
  pickerQuery: "",
  menuGroup: null,
  renaming: null,
  search: "",
  collapsed: loadCollapsedGroups(),
};

function exitValidatorSelectMode() {
  valUi.selectMode = false;
  valUi.creating = false;
  valUi.newName = "";
  valUi.checked.clear();
  valUi.lastChecked = null;
  valUi.pickerOpen = false;
  valUi.pickerQuery = "";
  valUi.menuGroup = null;
  valUi.renaming = null;
}

function resetValidatorGroupingUi() {
  valUi.groupKey = null;
  exitValidatorSelectMode();
  valUi.search = "";
}

function groupKeyOf(v) {
  return v?.group ? v.group : UNGROUPED_KEY;
}

function getActiveValidator(allValidators = []) {
  return (
    allValidators.find((v) => String(v.index) === String(state.selectedValidator)) ||
    allValidators[0] ||
    null
  );
}

function getSelectedGroupMembers(allValidators = []) {
  if (valUi.groupKey === null) return null;
  if (valUi.groupKey === ALL_VALIDATORS_KEY) return allValidators.length ? allValidators : null;
  const members = allValidators.filter((v) => groupKeyOf(v) === valUi.groupKey);
  return members.length ? members : null;
}

function pruneValidatorGroupingUi(allValidators = []) {
  const ids = new Set(allValidators.map((v) => String(v.index)));
  for (const id of [...valUi.checked]) {
    if (!ids.has(id)) valUi.checked.delete(id);
  }
  if (
    valUi.groupKey !== null &&
    valUi.groupKey !== ALL_VALIDATORS_KEY &&
    !allValidators.some((v) => groupKeyOf(v) === valUi.groupKey)
  ) {
    valUi.groupKey = null;
  }
  if (valUi.groupKey === ALL_VALIDATORS_KEY && allValidators.length < 2) {
    valUi.groupKey = null;
  }
  if (valUi.renaming && !allValidators.some((v) => v.group === valUi.renaming)) valUi.renaming = null;
  if (valUi.menuGroup && !allValidators.some((v) => v.group === valUi.menuGroup)) valUi.menuGroup = null;
}

function buildValidatorSections(validators = []) {
  const byKey = new Map();
  for (const v of validators) {
    const key = groupKeyOf(v);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(v);
  }
  const named = [...byKey.keys()].filter((k) => k !== UNGROUPED_KEY).sort((a, b) => a.localeCompare(b));
  const keys = byKey.has(UNGROUPED_KEY) ? [...named, UNGROUPED_KEY] : named;
  return keys.map((key) => ({ key, name: key === UNGROUPED_KEY ? "" : key, validators: byKey.get(key) }));
}

function matchesValidatorSearch(v, query) {
  const q = String(query || "").trim().toLowerCase().replace(/^#/, "");
  if (!q) return true;
  return (
    String(v.index).includes(q) ||
    String(v.pubkey || "").toLowerCase().includes(q) ||
    String(v.group || "").toLowerCase().includes(q)
  );
}

function formatParticipation(v) {
  return Number.isFinite(v?.effectivenessPct) ? `${v.effectivenessPct.toFixed(1)}%` : "—";
}

function renderValidatorRow(v, activeIndex) {
  const id = String(v.index);
  const checked = valUi.checked.has(id);
  const selected = !valUi.selectMode && valUi.groupKey === null && id === String(activeIndex);
  const balance = Number.isFinite(v.balanceEth) ? v.balanceEth.toFixed(4) : "—";
  const meta = validatorStatusMeta(v);
  return `
    <div class="vg-row ${selected ? "selected" : ""} ${checked ? "checked" : ""}" role="button" tabindex="0"
      data-vg-row="${esc(id)}" ${valUi.selectMode ? "" : `draggable="true"`}
      aria-pressed="${valUi.selectMode ? String(checked) : String(selected)}"
      title="${esc(`#${id} · ${meta.label} · ${fmtEth(v.balanceEth, 4)} · ${formatParticipation(v)} vote efficiency`)}">
      ${valUi.selectMode ? `<input type="checkbox" class="vg-check" data-vg-check="${esc(id)}" ${checked ? "checked" : ""} aria-label="Select validator #${esc(id)}" tabindex="-1" />` : ""}
      <span class="vg-dot ${meta.tone}" title="${esc(meta.label)}" aria-label="${esc(meta.label)}"></span>
      <strong class="mono vg-id">#${esc(id)}</strong>
      ${meta.isActive ? "" : statusPill(v)}
      <span class="mono vg-bal">${esc(balance)}</span>
      <span class="mono vg-eff">${esc(formatParticipation(v))}</span>
    </div>`;
}

function renderValidatorSection(section, activeIndex, { showHeader = true } = {}) {
  const { key, name, validators } = section;
  const rows = validators.map((v) => renderValidatorRow(v, activeIndex)).join("");
  if (!showHeader) {
    return `<section class="vg-group vg-group-flat" data-vg-drop="${esc(key)}"><div class="vg-rows">${rows}</div></section>`;
  }
  const searching = Boolean(valUi.search.trim());
  const collapsed = !searching && valUi.collapsed.has(key);
  const selected = !valUi.selectMode && valUi.groupKey === key;
  const nChecked = validators.filter((v) => valUi.checked.has(String(v.index))).length;
  const allChecked = validators.length > 0 && nChecked === validators.length;
  const total = validators.reduce((acc, v) => acc + (Number(v.balanceEth) || 0), 0);
  const label = name || "Ungrouped";
  const renaming = Boolean(name) && valUi.renaming === key;
  const menuOpen = Boolean(name) && valUi.menuGroup === key;

  return `
    <section class="vg-group ${selected ? "selected" : ""} ${collapsed ? "collapsed" : ""}" data-vg-drop="${esc(key)}">
      <div class="vg-head ${menuOpen ? "menu-open" : ""}" data-vg-head="${esc(key)}" role="button" tabindex="0" aria-pressed="${String(selected)}"
        title="${esc(valUi.selectMode ? `Select all in ${label}` : `Show combined stats for ${label}`)}">
        ${valUi.selectMode ? `<input type="checkbox" class="vg-check" data-vg-check-group="${esc(key)}" ${allChecked ? "checked" : ""} ${nChecked > 0 && !allChecked ? `data-indeterminate="1"` : ""} aria-label="Select all in ${esc(label)}" tabindex="-1" />` : ""}
        ${
          renaming
            ? `<input type="text" class="vg-rename" id="vg-rename-input" data-vg-rename-input="${esc(key)}" maxlength="40" value="${esc(name)}" aria-label="Rename group ${esc(name)}" />`
            : `<span class="vg-name ${name ? "" : "muted"}">${esc(label)}</span>`
        }
        <span class="pill group-pill">${validators.length}</span>
        <span class="vg-total mono">${esc(fmtEth(total, 2))}</span>
        <span class="vg-head-actions">
          ${
            name && !valUi.selectMode
              ? `<button type="button" class="vg-menu-btn" data-vg-menu="${esc(key)}" aria-haspopup="menu" aria-expanded="${String(menuOpen)}" aria-label="Options for ${esc(name)}">⋯</button>`
              : ""
          }
          <button type="button" class="vg-collapse ${collapsed ? "" : "open"}" data-vg-collapse="${esc(key)}" aria-expanded="${String(!collapsed)}" aria-label="${collapsed ? "Expand" : "Collapse"} ${esc(label)}" ${searching ? "disabled" : ""}>
            <svg viewBox="0 0 14 14" width="14" height="14" fill="none" aria-hidden="true"><path d="M5 3.5 8.5 7 5 10.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </span>
        ${
          menuOpen
            ? `<div class="vg-menu" role="menu" data-vg-popover>
                <button type="button" role="menuitem" data-vg-rename="${esc(key)}">Rename</button>
                <button type="button" role="menuitem" class="danger" data-vg-delete="${esc(key)}">Delete group</button>
              </div>`
            : ""
        }
      </div>
      ${collapsed ? "" : `<div class="vg-rows">${rows}</div>`}
    </section>`;
}

function renderValidatorSections(allValidators, active) {
  const query = valUi.search.trim();
  const visible = allValidators.filter((v) => matchesValidatorSearch(v, query));
  const hasNamedGroups = allValidators.some((v) => v.group);
  const sections = buildValidatorSections(visible);
  if (!sections.length) {
    return `<div class="card-sub vg-empty">No validators match “${esc(query)}”.</div>`;
  }
  return sections
    .map((s) => renderValidatorSection(s, active?.index, { showHeader: hasNamedGroups }))
    .join("");
}

function getPickerGroups(allValidators) {
  const counts = new Map();
  for (const v of allValidators) {
    if (v.group) counts.set(v.group, (counts.get(v.group) || 0) + 1);
  }
  return { names: [...counts.keys()].sort((a, b) => a.localeCompare(b)), counts };
}

function renderGroupPickerOptions(allValidators) {
  const { names, counts } = getPickerGroups(allValidators);
  const q = valUi.pickerQuery.replace(/\s+/g, " ").trim();
  const ql = q.toLowerCase();
  const opts = names.filter((g) => g.toLowerCase().includes(ql));
  const exact = names.some((g) => g.toLowerCase() === ql);
  const createHtml =
    q && !exact
      ? `<button type="button" class="vg-picker-opt create ${opts.length ? "" : "active"}" data-vg-assign="${esc(q)}">+ Create group “${esc(q)}”</button>`
      : !q
        ? `<div class="card-sub vg-picker-hint">${names.length ? "Or type a name to create a new group" : "Type a name to create your first group"}</div>`
        : "";
  return `
    ${opts.length ? `<div class="vg-picker-label">Existing groups</div>` : ""}
    ${opts
      .map(
        (g, i) =>
          `<button type="button" class="vg-picker-opt ${i === 0 && q ? "active" : ""}" data-vg-assign="${esc(g)}"><span>${esc(g)}</span><span class="card-sub">${counts.get(g) || 0}</span></button>`,
      )
      .join("")}
    ${createHtml}`;
}

function renderSelectBar(allValidators) {
  const n = valUi.checked.size;
  if (valUi.creating) {
    const name = valUi.newName.replace(/\s+/g, " ").trim();
    return `
      <div class="vg-createbar">
        <div class="vg-createbar-row">
          <input type="text" id="vg-new-name" maxlength="40" placeholder="New group name" value="${esc(valUi.newName)}" autocomplete="off" aria-label="New group name" />
        </div>
        <div class="vg-createbar-foot">
          <span class="card-sub">${n ? `${n} validator${n === 1 ? "" : "s"} ticked` : "Name it, then tick validators below"}</span>
          <div class="vg-createbar-actions">
            <button type="button" class="btn btn-sm btn-subtle" id="btn-vg-cancel-create">Cancel</button>
            <button type="button" class="btn btn-gold btn-sm" id="btn-vg-create" ${name && n ? "" : "disabled"}>Create${n ? ` (${n})` : ""}</button>
          </div>
        </div>
      </div>`;
  }
  if (!n) {
    return `<div class="vg-selectbar empty">Tick validators (or a whole group), then add them to an existing or new group</div>`;
  }
  return `
    <div class="vg-selectbar-wrap">
      <div class="vg-selectbar">
        <span>${n} selected</span>
        <button type="button" class="vg-bar-btn" id="btn-vg-picker" aria-haspopup="listbox" aria-expanded="${String(valUi.pickerOpen)}">Add to group ▾</button>
        <button type="button" class="vg-bar-btn subtle" id="btn-vg-ungroup">Ungroup</button>
      </div>
      ${
        valUi.pickerOpen
          ? `<div class="vg-picker" data-vg-popover>
              <input type="text" id="vg-picker-input" maxlength="40" placeholder="Search or create a group…" value="${esc(valUi.pickerQuery)}" autocomplete="off" aria-label="Search or create a group" />
              <div id="vg-picker-opts">${renderGroupPickerOptions(allValidators)}</div>
            </div>`
          : ""
      }
    </div>`;
}

function renderValidatorPicker(snap, allValidators, active) {
  const hasNamedGroups = allValidators.some((v) => v.group);
  const showSearch = allValidators.length > 5;
  const canSelectAll = allValidators.length > 1 && !valUi.selectMode;
  const allSelected = canSelectAll && valUi.groupKey === ALL_VALIDATORS_KEY;
  return `
    <div class="card val-picker-card ${allSelected ? "selected" : ""}">
      <div class="card-header vg-header ${canSelectAll ? "vg-header-clickable" : ""}" ${canSelectAll ? `data-vg-all role="button" tabindex="0" aria-pressed="${String(allSelected)}" title="Show combined stats for all tracked validators"` : ""}>
        <h2 class="card-title">Tracked (${allValidators.length})</h2>
        <div class="vg-header-actions">
          ${valUi.selectMode ? "" : `<button type="button" class="btn btn-sm" id="btn-vg-new">+ New group</button>`}
          ${
            valUi.creating
              ? ""
              : `<button type="button" class="btn btn-sm ${valUi.selectMode ? "btn-gold" : ""}" id="btn-vg-select" aria-pressed="${String(valUi.selectMode)}">${valUi.selectMode ? "Done" : "Select"}</button>`
          }
        </div>
      </div>
      ${valUi.creating ? renderSelectBar(allValidators) : ""}
      ${showSearch ? `<input type="text" id="vg-search" class="vg-search" placeholder="Search index or pubkey" value="${esc(valUi.search)}" autocomplete="off" aria-label="Search validators" />` : ""}
      ${valUi.selectMode && !valUi.creating ? renderSelectBar(allValidators) : ""}
      <div class="vg-scroll" id="vg-scroll">${renderValidatorSections(allValidators, active)}</div>
      ${!hasNamedGroups && !valUi.selectMode ? `<div class="card-sub vg-hint">Use <strong>+ New group</strong> to organise validators, or drag rows between groups.</div>` : ""}
    </div>`;
}

function applyValidatorGroupingDomState(region) {
  region?.querySelectorAll("[data-indeterminate]").forEach((el) => {
    el.indeterminate = true;
  });
  // Open the group menu upward if it would be clipped by the bottom of the list.
  const menu = region?.querySelector(".vg-menu");
  const scroller = $("#vg-scroll");
  if (menu && scroller) {
    const m = menu.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    if (m.bottom > s.bottom && m.top - m.height - 40 > s.top) menu.classList.add("up");
  }
  const topbar = $(".topbar");
  if (topbar) document.documentElement.style.setProperty("--topbar-h", `${topbar.offsetHeight}px`);
}

function computeWeightedApr(validators = [], field) {
  let weightedSum = 0;
  let totalWeight = 0;
  let simpleSum = 0;
  let count = 0;
  for (const v of validators) {
    const val = v?.[field];
    if (val === null || val === undefined || !Number.isFinite(Number(val))) continue;
    const n = Number(val);
    const weight = Number(v.effectiveBalanceEth);
    if (Number.isFinite(weight) && weight > 0) {
      weightedSum += n * weight;
      totalWeight += weight;
    }
    simpleSum += n;
    count += 1;
  }
  if (!count) return null;
  const avg = totalWeight > 0 ? weightedSum / totalWeight : simpleSum / count;
  return Math.round(avg * 100) / 100;
}

function sumOptionalMetric(validators = [], field) {
  let sum = 0;
  let hasAny = false;
  for (const v of validators) {
    const val = v?.[field];
    if (val === null || val === undefined || !Number.isFinite(Number(val))) continue;
    sum += Number(val);
    hasAny = true;
  }
  return hasAny ? sum : null;
}

function fmtAprPct(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  return `${Number(val).toFixed(2)}%`;
}

function fmtHistorySpanShort(hours) {
  const h = Number(hours);
  if (!Number.isFinite(h) || h <= 0) return "";
  if (h >= 48) return `${Math.floor(h / 24)}d`;
  if (h >= 1) return `${Math.round(h)}h`;
  return `${Math.max(1, Math.round(h * 60))}m`;
}

function buildAprSummary(validators = []) {
  const list = Array.isArray(validators) ? validators : validators ? [validators] : [];
  const apr24h = computeWeightedApr(list, "apr24hPct");
  const apr7d = computeWeightedApr(list, "apr7dPct");
  const apr30d = computeWeightedApr(list, "apr30dPct");
  const estimated = computeWeightedApr(list, "estimatedAprPct");
  const delta24h = sumOptionalMetric(list, "delta24hEth");
  const delta7d = sumOptionalMetric(list, "delta7dEth");
  const delta30d = sumOptionalMetric(list, "delta30dEth");
  const spanHoursList = list
    .map((v) => Number(v?.historySpanHours))
    .filter((h) => Number.isFinite(h) && h > 0);
  const maxSpanHours = spanHoursList.length ? Math.max(...spanHoursList) : 0;
  return { apr24h, apr7d, apr30d, estimated, delta24h, delta7d, delta30d, maxSpanHours };
}

function renderAprReadout(validators = [], { compact = false } = {}) {
  const s = buildAprSummary(validators);
  const hasWindowed = s.apr24h !== null || s.apr7d !== null || s.apr30d !== null;
  const spanText = fmtHistorySpanShort(s.maxSpanHours);

  if (!hasWindowed && s.estimated === null) {
    if (compact) return "";
    return `
      <div class="apr-strip">
        <span class="kpi-label apr-strip-title">Consensus APR</span>
        <div class="apr-strip-items mono">
          <span class="card-sub">Collecting balance history…</span>
        </div>
      </div>`;
  }

  if (compact && !hasWindowed && s.estimated !== null) {
    const tip = `Live annualized estimate${spanText ? ` from ${spanText} of balance history` : ""}. 24h, 7d, and 1m APR appear as local history builds.`;
    return `
      <div class="apr-inline mono" title="${esc(tip)}">
        <span class="apr-k">APR:</span>
        <span class="apr-v apr-pos">~${s.estimated.toFixed(2)}%</span>
      </div>`;
  }

  const windows = [
    { label: "24h", apr: s.apr24h, delta: s.delta24h, minLabel: "18h", periodName: "24-hour" },
    { label: "7d", apr: s.apr7d, delta: s.delta7d, minLabel: "6d", periodName: "7-day" },
    { label: "1m", apr: s.apr30d, delta: s.delta30d, minLabel: "27d", periodName: "30-day (1m)" },
  ];

  const itemsHtml = windows
    .map((w) => {
      const tone = w.apr === null ? "apr-empty" : w.apr < 0 ? "apr-neg" : "apr-pos";
      const tip =
        w.apr !== null
          ? `${w.periodName} consensus APR: ${fmtAprPct(w.apr)}${w.delta !== null ? ` (${fmtSignedEth(w.delta)})` : ""}`
          : `${w.periodName} APR requires at least ${w.minLabel} of local balance history${spanText ? ` (${spanText} collected so far)` : ""}`;
      if (compact) {
        return `<span class="apr-metric" title="${esc(tip)}"><span class="apr-k">${w.label}</span> <span class="apr-v ${tone}">${esc(fmtAprPct(w.apr))}</span></span>`;
      }
      return `<span class="apr-chip" title="${esc(tip)}"><span class="apr-k">${w.label}</span><span class="apr-v ${tone}">${esc(fmtAprPct(w.apr))}</span></span>`;
    })
    .join(compact ? `<span class="dot-sep apr-dot" aria-hidden="true">·</span>` : "");

  if (compact) {
    return `
      <div class="apr-inline mono" aria-label="Consensus APR for 24 hours, 7 days, and 1 month">
        <span class="apr-k">APR:</span>
        ${itemsHtml}
      </div>`;
  }

  const estChip =
    s.apr24h === null && s.estimated !== null
      ? `<span class="apr-chip apr-chip-est" title="${esc(`Live annualized estimate${spanText ? ` from ${spanText} of history` : ""}`)}"><span class="apr-k">Est.</span><span class="apr-v apr-pos">~${s.estimated.toFixed(2)}%</span></span>`
      : "";

  return `
    <div class="apr-strip" aria-label="Consensus APR for 24 hours, 7 days, and 1 month">
      <span class="kpi-label apr-strip-title">Consensus APR</span>
      <div class="apr-strip-items mono">
        ${itemsHtml}
        ${estChip}
      </div>
    </div>`;
}

function renderGroupDetail(snap, members) {
  const key = valUi.groupKey;
  const isAll = key === ALL_VALIDATORS_KEY;
  const label = isAll ? "All Validators" : key === UNGROUPED_KEY ? "Ungrouped" : key;
  const namedGroupCount = isAll ? new Set(members.map((v) => v.group).filter(Boolean)).size : 0;
  const subtitle = isAll
    ? `${members.length} tracked validator${members.length === 1 ? "" : "s"}${namedGroupCount ? ` · ${namedGroupCount} group${namedGroupCount === 1 ? "" : "s"}` : ""}`
    : `Group · ${members.length} validator${members.length === 1 ? "" : "s"}`;
  const sym = getCurrencySymbol();
  const ids = new Set(members.map((v) => String(v.index)));
  const sum = (field) => members.reduce((acc, v) => acc + (Number(v[field]) || 0), 0);
  const effs = members.map((v) => v.effectivenessPct).filter(Number.isFinite);
  const avgEff = effs.length ? effs.reduce((a, b) => a + b, 0) / effs.length : null;
  const d24 = members.some((v) => Number.isFinite(v.delta24hEth)) ? sum("delta24hEth") : null;
  const d7 = members.some((v) => Number.isFinite(v.delta7dEth)) ? sum("delta7dEth") : null;
  const memberMetas = members.map((v) => validatorStatusMeta(v, snap.beacon));
  const activeCount = memberMetas.filter((m) => m.isActive).length;
  const offlineCount = memberMetas.filter((m) => m.label === "Offline").length;
  const staleCount = memberMetas.filter((m) => m.label === "Stale").length;
  const sweeps = members
    .map((v) => v.nextSweep)
    .filter((ns) => ns?.eligible && getRemainingSweepSeconds(ns) !== null)
    .sort((a, b) => getRemainingSweepSeconds(a) - getRemainingSweepSeconds(b));
  const payout = sweeps.reduce((acc, ns) => acc + (Number(ns.estimatedPayoutEth) || 0), 0);
  const groupWithdrawals = (snap.beacon?.withdrawals || []).filter((w) => ids.has(String(w.validatorIndex)));

  return `
    <div class="val-detail-stack">
      <div class="card">
        <div class="card-header val-detail-head">
          <div class="val-detail-id">
            <h2 class="card-title">${esc(label)}</h2>
            <div class="card-sub">${esc(subtitle)}</div>
          </div>
          <div class="val-badges">
            ${
              offlineCount > 0
                ? `<span class="pill red">${offlineCount}/${members.length} offline</span>`
                : staleCount > 0
                  ? `<span class="pill amber">Checks paused</span>`
                  : `<span class="pill ${activeCount === members.length ? "green" : "amber"}">${activeCount}/${members.length} active</span>`
            }
          </div>
        </div>

        <div class="val-kpis">
          <div class="val-kpi">
            <div class="kpi-label">Total Balance</div>
            <div class="kpi-value val-kpi-value">${fmtEth(sum("balanceEth"), 4)}</div>
            <div class="card-sub mono">Effective: ${fmtNum(sum("effectiveBalanceEth"))} ${esc(sym)}</div>
          </div>
          <div class="val-kpi">
            <div class="kpi-label">Avg Vote Efficiency</div>
            <div class="kpi-value val-kpi-value">${avgEff !== null ? `${avgEff.toFixed(1)}%` : "—"}</div>
            <div class="card-sub mono">${effs.length}/${members.length} with votes</div>
          </div>
          <div class="val-kpi val-kpi-delta">
            <div class="kpi-label">24h / 7d Delta</div>
            <div class="kpi-value val-kpi-value">${fmtSignedEth(d24)}</div>
            <div class="card-sub mono">7d: ${fmtSignedEth(d7)}</div>
          </div>
          <div class="val-kpi">
            <div class="kpi-label">Next Sweep</div>
            <div class="kpi-value val-kpi-value">${sweeps.length ? esc(fmtSweepEta(sweeps[0])) : "—"}</div>
            <div class="card-sub mono">${sweeps.length ? `${sweeps.length} due${payout > 0 ? ` · ~${esc(fmtEth(payout, 4)).replace(/ (?=[^ ]+$)/, "\u00a0")}` : ""}` : "No sweep estimate yet"}</div>
          </div>
        </div>

        ${renderAprReadout(members)}

        <div class="val-spark-section">
          ${renderDailyRewards(members.map((v) => v.index))}
        </div>

        <div class="table-wrap vg-members">
          <table>
            <thead><tr><th>Validator</th><th>Status</th><th>Balance</th><th>Vote efficiency</th><th>24h</th></tr></thead>
            <tbody>
              ${members
                .map(
                  (v) => `
                <tr class="vg-member-row" data-vg-open="${esc(v.index)}" tabindex="0" role="button" title="Open validator #${esc(v.index)}">
                  <td class="mono"><strong>#${esc(v.index)}</strong></td>
                  <td>${statusPill(v, snap.beacon)}</td>
                  <td class="mono">${fmtEth(v.balanceEth, 4)}</td>
                  <td class="mono">${esc(formatParticipation(v))}</td>
                  <td class="mono">${fmtSignedEth(v.delta24hEth)}</td>
                </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      </div>

      ${renderProposalsCard(
        (snap.beacon?.proposals || []).filter((p) => ids.has(String(p.validatorIndex))),
        { showValidator: true },
      )}

      ${renderWithdrawalsCard(groupWithdrawals, {
        limit: 10,
        emptyMessage: `No withdrawal sweeps recorded yet for ${label}.`,
        sweepContext: snap.beacon?.withdrawalSweep || null,
        validators: members,
      })}
    </div>`;
}

// ----- Daily attestation rewards (validator + group) -----

const rewardsCache = new Map();
const REWARDS_TTL_MS = 5 * 60 * 1000;
const REWARDS_RETRY_MS = 30 * 1000;
const DAY_MS = 86_400_000;

function rewardsKey(ids) {
  return `${state.sampleMode ? "sample" : "live"}:${[...new Set(ids.map(String))].sort().join(",")}`;
}

async function ensureDailyRewards(ids = []) {
  const list = [...new Set(ids.map(String))].filter((id) => /^\d{1,12}$/.test(id)).slice(0, 1000);
  if (!list.length) return;
  const key = rewardsKey(list);
  const entry = rewardsCache.get(key);
  if (entry && (entry.loading || Date.now() < entry.nextFetchAt)) return;

  rewardsCache.set(key, { ...(entry || {}), loading: true, nextFetchAt: Infinity });
  try {
    const qs = new URLSearchParams({
      ids: list.join(","),
      days: "7",
      tz: String(new Date().getTimezoneOffset()),
    });
    if (state.sampleMode) qs.set("sample", "1");
    const data = await api(`/api/validators/rewards/daily?${qs}`);
    rewardsCache.set(key, {
      days: Array.isArray(data.days) ? data.days : [],
      loading: false,
      error: null,
      nextFetchAt: Date.now() + REWARDS_TTL_MS,
    });
  } catch (err) {
    rewardsCache.set(key, {
      ...(entry || {}),
      loading: false,
      error: err.message || "Failed to load daily rewards",
      nextFetchAt: Date.now() + REWARDS_RETRY_MS,
    });
  }
  // Keep the cache small: drop the oldest entries beyond 40 selections.
  while (rewardsCache.size > 40) rewardsCache.delete(rewardsCache.keys().next().value);
  if (state.view === "validators") render();
}

function parseLocalDate(isoDate) {
  const [y, m, d] = String(isoDate).split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

const REWARD_SEGMENTS = [
  { key: "syncGwei", cls: "sync", label: "Sync committee" },
  { key: "proposalGwei", cls: "proposal", label: "Block proposals" },
  { key: "elGwei", cls: "el", label: "Tips & MEV (to fee recipient)" },
];

function renderDailyRewards(ids = []) {
  const useBalanceChanges = !state.sampleMode;
  const header = (extra = "") => `
    <div class="rw-head">
      <div>
        <div class="kpi-label">${useBalanceChanges ? "Daily Balance Changes" : "Daily Rewards"}</div>
        <div class="card-sub">${useBalanceChanges
          ? "Last 7 days · observed changes adjusted for withdrawals, plus known tips &amp; MEV. Gaps may leave totals incomplete."
          : "Last 7 days · recorded attestations, sync committee, block proposals, and tips &amp; MEV"}</div>
      </div>
      ${extra}
    </div>`;
  const entry = rewardsCache.get(rewardsKey(ids));
  if (!entry?.days) {
    const msg = entry?.error ? `Couldn't load daily rewards: ${esc(entry.error)}` : "Loading daily rewards…";
    return `${header()}<div class="card-sub rw-empty">${msg}</div>`;
  }
  const toEth = (g) => g / 1e9;
  const idSet = new Set(ids.map(String));
  const days = entry.days.map((d) => ({
    ...d,
    ...(useBalanceChanges ? {
      rewardGwei: d.balanceChangeGwei ?? 0,
      epochs: Number.isFinite(d.balanceChangeGwei) ? 1 : 0,
      idealGwei: 0,
    } : {}),
    syncGwei: useBalanceChanges ? 0 : Number(d.syncGwei) || 0,
    proposalGwei: useBalanceChanges ? 0 : Number(d.proposalGwei) || 0,
    elGwei: Number(d.elGwei) || 0,
    sweptGwei: 0,
  }));
  if (!days.some((d) => d.epochs > 0 || d.syncGwei || d.proposals)) {
    return `${header()}<div class="card-sub rw-empty">${useBalanceChanges ? "Waiting for balance observations across two epochs." : "Waiting for reward data."}</div>`;
  }
  for (const w of state.snapshot?.beacon?.withdrawals || []) {
    if (!idSet.has(String(w.validatorIndex))) continue;
    const ts = Date.parse(w.timestamp);
    if (!Number.isFinite(ts)) continue;
    const day = days.find((d) => ts >= d.startMs && ts < d.startMs + DAY_MS);
    if (day) day.sweptGwei += Number(w.amountGwei) || 0;
  }

  const sym = getCurrencySymbol();
  const sumOf = (field) => days.reduce((a, d) => a + (Number(d[field]) || 0), 0);
  const att = sumOf("rewardGwei");
  const ideal = sumOf("idealGwei");
  const sync = sumOf("syncGwei");
  const prop = sumOf("proposalGwei");
  const el = sumOf("elGwei");
  const missed = sumOf("missed");
  const proposals = sumOf("proposals");
  const missingEl = sumOf("proposalsMissingEl");
  const swept = sumOf("sweptGwei");
  const toBalance = att + sync + prop;
  const voteCount = sumOf("voteCount");
  const effPct = voteCount ? 100 * sumOf("voteFractionSum") / voteCount : ideal > 0 ? Math.max(0, (att / ideal) * 100) : null;
  const anyAmber = days.some((d) => d.epochs && (d.rewardGwei < 0 || (d.idealGwei > 0 && d.rewardGwei / d.idealGwei < 0.98)));
  const dayTotal = (d) => d.rewardGwei + d.syncGwei + d.proposalGwei + d.elGwei;

  const W = 640;
  const H = 172;
  const L = 58;
  const R = 0;
  const T = 22;
  const B = 24;
  const vals = days.flatMap((d) => [toEth(Math.max(d.rewardGwei, 0) + d.syncGwei + d.proposalGwei + d.elGwei), toEth(d.rewardGwei)]);
  const hi = Math.max(...vals, 0) * 1.1 || 1e-6;
  const lo = Math.min(...vals, 0) * 1.1;
  const y = (v) => T + (H - T - B) * (1 - (v - lo) / (hi - lo || 1));
  const slot = (W - L - R) / days.length;
  const barW = Math.min(44, slot * 0.6);
  const ticks = [lo < 0 ? lo : null, 0, hi / 2, hi].filter((t) => t !== null);
  const decimals = hi >= 0.1 ? 3 : hi >= 0.01 ? 4 : 5;

  const grid = ticks
    .map(
      (t) => `
      <line x1="${L}" x2="${W - R}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" class="rw-grid ${t === 0 ? "zero" : ""}"></line>
      <text x="${L - 6}" y="${(y(t) + 4).toFixed(1)}" text-anchor="end" class="rw-axis">${t.toFixed(decimals)}</text>`,
    )
    .join("");

  const todayIdx = days.length - 1;
  const bars = days
    .map((d, i) => {
      const cx = L + slot * i + slot / 2;
      const x = (cx - barW / 2).toFixed(1);
      const date = parseLocalDate(d.date);
      const dayLabel = i === todayIdx ? "Today" : date.toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
      const fullDate = date.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" });
      const attEth = toEth(d.rewardGwei);
      const dayEff = d.idealGwei > 0 ? d.rewardGwei / d.idealGwei : 1;
      const tipParts = [
        `${fullDate}${i === todayIdx ? " (so far)" : ""}`,
        useBalanceChanges && !d.epochs ? "No balance observations" : `${fmtSignedEth(toEth(dayTotal(d)))} total`,
        d.epochs ? `${useBalanceChanges ? "Adjusted balance change" : "Attestations"} ${fmtSignedEth(attEth)}${d.idealGwei > 0 ? ` (${(Math.max(0, dayEff) * 100).toFixed(1)}% of expected)` : ""}` : null,
        d.voteCount ? `Vote efficiency ${(100 * d.voteFractionSum / d.voteCount).toFixed(1)}% from ${fmtNum(d.voteCount)} reports` : null,
        d.syncGwei ? `Sync committee ${fmtSignedEth(toEth(d.syncGwei))}` : null,
        d.proposals ? `${fmtNum(d.proposals)} block${d.proposals === 1 ? "" : "s"} proposed${useBalanceChanges ? "" : ` · ${fmtSignedEth(toEth(d.proposalGwei))} consensus`}` : null,
        d.elGwei ? `Tips & MEV ${fmtSignedEth(toEth(d.elGwei))}` : null,
        d.proposalsMissingEl ? `Tips & MEV unknown for ${fmtNum(d.proposalsMissingEl)} block${d.proposalsMissingEl === 1 ? "" : "s"}` : null,
        d.missed ? `${fmtNum(d.missed)} missed attestation${d.missed === 1 ? "" : "s"}` : null,
        d.suboptimal ? `${fmtNum(d.suboptimal)} late/suboptimal` : null,
        d.sweptGwei ? `${fmtEth(d.sweptGwei / 1e9, 4)} swept` : null,
      ].filter(Boolean);

      const partial = i === todayIdx ? "partial" : "";
      const attTop = Math.min(y(attEth), y(0));
      const attH = Math.abs(y(attEth) - y(0));
      const cls = attEth < 0 || dayEff < 0.98 ? "missed" : "ok";
      let base = Math.max(attEth, 0);
      let top = attTop;
      const segs = REWARD_SEGMENTS.map((seg) => {
        const v = toEth(d[seg.key]);
        if (v <= 0) return "";
        const y1 = y(base + v);
        const h = y(base) - y1;
        base += v;
        top = Math.min(top, y1);
        return h > 0.4 ? `<rect x="${x}" y="${y1.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" class="rw-bar ${seg.cls} ${partial}"></rect>` : "";
      }).join("");

      const markers = [
        d.proposals ? `<text class="rw-mark rw-prop">◆</text>` : null,
        d.missed ? `<circle r="3" class="rw-miss-dot"></circle>` : null,
        d.sweptGwei ? `<text class="rw-mark rw-sweep">↓</text>` : null,
      ].filter(Boolean);
      const markerY = top - 6;
      const markerHtml = markers
        .map((m, k) => {
          const mx = cx + (k - (markers.length - 1) / 2) * 11;
          return m.startsWith("<circle")
            ? m.replace("<circle", `<circle cx="${mx.toFixed(1)}" cy="${(markerY - 4).toFixed(1)}"`)
            : m.replace("<text", `<text x="${mx.toFixed(1)}" y="${markerY.toFixed(1)}" text-anchor="middle"`);
        })
        .join("");

      return `
        <g class="rw-day">
          <title>${esc(tipParts.join(" · "))}</title>
          <rect x="${(cx - slot / 2).toFixed(1)}" y="${T}" width="${slot.toFixed(1)}" height="${H - T - B}" class="rw-hit"></rect>
          ${d.epochs ? `<rect x="${x}" y="${attTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, attH).toFixed(1)}" class="rw-bar ${cls} ${partial}"></rect>` : ""}
          ${segs}
          ${markerHtml}
          <text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" class="rw-axis ${i === todayIdx ? "today" : ""}">${esc(dayLabel)}</text>
        </g>`;
    })
    .join("");

  const summary = `
    <div class="rw-summary">
      <span><span class="mono rw-strong">${fmtSignedEth(toEth(toBalance))}</span> to validator balance</span>
      ${el > 0 ? `<span><span class="mono rw-strong rw-pink">${fmtSignedEth(toEth(el))}</span> tips & MEV</span>` : ""}
      ${useBalanceChanges && !voteCount ? "" : `<span><span class="mono rw-strong">${effPct !== null ? `${effPct.toFixed(1)}%` : "—"}</span> vote efficiency</span>
      <span><span class="mono rw-strong ${missed ? "text-warn" : ""}">${fmtNum(missed)}</span> missed</span>`}
    </div>`;

  const rpcConfigured = Boolean(state.snapshot?.settings?.executionRpcConfigured) || state.sampleMode;
  const missingNote = missingEl
    ? `<div class="card-sub rw-note">${
        rpcConfigured
          ? `Pricing tips & MEV for ${fmtNum(missingEl)} block${missingEl === 1 ? "" : "s"}… (see Block Proposals for any errors)`
          : `Tips & MEV aren't included for ${fmtNum(missingEl)} proposed block${missingEl === 1 ? "" : "s"}. <button type="button" class="link-btn" data-nav="setup">Connect your execution client</button> to add them.`
      }</div>`
    : "";

  const legendSeg = (cls, label) => `<span><i class="rw-swatch ${cls}"></i>${label}</span>`;
  return `${header(summary)}
    <svg class="rw-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily validator rewards in ${esc(sym)} for the last 7 days">
      ${grid}
      ${bars}
    </svg>
    <div class="rw-legend">
      <span class="rw-unit">${esc(sym)} per day</span>
      <div class="rw-legend-items">
        ${legendSeg("ok", useBalanceChanges ? "Adjusted balance change" : "Attestations")}
        ${anyAmber ? legendSeg("missed", useBalanceChanges ? "Decrease" : "Attestations below 98%") : ""}
        ${sync ? legendSeg("sync", "Sync committee") : ""}
        ${prop ? legendSeg("proposal", "Block proposals") : ""}
        ${el ? legendSeg("el", "Tips & MEV") : ""}
        ${missed ? `<span><i class="rw-dot"></i>Missed attestations</span>` : ""}
        ${proposals ? `<span><b class="rw-prop">◆</b>Block proposed</span>` : ""}
        ${swept ? `<span><b class="rw-sweep-text">↓</b>Withdrawal sweep</span>` : ""}
      </div>
    </div>
    ${missingNote}`;
}

function fmtRelativeUpcoming(iso) {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "";
  const sec = Math.round((ms - Date.now()) / 1000);
  if (sec <= 0) return "Imminent";
  if (sec < 60) return `in ${sec}s`;
  return `in ~${fmtDuration(sec)}`;
}

function renderProposalsCard(proposals = [], { showValidator = false, title = "Block Proposals" } = {}) {
  const rows = proposals
    .filter((p) => p.status === "proposed" || p.status === "missed")
    .sort((a, b) => Number(b.slot) - Number(a.slot))
    .slice(0, 20);
  const upcoming = proposals
    .filter((p) => p.status === "scheduled")
    .sort((a, b) => Number(a.slot) - Number(b.slot));
  const rpcConfigured = Boolean(state.snapshot?.settings?.executionRpcConfigured) || state.sampleMode;
  const sumGwei = (field) => rows.reduce((a, p) => a + (Number(p[field]) || 0), 0);
  const clTotal = sumGwei("clRewardGwei");
  const elTotal = sumGwei("elRewardGwei");
  const proposedCount = rows.filter((p) => p.status === "proposed").length;

  const elCell = (p) => {
    if (p.status !== "proposed") return `<span class="card-sub">—</span>`;
    if (Number.isFinite(p.elRewardGwei)) return `<span class="mono">${fmtEth(p.elRewardGwei / 1e9, 5)}</span>`;
    if (!rpcConfigured) return `<span class="card-sub" title="Connect your execution client RPC in Setup">Not connected</span>`;
    if (p.elError) return `<span class="text-warn" title="${esc(p.elError)}">Unavailable</span>`;
    if (!p.blockNumber) return `<span class="card-sub">Waiting for block…</span>`;
    return `<span class="card-sub">Pricing…</span>`;
  };
  const builtBy = (p) => {
    if (p.status !== "proposed") return "";
    if (p.elKind === "mev-boost") {
      const tip = [p.builder, p.paidTo ? `Paid ${p.paidTo}` : ""].filter(Boolean).join(" · ");
      return `<span class="pill sky" title="${esc(tip)}">MEV-Boost</span>${p.builder ? `<div class="card-sub">${esc(p.builder)}</div>` : ""}`;
    }
    if (p.elKind === "local") return `<span class="pill">Local</span>`;
    return `<span class="card-sub">—</span>`;
  };

  const upcomingHtml = upcoming.length
    ? `<div class="prop-upcoming-list">
        ${upcoming
          .map((p) => {
            const eta = fmtRelativeUpcoming(p.timestamp);
            return `
          <div class="prop-upcoming">
            <div class="prop-upcoming-main">
              <span class="prop-diamond" aria-hidden="true">◆</span>
              <strong>Upcoming proposal</strong>
              <span class="mono prop-slot">Slot ${fmtNum(p.slot)}</span>
              ${showValidator ? `<span class="pill mono">#${esc(p.validatorIndex)}</span>` : ""}
            </div>
            <div class="prop-upcoming-time mono">
              ${eta ? `<span class="prop-eta">${esc(eta)}</span>` : ""}
              <span class="card-sub">${esc(fmtShortTime(p.timestamp))}</span>
            </div>
          </div>`;
          })
          .join("")}
      </div>`
    : "";

  const headerPills = [
    upcoming.length
      ? `<span class="pill gold">${upcoming.length === 1 ? "Upcoming" : `${upcoming.length} upcoming`}</span>`
      : "",
    proposedCount
      ? `<span class="pill green mono">${clTotal || elTotal ? `${fmtEth((clTotal + elTotal) / 1e9, 4)} recorded · ` : ""}${proposedCount} proposed</span>`
      : "",
  ]
    .filter(Boolean)
    .join("");

  return `
    <section class="card ${upcoming.length ? "prop-card-upcoming" : ""}">
      <div class="card-header ${!rows.length && !upcoming.length ? "prop-header-empty" : ""}">
        <h2 class="card-title">${esc(title)}</h2>
        ${headerPills ? `<div class="prop-header-pills">${headerPills}</div>` : ""}
      </div>
      ${upcomingHtml}
      ${
        rows.length
          ? `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Slot</th>
                    ${showValidator ? "<th>Validator</th>" : ""}
                    <th>When</th>
                    <th>Status</th>
                    <th title="Consensus reward paid to validator balance">Consensus</th>
                    <th title="Priority fees &amp; MEV paid to fee recipient">Tips &amp; MEV</th>
                    <th>Built by</th>
                  </tr>
                </thead>
                <tbody>
                  ${rows
                    .map(
                      (p) => `
                    <tr>
                      <td class="mono">${fmtNum(p.slot)}</td>
                      ${showValidator ? `<td class="mono">#${esc(p.validatorIndex)}</td>` : ""}
                      <td class="card-sub">${esc(fmtShortTime(p.timestamp))}</td>
                      <td>${p.status === "proposed" ? `<span class="pill green">Proposed</span>` : `<span class="pill red">Missed</span>`}</td>
                      <td class="mono">${p.status === "proposed" ? (Number.isFinite(p.clRewardGwei) ? fmtEth(p.clRewardGwei / 1e9, 5) : "—") : "—"}</td>
                      <td>${elCell(p)}</td>
                      <td>${builtBy(p)}</td>
                    </tr>`,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
          : !upcoming.length
            ? `<div class="card-sub">No proposals recorded yet.</div>`
            : ""
      }
      ${
        rows.some((p) => p.status === "proposed") && !rpcConfigured
          ? `<div class="card-sub rw-note">Tips &amp; MEV need your execution client's read-only RPC. <button type="button" class="link-btn" data-nav="setup">Set it up</button></div>`
          : ""
      }
    </section>`;
}

// ----- Grouping actions -----

async function assignValidatorsToGroup(ids, rawGroup, { quiet = false } = {}) {
  const idList = [...new Set(ids.map(String))];
  if (!idList.length) return false;
  const group = String(rawGroup || "").replace(/\s+/g, " ").trim();
  if (group.length > 40) {
    showToast("Group name must be 40 characters or fewer");
    return false;
  }
  const validators = state.snapshot?.beacon?.validators || [];
  const idSet = new Set(idList);
  try {
    let applied = group;
    if (!state.sampleMode) {
      const aliases = {};
      for (const v of validators) {
        if (idSet.has(String(v.index)) && v.pubkey) aliases[String(v.index)] = v.pubkey;
      }
      const res = await api("/api/validators/group", {
        method: "PUT",
        body: JSON.stringify({ validators: idList, group, aliases }),
      });
      if (state.snapshot?.settings && res.validatorGroups) {
        state.snapshot.settings.validatorGroups = res.validatorGroups;
      }
      applied = res.group || "";
    }
    for (const v of validators) {
      if (idSet.has(String(v.index))) v.group = applied;
    }
    if (!quiet) {
      const noun = `${idList.length} validator${idList.length === 1 ? "" : "s"}`;
      showToast(applied ? `Moved ${noun} to “${applied}”` : `Removed ${noun} from their group`);
    }
    return applied;
  } catch (err) {
    showToast(err.message);
    return false;
  }
}

async function assignCheckedToGroup(group) {
  const ids = [...valUi.checked];
  valUi.pickerOpen = false;
  valUi.pickerQuery = "";
  const result = await assignValidatorsToGroup(ids, group);
  if (result !== false) valUi.checked.clear();
  render();
}

async function createGroupFromChecked() {
  const name = valUi.newName.replace(/\s+/g, " ").trim();
  if (!name) {
    showToast("Give the new group a name");
    $("#vg-new-name")?.focus();
    return;
  }
  if (!valUi.checked.size) {
    showToast("Tick at least one validator to put in the group");
    return;
  }
  const applied = await assignValidatorsToGroup([...valUi.checked], name, { quiet: true });
  if (applied) {
    const n = valUi.checked.size;
    valUi.checked.clear();
    valUi.selectMode = false;
    valUi.creating = false;
    valUi.newName = "";
    valUi.groupKey = applied;
    valUi.collapsed.delete(applied);
    showToast(`Created group “${applied}” with ${n} validator${n === 1 ? "" : "s"}`);
  }
  render();
}

async function renameValidatorGroup(oldName, rawNewName) {
  const newName = String(rawNewName || "").replace(/\s+/g, " ").trim();
  valUi.renaming = null;
  if (!newName || newName === oldName) {
    render();
    return;
  }
  const members = (state.snapshot?.beacon?.validators || []).filter((v) => v.group === oldName);
  const applied = await assignValidatorsToGroup(
    members.map((v) => v.index),
    newName,
    { quiet: true },
  );
  if (applied) {
    if (valUi.groupKey === oldName) valUi.groupKey = applied;
    if (valUi.collapsed.delete(oldName)) {
      valUi.collapsed.add(applied);
      saveCollapsedGroups();
    }
    showToast(`Renamed “${oldName}” to “${applied}”`);
  }
  render();
}

async function deleteValidatorGroup(name) {
  valUi.menuGroup = null;
  const members = (state.snapshot?.beacon?.validators || []).filter((v) => v.group === name);
  const result = await assignValidatorsToGroup(
    members.map((v) => v.index),
    "",
    { quiet: true },
  );
  if (result !== false) {
    if (valUi.groupKey === name) valUi.groupKey = null;
    if (valUi.collapsed.delete(name)) saveCollapsedGroups();
    showToast(`Deleted group “${name}” · ${members.length} validator${members.length === 1 ? "" : "s"} moved to Ungrouped`);
  }
  render();
}

function toggleCheckedValidator(id, { range = false } = {}) {
  if (range && valUi.lastChecked && valUi.lastChecked !== id) {
    const order = $$("#vg-scroll [data-vg-row]").map((el) => el.dataset.vgRow);
    const a = order.indexOf(valUi.lastChecked);
    const b = order.indexOf(id);
    if (a >= 0 && b >= 0) {
      const [from, to] = a < b ? [a, b] : [b, a];
      for (const rid of order.slice(from, to + 1)) valUi.checked.add(rid);
      valUi.lastChecked = id;
      return;
    }
  }
  if (valUi.checked.has(id)) valUi.checked.delete(id);
  else valUi.checked.add(id);
  valUi.lastChecked = id;
}

function toggleCheckedGroup(key) {
  const members = (state.snapshot?.beacon?.validators || []).filter(
    (v) => groupKeyOf(v) === key && matchesValidatorSearch(v, valUi.search),
  );
  const ids = members.map((v) => String(v.index));
  const allChecked = ids.length > 0 && ids.every((id) => valUi.checked.has(id));
  for (const id of ids) {
    if (allChecked) valUi.checked.delete(id);
    else valUi.checked.add(id);
  }
}

function refreshValidatorList() {
  const scroller = $("#vg-scroll");
  if (!scroller || !state.snapshot) return;
  const all = state.snapshot.beacon?.validators || [];
  scroller.innerHTML = renderValidatorSections(all, getActiveValidator(all));
  applyValidatorGroupingDomState(scroller);
}

function openValidatorFromGroup(id) {
  state.selectedValidator = String(id);
  valUi.groupKey = null;
  render();
  scrollSelectedValidatorIntoView();
}

function handleValidatorGroupingClick(e) {
  const t = e.target;
  if (!(t instanceof Element)) return;

  if (t.closest("#btn-vg-select")) {
    if (valUi.selectMode) {
      exitValidatorSelectMode();
    } else {
      exitValidatorSelectMode();
      valUi.selectMode = true;
    }
    render();
    return;
  }
  if (t.closest("#btn-vg-cancel-create")) {
    exitValidatorSelectMode();
    render();
    return;
  }
  if (t.closest("#btn-vg-new")) {
    exitValidatorSelectMode();
    valUi.selectMode = true;
    valUi.creating = true;
    render();
    $("#vg-new-name")?.focus();
    return;
  }
  if (t.closest("#btn-vg-create")) {
    createGroupFromChecked();
    return;
  }
  if (t.closest("#vg-new-name")) return;
  if (t.closest("#btn-vg-picker")) {
    valUi.pickerOpen = !valUi.pickerOpen;
    valUi.pickerQuery = "";
    render();
    if (valUi.pickerOpen) $("#vg-picker-input")?.focus();
    return;
  }
  if (t.closest("#btn-vg-ungroup")) {
    assignCheckedToGroup("");
    return;
  }
  const assignBtn = t.closest("[data-vg-assign]");
  if (assignBtn) {
    assignCheckedToGroup(assignBtn.dataset.vgAssign);
    return;
  }
  const menuBtn = t.closest("[data-vg-menu]");
  if (menuBtn) {
    valUi.menuGroup = valUi.menuGroup === menuBtn.dataset.vgMenu ? null : menuBtn.dataset.vgMenu;
    render();
    return;
  }
  const renameBtn = t.closest("[data-vg-rename]");
  if (renameBtn) {
    valUi.renaming = renameBtn.dataset.vgRename;
    valUi.menuGroup = null;
    render();
    const input = $("#vg-rename-input");
    input?.focus();
    input?.select();
    return;
  }
  const deleteBtn = t.closest("[data-vg-delete]");
  if (deleteBtn) {
    deleteValidatorGroup(deleteBtn.dataset.vgDelete);
    return;
  }
  if (t.closest("[data-vg-popover], .vg-rename, #vg-search")) return;

  const collapseBtn = t.closest("[data-vg-collapse]");
  if (collapseBtn) {
    const key = collapseBtn.dataset.vgCollapse;
    if (valUi.collapsed.has(key)) valUi.collapsed.delete(key);
    else valUi.collapsed.add(key);
    valUi.menuGroup = null;
    saveCollapsedGroups();
    render();
    return;
  }
  const row = t.closest("[data-vg-row]");
  if (row) {
    const id = row.dataset.vgRow;
    valUi.menuGroup = null;
    if (valUi.selectMode) {
      toggleCheckedValidator(id, { range: e.shiftKey });
      render();
    } else {
      state.selectedValidator = id;
      valUi.groupKey = null;
      render();
    }
    return;
  }
  const head = t.closest("[data-vg-head]");
  if (head) {
    const key = head.dataset.vgHead;
    if (valUi.selectMode) {
      toggleCheckedGroup(key);
    } else {
      valUi.groupKey = key;
      valUi.menuGroup = null;
      if (valUi.collapsed.delete(key)) saveCollapsedGroups();
    }
    render();
    return;
  }
  if (t.closest("[data-vg-all]")) {
    valUi.groupKey = ALL_VALIDATORS_KEY;
    valUi.menuGroup = null;
    if (valUi.collapsed.size) {
      valUi.collapsed.clear();
      saveCollapsedGroups();
    }
    render();
    return;
  }
  const memberRow = t.closest("[data-vg-open]");
  if (memberRow) {
    openValidatorFromGroup(memberRow.dataset.vgOpen);
  }
}

function handleValidatorGroupingKeydown(e) {
  const t = e.target;
  if (!(t instanceof Element)) return;
  if (t.id === "vg-new-name") {
    if (e.key === "Enter") {
      e.preventDefault();
      createGroupFromChecked();
    } else if (e.key === "Escape") {
      e.preventDefault();
      exitValidatorSelectMode();
      render();
    }
    return;
  }
  if (t.id === "vg-picker-input") {
    if (e.key === "Enter") {
      e.preventDefault();
      const first = $("#vg-picker-opts [data-vg-assign]");
      if (first) assignCheckedToGroup(first.dataset.vgAssign);
    } else if (e.key === "Escape") {
      valUi.pickerOpen = false;
      render();
      $("#btn-vg-picker")?.focus();
    }
    return;
  }
  if (t.id === "vg-rename-input") {
    if (e.key === "Enter") {
      e.preventDefault();
      renameValidatorGroup(t.dataset.vgRenameInput, t.value);
    } else if (e.key === "Escape") {
      valUi.renaming = null;
      render();
    }
    return;
  }
  if (t.id === "vg-search") {
    if (e.key === "Escape" && valUi.search) {
      valUi.search = "";
      t.value = "";
      refreshValidatorList();
    }
    return;
  }
  if (e.key === "Escape" && (valUi.menuGroup || valUi.pickerOpen)) {
    e.preventDefault();
    valUi.menuGroup = null;
    valUi.pickerOpen = false;
    render();
    return;
  }
  if (e.key === "Escape" && (valUi.creating || valUi.selectMode)) {
    e.preventDefault();
    exitValidatorSelectMode();
    render();
    return;
  }
  if ((e.key === "Enter" || e.key === " ") && t.matches("[data-vg-row], [data-vg-head], [data-vg-all], [data-vg-open]")) {
    e.preventDefault();
    t.click();
  }
}

function handleValidatorGroupingInput(e) {
  const t = e.target;
  if (t.id === "vg-new-name") {
    valUi.newName = t.value;
    const btn = $("#btn-vg-create");
    if (btn) btn.disabled = !(t.value.trim() && valUi.checked.size);
  } else if (t.id === "vg-search") {
    valUi.search = t.value;
    refreshValidatorList();
  } else if (t.id === "vg-picker-input") {
    valUi.pickerQuery = t.value;
    const opts = $("#vg-picker-opts");
    if (opts) opts.innerHTML = renderGroupPickerOptions(state.snapshot?.beacon?.validators || []);
  }
}

function clearDropHighlight() {
  $$(".vg-group.drag-over").forEach((el) => el.classList.remove("drag-over"));
}

function bindValidatorGroupingHandlers(region) {
  if (!region || region.dataset.vgBound === "1") return;
  region.dataset.vgBound = "1";
  region.addEventListener("click", handleValidatorGroupingClick);
  region.addEventListener("keydown", handleValidatorGroupingKeydown);
  region.addEventListener("input", handleValidatorGroupingInput);
  region.addEventListener("focusout", (e) => {
    const t = e.target;
    if (vgRerendering || t?.id !== "vg-rename-input" || valUi.renaming !== t.dataset.vgRenameInput) return;
    renameValidatorGroup(t.dataset.vgRenameInput, t.value);
  });
  region.addEventListener("dragstart", (e) => {
    const row = e.target instanceof Element ? e.target.closest("[data-vg-row]") : null;
    if (!row || valUi.selectMode) return;
    e.dataTransfer.setData("text/plain", row.dataset.vgRow);
    e.dataTransfer.effectAllowed = "move";
    row.classList.add("dragging");
  });
  region.addEventListener("dragover", (e) => {
    const zone = e.target instanceof Element ? e.target.closest("[data-vg-drop]") : null;
    if (!zone) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (!zone.classList.contains("drag-over")) {
      clearDropHighlight();
      zone.classList.add("drag-over");
    }
  });
  region.addEventListener("dragleave", (e) => {
    const zone = e.target instanceof Element ? e.target.closest("[data-vg-drop]") : null;
    if (zone && !zone.contains(e.relatedTarget)) zone.classList.remove("drag-over");
  });
  region.addEventListener("drop", async (e) => {
    const zone = e.target instanceof Element ? e.target.closest("[data-vg-drop]") : null;
    clearDropHighlight();
    if (!zone) return;
    e.preventDefault();
    const id = e.dataTransfer.getData("text/plain");
    const key = zone.dataset.vgDrop;
    const v = (state.snapshot?.beacon?.validators || []).find((x) => String(x.index) === id);
    if (!v || groupKeyOf(v) === key) return;
    await assignValidatorsToGroup([id], key === UNGROUPED_KEY ? "" : key);
    render();
  });
  region.addEventListener("dragend", () => {
    clearDropHighlight();
    $$(".vg-row.dragging").forEach((el) => el.classList.remove("dragging"));
  });
}

// Close the group picker / group menu when clicking anywhere else or pressing Escape.
document.addEventListener("click", (e) => {
  if (!valUi.pickerOpen && !valUi.menuGroup) return;
  const t = e.target;
  if (t instanceof Element && t.closest("[data-vg-popover], #btn-vg-picker, [data-vg-menu]")) return;
  if (!document.body.contains(t)) return;
  valUi.pickerOpen = false;
  valUi.menuGroup = null;
  if (state.view === "validators") render();
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || state.view !== "validators") return;
  const target = e.target;
  if (target instanceof Element && target.id === "vg-search" && valUi.search) return;
  if (valUi.pickerOpen || valUi.menuGroup) {
    valUi.pickerOpen = false;
    valUi.menuGroup = null;
    render();
    return;
  }
  if (valUi.renaming) {
    valUi.renaming = null;
    render();
    return;
  }
  if (valUi.creating || valUi.selectMode) {
    exitValidatorSelectMode();
    render();
  }
});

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

function renderPollingNotice(beacon) {
  if (!beacon?.pollingPaused) return "";
  const pressure = {
    host: "Host memory is low. Waiting for available RAM to recover.",
    consensus: "Beacon memory use is high. Waiting for it to fall.",
    recovering: "Memory is recovering. Checks resume after a minute of healthy readings.",
  }[beacon.memoryPressure];
  const reason = pressure || (beacon.cooldownUntil
    ? `Beacon API request failed. Next check after ${esc(fmtShortTime(beacon.cooldownUntil))}.`
    : "Waiting for the beacon node to sync and report a healthy head and finality.");
  return `<div class="banner warn"><div><strong>Validator checks paused.</strong> ${reason} Any balances shown are cached.</div></div>`;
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
  const syncCount = (beacon.syncCommittee?.watchedInCommittee || []).length;
  const nextProposal = (beacon.proposals || []).find((p) => p.status === "scheduled");

  return `
    ${renderPollingNotice(beacon)}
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
        <div class="kpi-label">Fleet Vote Efficiency</div>
        <div class="kpi-value">${avgEff !== null ? `${avgEff}%` : "—"}</div>
        <div class="kpi-foot">
          <span>${effVals.length}/${validators.length} with vote data</span>
          ${
            syncCount > 0
              ? `<span class="pill sky">Sync Committee (${syncCount})</span>`
              : ""
          }
        </div>
      </div>

      <div class="card">
        <div class="kpi-label">Total Staked Balance${beacon.balancesAsOf ? ` · ${esc(fmtShortTime(beacon.balancesAsOf))}` : ""}</div>
        <div class="kpi-value">${validators.length ? fmtEth(totalBalance, 4) : "—"}</div>
        <div class="kpi-foot kpi-foot-stack">
          <span>24h: <strong class="mono">${has24h ? fmtSignedEth(total24h) : "—"}</strong></span>
          ${renderAprReadout(validators, { compact: true })}
        </div>
      </div>

      ${(() => {
        const syncInfo = getBeaconSyncSummary(beacon, prom);
        const valClass =
          syncInfo.level === "err" ? "text-err" : syncInfo.level === "warn" ? "text-warn" : "";
        const footHtml =
          syncInfo.slotLag > 4
            ? `<span>${fmtNum(syncInfo.slotLag)} slots${syncInfo.lagDuration ? ` (~${esc(syncInfo.lagDuration)})` : ""} behind</span>`
            : syncInfo.optimistic
              ? `<span>EL syncing</span><span class="dot-sep dot-sep-tight" aria-hidden="true">·</span><span>cannot attest</span>`
              : `<span>CL peers: ${fmtNum(prom.consensus?.peers)}</span><span class="dot-sep dot-sep-tight" aria-hidden="true">·</span><span>EL peers: ${fmtNum(prom.execution?.peers)}</span>`;
        return `
      <div class="card">
        <div class="kpi-label">Node Sync &amp; Peers${beacon.node?.syncSource === "prometheus" ? " · Prometheus" : ""}</div>
        <div class="kpi-value ${valClass}">${esc(syncInfo.kpi)}</div>
        <div class="kpi-foot mono">
          ${footHtml}
        </div>
      </div>`;
      })()}

      <div class="card">
        <div class="kpi-label">Host Hardware</div>
        <div class="kpi-value">${
          prom.host?.diskMaxPct !== null && prom.host?.diskMaxPct !== undefined
            ? `${prom.host.diskMaxPct.toFixed(1)}% <span class="card-sub">disk</span>`
            : "—"
        }</div>
        <div class="kpi-foot mono">
          <span>CPU ${prom.host?.cpuPct !== null && prom.host?.cpuPct !== undefined ? `${prom.host.cpuPct.toFixed(0)}%` : "—"}</span>
          <span class="dot-sep dot-sep-tight" aria-hidden="true">·</span>
          <span>RAM ${prom.host?.ramPct !== null && prom.host?.ramPct !== undefined ? `${prom.host.ramPct.toFixed(0)}%` : "—"}</span>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Validator Watchlist &amp; 32-Epoch Attestation Ribbon</h2>
          <div class="card-sub">Efficiency uses observed source, target and head votes. Activity-only checks are excluded.</div>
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
                    <th>Vote efficiency</th>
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
                      <td>${statusPill(v, beacon)}</td>
                      <td class="mono">${fmtEth(v.balanceEth, 4)} <span class="card-sub">/ ${fmtNum(v.effectiveBalanceEth)}</span></td>
                      <td><span class="pill ${v.withdrawalType?.code === "0x02" ? "gold" : ""}">${esc(v.withdrawalType?.code || "—")}</span></td>
                      <td>${renderNextSweepCell(v.nextSweep)}</td>
                      <td class="mono">${formatParticipation(v)}</td>
                      <td>${renderAttestationRibbon(v.attestations)}</td>
                      <td class="mono">${fmtSignedEth(v.delta24hEth)}</td>
                    </tr>`,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
          : beacon.pollingPaused ? `<div class="card-sub">Waiting for fresh validator data.</div>`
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

function getWatchlistEntries(snap) {
  if (snap?.sample) {
    return (snap.beacon?.validators || []).map((v) => ({
      id: String(v.index),
      group: v.group || "",
      pubkey: v.pubkey || "",
    }));
  }
  const watchlist = snap?.settings?.validators || [];
  const groups = snap?.settings?.validatorGroups || {};
  const byId = new Map();
  for (const v of snap?.beacon?.validators || []) {
    byId.set(String(v.index), v);
    if (v.pubkey) byId.set(v.pubkey.toLowerCase(), v);
  }
  return watchlist.map((id) => {
    const match = byId.get(String(id)) || byId.get(String(id).toLowerCase());
    return {
      id: String(id),
      group: groups[id] || match?.group || "",
      pubkey: match?.pubkey || (String(id).startsWith("0x") ? String(id) : ""),
    };
  });
}

function renderValidatorWatchlistPills(snap) {
  const entries = getWatchlistEntries(snap);
  if (!entries.length) return "";

  return `<div class="val-watchlist-pills">
    ${entries
      .map(({ id }) => {
        const label = id.startsWith("0x") ? shortHex(id) : `#${id}`;
        return `
      <span class="pill mono">
        ${esc(label)}
        <button type="button" class="pill-remove" data-remove-val="${esc(id)}" title="Remove" aria-label="Remove ${esc(id)}">×</button>
      </span>`;
      })
      .join("")}
  </div>`;
}

let ledgerReqCounter = 0;

function getLedgerKey(validatorIndex, filter = state.ledgerFilter) {
  return `${state.sampleMode ? "sample" : "live"}:${String(validatorIndex)}:${filter}`;
}

function matchesLedgerFilter(record, filter) {
  if (!record) return false;
  if (filter === "missed") return record.status === "missed";
  if (filter === "issues") return record.status === "missed" || record.status === "suboptimal" || record.status === "inactive";
  return true;
}

async function fetchLedgerPage(validatorIndex, { reset = false } = {}) {
  const filter = state.ledgerFilter;
  const key = getLedgerKey(validatorIndex, filter);
  const offset = reset ? 0 : state.ledgerCache.key === key ? state.ledgerCache.records.length : 0;
  const limit = reset ? 50 : 100;
  const reqId = ++ledgerReqCounter;

  if (reset) {
    state.ledgerCache = {
      key,
      loading: true,
      records: [],
      total: 0,
      totalAll: 0,
      issuesCount: 0,
      missedCount: 0,
      hasMore: false,
      retentionEpochs: 1600,
      error: null,
    };
  } else {
    state.ledgerCache.loading = true;
    state.ledgerCache.error = null;
  }

  try {
    const qs = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
      filter,
    });
    if (state.sampleMode) qs.set("sample", "1");
    const data = await api(`/api/validators/${encodeURIComponent(validatorIndex)}/attestations?${qs}`);
    if (reqId !== ledgerReqCounter) return;
    if (getLedgerKey(validatorIndex, state.ledgerFilter) !== key) return;

    const incoming = Array.isArray(data.records) ? data.records : [];
    let merged = incoming;
    if (!reset && state.ledgerCache.key === key && state.ledgerCache.records.length > 0) {
      const seen = new Set(state.ledgerCache.records.map((r) => r.epoch));
      merged = [...state.ledgerCache.records, ...incoming.filter((r) => !seen.has(r.epoch))];
    }
    state.ledgerCache = {
      key,
      loading: false,
      records: merged,
      total: Number(data.total || merged.length),
      totalAll: Number(data.totalAll || merged.length),
      issuesCount: Number(data.issuesCount || 0),
      missedCount: Number(data.missedCount || 0),
      hasMore: Boolean(data.hasMore),
      retentionEpochs: Number(data.retentionEpochs || 1600),
      error: null,
    };
    if (state.view === "validators") {
      render();
    }
  } catch (err) {
    if (reqId !== ledgerReqCounter) return;
    state.ledgerCache.loading = false;
    state.ledgerCache.error = err.message || "Failed to load attestation history";
    if (state.view === "validators") {
      render();
    }
  }
}

function getLedgerDisplayData(active) {
  const filter = state.ledgerFilter;
  const key = getLedgerKey(active.index, filter);
  const liveRecent = [...(active.attestations || [])].reverse();

  if (state.ledgerCache.key === key && !state.ledgerCache.error && (state.ledgerCache.records.length > 0 || !state.ledgerCache.loading)) {
    const byEpoch = new Map();
    for (const r of state.ledgerCache.records) {
      byEpoch.set(Number(r.epoch), r);
    }
    let addedNew = 0;
    for (const r of liveRecent) {
      const epoch = Number(r.epoch);
      if (matchesLedgerFilter(r, filter)) {
        if (!byEpoch.has(epoch)) addedNew += 1;
        byEpoch.set(epoch, r);
      } else {
        byEpoch.delete(epoch);
      }
    }
    const records = [...byEpoch.values()].sort((a, b) => Number(b.epoch) - Number(a.epoch));
    return {
      records,
      total: Math.max(records.length, state.ledgerCache.total + addedNew),
      totalAll: Math.max(active.attestationHistoryCount || 0, state.ledgerCache.totalAll + addedNew),
      issuesCount: state.ledgerCache.issuesCount,
      missedCount: state.ledgerCache.missedCount,
      hasMore: state.ledgerCache.hasMore,
      loading: state.ledgerCache.loading,
      needsInitialFetch: false,
    };
  }

  const fallbackRecords = liveRecent.filter((r) => matchesLedgerFilter(r, filter));
  const fallbackIssues = liveRecent.filter((r) => r.status === "missed" || r.status === "suboptimal" || r.status === "inactive").length;
  const fallbackMissed = liveRecent.filter((r) => r.status === "missed").length;
  return {
    records: fallbackRecords,
    total: fallbackRecords.length,
    totalAll: Math.max(liveRecent.length, active.attestationHistoryCount || 0),
    issuesCount: fallbackIssues,
    missedCount: fallbackMissed,
    hasMore: false,
    loading: state.ledgerCache.key === key && state.ledgerCache.loading,
    needsInitialFetch: state.ledgerCache.key !== key,
  };
}

function renderValidatorDetailRegion(snap) {
  const notice = renderPollingNotice(snap.beacon);
  if (notice && !snap.beacon.validators?.length) return notice;
  return notice + renderValidatorDetails(snap);
}

function renderValidatorDetails(snap) {
  const allValidators = snap.beacon?.validators || [];
  const withdrawals = snap.beacon?.withdrawals || [];

  if (!state.selectedValidator && allValidators.length > 0) {
    state.selectedValidator = allValidators[0].index;
  }
  const active = getActiveValidator(allValidators);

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

  pruneValidatorGroupingUi(allValidators);
  const picker = renderValidatorPicker(snap, allValidators, active);
  const groupMembers = getSelectedGroupMembers(allValidators);
  if (groupMembers) {
    return `<div class="split-view vg-split">${picker}${renderGroupDetail(snap, groupMembers)}</div>`;
  }

  const validatorWithdrawals = withdrawals.filter(
    (w) => String(w.validatorIndex) === String(active.index),
  );

  return `<div class="split-view vg-split">
      ${picker}

      <div class="val-detail-stack">
        <div class="card">
          <div class="card-header val-detail-head">
            <div class="val-detail-id">
              <h2 class="card-title mono">Validator #${esc(active.index)}</h2>
              <div class="card-sub mono val-pubkey">${esc(shortHex(active.pubkey, 16, 12))}</div>
            </div>
            <div class="val-badges">
              ${active.group ? `<span class="pill group-pill">${esc(active.group)}</span>` : ""}
              ${statusPill(active, snap.beacon)}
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
              <div class="kpi-label">Vote Efficiency</div>
              <div class="kpi-value val-kpi-value">${formatParticipation(active)}</div>
              <div class="card-sub mono">${active.voteEpochCount ?? active.attestations.length}/32 epochs · ${["unknown", "stale"].includes(active.liveness) ? "—" : active.consecutiveMisses} ${active.participationSource === "liveness" ? "inactive" : "missed"}</div>
            </div>
            <div class="val-kpi val-kpi-delta">
              <div class="kpi-label">24h / 7d Delta</div>
              <div class="kpi-value val-kpi-value">${fmtSignedEth(active.delta24hEth)}</div>
              <div class="card-sub mono">7d: ${fmtSignedEth(active.delta7dEth)}</div>
            </div>
            ${renderNextSweepKpi(active)}
          </div>

          ${renderAprReadout([active])}

          <div class="val-spark-section">
            ${renderDailyRewards([active.index])}
          </div>

          <div class="val-meta">
            <div class="card-sub">Withdrawal address: <span class="mono">${esc(shortHex(active.withdrawalAddress, 12, 8))}</span></div>
            <div class="card-sub">Activation epoch: <span class="mono">${esc(active.activationEpoch || "—")}</span></div>
          </div>
        </div>

        ${renderProposalsCard(
          (snap.beacon?.proposals || []).filter((p) => String(p.validatorIndex) === String(active.index)),
        )}

        <div class="card">
          <div class="card-header val-ledger-head">
            <div>
              <h2 class="card-title">Attestation Epoch Ledger</h2>
              <div class="card-sub">${
                snap.beacon?.node?.headStale
                  ? `<span class="text-warn">Beacon node head is at epoch ${fmtNum(snap.beacon.node.currentEpoch)} (${fmtNum(Math.max(0, (snap.beacon.clock?.epoch || 0) - snap.beacon.node.currentEpoch))} epochs behind network clock) — newer epochs appear once the node catches up.</span>`
                  : snap.sample ? "Sample rewards and vote history."
                  : active.participationSource === "prometheus"
                    ? "Prysm votes via Prometheus · weights 14/26/14. Net change includes all balance movements between reports, including withdrawals."
                    : "Waiting for fresh Prysm vote metrics. Check VC_METRICS_URL and account metrics. Activity checks alone cannot measure vote efficiency."
              }</div>
            </div>
            ${renderAttestationRibbon(active.attestations)}
          </div>
          ${(() => {
            const ledger = getLedgerDisplayData(active);
            const hasAny = ledger.totalAll > 0 || (active.attestations || []).length > 0;
            if (!hasAny) {
              return `<div class="card-sub">Waiting for participation data from your Beacon API.</div>`;
            }
            return `
              <div class="ledger-controls">
                <div class="group-chips" role="group" aria-label="Filter attestation ledger">
                  <button type="button" class="group-chip ${state.ledgerFilter === "all" ? "active" : ""}" data-ledger-filter="all">All (${fmtNum(ledger.totalAll)})</button>
                  <button type="button" class="group-chip ${state.ledgerFilter === "issues" ? "active" : ""}" data-ledger-filter="issues">Issues (${fmtNum(ledger.issuesCount)})</button>
                  <button type="button" class="group-chip ${state.ledgerFilter === "missed" ? "active" : ""}" data-ledger-filter="missed">Missed (${fmtNum(ledger.missedCount)})</button>
                </div>
                <span class="card-sub mono">Showing ${fmtNum(ledger.records.length)} of ${fmtNum(ledger.total)}</span>
              </div>
              ${
                ledger.records.length
                  ? `<div class="table-wrap ledger-scroll">
                      <table class="ledger-table">
                        <thead>
                          <tr><th>Epoch</th><th>Outcome</th><th>Source</th><th>Target</th><th>Head</th><th>Efficiency</th><th>${snap.sample ? "Reward" : "Net change"}</th></tr>
                        </thead>
                        <tbody>
                          ${ledger.records
                            .map((a) => {
                              const eff = computeEpochEfficiencyClient(a);
                              const pillClass =
                                a.status === "optimal" || a.status === "live"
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
                              <td class="mono">${ledgerAmount(a)}</td>
                            </tr>`;
                            })
                            .join("")}
                        </tbody>
                      </table>
                    </div>`
                  : `<div class="card-sub">${ledger.loading ? "Loading attestation history…" : "No epochs match this filter."}</div>`
              }
              ${
                ledger.hasMore
                  ? `<div class="ledger-footer">
                      <button type="button" class="btn btn-sm" id="btn-ledger-more" data-val-index="${esc(active.index)}" ${ledger.loading ? "disabled" : ""}>
                        ${ledger.loading ? "Loading…" : `Load older epochs (${fmtNum(ledger.total - ledger.records.length)} more)`}
                      </button>
                    </div>`
                  : ""
              }`;
          })()}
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
  } else if (el.up === false) {
    elLevel = "err";
    elLabel = "Down";
    elIssues.push(`<span class="pill red">Down</span>`);
  } else if (beacon.node?.isOptimistic) {
    elLevel = "warn";
    elLabel = "Syncing (optimistic)";
    elIssues.push(`<span class="pill amber">Syncing</span>`);
  } else if (el.up === true) {
    elLevel = "ok";
    elLabel = "Up";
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
    if (beacon.node?.headStale && !beacon.node?.reportedIsSyncing) {
      bumpCl("err", "Stalled", `<span class="pill red">Stalled</span>`);
    } else if (beacon.node?.isSyncing) {
      bumpCl("warn", "Syncing", `<span class="pill amber">Syncing</span>`);
    } else {
      bumpCl("ok", "Synced");
    }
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
  const secPerSlot = Math.max(1, Number(beacon.clock?.secondsPerSlot || 12));
  const finalizedEpoch = beacon.finality?.finalizedEpoch ?? cl.finalizedEpoch;
  const finalityGap = beacon.finality?.gap ?? null;
  const finalitySub = beacon.finality?.stale
    ? `${fmtNum(beacon.finality.clockLagEpochs)} epochs behind`
    : finalityGap !== null
      ? `gap ${esc(finalityGap)}`
      : "";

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
    clockStr = `<span class="${highDrift ? "text-warn" : ""}">${esc(off || "—")}</span>${host.clockSynced === true ? `<span class="dot-sep" aria-hidden="true">·</span><span class="card-sub">synced</span>` : ""}`;
  }

  const fsRows = filesystems
    .map((f) => {
      const used = Math.min(100, Math.max(0, f.usedPct));
      const fill = f.usedPct >= critPct ? "red" : f.usedPct >= warnPct ? "amber" : "";
      const meta = [
        isNum(f.availBytes) && isNum(f.sizeBytes) ? nowrap(`${fmtBytes(f.availBytes)} free of ${fmtBytes(f.sizeBytes)}`) : null,
        isNum(f.daysUntilFull) ? nowrap(`~${fmtNum(f.daysUntilFull)}d runway`) : null,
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
            beacon.node?.syncSource === "prometheus" ? "Head slot · Prometheus" : "Head slot",
            fmtNum(headSlot),
            isNum(slotLag)
              ? slotLag === 0
                ? "0 behind"
                : slotLag > 4
                  ? `${fmtNum(slotLag)} slots (~${fmtDuration(slotLag * secPerSlot)}) behind`
                  : `${fmtNum(slotLag)} slot${slotLag === 1 ? "" : "s"} behind`
              : "",
          )}
          ${nodeKpi("Finalized epoch", fmtNum(finalizedEpoch), finalitySub)}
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
                  <div style="min-width:0">
                    <div style="display:flex;align-items:center;gap:8px;margin-bottom:3px;flex-wrap:wrap">
                      ${severityPill(a.severity)}
                      ${a.acknowledged ? `<span class="pill">Acknowledged</span>` : ""}
                      ${a.pendingRetryChannels?.length ? `<span class="pill amber" title="${esc(a.lastDeliveryError || "Delivery failed; retry scheduled")}">Retry Pending</span>` : ""}
                      <strong>${esc(a.title)}</strong>
                    </div>
                    <div class="card-sub">${esc(a.message)}</div>
                    ${a.pendingRetryChannels?.length && a.lastDeliveryError ? `<div class="card-sub" style="color:var(--amber);margin-top:3px">Delivery retry pending (${esc(a.lastDeliveryError)})</div>` : ""}
                  </div>
                  <div class="card-sub mono rule-time">${fmtShortTime(a.triggeredAt)}</div>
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
          <label class="rule-check"><input type="checkbox" name="missedAttestationsEnabled" ${rules.missedAttestationsEnabled ? "checked" : ""}/> Consecutive missed attestations or inactive checks</label>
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
          <div class="card-sub">PocketWatch reads Prysm votes and balances automatically from Prometheus. Set <code>VC_METRICS_URL</code> to the validator client metrics endpoint in Pockets. Beacon reward requests are disabled.</div>
        </div>
        <div style="display:flex;align-items:flex-end;gap:8px">
          <button class="btn btn-gold" type="submit">Save &amp; Connect</button>
        </div>
      </form>
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Execution Client RPC (Optional, Read-Only)</h2>
          <div class="card-sub">Tracks withdrawals using execution blocks and adds tips &amp; MEV to your proposals. PocketWatch checks the chain ID and block timestamps, and falls back to Beacon blocks if withdrawal data is unavailable or inconsistent. Only proposal pricing needs transaction details or receipts.</div>
        </div>
        <span id="exec-rpc-status">${settings.executionRpcConfigured ? `<span class="pill">Configured</span>` : `<span class="pill">Not connected</span>`}</span>
      </div>
      <form id="form-execution-rpc" class="form-row">
        <div class="field">
          <label>JSON-RPC URL (e.g. <code>http://100.64.0.10:8545</code>)${settings.executionRpcFromEnv ? " · set via EXECUTION_RPC_URL" : ""}</label>
          <input type="url" id="input-execution-rpc" value="" placeholder="${esc(settings.executionRpcPreview || "http://100.64.0.10:8545")}" autocomplete="off" />
        </div>
        <div style="display:flex;align-items:flex-end;gap:8px">
          <button class="btn btn-gold" type="submit">Save</button>
          <button class="btn" type="button" id="btn-test-execution-rpc" ${settings.executionRpcConfigured ? "" : "disabled"}>Test</button>
          ${settings.executionRpcConfigured && !settings.executionRpcFromEnv ? `<button class="btn btn-subtle" type="button" id="btn-clear-execution-rpc">Remove</button>` : ""}
        </div>
      </form>
      <div class="exec-rpc-safety">
        <div class="kpi-label" style="margin-bottom:6px">Keep it safe</div>
        <ul class="card-sub">
          <li>Enable only the <code>eth</code> API namespace (e.g. Geth <code>--http.api eth</code>, Nethermind <code>--JsonRpc.EnabledModules Eth</code>, Reth <code>--http.api eth</code>). Never <code>admin</code>, <code>debug</code>, <code>personal</code>, or <code>txpool</code>.</li>
          <li>Bind it to your LAN, Tailscale, or Docker network and firewall it to the PocketWatch host. Never expose it to the internet.</li>
          <li>Never use the Engine API (<code>8551</code>) or its JWT secret — PocketWatch refuses them.</li>
        </ul>
      </div>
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

async function testExecutionRpc() {
  const el = $("#exec-rpc-status");
  if (el) el.innerHTML = `<span class="pill">Testing…</span>`;
  try {
    const res = await api("/api/execution/status");
    const html = !res.configured
      ? `<span class="pill">Not connected</span>`
      : res.ok
        ? `<span class="pill green">Connected · chain ${esc(res.chainId)}</span>`
        : `<span class="pill red" title="${esc(res.error || "")}">Error</span>`;
    if ($("#exec-rpc-status")) $("#exec-rpc-status").innerHTML = html;
    if (res.configured && !res.ok) showToast(`Execution RPC: ${res.error || "unreachable"}`);
  } catch (err) {
    if ($("#exec-rpc-status")) $("#exec-rpc-status").innerHTML = `<span class="pill red">Error</span>`;
    showToast(err.message);
  }
}

function scrollSelectedValidatorIntoView() {
  const scroller = $("#vg-scroll");
  const selected = scroller?.querySelector(".vg-row.selected");
  if (!scroller || !selected) return;
  const box = scroller.getBoundingClientRect();
  const row = selected.getBoundingClientRect();
  // Leave room for the pinned group header at the top of the list.
  if (row.top < box.top + 40 || row.bottom > box.bottom) {
    scroller.scrollTop += row.top - box.top - box.height / 2 + row.height / 2;
  }
}

const VG_FOCUSABLE_IDS = ["vg-search", "vg-picker-input", "vg-rename-input", "vg-new-name"];
let vgRerendering = false;

function updateValidatorsInPlace(snap) {
  const pillsEl = $("#val-watchlist-pills");
  const detailEl = $("#val-detail-region");
  if (!pillsEl || !detailEl) return false;

  const addGroupDatalist = $("#val-add-group-options");
  if (addGroupDatalist) {
    addGroupDatalist.innerHTML = getAllGroupNames(snap)
      .map((g) => `<option value="${esc(g)}"></option>`)
      .join("");
  }

  pillsEl.innerHTML = renderValidatorWatchlistPills(snap);

  // Preserve focus/caret in grouping inputs and scroll positions across re-renders.
  const focused = document.activeElement;
  const focusId = detailEl.contains(focused) && VG_FOCUSABLE_IDS.includes(focused?.id) ? focused.id : null;
  const selStart = focusId ? focused.selectionStart : null;
  const selEnd = focusId ? focused.selectionEnd : null;
  const prevListScrollTop = detailEl.querySelector("#vg-scroll")?.scrollTop || 0;
  const prevLedgerScrollTop = detailEl.querySelector(".ledger-scroll")?.scrollTop || 0;

  vgRerendering = true;
  try {
    detailEl.innerHTML = renderValidatorDetailRegion(snap);
  } finally {
    vgRerendering = false;
  }
  applyValidatorGroupingDomState(detailEl);

  const nextList = detailEl.querySelector("#vg-scroll");
  if (nextList && prevListScrollTop > 0) nextList.scrollTop = prevListScrollTop;
  const nextLedger = detailEl.querySelector(".ledger-scroll");
  if (nextLedger && prevLedgerScrollTop > 0) nextLedger.scrollTop = prevLedgerScrollTop;
  if (focusId) {
    const el = document.getElementById(focusId);
    if (el) {
      el.focus({ preventScroll: true });
      if (selStart !== null) el.setSelectionRange?.(selStart, selEnd);
    }
  }

  bindValidatorDynamicHandlers();
  maybeLoadActiveValidatorLedger(snap);
  return true;
}

function maybeLoadActiveValidatorLedger(snap) {
  if (state.view !== "validators") return;
  const allValidators = snap?.beacon?.validators || [];
  const groupMembers = getSelectedGroupMembers(allValidators);
  if (groupMembers) {
    ensureDailyRewards(groupMembers.map((v) => v.index));
    return;
  }
  const active = getActiveValidator(allValidators);
  if (!active) return;
  ensureDailyRewards([active.index]);
  const key = getLedgerKey(active.index, state.ledgerFilter);
  if (state.ledgerCache.key !== key) {
    fetchLedgerPage(active.index, { reset: true });
  }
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

function syncWrappedDots(root = document) {
  const dots = root.querySelectorAll(".dot-sep");
  if (!dots.length) return;
  for (const dot of dots) {
    dot.classList.remove("dot-hidden", "dot-ghost", "dot-break");
  }
  for (const dot of dots) {
    const prev = dot.previousElementSibling;
    const next = dot.nextElementSibling;
    if (!prev || !next) continue;
    const prevRect = prev.getBoundingClientRect();
    const nextRect = next.getBoundingClientRect();
    if (!prevRect.height || !nextRect.height) continue;
    if (nextRect.top >= prevRect.bottom - 2) {
      dot.classList.add("dot-hidden");
      // If removing the dot pulled the next item back onto the same line, keep the wrap
      // without introducing an extra flex line.
      const prevAfter = prev.getBoundingClientRect();
      const nextAfter = next.getBoundingClientRect();
      if (nextAfter.top < prevAfter.bottom - 2) {
        dot.classList.remove("dot-hidden");
        const parentDisplay = dot.parentElement ? getComputedStyle(dot.parentElement).display : "";
        dot.classList.add(parentDisplay.includes("flex") ? "dot-ghost" : "dot-break");
      }
    }
  }
}

function render() {
  if (!state.snapshot) return;
  updateTopBar(state.snapshot);
  updateStaleBanner();

  const main = $("#main-content");
  if (main.dataset.renderedView === state.view) {
    if (state.view === "validators" && updateValidatorsInPlace(state.snapshot)) {
      syncWrappedDots(main);
      return;
    }
    if (state.view === "alerts" && updateAlertsInPlace(state.snapshot)) {
      syncWrappedDots(main);
      return;
    }
    if (state.view === "setup" && updateSetupInPlace(state.snapshot)) {
      syncWrappedDots(main);
      return;
    }
  }

  if (state.view === "cockpit") main.innerHTML = renderCockpit(state.snapshot);
  else if (state.view === "validators") main.innerHTML = renderValidators(state.snapshot);
  else if (state.view === "node") main.innerHTML = renderNode(state.snapshot);
  else if (state.view === "alerts") main.innerHTML = renderAlerts(state.snapshot);
  else if (state.view === "setup") main.innerHTML = renderSetup(state.snapshot);

  main.dataset.renderedView = state.view;
  bindViewHandlers();
  formDrafts.restoreWithin(main);
  if (state.view === "validators") {
    applyValidatorGroupingDomState($("#val-detail-region"));
    scrollSelectedValidatorIntoView();
    maybeLoadActiveValidatorLedger(state.snapshot);
  }
  syncWrappedDots(main);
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
  if (detailRegion) {
    bindValidatorGroupingHandlers(detailRegion);
    detailRegion.querySelectorAll("[data-nav]").forEach((btn) => {
      btn.addEventListener("click", () => setView(btn.dataset.nav));
    });
  }

  $$("#val-detail-region [data-ledger-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextFilter = btn.dataset.ledgerFilter || "all";
      if (state.ledgerFilter === nextFilter) return;
      state.ledgerFilter = nextFilter;
      render();
    });
  });

  $("#btn-ledger-more")?.addEventListener("click", (e) => {
    const idx = e.currentTarget.dataset.valIndex;
    if (idx) fetchLedgerPage(idx, { reset: false });
  });

  $$("#val-watchlist-pills [data-remove-val]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.removeVal;
      try {
        if (state.sampleMode) {
          if (state.snapshot?.beacon?.validators) {
            state.snapshot.beacon.validators = state.snapshot.beacon.validators.filter(
              (v) => String(v.index) !== String(id),
            );
          }
          render();
          showToast("Validator removed (sample)");
          return;
        }
        const res = await api(`/api/validators/${encodeURIComponent(id)}`, {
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
      valUi.groupKey = null;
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

  $("#form-execution-rpc")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("#input-execution-rpc");
    const value = input.value.trim();
    if (!value) {
      showToast("Enter the execution client's JSON-RPC URL");
      return;
    }
    try {
      const updated = await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ executionRpcUrl: value }),
      });
      input.value = "";
      formDrafts.clearForm("form-execution-rpc");
      rewardsCache.clear();
      if (state.snapshot) state.snapshot.settings = { ...state.snapshot.settings, ...updated };
      showToast("Execution RPC saved");
      $("#main-content").dataset.renderedView = "";
      render();
      testExecutionRpc();
    } catch (err) {
      showToast(err.message);
    }
  });

  $("#btn-test-execution-rpc")?.addEventListener("click", testExecutionRpc);

  $("#btn-clear-execution-rpc")?.addEventListener("click", async () => {
    try {
      const updated = await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ executionRpcUrl: "" }),
      });
      formDrafts.clearForm("form-execution-rpc");
      rewardsCache.clear();
      if (state.snapshot) state.snapshot.settings = { ...state.snapshot.settings, ...updated };
      showToast("Execution RPC removed");
      $("#main-content").dataset.renderedView = "";
      render();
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
  state.selectedGroup = "all";
  resetValidatorGroupingUi();
  rewardsCache.clear();
  state.ledgerCache.key = null;
  const toggle = $("#toggle-sample");
  if (toggle) toggle.checked = state.sampleMode;
  loadSnapshot();
}

$("#toggle-sample")?.addEventListener("change", (e) => {
  setSampleMode(e.target.checked);
});

let resizeDotsRaf = 0;
window.addEventListener("resize", () => {
  if (resizeDotsRaf) return;
  resizeDotsRaf = requestAnimationFrame(() => {
    resizeDotsRaf = 0;
    syncWrappedDots($("#main-content") || document);
  });
});

document.fonts?.ready?.then(() => {
  syncWrappedDots($("#main-content") || document);
});

updateChronometerTick();
setInterval(updateChronometerTick, 1000);
loadSnapshot();
setInterval(() => {
  if (!state.sampleMode) loadSnapshot(false, { background: true });
}, 15000);
