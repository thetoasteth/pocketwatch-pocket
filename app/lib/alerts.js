// Self-hosted alert evaluation and notification dispatcher (Discord, ntfy, Telegram, Webhook).

const DEFAULT_NOTIFY_TIMEOUT_MS = 8000;

const SEVERITY_COLORS = {
  critical: 0xef4444,
  warning: 0xf59e0b,
  info: 0x38bdf8,
  resolved: 0x22c55e,
};

const SEVERITY_RANK = {
  info: 0,
  warning: 1,
  critical: 2,
};

const NTFY_PRIORITY = {
  critical: "urgent",
  warning: "high",
  info: "default",
  resolved: "low",
};

const BEACON_RULES = new Set([
  "missed_attestations",
  "missed_proposal",
  "sync_committee",
  "node_syncing",
  "finality_delay",
]);

const PROMETHEUS_RULES = new Set(["target_down", "low_peers", "high_disk"]);

const CONSENSUS_CLIENTS = new Set([
  "prysm",
  "lighthouse",
  "teku",
  "nimbus",
  "lodestar",
  "grandine",
]);

const RULE_ENABLE_FLAGS = {
  node_unreachable: "nodeUnreachableEnabled",
  missed_attestations: "missedAttestationsEnabled",
  missed_proposal: "missedProposalEnabled",
  sync_committee: "syncCommitteeEnabled",
  node_syncing: "nodeSyncingEnabled",
  finality_delay: "finalityDelayEnabled",
  target_down: "targetDownEnabled",
  low_peers: "lowPeersEnabled",
  high_disk: "highDiskEnabled",
  client_update: "clientUpdateEnabled",
};

function isRuleEnabled(rules, ruleName) {
  const flag = RULE_ENABLE_FLAGS[ruleName];
  if (!flag) return true;
  return Boolean(rules?.[flag]);
}

function isDiscordWebhook(url) {
  try {
    const u = new URL(url);
    return (
      (u.hostname === "discord.com" ||
        u.hostname === "discordapp.com" ||
        u.hostname.endsWith(".discord.com")) &&
      u.pathname.includes("/api/webhooks/")
    );
  } catch {
    return false;
  }
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS) {
  const controller = new AbortController();
  let timer = null;
  let timeoutPromise = null;
  if (timeoutMs > 0) {
    timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Notification request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    });
  }
  try {
    const reqPromise = Promise.resolve(fetchImpl(url, { ...options, signal: controller.signal }));
    return timeoutPromise ? await Promise.race([reqPromise, timeoutPromise]) : await reqPromise;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getConfiguredChannelKeys(channels = {}) {
  const keys = [];
  if (channels.webhookUrl) keys.push("webhook");
  if (channels.ntfyUrl) keys.push("ntfy");
  if (channels.telegramBotToken && channels.telegramChatId) keys.push("telegram");
  return keys;
}

function deliveryChannelKey(channel) {
  return channel === "discord" ? "webhook" : channel;
}

function formatDeliveryErrors(failedDeliveries = []) {
  return failedDeliveries
    .map((d) => `${d.channel}: ${d.error || (d.status ? `HTTP ${d.status}` : "delivery failed")}`)
    .join("; ");
}

function retryDelayForAttempt(retryCount, cooldownMs) {
  if (retryCount <= 1) return 0;
  if (retryCount === 2) return Math.min(60 * 1000, cooldownMs);
  if (retryCount === 3) return Math.min(5 * 60 * 1000, cooldownMs);
  return Math.min(15 * 60 * 1000, cooldownMs);
}

export async function dispatchNotification(
  channels,
  alert,
  {
    nodeLabel = "local-validator",
    fetchImpl = fetch,
    timeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS,
    onlyChannels = null,
  } = {},
) {
  const prefix = alert.severity === "resolved" ? "[RESOLVED]" : `[${alert.severity.toUpperCase()}]`;
  const headline = `PocketWatch (${nodeLabel}) ${prefix} ${alert.title}`;
  const allowed = onlyChannels ? new Set(onlyChannels) : null;
  const tasks = [];

  if (channels.webhookUrl && (!allowed || allowed.has("webhook"))) {
    tasks.push(
      (async () => {
        const discord = isDiscordWebhook(channels.webhookUrl);
        try {
          const body = discord
            ? {
                username: "PocketWatch",
                embeds: [
                  {
                    title: `${prefix} ${alert.title}`,
                    description: alert.message,
                    color: SEVERITY_COLORS[alert.severity] || SEVERITY_COLORS.info,
                    footer: { text: `PocketWatch · ${nodeLabel}` },
                    timestamp: new Date().toISOString(),
                  },
                ],
              }
            : {
                app: "pocketwatch",
                node: nodeLabel,
                rule: alert.rule,
                severity: alert.severity,
                title: alert.title,
                message: alert.message,
                timestamp: new Date().toISOString(),
              };

          const res = await fetchWithTimeout(
            fetchImpl,
            channels.webhookUrl,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            },
            timeoutMs,
          );
          return {
            channel: discord ? "discord" : "webhook",
            ok: Boolean(res?.ok),
            status: res?.status,
          };
        } catch (err) {
          return { channel: discord ? "discord" : "webhook", ok: false, error: err.message };
        }
      })(),
    );
  }

  if (channels.ntfyUrl && (!allowed || allowed.has("ntfy"))) {
    tasks.push(
      (async () => {
        try {
          const res = await fetchWithTimeout(
            fetchImpl,
            channels.ntfyUrl,
            {
              method: "POST",
              headers: {
                Title: headline,
                Priority: NTFY_PRIORITY[alert.severity] || "default",
                Tags: alert.severity === "resolved" ? "white_check_mark" : "rotating_light",
                "Content-Type": "text/plain; charset=utf-8",
              },
              body: alert.message,
            },
            timeoutMs,
          );
          return { channel: "ntfy", ok: Boolean(res?.ok), status: res?.status };
        } catch (err) {
          return { channel: "ntfy", ok: false, error: err.message };
        }
      })(),
    );
  }

  if (channels.telegramBotToken && channels.telegramChatId && (!allowed || allowed.has("telegram"))) {
    tasks.push(
      (async () => {
        try {
          const tgUrl = `https://api.telegram.org/bot${channels.telegramBotToken}/sendMessage`;
          const res = await fetchWithTimeout(
            fetchImpl,
            tgUrl,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: channels.telegramChatId,
                text: `${headline}\n\n${alert.message}`,
                disable_web_page_preview: true,
              }),
            },
            timeoutMs,
          );
          return { channel: "telegram", ok: Boolean(res?.ok), status: res?.status };
        } catch (err) {
          return { channel: "telegram", ok: false, error: err.message };
        }
      })(),
    );
  }

  return Promise.all(tasks);
}

