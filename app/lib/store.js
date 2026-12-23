import fs from "node:fs";
import path from "node:path";
import { computeWindowEarnings, voteFraction } from "./beacon.js";

export const DEFAULT_ALERT_RULES = {
  nodeUnreachableEnabled: true,
  nodeUnreachablePolls: 3,
  missedAttestationsEnabled: true,
  missedAttestationsStreak: 2,
  missedProposalEnabled: true,
  syncCommitteeEnabled: true,
  targetDownEnabled: true,
  nodeSyncingEnabled: true,
  lowPeersEnabled: true,
  minConsensusPeers: 10,
  minExecutionPeers: 5,
  highDiskEnabled: true,
  diskWarningPct: 85,
  finalityDelayEnabled: true,
  maxFinalityGap: 2,
  clientUpdateEnabled: true,
  cooldownMinutes: 30,
  heartbeatIntervalMinutes: 5,
};

export const DEFAULT_STATE = {
  version: 1,
  validators: [],
  validatorGroups: {},
  beaconApiUrl: "",
  // Optional read-only Execution Layer JSON-RPC URL (withdrawals, tips & MEV)
  executionRpcUrl: "",
  rules: { ...DEFAULT_ALERT_RULES },
  channels: {
    webhookUrl: "",
    ntfyUrl: "",
    telegramBotToken: "",
    telegramChatId: "",
    heartbeatUrl: "",
  },
  history: {
    // Per validator index -> array of recent epoch attestation records (newest last, max 64)
    attestations: {},
    // Per validator index -> array of { ts, epoch, balanceGwei, effectiveGwei } (max 240)
    balances: {},
    // Array of { slot, epoch, validatorIndex, status: 'proposed' | 'missed' | 'scheduled', timestamp,
    //   clRewardGwei?, blockNumber?, blockHash?, feeRecipient?, elRewardGwei?, elKind?, builder?, paidTo? }
    proposals: [],
    // Per validator index -> array of { epoch, rewardGwei } sync committee rewards (newest last)
    syncRewards: {},
    // Array of { slot, epoch, validatorIndex, amountGwei, address, timestamp }
    withdrawals: [],
  },
  alerts: {
    // Active keyed alerts: { [key]: { key, rule, severity, title, message, triggeredAt, lastNotifiedAt, resolvedAt } }
    active: {},
    // Chronological incident log (newest first, max 200)
    incidents: [],
  },
};

export function normalizeGroupName(raw) {
  const cleaned = String(raw ?? "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length > 40) {
    throw new Error("Group name must be 40 characters or fewer");
  }
  return cleaned;
}

