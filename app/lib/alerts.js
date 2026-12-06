// Self-hosted alert evaluation and notification dispatcher (Discord, ntfy, Telegram, Webhook).

const SEVERITY_COLORS = {
  critical: 0xef4444,
  warning: 0xf59e0b,
  info: 0x38bdf8,
  resolved: 0x22c55e,
};

const NTFY_PRIORITY = {
  critical: "urgent",
  warning: "high",
  info: "default",
  resolved: "low",
};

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

export async function dispatchNotification(channels, alert, { nodeLabel = "local-validator", fetchImpl = fetch } = {}) {
  const deliveries = [];
  const prefix = alert.severity === "resolved" ? "[RESOLVED]" : `[${alert.severity.toUpperCase()}]`;
  const headline = `PocketWatch (${nodeLabel}) ${prefix} ${alert.title}`;

  if (channels.webhookUrl) {
    try {
      const discord = isDiscordWebhook(channels.webhookUrl);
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

      const res = await fetchImpl(channels.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      deliveries.push({
        channel: discord ? "discord" : "webhook",
        ok: res.ok,
        status: res.status,
      });
    } catch (err) {
      deliveries.push({ channel: "webhook", ok: false, error: err.message });
    }
  }

  if (channels.ntfyUrl) {
    try {
      const res = await fetchImpl(channels.ntfyUrl, {
        method: "POST",
        headers: {
          Title: headline,
          Priority: NTFY_PRIORITY[alert.severity] || "default",
          Tags: alert.severity === "resolved" ? "white_check_mark" : "rotating_light",
          "Content-Type": "text/plain; charset=utf-8",
        },
        body: alert.message,
      });
      deliveries.push({ channel: "ntfy", ok: res.ok, status: res.status });
    } catch (err) {
      deliveries.push({ channel: "ntfy", ok: false, error: err.message });
    }
  }

  if (channels.telegramBotToken && channels.telegramChatId) {
    try {
      const tgUrl = `https://api.telegram.org/bot${channels.telegramBotToken}/sendMessage`;
      const res = await fetchImpl(tgUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: channels.telegramChatId,
          text: `${headline}\n\n${alert.message}`,
          disable_web_page_preview: true,
        }),
      });
      deliveries.push({ channel: "telegram", ok: res.ok, status: res.status });
    } catch (err) {
      deliveries.push({ channel: "telegram", ok: false, error: err.message });
    }
  }

  return deliveries;
}

export function evaluateAlertConditions({ rules, beacon, prometheus, updates }) {
  const findings = [];

  // 1. Consecutive missed attestations
  if (rules.missedAttestationsEnabled && beacon?.connected) {
    for (const v of beacon.validators || []) {
      if (v.consecutiveMisses >= rules.missedAttestationsStreak) {
        findings.push({
          key: `missed_attestations:${v.index}`,
          rule: "missed_attestations",
          severity: v.consecutiveMisses >= rules.missedAttestationsStreak + 2 ? "critical" : "warning",
          title: `Validator #${v.index} missed ${v.consecutiveMisses} consecutive attestations`,
          message: `Validator #${v.index} has missed ${v.consecutiveMisses} consecutive epochs (threshold: ${rules.missedAttestationsStreak}). Check beacon and validator client logs.`,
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
    for (const idx of beacon.syncCommittee?.watchedInCommittee || []) {
      const period = beacon.node?.currentEpoch
        ? Math.floor(beacon.node.currentEpoch / 256)
        : 0;
      findings.push({
        key: `sync_committee:${idx}:${period}`,
        rule: "sync_committee",
        severity: "info",
        title: `Validator #${idx} is in the active Sync Committee`,
        message: `Validator #${idx} is currently assigned to Sync Committee period ${period}. Avoid planned maintenance or reboots during this ~27h window.`,
      });
    }
  }

  // 4. Beacon node syncing / EL offline
  if (rules.nodeSyncingEnabled && beacon?.connected && beacon.node) {
    if (beacon.node.elOffline) {
      findings.push({
        key: "beacon:el_offline",
        rule: "node_syncing",
        severity: "critical",
        title: "Execution layer reported offline by Beacon Node",
        message: "Your Beacon Node reports el_offline=true. Verify your Execution Client and Engine API connection.",
      });
    } else if (beacon.node.isSyncing && beacon.node.syncDistance > 4) {
      findings.push({
        key: "beacon:syncing",
        rule: "node_syncing",
        severity: "warning",
        title: `Beacon Node behind by ${beacon.node.syncDistance} slots`,
        message: `Head slot ${beacon.node.headSlot} is ${beacon.node.syncDistance} slots behind network head.`,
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

export function createAlertManager({ store, nodeLabel = "local-validator", fetchImpl = fetch } = {}) {
  async function evaluateAndNotify({ beacon, prometheus, updates }) {
    const state = store.getState();
    const rules = state.rules;
    const channels = store.getEffectiveChannels();
    const findings = evaluateAlertConditions({ rules, beacon, prometheus, updates });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cooldownMs = (rules.cooldownMinutes || 30) * 60 * 1000;
    const findingKeys = new Set(findings.map((f) => f.key));
    let dirty = false;

    for (const finding of findings) {
      const existing = state.alerts.active[finding.key];
      const shouldNotify =
        !existing ||
        existing.severity !== finding.severity ||
        (!finding.notifyOnce && nowMs - Date.parse(existing.lastNotifiedAt || 0) >= cooldownMs);

      if (!existing) {
        state.alerts.active[finding.key] = {
          ...finding,
          triggeredAt: nowIso,
          lastNotifiedAt: shouldNotify ? nowIso : null,
          acknowledged: false,
        };
        state.alerts.incidents.unshift({
          id: `${nowMs}-${Math.random().toString(36).slice(2, 7)}`,
          ...finding,
          status: "triggered",
          timestamp: nowIso,
        });
        dirty = true;
      } else {
        existing.title = finding.title;
        existing.message = finding.message;
        existing.severity = finding.severity;
        if (shouldNotify) {
          existing.lastNotifiedAt = nowIso;
          dirty = true;
        }
      }

      if (shouldNotify) {
        await dispatchNotification(channels, finding, { nodeLabel, fetchImpl });
      }
    }

    // Resolve cleared alerts
    for (const [key, active] of Object.entries(state.alerts.active)) {
      if (!findingKeys.has(key)) {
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

        if (active.severity !== "info") {
          await dispatchNotification(channels, resolvedEvent, { nodeLabel, fetchImpl });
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
    const deliveries = await dispatchNotification(channels, testEvent, { nodeLabel, fetchImpl });
    const state = store.getState();
    state.alerts.incidents.unshift({
      id: `${Date.now()}-test`,
      key: "test",
      ...testEvent,
      status: "test",
      timestamp: new Date().toISOString(),
    });
    if (state.alerts.incidents.length > 200) state.alerts.incidents.length = 200;
    store.save();
    return deliveries;
  }

  function acknowledgeAll() {
    const state = store.getState();
    for (const item of Object.values(state.alerts.active)) {
      item.acknowledged = true;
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