export function evaluateAlertConditions({
  rules,
  beacon,
  prometheus,
  updates,
  sourceHealth = {},
}) {
  const findings = [];
  const unreachableThreshold = Math.max(1, Number(rules.nodeUnreachablePolls || 3));

  // 0. Unreachable data sources (Beacon API / Prometheus)
  if (rules.nodeUnreachableEnabled) {
    const beaconFailures = Number(sourceHealth.beaconFailures || 0);
    if (beacon?.configured && !beacon.connected && beaconFailures >= unreachableThreshold) {
      findings.push({
        key: "source:beacon_unreachable",
        rule: "node_unreachable",
        severity: "critical",
        title: `Beacon Node API unreachable (${beaconFailures} consecutive polls)`,
        message: `Unable to reach the configured Beacon API for ${beaconFailures} consecutive polls (${beacon.error || "connection failed"}). Check your validator host, consensus client, and network tunnel.`,
      });
    }

    const prometheusFailures = Number(sourceHealth.prometheusFailures || 0);
    if (
      prometheus &&
      prometheus.configured !== false &&
      !prometheus.connected &&
      prometheusFailures >= unreachableThreshold
    ) {
      findings.push({
        key: "source:prometheus_unreachable",
        rule: "node_unreachable",
        severity: "critical",
        title: `Prometheus metrics server unreachable (${prometheusFailures} consecutive polls)`,
        message: `Unable to query Prometheus for ${prometheusFailures} consecutive polls (${prometheus.error || "connection failed"}). Scrape-target and host alerts are paused until Prometheus recovers.`,
      });
    }
  }

  // 1. Consecutive missed attestations
  if (rules.missedAttestationsEnabled && beacon?.connected) {
    for (const v of beacon.validators || []) {
      if (v.consecutiveMisses >= rules.missedAttestationsStreak) {
        findings.push({
          key: `missed_attestations:${v.index}`,
          rule: "missed_attestations",
          severity: v.consecutiveMisses >= rules.missedAttestationsStreak + 2 ? "critical" : "warning",
          title: v.participationSource === "liveness"
            ? `No activity observed for validator #${v.index} for ${v.consecutiveMisses} epochs`
            : `Validator #${v.index} missed ${v.consecutiveMisses} consecutive attestations`,
          message: v.participationSource === "liveness"
            ? "The Beacon API reported no participation in consecutive checks. Verify the validator client logs."
            : `Validator #${v.index} has missed ${v.consecutiveMisses} consecutive epochs (threshold: ${rules.missedAttestationsStreak}). Check beacon and validator client logs.`,
        });
      }
    }
  }

  // 2. Missed block proposals (within last 2 hours)
  if (rules.missedProposalEnabled && beacon?.connected) {
    const cutoff = Date.now() - 2 * 3600 * 1000;
    for (const p of beacon.proposals || []) {
      const ts = Date.parse(p.timestamp || "");
      if (p.status === "missed" && Number.isFinite(ts) && ts >= cutoff) {
        findings.push({
          key: `missed_proposal:${p.slot}:${p.validatorIndex}`,
          rule: "missed_proposal",
          severity: "critical",
          title: `Missed block proposal at slot ${p.slot}`,
          message: `Validator #${p.validatorIndex} missed a scheduled block proposal at slot ${p.slot} (epoch ${p.epoch}).`,
        });
      }
    }
  }

  // 3. Sync committee assignment (informational high-priority alert!)
  if (rules.syncCommitteeEnabled && beacon?.connected) {
    const epochsPerPeriod = Math.max(1, Number(beacon.clock?.epochsPerSyncCommitteePeriod || 256));
    const secondsPerSlot = Math.max(1, Number(beacon.clock?.secondsPerSlot || 12));
    const slotsPerEpoch = Math.max(1, Number(beacon.clock?.slotsPerEpoch || 32));
    const periodHours = Math.max(1, Math.round((epochsPerPeriod * slotsPerEpoch * secondsPerSlot) / 3600));
    for (const idx of beacon.syncCommittee?.watchedInCommittee || []) {
      const period =
        beacon.node?.currentEpoch !== undefined && beacon.node?.currentEpoch !== null
          ? Math.floor(beacon.node.currentEpoch / epochsPerPeriod)
          : 0;
      findings.push({
        key: `sync_committee:${idx}:${period}`,
        rule: "sync_committee",
        severity: "info",
        title: `Validator #${idx} is in the active Sync Committee`,
        message: `Validator #${idx} is currently assigned to Sync Committee period ${period}. Avoid planned maintenance or reboots during this ~${periodHours}h window.`,
      });
    }
  }

  // 4. Beacon node syncing / stalled head / optimistic sync / EL offline
  if (rules.nodeSyncingEnabled && beacon?.connected && beacon.node) {
    const syncDistance = Math.max(
      Number(beacon.node.syncDistance || 0),
      Number(beacon.node.clockSlotLag || 0),
    );
    const headStale = Boolean(beacon.node.headStale);
    const reportedIsSyncing =
      beacon.node.reportedIsSyncing !== undefined
        ? Boolean(beacon.node.reportedIsSyncing)
        : Boolean(beacon.node.isSyncing) && !headStale;

    if (beacon.node.elOffline) {
      findings.push({
        key: "beacon:el_offline",
        rule: "node_syncing",
        severity: "critical",
        title: "Execution layer reported offline by Beacon Node",
        message: "Your Beacon Node reports el_offline=true. Verify your Execution Client and Engine API connection.",
      });
    } else if (headStale && !reportedIsSyncing) {
      findings.push({
        key: "beacon:syncing",
        rule: "node_syncing",
        severity: syncDistance >= 32 ? "critical" : "warning",
        title: `Beacon Node head stalled (${syncDistance} slots behind)`,
        message: `Head slot ${beacon.node.headSlot} is ${syncDistance} slots behind the network clock, yet the node reports is_syncing=false. Check consensus peers, disk space, and client logs.`,
      });
    } else if (beacon.node.isSyncing && syncDistance > 4) {
      findings.push({
        key: "beacon:syncing",
        rule: "node_syncing",
        severity: "warning",
        title: `Beacon Node behind by ${syncDistance} slots`,
        message: `Head slot ${beacon.node.headSlot} is ${syncDistance} slots behind network head.`,
      });
    }

    if (!beacon.node.elOffline && beacon.node.isOptimistic) {
      findings.push({
        key: "beacon:optimistic",
        rule: "node_syncing",
        severity: "warning",
        title: "Beacon Node in optimistic sync (EL syncing)",
        message: "Your Beacon Node reports is_optimistic=true while the execution client catches up. Validators cannot attest or propose until optimistic sync finishes.",
      });
    }
  }

  // 5. Finality delay
  if (rules.finalityDelayEnabled && beacon?.connected && beacon.finality) {
    if (beacon.finality.gap > rules.maxFinalityGap) {
      findings.push({
        key: "chain:finality_delay",
        rule: "finality_delay",
        severity: beacon.finality.gap >= 4 ? "critical" : "warning",
        title: `Chain finality delayed (${beacon.finality.gap} epochs)`,
        message: `Justified epoch ${beacon.finality.justifiedEpoch} vs finalized epoch ${beacon.finality.finalizedEpoch} (gap: ${beacon.finality.gap} epochs).`,
      });
    }
  }

  // 6. Prometheus scrape targets down (excluding self-scrape unless down)
  if (rules.targetDownEnabled && prometheus?.connected) {
    for (const t of prometheus.targets || []) {
      if (t.health === "down") {
        findings.push({
          key: `target_down:${t.job}`,
          rule: "target_down",
          severity: "critical",
          title: `Metrics target "${t.job}" is DOWN`,
          message: `Prometheus failed to scrape ${t.job} (${t.instance}): ${t.lastError || "connection refused or timed out"}.`,
        });
      }
    }
  }

  // 7. Low peers
  if (rules.lowPeersEnabled && prometheus?.connected) {
    const clPeers = prometheus.consensus?.peers;
    if (clPeers !== null && clPeers < rules.minConsensusPeers) {
      findings.push({
        key: "peers:consensus",
        rule: "low_peers",
        severity: clPeers === 0 ? "critical" : "warning",
        title: `Low consensus peers (${Math.round(clPeers)})`,
        message: `Consensus node has ${Math.round(clPeers)} peers (minimum threshold: ${rules.minConsensusPeers}).`,
      });
    }
    const elPeers = prometheus.execution?.peers;
    if (elPeers !== null && elPeers < rules.minExecutionPeers) {
      findings.push({
        key: "peers:execution",
        rule: "low_peers",
        severity: elPeers === 0 ? "critical" : "warning",
        title: `Low execution peers (${Math.round(elPeers)})`,
        message: `Execution client has ${Math.round(elPeers)} peers (minimum threshold: ${rules.minExecutionPeers}).`,
      });
    }
  }

  // 8. Host NVMe / Disk usage
  if (rules.highDiskEnabled && prometheus?.connected) {
    const diskPct = prometheus.host?.diskMaxPct;
    if (diskPct !== null && diskPct >= rules.diskWarningPct) {
      findings.push({
        key: "host:disk_high",
        rule: "high_disk",
        severity: diskPct >= 92 ? "critical" : "warning",
        title: `Host disk usage at ${diskPct.toFixed(1)}%`,
        message: `Validator host storage reached ${diskPct.toFixed(1)}% (warning threshold: ${rules.diskWarningPct}%). Consider pruning or expanding NVMe storage.`,
      });
    }
  }

  // 9. Client software updates
  if (rules.clientUpdateEnabled && updates) {
    for (const u of [updates.consensus, updates.execution]) {
      if (u?.updateAvailable && u.latestVersion) {
        findings.push({
          key: `client_update:${u.clientId}:${u.latestVersion}`,
          rule: "client_update",
          layer: u.layer,
          clientId: u.clientId,
          severity: "info",
          notifyOnce: true,
          title: `${u.displayName} update available (${u.currentVersion} → ${u.latestVersion})`,
          message: `A newer stable release of ${u.displayName} (${u.latestVersion}) is available. Release notes: ${u.releaseUrl}`,
        });
      }
    }
  }

  return findings;
}