export function normalizeValidatorId(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  const numericMatch = value.match(/^#?(\d{1,10})$/);
  if (numericMatch) {
    return String(Number.parseInt(numericMatch[1], 10));
  }
  if (/^0[xX][0-9a-fA-F]{96}$/.test(value)) {
    return value.toLowerCase();
  }
  return null;
}

export function parseValidatorList(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const normalized = normalizeValidatorId(item);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function validateHttpUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Must be a valid http:// or https:// URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URL must not embed credentials");
  }
  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Validate an Execution Layer JSON-RPC URL. Refuses the authenticated Engine API port (8551)
 * and anything that looks like it carries the JWT secret.
 */
export function validateExecutionRpcUrl(raw) {
  const url = validateHttpUrl(raw);
  if (!url) return "";
  const parsed = new URL(url);
  if (parsed.port === "8551") {
    throw new Error("Port 8551 is the Engine API — use the read-only JSON-RPC port (usually 8545)");
  }
  if (/jwt/i.test(url)) {
    throw new Error("Never use the Engine API JWT secret here — use the read-only JSON-RPC URL");
  }
  return url;
}

/**
 * Bucket per-epoch attestation reward records into local calendar days.
 * `recordsByValidator` is an iterable of record arrays (one per validator).
 * `tzOffsetMinutes` follows Date#getTimezoneOffset (UTC minus local, e.g. -780 for NZDT).
 */
export function aggregateDailyRewards(
  recordsByValidator = [],
  { genesisTime, secondsPerEpoch = 384, tzOffsetMinutes = 0, days = 7, nowMs = Date.now() } = {},
  { syncByValidator = [], proposals = [] } = {},
) {
  const DAY_MS = 86_400_000;
  const offsetMs = Number(tzOffsetMinutes || 0) * 60_000;
  const dayKey = (ms) => Math.floor((ms - offsetMs) / DAY_MS);
  const span = Math.max(1, Math.floor(Number(days) || 7));
  const firstKey = dayKey(nowMs) - span + 1;
  const buckets = Array.from({ length: span }, (_, i) => {
    const key = firstKey + i;
    return {
      date: new Date(key * DAY_MS).toISOString().slice(0, 10),
      startMs: key * DAY_MS + offsetMs,
      rewardGwei: 0,
      idealGwei: 0,
      epochs: 0,
      voteCount: 0,
      voteFractionSum: 0,
      missed: 0,
      suboptimal: 0,
      syncGwei: 0,
      proposals: 0,
      proposalGwei: 0, // consensus-layer block rewards (to validator balance)
      elGwei: 0, // priority fees / MEV payments (to fee recipient)
      proposalsMissingEl: 0,
    };
  });
  for (const p of proposals) {
    const ms = Date.parse(p?.timestamp || "");
    if (!Number.isFinite(ms) || p?.status !== "proposed") continue;
    const bucket = buckets[dayKey(ms) - firstKey];
    if (!bucket) continue;
    bucket.proposals += 1;
    bucket.proposalGwei += Number(p.clRewardGwei) || 0;
    if (typeof p.elRewardGwei === "number" && Number.isFinite(p.elRewardGwei)) bucket.elGwei += p.elRewardGwei;
    else bucket.proposalsMissingEl += 1;
  }
  const genesisSec = Number(genesisTime);
  const epochSec = Number(secondsPerEpoch) > 0 ? Number(secondsPerEpoch) : 384;
  if (!Number.isFinite(genesisSec)) return buckets;
  for (const records of recordsByValidator) {
    for (const rec of records || []) {
      const epoch = Number(rec?.epoch);
      if (!Number.isFinite(epoch)) continue;
      const bucket = buckets[dayKey((genesisSec + epoch * epochSec) * 1000) - firstKey];
      if (!bucket) continue;
      if (rec.livenessOnly) continue;
      if (rec.voteSource === "prometheus") {
        bucket.voteCount += 1;
        bucket.voteFractionSum += voteFraction(rec);
      } else {
        bucket.rewardGwei += Number(rec.rewardGwei) || 0;
        bucket.idealGwei += Number(rec.idealRewardGwei) || 0;
        bucket.epochs += 1;
      }
      if (rec.status === "missed") bucket.missed += 1;
      else if (rec.status === "suboptimal") bucket.suboptimal += 1;
    }
  }
  for (const records of syncByValidator) {
    for (const rec of records || []) {
      const epoch = Number(rec?.epoch);
      if (!Number.isFinite(epoch)) continue;
      const bucket = buckets[dayKey((genesisSec + epoch * epochSec) * 1000) - firstKey];
      if (bucket) bucket.syncGwei += Number(rec.rewardGwei) || 0;
    }
  }
  return buckets;
}

export function maskSecret(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  if (s.length <= 10) return "••••••••";
  try {
    const u = new URL(s);
    const pathTail = u.pathname.length > 6 ? `${u.pathname.slice(0, 6)}••••` : "••••";
    return `${u.protocol}//${u.host}${pathTail}`;
  } catch {
    return `${s.slice(0, 4)}••••${s.slice(-4)}`;
  }
}

export function createStore({ dataDir, env = process.env }) {
  const filePath = path.join(dataDir, "state.json");
  const attestationsDir = path.join(dataDir, "attestations");
  const MAX_ATTESTATION_ARCHIVE_EPOCHS = 1600;
  fs.mkdirSync(dataDir, { recursive: true });

  const attestationArchiveCache = new Map();
  const dirtyAttestationArchives = new Set();
  let state = load();

  function load() {
    let loaded = {};
    try {
      if (fs.existsSync(filePath)) {
        loaded = JSON.parse(fs.readFileSync(filePath, "utf8"));
      }
    } catch {
      loaded = {};
    }

    const envValidators = parseValidatorList(env.VALIDATOR_INDICES || "");
    const savedValidators = parseValidatorList(loaded.validators || []);
    const mergedValidators = savedValidators.length > 0 ? savedValidators : envValidators;

    const savedGroups = {};
    if (loaded.validatorGroups && typeof loaded.validatorGroups === "object") {
      for (const [rawId, rawGroup] of Object.entries(loaded.validatorGroups)) {
        const id = normalizeValidatorId(rawId);
        if (!id) continue;
        try {
          const g = normalizeGroupName(rawGroup);
          if (g) savedGroups[id] = g;
        } catch {
          // Ignore invalid persisted group names
        }
      }
    }

    const merged = {
      version: 1,
      validators: mergedValidators,
      validatorGroups: savedGroups,
      beaconApiUrl: typeof loaded.beaconApiUrl === "string" ? loaded.beaconApiUrl : "",
      executionRpcUrl: typeof loaded.executionRpcUrl === "string" ? loaded.executionRpcUrl : "",
      rules: { ...DEFAULT_ALERT_RULES, ...(loaded.rules || {}) },
      channels: {
        webhookUrl: loaded.channels?.webhookUrl || "",
        ntfyUrl: loaded.channels?.ntfyUrl || "",
        telegramBotToken: loaded.channels?.telegramBotToken || "",
        telegramChatId: loaded.channels?.telegramChatId || "",
        heartbeatUrl: loaded.channels?.heartbeatUrl || "",
      },
      history: {
        attestations: loaded.history?.attestations || {},
        balances: loaded.history?.balances || {},
        proposals: Array.isArray(loaded.history?.proposals) ? loaded.history.proposals : [],
        syncRewards:
          loaded.history?.syncRewards && typeof loaded.history.syncRewards === "object"
            ? loaded.history.syncRewards
            : {},
        withdrawals: Array.isArray(loaded.history?.withdrawals) ? loaded.history.withdrawals : [],
      },
      alerts: {
        active: loaded.alerts?.active || {},
        incidents: Array.isArray(loaded.alerts?.incidents) ? loaded.alerts.incidents : [],
      },
    };

    return merged;
  }

  function archiveFileForValidator(key) {
    if (!/^\d{1,12}$/.test(key)) return null;
    return path.join(attestationsDir, `${key}.json`);
  }

  function loadAttestationArchive(validatorIndex) {
    const key = String(validatorIndex || "").trim();
    if (attestationArchiveCache.has(key)) {
      return attestationArchiveCache.get(key);
    }
    const byEpoch = new Map();
    const archiveFile = archiveFileForValidator(key);
    if (archiveFile && fs.existsSync(archiveFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(archiveFile, "utf8"));
        if (Array.isArray(parsed)) {
          for (const rec of parsed) {
            if (rec && Number.isFinite(Number(rec.epoch))) {
              byEpoch.set(Number(rec.epoch), rec);
            }
          }
        }
      } catch {
        // Ignore corrupt archive and rebuild from state.history.attestations
      }
    }
    for (const rec of state.history.attestations[key] || []) {
      if (rec && Number.isFinite(Number(rec.epoch))) {
        byEpoch.set(Number(rec.epoch), rec);
      }
    }
    const merged = [...byEpoch.values()].sort((a, b) => Number(a.epoch) - Number(b.epoch));
    if (merged.length > MAX_ATTESTATION_ARCHIVE_EPOCHS) {
      merged.splice(0, merged.length - MAX_ATTESTATION_ARCHIVE_EPOCHS);
    }
    attestationArchiveCache.set(key, merged);
    return merged;
  }

  function save() {
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmp, filePath);

    if (dirtyAttestationArchives.size > 0) {
      fs.mkdirSync(attestationsDir, { recursive: true });
      for (const key of dirtyAttestationArchives) {
        const archiveFile = archiveFileForValidator(key);
        const list = attestationArchiveCache.get(key);
        if (!archiveFile || !Array.isArray(list)) continue;
        const attTmp = `${archiveFile}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(attTmp, JSON.stringify(list), "utf8");
        fs.renameSync(attTmp, archiveFile);
      }
      dirtyAttestationArchives.clear();
    }
  }

  function getState() {
    return state;
  }

  function getEffectiveBeaconUrl() {
    if (state.beaconApiUrl) return state.beaconApiUrl;
    const fromEnv = String(env.BEACON_API_URL || "").trim();
    if (!fromEnv) return "";
    try {
      return validateHttpUrl(fromEnv);
    } catch {
      return "";
    }
  }

  function getEffectiveExecutionRpcUrl() {
    if (state.executionRpcUrl) return state.executionRpcUrl;
    const fromEnv = String(env.EXECUTION_RPC_URL || "").trim();
    if (!fromEnv) return "";
    try {
      return validateExecutionRpcUrl(fromEnv);
    } catch {
      return "";
    }
  }

  function getEffectiveChannels() {
    const envWebhook = String(env.ALERT_WEBHOOK_URL || "").trim();
    const envNtfy = String(env.NTFY_URL || "").trim();
    const envTgToken = String(env.TELEGRAM_BOT_TOKEN || "").trim();
    const envTgChat = String(env.TELEGRAM_CHAT_ID || "").trim();
    const envHeartbeat = String(env.HEARTBEAT_URL || "").trim();
    return {
      webhookUrl: state.channels.webhookUrl || envWebhook,
      ntfyUrl: state.channels.ntfyUrl || envNtfy,
      telegramBotToken: state.channels.telegramBotToken || envTgToken,
      telegramChatId: state.channels.telegramChatId || envTgChat,
      heartbeatUrl: state.channels.heartbeatUrl || envHeartbeat,
    };
  }

  function getSafeSettingsView() {
    const effective = getEffectiveChannels();
    return {
      beaconApiUrl: getEffectiveBeaconUrl(),
      beaconApiFromEnv: Boolean(!state.beaconApiUrl && env.BEACON_API_URL),
      // The execution RPC URL may embed a provider API key, so only a masked preview is exposed.
      executionRpcConfigured: Boolean(getEffectiveExecutionRpcUrl()),
      executionRpcPreview: maskSecret(getEffectiveExecutionRpcUrl()),
      executionRpcFromEnv: Boolean(!state.executionRpcUrl && getEffectiveExecutionRpcUrl()),
      validators: [...state.validators],
      validatorGroups: { ...state.validatorGroups },
      rules: { ...state.rules },
      channels: {
        webhookConfigured: Boolean(effective.webhookUrl),
        webhookPreview: maskSecret(effective.webhookUrl),
        ntfyConfigured: Boolean(effective.ntfyUrl),
        ntfyPreview: maskSecret(effective.ntfyUrl),
        telegramConfigured: Boolean(effective.telegramBotToken && effective.telegramChatId),
        telegramChatId: effective.telegramChatId || "",
        heartbeatConfigured: Boolean(effective.heartbeatUrl),
        heartbeatPreview: maskSecret(effective.heartbeatUrl),
      },
    };
  }

  function updateValidators(list) {
    state.validators = parseValidatorList(list);
    save();
    return state.validators;
  }

  function addValidators(rawInput, { group } = {}) {
    const normalizedGroup = group !== undefined ? normalizeGroupName(group) : "";
    const rawItems = Array.isArray(rawInput)
      ? rawInput.flatMap((entry) => String(entry ?? "").split(/[\s,;]+/))
      : String(rawInput ?? "").split(/[\s,;]+/);
    const tokens = rawItems.map((t) => t.trim()).filter(Boolean);

    if (tokens.length === 0) {
      throw new Error(
        "Enter one or more validator indices (e.g. 482910, 482911) or 0x-prefixed 96-hex pubkeys",
      );
    }

    const invalid = [];
    const uniqueNormalized = [];
    const seen = new Set();
    for (const token of tokens) {
      const normalized = normalizeValidatorId(token);
      if (!normalized) {
        invalid.push(token);
        continue;
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        uniqueNormalized.push(normalized);
      }
    }

    if (invalid.length > 0) {
      const preview = invalid
        .slice(0, 3)
        .map((v) => `"${v.length > 24 ? `${v.slice(0, 21)}…` : v}"`)
        .join(", ");
      const more = invalid.length > 3 ? ` (+${invalid.length - 3} more)` : "";
      throw new Error(
        `Invalid validator ${invalid.length === 1 ? "ID" : "IDs"}: ${preview}${more}. Use numeric indices or 0x-prefixed 96-hex pubkeys.`,
      );
    }

    const existing = new Set(state.validators);
    const added = [];
    const skipped = [];
    for (const id of uniqueNormalized) {
      if (existing.has(id)) {
        skipped.push(id);
      } else {
        added.push(id);
      }
    }

    if (state.validators.length + added.length > 200) {
      throw new Error("Watchlist limit reached (max 200 validators)");
    }

    let changed = false;
    if (added.length > 0) {
      state.validators.push(...added);
      changed = true;
    }
    if (normalizedGroup) {
      for (const id of uniqueNormalized) {
        if (state.validatorGroups[id] !== normalizedGroup) {
          state.validatorGroups[id] = normalizedGroup;
          changed = true;
        }
      }
    }
    if (changed) {
      save();
    }

    return {
      validators: [...state.validators],
      validatorGroups: { ...state.validatorGroups },
      added,
      skipped,
    };
  }

  function addValidator(idOrPubkey, opts) {
    return addValidators(idOrPubkey, opts).validators;
  }

  function getValidatorGroup(index, pubkey = "") {
    const normIdx = normalizeValidatorId(index);
    if (normIdx && state.validatorGroups[normIdx]) return state.validatorGroups[normIdx];
    const normPub = normalizeValidatorId(pubkey);
    if (normPub && state.validatorGroups[normPub]) return state.validatorGroups[normPub];
    return "";
  }

  function setValidatorGroup(idOrPubkey, rawGroup, { aliasId = "" } = {}) {
    const normalized = normalizeValidatorId(idOrPubkey);
    if (!normalized) {
      throw new Error("Invalid validator ID");
    }
    const group = normalizeGroupName(rawGroup);
    const alias = normalizeValidatorId(aliasId);
    if (group) {
      state.validatorGroups[normalized] = group;
      if (alias && state.validatorGroups[alias]) {
        state.validatorGroups[alias] = group;
      }
    } else {
      delete state.validatorGroups[normalized];
      if (alias) delete state.validatorGroups[alias];
    }
    save();
    return {
      validator: normalized,
      group,
      validatorGroups: { ...state.validatorGroups },
    };
  }

  function setValidatorsGroup(rawIds, rawGroup, { aliasesById = {} } = {}) {
    const rawList = Array.isArray(rawIds)
      ? rawIds
      : String(rawIds ?? "").split(/[\s,;]+/);
    const unique = [];
    const seen = new Set();
    for (const raw of rawList) {
      const id = normalizeValidatorId(raw);
      if (!id) continue;
      if (!seen.has(id)) {
        seen.add(id);
        unique.push(id);
      }
    }
    if (unique.length === 0) {
      throw new Error("Select at least one valid validator");
    }
    const group = normalizeGroupName(rawGroup);
    for (const id of unique) {
      const alias = normalizeValidatorId(aliasesById?.[id] || "");
      if (group) {
        state.validatorGroups[id] = group;
        if (alias && state.validatorGroups[alias]) {
          state.validatorGroups[alias] = group;
        }
      } else {
        delete state.validatorGroups[id];
        if (alias) delete state.validatorGroups[alias];
      }
    }
    save();
    return {
      updated: unique,
      group,
      validatorGroups: { ...state.validatorGroups },
    };
  }

  function removeValidator(idOrPubkey) {
    const normalized = normalizeValidatorId(idOrPubkey) || String(idOrPubkey || "").trim();
    state.validators = state.validators.filter((v) => v !== normalized);
    delete state.validatorGroups[normalized];
    save();
    return state.validators;
  }

  function updateSettings({ beaconApiUrl, detailedRewards, executionRpcUrl, rules, channels } = {}) {
    if (detailedRewards !== undefined) {
      throw new Error("Beacon reward collection is no longer supported");
    }
    if (beaconApiUrl !== undefined) {
      state.beaconApiUrl = beaconApiUrl === "" ? "" : validateHttpUrl(beaconApiUrl);
    }
    if (executionRpcUrl !== undefined) {
      state.executionRpcUrl = executionRpcUrl === "" ? "" : validateExecutionRpcUrl(executionRpcUrl);
    }
    if (rules && typeof rules === "object") {
      const next = { ...state.rules };
      const boolKeys = [
        "nodeUnreachableEnabled",
        "missedAttestationsEnabled",
        "missedProposalEnabled",
        "syncCommitteeEnabled",
        "targetDownEnabled",
        "nodeSyncingEnabled",
        "lowPeersEnabled",
        "highDiskEnabled",
        "finalityDelayEnabled",
        "clientUpdateEnabled",
      ];
      for (const k of boolKeys) {
        if (typeof rules[k] === "boolean") next[k] = rules[k];
      }
      const numBounds = {
        nodeUnreachablePolls: [1, 20],
        missedAttestationsStreak: [1, 32],
        minConsensusPeers: [1, 200],
        minExecutionPeers: [1, 200],
        diskWarningPct: [50, 99],
        maxFinalityGap: [1, 32],
        cooldownMinutes: [1, 1440],
        heartbeatIntervalMinutes: [1, 1440],
      };
      for (const [k, [min, max]] of Object.entries(numBounds)) {
        if (rules[k] !== undefined) {
          const n = Number(rules[k]);
          if (!Number.isFinite(n) || n < min || n > max) {
            throw new Error(`${k} must be between ${min} and ${max}`);
          }
          next[k] = Math.round(n);
        }
      }
      state.rules = next;
    }
    if (channels && typeof channels === "object") {
      if (channels.webhookUrl !== undefined) {
        state.channels.webhookUrl =
          channels.webhookUrl === "" ? "" : validateHttpUrl(channels.webhookUrl);
      }
      if (channels.ntfyUrl !== undefined) {
        state.channels.ntfyUrl = channels.ntfyUrl === "" ? "" : validateHttpUrl(channels.ntfyUrl);
      }
      if (channels.telegramBotToken !== undefined) {
        const tok = String(channels.telegramBotToken).trim();
        if (tok && !/^\d+:[A-Za-z0-9_-]{20,}$/.test(tok)) {
          throw new Error("Invalid Telegram bot token format");
        }
        state.channels.telegramBotToken = tok;
      }
      if (channels.telegramChatId !== undefined) {
        const chatId = String(channels.telegramChatId).trim();
        if (chatId && !/^-?[A-Za-z0-9_@]+$/.test(chatId)) {
          throw new Error("Invalid Telegram chat ID");
        }
        state.channels.telegramChatId = chatId;
      }
      if (channels.heartbeatUrl !== undefined) {
        state.channels.heartbeatUrl =
          channels.heartbeatUrl === "" ? "" : validateHttpUrl(channels.heartbeatUrl);
      }
    }
    save();
    return getSafeSettingsView();
  }

  function recordAttestationEpoch(validatorIndex, record) {
    const key = String(validatorIndex);
    const list = state.history.attestations[key] || [];
    const existingIdx = list.findIndex((r) => r.epoch === record.epoch);
    if (existingIdx >= 0) {
      list[existingIdx] = record;
    } else {
      list.push(record);
      list.sort((a, b) => a.epoch - b.epoch);
      if (list.length > 64) {
        list.splice(0, list.length - 64);
      }
    }
    state.history.attestations[key] = list;

    const archive = loadAttestationArchive(key);
    const archIdx = archive.findIndex((r) => r.epoch === record.epoch);
    if (archIdx >= 0) {
      archive[archIdx] = record;
    } else {
      archive.push(record);
      archive.sort((a, b) => a.epoch - b.epoch);
      if (archive.length > MAX_ATTESTATION_ARCHIVE_EPOCHS) {
        archive.splice(0, archive.length - MAX_ATTESTATION_ARCHIVE_EPOCHS);
      }
    }
    attestationArchiveCache.set(key, archive);
    dirtyAttestationArchives.add(key);
  }

  function getAttestationHistory(
    validatorIndex,
    { limit = 50, offset = 0, filter = "all" } = {},
  ) {
    const key = String(validatorIndex || "").trim();
    const archive = loadAttestationArchive(key);
    const newestFirst = [...archive].reverse();
    let issuesCount = 0;
    let missedCount = 0;
    for (const r of newestFirst) {
      if (r.status === "missed") {
        missedCount += 1;
        issuesCount += 1;
      } else if (r.status === "suboptimal" || r.status === "inactive") {
        issuesCount += 1;
      }
    }

    const normFilter = filter === "missed" || filter === "issues" ? filter : "all";
    const filtered =
      normFilter === "missed"
        ? newestFirst.filter((r) => r.status === "missed")
        : normFilter === "issues"
          ? newestFirst.filter((r) => r.status === "missed" || r.status === "suboptimal" || r.status === "inactive")
          : newestFirst;

    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const records = filtered.slice(safeOffset, safeOffset + safeLimit);

    return {
      validatorIndex: key,
      filter: normFilter,
      total: filtered.length,
      totalAll: newestFirst.length,
      issuesCount,
      missedCount,
      offset: safeOffset,
      limit: safeLimit,
      hasMore: safeOffset + records.length < filtered.length,
      retentionEpochs: MAX_ATTESTATION_ARCHIVE_EPOCHS,
      records,
    };
  }

  function getAttestationHistoryCount(validatorIndex) {
    return loadAttestationArchive(String(validatorIndex || "").trim()).length;
  }

  function getDailyAttestationRewards(indices = [], options = {}) {
    const keys = [...new Set((indices || []).map((i) => String(i || "").trim()).filter((k) => /^\d{1,12}$/.test(k)))];
    const keySet = new Set(keys);
    const days = aggregateDailyRewards(
      keys.map((k) => loadAttestationArchive(k)),
      options,
      {
        syncByValidator: keys.map((k) => state.history.syncRewards?.[k] || []),
        proposals: (state.history.proposals || []).filter((p) => keySet.has(String(p.validatorIndex))),
      },
    );
    // Attribute each observed balance change
    // to the day of its later sample, skipping long gaps and unobserved sweeps.
    for (const id of keys) {
      const points = state.history.balances[id] || [];
      const withdrawals = state.history.withdrawals.filter((w) => String(w.validatorIndex) === id);
      for (let i = 1; i < points.length; i++) {
        const prev = points[i - 1];
        const curr = points[i];
        const day = days[Math.floor((curr.ts - days[0].startMs) / 86_400_000)];
        if (!day || curr.ts - prev.ts > 2 * 3600_000) continue;
        const { earnedGwei, coveredHours } = computeWindowEarnings([prev, curr], 0, curr.effectiveGwei, withdrawals);
        if (!coveredHours) continue;
        day.balanceChangeGwei = (day.balanceChangeGwei || 0) + earnedGwei;
      }
    }
    return days;
  }

  function recordSyncReward(validatorIndex, epoch, rewardGwei, slot = null) {
    const key = String(validatorIndex);
    const e = Number(epoch);
    const reward = Number(rewardGwei);
    if (!/^\d{1,12}$/.test(key) || !Number.isFinite(e) || !Number.isFinite(reward)) return;
    if (!state.history.syncRewards) state.history.syncRewards = {};
    const list = state.history.syncRewards[key] || [];
    const slotNum = slot !== null && Number.isFinite(Number(slot)) ? Number(slot) : null;
    const existing = list.find((r) => r.epoch === e);
    if (existing) {
      if (slotNum !== null && Number.isFinite(existing.lastSlot) && slotNum <= existing.lastSlot) return;
      existing.rewardGwei += reward;
      if (slotNum !== null) existing.lastSlot = slotNum;
    } else {
      const rec = { epoch: e, rewardGwei: reward };
      if (slotNum !== null) rec.lastSlot = slotNum;
      list.push(rec);
      list.sort((a, b) => a.epoch - b.epoch);
    }
    if (list.length > MAX_ATTESTATION_ARCHIVE_EPOCHS) list.splice(0, list.length - MAX_ATTESTATION_ARCHIVE_EPOCHS);
    state.history.syncRewards[key] = list;
  }

  function recordBalanceSnapshot(validatorIndex, snapshot) {
    const key = String(validatorIndex);
    const list = state.history.balances[key] || [];
    const last = list[list.length - 1];
    // Keep at most one point per epoch
    if (last && last.epoch === snapshot.epoch) {
      list[list.length - 1] = snapshot;
    } else {
      list.push(snapshot);
    }

    // Retain up to 32 days of history so 24h, 7d, and 30d (1m) deltas & APR are accurate
    // across both Ethereum mainnet (6.4m epochs) and faster chains like Gnosis (80s epochs),
    // while keeping state.json compact with tiered downsampling:
    // - last 26h: most recent 64 points at full resolution, earlier points at 1/6min
    // - 26h to 8d: 1/hour
    // - 8d to 32d: 1/6h
    const latestTs = Number(snapshot.ts || Date.now());
    const HOUR_MS = 3600 * 1000;
    const DAY_MS = 24 * HOUR_MS;
    const SIX_MIN_MS = 6 * 60 * 1000;
    const SIX_HOUR_MS = 6 * HOUR_MS;
    const maxAgeCutoff = latestTs - 32 * DAY_MS;
    const mediumCutoff = latestTs - 8 * DAY_MS;
    const recentCutoff = latestTs - 26 * HOUR_MS;

    const longBuckets = new Map();
    const olderBuckets = new Map();
    const recentAll = [];
    for (const pt of list) {
      const ts = Number(pt.ts || 0);
      if (ts < maxAgeCutoff) continue;
      if (ts < mediumCutoff) {
        longBuckets.set(Math.floor(ts / SIX_HOUR_MS), pt);
      } else if (ts < recentCutoff) {
        olderBuckets.set(Math.floor(ts / HOUR_MS), pt);
      } else {
        recentAll.push(pt);
      }
    }

    // Keep the most recent 64 points at full per-epoch resolution for sparklines,
    // and downsample any earlier points within the 26h window to at most 1 per 6 minutes.
    let compactRecent = recentAll;
    if (recentAll.length > 64) {
      const tail = recentAll.slice(-64);
      const head = recentAll.slice(0, -64);
      const midBuckets = new Map();
      for (const pt of head) {
        midBuckets.set(Math.floor(Number(pt.ts || 0) / SIX_MIN_MS), pt);
      }
      compactRecent = [...midBuckets.values(), ...tail];
    }

    const compacted = [
      ...longBuckets.values(),
      ...olderBuckets.values(),
      ...compactRecent,
    ].sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
    state.history.balances[key] = compacted;
  }

  function recordProposal(proposal) {
    const idx = state.history.proposals.findIndex(
      (p) => p.slot === proposal.slot && String(p.validatorIndex) === String(proposal.validatorIndex),
    );
    if (idx >= 0) {
      state.history.proposals[idx] = { ...state.history.proposals[idx], ...proposal };
    } else {
      state.history.proposals.unshift(proposal);
      if (state.history.proposals.length > 100) {
        state.history.proposals.length = 100;
      }
    }
  }

  function recordWithdrawal(withdrawal) {
    const existing = state.history.withdrawals.find(
      (w) =>
        w.slot === withdrawal.slot &&
        String(w.validatorIndex) === String(withdrawal.validatorIndex) &&
        (w.withdrawalIndex == null || withdrawal.withdrawalIndex == null ||
          w.withdrawalIndex === withdrawal.withdrawalIndex),
    );
    if (existing) {
      if (withdrawal.withdrawalIndex != null) Object.assign(existing, withdrawal);
    } else {
      state.history.withdrawals.unshift(withdrawal);
      state.history.withdrawals.sort((a, b) => b.slot - a.slot);
      if (state.history.withdrawals.length > 250) {
        state.history.withdrawals.length = 250;
      }
    }
  }

  return {
    getState,
    save,
    getEffectiveBeaconUrl,
    getEffectiveExecutionRpcUrl,
    getEffectiveChannels,
    getSafeSettingsView,
    updateValidators,
    addValidator,
    addValidators,
    getValidatorGroup,
    setValidatorGroup,
    setValidatorsGroup,
    removeValidator,
    updateSettings,
    recordAttestationEpoch,
    getAttestationHistory,
    getAttestationHistoryCount,
    getDailyAttestationRewards,
    recordSyncReward,
    recordBalanceSnapshot,
    recordProposal,
    recordWithdrawal,
  };
}