export function createAlertManager({
  store,
  nodeLabel = "local-validator",
  fetchImpl = fetch,
  timeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS,
  nowImpl = () => Date.now(),
} = {}) {
  let beaconFailures = 0;
  let prometheusFailures = 0;

  async function evaluateAndNotify({ beacon, prometheus, updates }) {
    const state = store.getState();
    const rules = state.rules;
    const channels = store.getEffectiveChannels();

    if (beacon?.configured && !beacon.connected) {
      beaconFailures += 1;
    } else {
      beaconFailures = 0;
    }

    if (prometheus && prometheus.configured !== false && !prometheus.connected) {
      prometheusFailures += 1;
    } else {
      prometheusFailures = 0;
    }

    const findings = evaluateAlertConditions({
      rules,
      beacon,
      prometheus,
      updates,
      sourceHealth: { beaconFailures, prometheusFailures },
    });

    const nowMs = nowImpl();
    const nowIso = new Date(nowMs).toISOString();
    const cooldownMs = (rules.cooldownMinutes || 30) * 60 * 1000;
    const configuredChannelKeys = getConfiguredChannelKeys(channels);
    const configuredChannelSet = new Set(configuredChannelKeys);
    const findingKeys = new Set(findings.map((f) => f.key));
    const pendingJobs = [];
    let dirty = false;

    for (const finding of findings) {
      const existing = state.alerts.active[finding.key];
      const escalated =
        Boolean(existing) &&
        (SEVERITY_RANK[finding.severity] ?? 0) > (SEVERITY_RANK[existing.severity] ?? 0);

      let fullNotify = false;
      let retryChannels = [];

      if (!existing) {
        fullNotify = true;
      } else if (escalated) {
        fullNotify = true;
      } else if (!existing.acknowledged) {
        const severityChanged = existing.severity !== finding.severity;
        const cooldownElapsed =
          !finding.notifyOnce &&
          Boolean(existing.lastNotifiedAt) &&
          nowMs - Date.parse(existing.lastNotifiedAt) >= cooldownMs;
        if (severityChanged || cooldownElapsed) {
          fullNotify = true;
        } else if (Array.isArray(existing.pendingRetryChannels) && existing.pendingRetryChannels.length > 0) {
          const validPending = existing.pendingRetryChannels.filter((k) =>
            configuredChannelSet.has(k),
          );
          if (validPending.length !== existing.pendingRetryChannels.length) {
            existing.pendingRetryChannels = validPending;
            if (validPending.length === 0) {
              existing.deliveryRetryCount = 0;
              existing.lastDeliveryError = null;
              if (!existing.lastNotifiedAt) existing.lastNotifiedAt = nowIso;
            }
            dirty = true;
          }
          if (validPending.length > 0) {
            const delayMs = retryDelayForAttempt(existing.deliveryRetryCount || 1, cooldownMs);
            const lastAttemptMs = Date.parse(existing.lastDeliveryAttemptAt || 0);
            if (!Number.isFinite(lastAttemptMs) || nowMs - lastAttemptMs >= delayMs) {
              retryChannels = validPending;
            }
          }
        }
      }

      let activeEntry;
      if (!existing) {
        activeEntry = {
          ...finding,
          triggeredAt: nowIso,
          lastNotifiedAt: configuredChannelKeys.length === 0 ? nowIso : null,
          acknowledged: false,
          pendingRetryChannels: [],
          deliveryRetryCount: 0,
          lastDeliveryAttemptAt: null,
          lastDeliveryError: null,
        };
        state.alerts.active[finding.key] = activeEntry;
        state.alerts.incidents.unshift({
          id: `${nowMs}-${Math.random().toString(36).slice(2, 7)}`,
          ...finding,
          status: "triggered",
          timestamp: nowIso,
        });
        dirty = true;
      } else {
        activeEntry = existing;
        existing.title = finding.title;
        existing.message = finding.message;
        existing.severity = finding.severity;
        if (escalated) {
          existing.acknowledged = false;
          dirty = true;
        }
      }

      if (fullNotify) {
        if (configuredChannelKeys.length === 0) {
          activeEntry.lastNotifiedAt = nowIso;
          activeEntry.pendingRetryChannels = [];
          activeEntry.deliveryRetryCount = 0;
          activeEntry.lastDeliveryError = null;
          dirty = true;
        } else {
          pendingJobs.push({
            kind: "active",
            key: finding.key,
            isFullSend: true,
            promise: dispatchNotification(channels, finding, {
              nodeLabel,
              fetchImpl,
              timeoutMs,
              onlyChannels: configuredChannelKeys,
            }),
          });
        }
      } else if (retryChannels.length > 0) {
        pendingJobs.push({
          kind: "active",
          key: finding.key,
          isFullSend: false,
          promise: dispatchNotification(channels, finding, {
            nodeLabel,
            fetchImpl,
            timeoutMs,
            onlyChannels: retryChannels,
          }),
        });
      }
    }

    // Never auto-resolve active alerts while their backing data source is unreachable;
    // only resolve when the source is healthy (or unconfigured, or the rule was disabled).
    const beaconUnavailable = Boolean(beacon && beacon.configured !== false && !beacon.connected);
    const prometheusUnavailable = Boolean(
      prometheus && prometheus.configured !== false && !prometheus.connected,
    );

    const shouldHoldResolution = (active) => {
      if (!isRuleEnabled(rules, active.rule)) return false;
      if (BEACON_RULES.has(active.rule) && beaconUnavailable) return true;
      if (active.rule === "finality_delay" && beacon?.memoryPressure && !beacon.finality) return true;
      if (active.rule === "sync_committee" && beacon?.syncCommittee?.available === false) return true;
      if (active.rule === "missed_attestations") {
        const validator = beacon?.validators?.find((v) => String(v.index) === active.key.split(":")[1]);
        if (beacon?.pollingPaused || ["unknown", "stale"].includes(validator?.liveness)) return true;
      }
      if (PROMETHEUS_RULES.has(active.rule) && prometheusUnavailable) return true;
      if (active.rule === "client_update") {
        const parts = String(active.key || "").split(":");
        const clientId = active.clientId || parts[1] || "";
        const layer = active.layer || (CONSENSUS_CLIENTS.has(clientId) ? "consensus" : "execution");
        const layerUpdate = layer === "consensus" ? updates?.consensus : updates?.execution;
        if (!layerUpdate || !layerUpdate.latestVersion) return true;
      }
      return false;
    };

    // Resolve cleared alerts
    for (const [key, active] of Object.entries(state.alerts.active)) {
      if (!findingKeys.has(key) && !shouldHoldResolution(active)) {
        delete state.alerts.active[key];
        const resolvedEvent = {
          id: `${nowMs}-${Math.random().toString(36).slice(2, 7)}`,
          key,
          rule: active.rule,
          severity: "resolved",
          title: `Resolved: ${active.title}`,
          message: `Condition cleared at ${nowIso}.`,
          status: "resolved",
          timestamp: nowIso,
        };
        state.alerts.incidents.unshift(resolvedEvent);
        dirty = true;

        if (active.severity !== "info" && configuredChannelKeys.length > 0) {
          pendingJobs.push({
            kind: "resolved",
            event: resolvedEvent,
            promise: dispatchNotification(channels, resolvedEvent, {
              nodeLabel,
              fetchImpl,
              timeoutMs,
            }),
          });
        }
      }
    }

    if (pendingJobs.length > 0) {
      const results = await Promise.all(pendingJobs.map((job) => job.promise));
      for (let i = 0; i < pendingJobs.length; i += 1) {
        const job = pendingJobs[i];
        const deliveries = Array.isArray(results[i]) ? results[i] : [];
        const failed = deliveries.filter((d) => !d.ok);
        const succeeded = deliveries.filter((d) => d.ok);

        if (job.kind === "active") {
          const entry = state.alerts.active[job.key];
          if (!entry) continue;
          entry.lastDeliveryAttemptAt = nowIso;
          if (failed.length === 0) {
            entry.lastNotifiedAt = nowIso;
            entry.pendingRetryChannels = [];
            entry.deliveryRetryCount = 0;
            entry.lastDeliveryError = null;
          } else {
            entry.pendingRetryChannels = failed.map((d) => deliveryChannelKey(d.channel));
            entry.deliveryRetryCount = job.isFullSend ? 1 : (entry.deliveryRetryCount || 0) + 1;
            entry.lastDeliveryError = formatDeliveryErrors(failed);
            if (succeeded.length > 0) {
              entry.lastNotifiedAt = nowIso;
            }
          }
          dirty = true;
        } else if (job.kind === "resolved" && failed.length > 0) {
          job.event.deliveryError = formatDeliveryErrors(failed);
          dirty = true;
        }
      }
    }

    if (state.alerts.incidents.length > 200) {
      state.alerts.incidents.length = 200;
    }

    if (dirty) {
      store.save();
    }

    return {
      active: Object.values(state.alerts.active),
      incidents: state.alerts.incidents.slice(0, 100),
    };
  }

  async function sendTestAlert() {
    const channels = store.getEffectiveChannels();
    const hasAny = Boolean(
      channels.webhookUrl ||
        channels.ntfyUrl ||
        (channels.telegramBotToken && channels.telegramChatId),
    );
    if (!hasAny) {
      throw new Error(
        "Configure at least one alert channel (Webhook/Discord, ntfy, or Telegram) before sending a test alert",
      );
    }
    const testEvent = {
      rule: "test",
      severity: "info",
      title: "Test Notification",
      message: "PocketWatch alert delivery is configured and working cleanly.",
    };
    const deliveries = await dispatchNotification(channels, testEvent, {
      nodeLabel,
      fetchImpl,
      timeoutMs,
    });
    const state = store.getState();
    state.alerts.incidents.unshift({
      id: `${nowImpl()}-test`,
      key: "test",
      ...testEvent,
      status: "test",
      timestamp: new Date(nowImpl()).toISOString(),
    });
    if (state.alerts.incidents.length > 200) state.alerts.incidents.length = 200;
    store.save();
    return deliveries;
  }

  function acknowledgeAll() {
    const state = store.getState();
    for (const item of Object.values(state.alerts.active)) {
      item.acknowledged = true;
      item.pendingRetryChannels = [];
      item.deliveryRetryCount = 0;
    }
    store.save();
    return Object.values(state.alerts.active);
  }

  function clearIncidents() {
    const state = store.getState();
    state.alerts.incidents = [];
    store.save();
    return [];
  }

  return {
    evaluateAndNotify,
    sendTestAlert,
    acknowledgeAll,
    clearIncidents,
  };
}

export function createHeartbeatMonitor({
  store,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS,
  nowImpl = () => Date.now(),
} = {}) {
  let lastUrl = "";
  let lastAttemptMs = 0;
  let lastPingAt = null;
  let lastOk = null;
  let lastError = null;
  let inFlight = null;

  function getStatus() {
    const channels = store.getEffectiveChannels();
    const intervalMinutes = Math.max(1, Number(store.getState().rules?.heartbeatIntervalMinutes || 5));
    const configured = Boolean(channels.heartbeatUrl);
    if (!configured) {
      return {
        configured: false,
        ok: null,
        lastPingAt: null,
        lastError: null,
        intervalMinutes,
      };
    }
    return {
      configured: true,
      ok: lastOk,
      lastPingAt,
      lastError,
      intervalMinutes,
    };
  }

  async function pingIfDue({ force = false } = {}) {
    const channels = store.getEffectiveChannels();
    const url = channels.heartbeatUrl;
    const intervalMinutes = Math.max(1, Number(store.getState().rules?.heartbeatIntervalMinutes || 5));
    if (!url) {
      lastUrl = "";
      lastAttemptMs = 0;
      lastPingAt = null;
      lastOk = null;
      lastError = null;
      return getStatus();
    }

    if (url !== lastUrl) {
      lastUrl = url;
      lastAttemptMs = 0;
      lastOk = null;
      lastError = null;
    }

    const nowMs = nowImpl();
    const intervalMs = intervalMinutes * 60 * 1000;
    const retryMs = Math.min(60 * 1000, intervalMs);
    const dueMs = lastOk === false ? retryMs : intervalMs;

    if (!force && lastAttemptMs > 0 && nowMs - lastAttemptMs < dueMs) {
      return getStatus();
    }

    if (inFlight) return inFlight;

    inFlight = (async () => {
      const attemptMs = nowImpl();
      lastAttemptMs = attemptMs;
      try {
        const res = await fetchWithTimeout(
          fetchImpl,
          url,
          {
            method: "GET",
            headers: {
              "User-Agent": "PocketWatch-Validator-Monitor",
            },
          },
          timeoutMs,
        );
        if (res && res.ok) {
          lastOk = true;
          lastPingAt = new Date(attemptMs).toISOString();
          lastError = null;
        } else {
          lastOk = false;
          lastError = res?.status ? `HTTP ${res.status}` : "Heartbeat request failed";
        }
      } catch (err) {
        lastOk = false;
        lastError = err?.message || "Heartbeat request failed";
      } finally {
        inFlight = null;
      }
      return getStatus();
    })();

    return inFlight;
  }

  async function sendTestPing() {
    const channels = store.getEffectiveChannels();
    if (!channels.heartbeatUrl) {
      throw new Error(
        "Configure a Dead-Man's-Switch Heartbeat URL (e.g. Healthchecks.io or Uptime Kuma) before testing",
      );
    }
    return pingIfDue({ force: true });
  }

  return {
    pingIfDue,
    sendTestPing,
    getStatus,
  };
}
