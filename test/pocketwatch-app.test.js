import test from "node:test";
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createStore, normalizeValidatorId, maskSecret, aggregateDailyRewards } from "../app/lib/store.js";
import {
  classifyWithdrawalPrefix,
  extractWithdrawalAddress,
  classifyAttestationReward,
  computeEffectiveness,
  computeRewardStats,
  computeClockPosition,
  evaluateBeaconSyncHealth,
  parseChainSpec,
  extractSweepCursorFromWithdrawals,
  classifyValidatorSweepEligibility,
  computeSweepArcEstimate,
  estimateValidatorNextSweep,
  createBeaconClient,
} from "../app/lib/beacon.js";
import {
  evaluateAlertConditions,
  createAlertManager,
  createHeartbeatMonitor,
  dispatchNotification,
} from "../app/lib/alerts.js";
import { createPrometheusClient, extractClientVersion } from "../app/lib/prometheus.js";
import { parseClientVersion, compareSemver, createReleaseChecker } from "../app/lib/releases.js";
import { createApp } from "../app/server.js";
import { createFormDraftStore, isEditableControl } from "../app/public/form-state.js";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocketwatch-app-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test("store normalizes validator IDs, validates inputs, and masks channel secrets", async () => {
  await withTempDir((dir) => {
    assert.equal(normalizeValidatorId("00482910"), "482910");
    assert.equal(normalizeValidatorId("not-a-validator"), null);
    const pubkey = "0x" + "ab".repeat(48);
    assert.equal(normalizeValidatorId(pubkey.toUpperCase()), pubkey);

    const store = createStore({
      dataDir: dir,
      env: { VALIDATOR_INDICES: "100, 200, invalid, 100" },
    });
    assert.deepEqual(store.getState().validators, ["100", "200"]);

    store.addValidator("300");
    assert.deepEqual(store.getState().validators, ["100", "200", "300"]);
    store.removeValidator("200");
    assert.deepEqual(store.getState().validators, ["100", "300"]);

    // Batch add: commas, spaces, semicolons, newlines, leading #, and pubkeys
    const batch = store.addValidators(`#300, 400, 500;\n600 ${pubkey.toUpperCase()}, 400`);
    assert.deepEqual(batch.added, ["400", "500", "600", pubkey]);
    assert.deepEqual(batch.skipped, ["300"]);
    assert.deepEqual(store.getState().validators, ["100", "300", "400", "500", "600", pubkey]);

    // Invalid entry rejects the entire batch atomically without mutating state
    const beforeInvalid = [...store.getState().validators];
    assert.throws(() => store.addValidators("700, not-valid, 800"), /Invalid validator ID/);
    assert.deepEqual(store.getState().validators, beforeInvalid);

    const safe = store.updateSettings({
      beaconApiUrl: "http://100.64.0.10:5052/",
      rules: { diskWarningPct: 88, missedAttestationsStreak: 3 },
      channels: {
        webhookUrl: "https://discord.com/api/webhooks/123456/super-secret-token",
        ntfyUrl: "https://ntfy.sh/my-private-validator-topic",
        telegramBotToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ1234",
        telegramChatId: "-100123456",
      },
    });

    assert.equal(safe.beaconApiUrl, "http://100.64.0.10:5052");
    assert.equal(safe.rules.diskWarningPct, 88);
    assert.equal(safe.rules.missedAttestationsStreak, 3);
    assert.equal(safe.channels.webhookConfigured, true);
    assert.ok(!safe.channels.webhookPreview.includes("super-secret-token"));
    assert.equal(safe.channels.telegramConfigured, true);
    assert.equal(safe.channels.telegramBotToken, undefined);
    assert.ok(!maskSecret("https://ntfy.sh/supersecret").includes("supersecret"));

    assert.throws(() => store.updateSettings({ beaconApiUrl: "ftp://bad.host" }));
    assert.throws(() => store.updateSettings({ beaconApiUrl: "http://user:pass@host:5052" }));
    assert.throws(() => store.updateSettings({ rules: { diskWarningPct: 120 } }));
  });
});

test("Beacon client computes effectiveness, withdrawal credentials, proposals, and sync committee", async () => {
  assert.equal(classifyWithdrawalPrefix("0x02" + "00".repeat(31)).code, "0x02");
  assert.equal(classifyWithdrawalPrefix("0x01" + "00".repeat(31)).code, "0x01");
  assert.equal(
    extractWithdrawalAddress("0x01000000000000000000000071c7656ec7ab88b098defb751b7401b5f6d8976f"),
    "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
  );
  assert.equal(
    computeEffectiveness([
      { status: "optimal", sourceHit: true, targetHit: true, headHit: true, inclusionDelay: 1 },
      { status: "missed", sourceHit: false, targetHit: false, headHit: false, inclusionDelay: null },
    ]),
    50,
  );

  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: { BEACON_API_URL: "http://100.64.0.10:5052", VALIDATOR_INDICES: "482910" },
    });

    const mockFetch = async (url, opts = {}) => {
      const p = new URL(url).pathname;
      if (p === "/eth/v1/node/syncing") {
        return { data: { head_slot: "9600100", sync_distance: "0", is_syncing: false, el_offline: false } };
      }
      if (p === "/eth/v1/node/version") {
        return { data: { version: "Lighthouse/v7.0.0" } };
      }
      if (p === "/eth/v1/beacon/states/head/finality_checkpoints") {
        return { data: { current_justified: { epoch: "300002" }, finalized: { epoch: "300001" } } };
      }
      if (p === "/eth/v1/beacon/genesis") {
        return { data: { genesis_time: "1606824023" } };
      }
      if (p === "/eth/v1/beacon/states/head/validators") {
        return {
          data: [
            {
              index: "482910",
              balance: "32050000000",
              status: "active_ongoing",
              validator: {
                pubkey: "0x" + "11".repeat(48),
                withdrawal_credentials:
                  "0x02000000000000000000000071c7656ec7ab88b098defb751b7401b5f6d8976f",
                effective_balance: "32000000000",
                slashed: false,
                activation_epoch: "100000",
              },
            },
          ],
        };
      }
      if (p === "/eth/v1/beacon/states/head/sync_committees") {
        return { data: { validators: ["482910", "999999"] } };
      }
      if (p.startsWith("/eth/v1/validator/duties/proposer/")) {
        return { data: [{ slot: "9600099", validator_index: "482910" }] };
      }
      if (p === "/eth/v2/beacon/blocks/9600099") {
        return {
          data: {
            message: {
              body: {
                execution_payload: {
                  withdrawals: [
                    {
                      validator_index: "482910",
                      amount: "15000000",
                      address: "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
                    },
                  ],
                },
              },
            },
          },
        };
      }
      if (p.startsWith("/eth/v1/beacon/rewards/attestations/") && opts.method === "POST") {
        return {
          data: {
            total_rewards: [{ validator_index: "482910", source: "4000", target: "7000", head: "4200" }],
          },
        };
      }
      throw new Error(`Unexpected mock URL ${p}`);
    };

    const client = createBeaconClient({ store, fetchImpl: mockFetch });
    const snap = await client.collectSnapshot();

    assert.equal(snap.connected, true);
    assert.equal(snap.node.version, "Lighthouse/v7.0.0");
    assert.equal(snap.finality.gap, 1);
    assert.equal(snap.validators.length, 1);

    const v = snap.validators[0];
    assert.equal(v.index, "482910");
    assert.equal(v.inSyncCommittee, true);
    assert.equal(v.withdrawalType.code, "0x02");
    assert.equal(v.effectivenessPct, 100);
    assert.equal(snap.proposals[0].status, "proposed");
    assert.equal(snap.withdrawals.length, 1);
    assert.equal(snap.withdrawals[0].amountGwei, 15000000);
  });
});

test("Beacon client observes automatic withdrawal sweeps when watched validator balance drops", async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: { BEACON_API_URL: "http://100.64.0.10:5052", VALIDATOR_INDICES: "482910" },
    });

    let pollCount = 0;
    const mockFetch = async (url, opts = {}) => {
      const p = new URL(url).pathname;
      if (p === "/eth/v1/node/syncing") {
        const slot = pollCount === 1 ? "9600100" : "9600102";
        return { data: { head_slot: slot, sync_distance: "0", is_syncing: false, el_offline: false } };
      }
      if (p === "/eth/v1/node/version") return { data: { version: "Lighthouse/v7.0.0" } };
      if (p === "/eth/v1/beacon/states/head/finality_checkpoints") {
        return { data: { current_justified: { epoch: "300002" }, finalized: { epoch: "300001" } } };
      }
      if (p === "/eth/v1/beacon/genesis") return { data: { genesis_time: "1606824023" } };
      if (p === "/eth/v1/beacon/states/head/validators") {
        const balance = pollCount === 1 ? "32018500000" : "32000000000";
        return {
          data: [
            {
              index: "482910",
              balance,
              status: "active_ongoing",
              validator: {
                pubkey: "0x" + "11".repeat(48),
                withdrawal_credentials:
                  "0x01000000000000000000000071c7656ec7ab88b098defb751b7401b5f6d8976f",
                effective_balance: "32000000000",
                slashed: false,
                activation_epoch: "100000",
              },
            },
          ],
        };
      }
      if (p === "/eth/v1/beacon/states/head/sync_committees") return { data: { validators: [] } };
      if (p.startsWith("/eth/v1/validator/duties/proposer/")) return { data: [] };
      if (p.startsWith("/eth/v1/beacon/rewards/attestations/") && opts.method === "POST") {
        return { data: { total_rewards: [] } };
      }
      if (p === "/eth/v2/beacon/blocks/9600101") {
        return {
          data: {
            message: {
              body: {
                execution_payload: {
                  withdrawals: [
                    {
                      validator_index: "482910",
                      amount: "18500000",
                      address: "0x71c7656ec7ab88b098defb751b7401b5f6d8976f",
                    },
                  ],
                },
              },
            },
          },
        };
      }
      if (p === "/eth/v2/beacon/blocks/9600102") {
        return { data: { message: { body: { execution_payload: { withdrawals: [] } } } } };
      }
      throw new Error(`Unexpected mock URL ${p}`);
    };

    const client = createBeaconClient({ store, fetchImpl: mockFetch });
    pollCount = 1;
    const snap1 = await client.collectSnapshot();
    assert.equal(snap1.withdrawals.length, 0);

    pollCount = 2;
    const snap2 = await client.collectSnapshot();
    assert.equal(snap2.withdrawals.length, 1);
    assert.equal(snap2.withdrawals[0].slot, 9600101);
    assert.equal(snap2.withdrawals[0].amountGwei, 18500000);
  });
});

test("alert manager triggers, dispatches to channels, respects cooldowns, and auto-resolves", async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dataDir: dir });
    store.updateSettings({
      channels: {
        webhookUrl: "https://discord.com/api/webhooks/1/secret",
        ntfyUrl: "https://ntfy.sh/pw-test",
      },
    });

    const sent = [];
    const mockFetch = async (url, opts) => {
      sent.push({ url, opts });
      return { ok: true, status: 200 };
    };

    const manager = createAlertManager({ store, nodeLabel: "nuc-01", fetchImpl: mockFetch });

    const unhealthyBeacon = {
      connected: true,
      node: { isSyncing: false, syncDistance: 0, elOffline: false, currentEpoch: 300000 },
      finality: { justifiedEpoch: 300000, finalizedEpoch: 299996, gap: 4, healthy: false },
      syncCommittee: { watchedInCommittee: ["482910"] },
      validators: [{ index: "482910", consecutiveMisses: 3 }],
      proposals: [],
    };
    const unhealthyProm = {
      connected: true,
      targets: [{ job: "execution", instance: "100.64.0.10:6060", health: "down", lastError: "refused" }],
      consensus: { peers: 4 },
      execution: { peers: 20 },
      host: { diskMaxPct: 91.2 },
    };

    const findings = evaluateAlertConditions({
      rules: store.getState().rules,
      beacon: unhealthyBeacon,
      prometheus: unhealthyProm,
    });
    assert.ok(findings.some((f) => f.rule === "missed_attestations"));
    assert.ok(findings.some((f) => f.rule === "sync_committee"));
    assert.ok(findings.some((f) => f.rule === "finality_delay"));
    assert.ok(findings.some((f) => f.rule === "target_down"));
    assert.ok(findings.some((f) => f.rule === "low_peers"));
    assert.ok(findings.some((f) => f.rule === "high_disk"));

    const res1 = await manager.evaluateAndNotify({
      beacon: unhealthyBeacon,
      prometheus: unhealthyProm,
    });
    assert.equal(res1.active.length, findings.length);
    assert.equal(sent.length, findings.length * 2); // discord + ntfy

    // Immediate second poll must NOT resend due to cooldown
    const countBefore = sent.length;
    await manager.evaluateAndNotify({ beacon: unhealthyBeacon, prometheus: unhealthyProm });
    assert.equal(sent.length, countBefore);

    // Clearing conditions resolves active alerts
    const res2 = await manager.evaluateAndNotify({
      beacon: {
        connected: true,
        node: { isSyncing: false, syncDistance: 0, elOffline: false, currentEpoch: 300000 },
        finality: { justifiedEpoch: 300000, finalizedEpoch: 299999, gap: 1, healthy: true },
        syncCommittee: { watchedInCommittee: [] },
        validators: [{ index: "482910", consecutiveMisses: 0 }],
        proposals: [],
      },
      prometheus: {
        connected: true,
        targets: [{ job: "execution", instance: "100.64.0.10:6060", health: "up", lastError: "" }],
        consensus: { peers: 60 },
        execution: { peers: 30 },
        host: { diskMaxPct: 60 },
      },
    });
    assert.equal(res2.active.length, 0);
    assert.ok(res2.incidents.some((i) => i.status === "resolved"));

    // Test alert delivery
    const deliveries = await manager.sendTestAlert();
    assert.equal(deliveries.length, 2);
    assert.ok(deliveries.every((d) => d.ok));
  });
});

function invokeApp(app, { method = "GET", url = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve) => {
    const rawBody = body === null ? Buffer.alloc(0) : Buffer.from(body, "utf8");
    const req = Readable.from(rawBody.length ? [rawBody] : []);
    req.method = method;
    req.url = url;
    req.headers = { host: "localhost:8080", ...headers };
    req.socket = { remoteAddress: "127.0.0.1" };

    let statusCode = 200;
    let resHeaders = {};
    const chunks = [];
    const res = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });
    res.headersSent = false;
    res.writeHead = (code, hdrs = {}) => {
      statusCode = code;
      resHeaders = Object.fromEntries(
        Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]),
      );
      res.headersSent = true;
      return res;
    };
    res.on("finish", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      resolve({
        status: statusCode,
        headers: resHeaders,
        text,
        json: () => JSON.parse(text),
      });
    });

    app.handleRequest(req, res);
  });
}

test("HTTP server serves UI, API, CSRF protections, and Grafana subpath proxy", async () => {
  await withTempDir(async (dir) => {
    const proxiedCalls = [];
    const mockHttpRequest = (opts, cb) => {
      proxiedCalls.push(opts);
      const upstreamReq = new Writable({
        write(_chunk, _enc, done) {
          done();
        },
      });
      upstreamReq.on("finish", () => {
        const upstreamRes = Readable.from([
          JSON.stringify({ database: "ok", proxiedPath: opts.path }),
        ]);
        upstreamRes.statusCode = 200;
        upstreamRes.headers = { "content-type": "application/json" };
        cb(upstreamRes);
      });
      return upstreamReq;
    };

    const app = createApp({
      dataDir: dir,
      prometheusUrl: "http://prometheus:9090",
      grafanaUrl: "http://grafana:3000",
      pollIntervalMs: 0,
      httpRequestImpl: mockHttpRequest,
    });

    const health = await invokeApp(app, { url: "/health" });
    assert.equal(health.status, 200);
    assert.equal(health.json().ok, true);

    const html = await invokeApp(app, { url: "/" });
    assert.equal(html.status, 200);
    assert.match(html.text, /PocketWatch/);
    assert.match(html.text, /favicon\.svg/);

    const formStateJs = await invokeApp(app, { url: "/form-state.js" });
    assert.equal(formStateJs.status, 200);
    assert.match(formStateJs.headers["content-type"], /javascript/);
    assert.equal(formStateJs.headers["cache-control"], "no-cache");
    assert.match(formStateJs.text, /createFormDraftStore/);

    const css = await invokeApp(app, { url: "/styles.css?v=2" });
    assert.equal(css.status, 200);
    assert.equal(css.headers["cache-control"], "no-cache");

    const sample = await invokeApp(app, { url: "/api/snapshot?sample=1" });
    assert.equal(sample.status, 200);
    assert.equal(sample.json().sample, true);
    assert.equal(sample.json().beacon.validators.length, 3);

    // Cross-origin POST rejected
    const csrfRes = await invokeApp(app, {
      method: "POST",
      url: "/api/validators",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ validator: "482910" }),
    });
    assert.equal(csrfRes.status, 403);

    // Valid POST (single + batch) + DELETE validator
    const addRes = await invokeApp(app, {
      method: "POST",
      url: "/api/validators",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ validator: "482910" }),
    });
    assert.equal(addRes.status, 200);
    assert.deepEqual(addRes.json().validators, ["482910"]);
    assert.deepEqual(addRes.json().added, ["482910"]);

    const batchRes = await invokeApp(app, {
      method: "POST",
      url: "/api/validators",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ validators: "482910, 840144, 922605, 982958" }),
    });
    assert.equal(batchRes.status, 200);
    assert.deepEqual(batchRes.json().validators, ["482910", "840144", "922605", "982958"]);
    assert.deepEqual(batchRes.json().added, ["840144", "922605", "982958"]);
    assert.deepEqual(batchRes.json().skipped, ["482910"]);

    const delRes = await invokeApp(app, {
      method: "DELETE",
      url: "/api/validators/482910",
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(delRes.json().validators, ["840144", "922605", "982958"]);

    // Grafana subpath redirect & proxy
    const redir = await invokeApp(app, { url: "/grafana" });
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.location, "/grafana/");

    const proxied = await invokeApp(app, { url: "/grafana/api/health" });
    assert.equal(proxied.status, 200);
    assert.equal(proxied.json().database, "ok");
    assert.equal(proxied.json().proxiedPath, "/grafana/api/health");
    assert.equal(proxiedCalls.length, 1);
    assert.equal(proxiedCalls[0].hostname, "grafana");
    assert.equal(Number(proxiedCalls[0].port), 3000);
  });
});

function createMockForm(id, fieldDefs) {
  const fields = fieldDefs.map((def) => {
    const field = {
      tagName: "INPUT",
      id: def.id || "",
      name: def.name || "",
      type: def.type || "text",
      value: def.value ?? "",
      defaultValue: def.defaultValue ?? def.value ?? "",
      checked: Boolean(def.checked),
      defaultChecked: Boolean(def.defaultChecked ?? def.checked),
      closest(sel) {
        return sel === "form[id]" ? form : null;
      },
    };
    return field;
  });

  const form = {
    id,
    fields,
    contains(el) {
      return fields.includes(el);
    },
    querySelectorAll() {
      return fields;
    },
  };
  return form;
}

test("form draft store preserves unsaved textfield edits across refreshes and view switches", () => {
  const store = createFormDraftStore();

  // 1. Setup form: typing into Beacon URL protects it from background snapshot syncs
  const setupForm = createMockForm("form-beacon-url", [
    { id: "input-beacon-url", type: "url", value: "http://old:5052" },
  ]);
  const beaconInput = setupForm.fields[0];

  assert.equal(isEditableControl(beaconInput), true);
  assert.equal(isEditableControl({ tagName: "BUTTON" }), false);

  // While focused (even before typing), background sync must not overwrite the field
  assert.equal(
    store.syncFormValues(setupForm, { "input-beacon-url": "http://server:5052" }, { activeElement: beaconInput }),
    false,
  );
  assert.equal(beaconInput.value, "http://old:5052");

  // User types a new URL and blurs away (e.g. switches windows to copy port)
  beaconInput.value = "http://100.64.0.10:5052";
  store.recordField(beaconInput);
  assert.equal(store.hasDraft("form-beacon-url"), true);

  // Background poll while unfocused still must NOT overwrite the unsaved draft
  assert.equal(
    store.syncFormValues(setupForm, { "input-beacon-url": "http://old:5052" }, { activeElement: null }),
    false,
  );
  assert.equal(beaconInput.value, "http://100.64.0.10:5052");

  // Switching away and remounting the view restores the unsaved draft
  const remountedSetup = createMockForm("form-beacon-url", [
    { id: "input-beacon-url", type: "url", value: "http://old:5052" },
  ]);
  store.restoreWithin({
    querySelectorAll(sel) {
      return sel === "form[id]" ? [remountedSetup] : [];
    },
  });
  assert.equal(remountedSetup.fields[0].value, "http://100.64.0.10:5052");

  // Clearing a pre-filled field to empty string is preserved as a draft
  remountedSetup.fields[0].value = "";
  store.recordField(remountedSetup.fields[0]);
  assert.equal(store.hasDraft("form-beacon-url"), true);
  assert.equal(
    store.syncFormValues(remountedSetup, { "input-beacon-url": "http://old:5052" }),
    false,
  );
  assert.equal(remountedSetup.fields[0].value, "");

  // After save clears the draft, future syncs update the field and its baseline
  store.clearForm("form-beacon-url");
  assert.equal(store.hasDraft("form-beacon-url"), false);
  assert.equal(
    store.syncFormValues(remountedSetup, { "input-beacon-url": "http://100.64.0.10:5052" }),
    true,
  );
  assert.equal(remountedSetup.fields[0].value, "http://100.64.0.10:5052");
  assert.equal(remountedSetup.fields[0].defaultValue, "http://100.64.0.10:5052");

  // 2. Channels form: write-only secrets are never wiped by syncFormValues
  const channelsForm = createMockForm("form-channels", [
    { name: "webhookUrl", type: "url", value: "" },
    { name: "ntfyUrl", type: "url", value: "" },
    { name: "telegramBotToken", type: "password", value: "" },
    { name: "telegramChatId", type: "text", value: "-1001" },
  ]);
  channelsForm.fields[0].value = "https://discord.com/api/webhooks/123/abc";
  store.recordField(channelsForm.fields[0]);
  assert.equal(
    store.syncFormValues(
      channelsForm,
      { telegramChatId: "-1002", webhookUrl: "" },
      { skipKeys: ["webhookUrl", "ntfyUrl", "telegramBotToken"] },
    ),
    false,
  );
  assert.equal(channelsForm.fields[0].value, "https://discord.com/api/webhooks/123/abc");

  // Even without a recorded draft, skipped secret keys remain untouched
  store.clearForm("form-channels");
  assert.equal(
    store.syncFormValues(
      channelsForm,
      { telegramChatId: "-1002", webhookUrl: "" },
      { skipKeys: ["webhookUrl", "ntfyUrl", "telegramBotToken"] },
    ),
    true,
  );
  assert.equal(channelsForm.fields[0].value, "https://discord.com/api/webhooks/123/abc");
  assert.equal(channelsForm.fields[3].value, "-1002");

  // 3. Rules form: checkboxes and number inputs restore properly and reset when reverted to baseline
  const rulesForm = createMockForm("form-rules", [
    { name: "highDiskEnabled", type: "checkbox", checked: true },
    { name: "diskWarningPct", type: "number", value: "85" },
  ]);
  rulesForm.fields[0].checked = false;
  rulesForm.fields[1].value = "92";
  store.recordField(rulesForm.fields[0]);
  store.recordField(rulesForm.fields[1]);
  assert.equal(store.hasDraft("form-rules"), true);

  const remountedRules = createMockForm("form-rules", [
    { name: "highDiskEnabled", type: "checkbox", checked: true },
    { name: "diskWarningPct", type: "number", value: "85" },
  ]);
  store.restoreWithin({
    querySelectorAll(sel) {
      return sel === "form[id]" ? [remountedRules] : [];
    },
  });
  assert.equal(remountedRules.fields[0].checked, false);
  assert.equal(remountedRules.fields[1].value, "92");

  // Reverting edits back to defaults clears the draft automatically
  remountedRules.fields[0].checked = true;
  remountedRules.fields[1].value = "85";
  store.recordField(remountedRules.fields[0]);
  store.recordField(remountedRules.fields[1]);
  assert.equal(store.hasDraft("form-rules"), false);
});

test("Prometheus client collects extended execution, consensus, sidecar, and host metrics", async () => {
  const scalarResp = (val) => ({
    status: "success",
    data: { result: [{ metric: {}, value: [1700000000, String(val)] }] },
  });

  const mockFetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/v1/targets") {
      return {
        status: "success",
        data: {
          activeTargets: [
            { labels: { job: "execution", instance: "10.0.0.1:6060" }, health: "up", lastScrapeDuration: 0.02 },
            { labels: { job: "node_exporter", instance: "10.0.0.1:9100" }, health: "up", lastScrapeDuration: 0.01 },
          ],
        },
      };
    }
    if (parsed.pathname === "/api/v1/query_range") {
      return {
        status: "success",
        data: { result: [{ values: [[1700000000, "25"], [1700000180, "30"]] }] },
      };
    }

    const q = parsed.searchParams.get("query") || "";
    if (q === 'max(up{job="execution"})') return scalarResp(1);
    if (q.includes("rate(chain_head_block")) return scalarResp(5.0);
    if (q.includes("txpool_queued")) return scalarResp(38);
    if (q.includes("engine_newpayload_execution_time")) return scalarResp(0.142);
    if (q === 'max(up{job="consensus"})') return scalarResp(1);
    if (q.includes("slotclock_present_slot")) return scalarResp(0);
    if (q.includes('process_resident_memory_bytes{job="consensus"}')) return scalarResp(5e9);
    if (q === 'max(up{job="validator"})') return scalarResp(1);
    if (q.includes('process_resident_memory_bytes{job="validator"}')) return scalarResp(2e8);
    if (q.includes("vc_validators_active_count")) return scalarResp(12);
    if (q === 'max(up{job="mev_boost"})') return scalarResp(1);
    if (q.includes('process_resident_memory_bytes{job="mev_boost"}')) return scalarResp(4e7);
    if (q.includes('mode="iowait"')) return scalarResp(2.3);
    if (q.startsWith("count(node_cpu_seconds_total")) return scalarResp(8);
    if (q === 'max(node_load1{job="node_exporter"})') return scalarResp(1.5);
    if (q === 'max(node_load5{job="node_exporter"})') return scalarResp(1.3);
    if (q === 'max(node_load15{job="node_exporter"})') return scalarResp(1.1);
    if (q === 'max(node_memory_MemTotal_bytes{job="node_exporter"})') return scalarResp(32 * 1024 ** 3);
    if (q === 'max(node_memory_MemAvailable_bytes{job="node_exporter"})') return scalarResp(12 * 1024 ** 3);
    if (q === 'max(node_memory_SwapTotal_bytes{job="node_exporter"})') return scalarResp(4 * 1024 ** 3);
    if (q === 'max(node_memory_SwapFree_bytes{job="node_exporter"})') return scalarResp(3.5 * 1024 ** 3);
    if (q.includes("node_disk_reads_completed_total")) return scalarResp(310);
    if (q.includes("node_disk_writes_completed_total")) return scalarResp(950);
    if (q.includes("node_disk_read_bytes_total")) return scalarResp(15 * 1024 ** 2);
    if (q.includes("node_disk_written_bytes_total")) return scalarResp(42 * 1024 ** 2);
    if (q === 'max(node_timex_sync_status{job="node_exporter"})') return scalarResp(1);
    if (q === 'max(node_timex_offset_seconds{job="node_exporter"})') return scalarResp(0.0012);
    if (q === 'node_hwmon_temp_celsius{job="node_exporter"}') {
      return {
        status: "success",
        data: {
          result: [
            { metric: { chip: "thermal_thermal_zone0", sensor: "temp1" }, value: [1700000000, "89.0"] },
            { metric: { chip: "platform_coretemp_0", sensor: "temp1" }, value: [1700000000, "61.5"] },
            { metric: { chip: "platform_coretemp_0", sensor: "temp2" }, value: [1700000000, "74.0"] },
            { metric: { chip: "pci_nvme0", sensor: "temp1" }, value: [1700000000, "45.0"] },
            { metric: { chip: "pci_nvme0", sensor: "temp2" }, value: [1700000000, "62.0"] },
          ],
        },
      };
    }
    if (q.includes("node_network_receive_bytes_total")) return scalarResp(20e6);
    if (q.includes("node_network_transmit_bytes_total")) return scalarResp(12e6);
    if (q.startsWith("100 - ((node_filesystem_avail_bytes")) {
      return {
        status: "success",
        data: {
          result: [
            { metric: { mountpoint: "/var/snap/firefox/common/host-hunspell", device: "/dev/nvme0n1p2" }, value: [1700000000, "70.0"] },
            { metric: { mountpoint: "/", device: "/dev/nvme0n1p2" }, value: [1700000000, "70.0"] },
          ],
        },
      };
    }
    if (q.startsWith("node_filesystem_size_bytes")) {
      return {
        status: "success",
        data: {
          result: [
            { metric: { mountpoint: "/", device: "/dev/nvme0n1p2" }, value: [1700000000, String(2 * 1024 ** 4)] },
          ],
        },
      };
    }
    if (q.startsWith("node_filesystem_avail_bytes")) {
      return {
        status: "success",
        data: {
          result: [
            { metric: { mountpoint: "/", device: "/dev/nvme0n1p2" }, value: [1700000000, String(600 * 1024 ** 3)] },
          ],
        },
      };
    }
    if (q.startsWith("deriv(node_filesystem_avail_bytes")) {
      // -6 GiB / day in bytes/sec
      const rateBps = -(6 * 1024 ** 3) / 86400;
      return {
        status: "success",
        data: {
          result: [
            { metric: { mountpoint: "/", device: "/dev/nvme0n1p2" }, value: [1700000000, String(rateBps)] },
          ],
        },
      };
    }
    return { status: "success", data: { result: [] } };
  };

  const client = createPrometheusClient({ baseUrl: "http://prometheus:9090", fetchImpl: mockFetch });
  const snap = await client.collectSnapshot();

  assert.equal(snap.connected, true);
  assert.equal(snap.execution.up, true);
  assert.equal(snap.execution.blocksPerMin, 5.0);
  assert.equal(snap.execution.txPoolQueued, 38);
  assert.equal(snap.execution.blockExecSec, 0.142);

  assert.equal(snap.consensus.up, true);
  assert.equal(snap.consensus.slotLag, 0);
  assert.equal(snap.consensus.memoryBytes, 5e9);
  assert.equal(snap.validatorClient.up, true);
  assert.equal(snap.validatorClient.activeValidators, 12);
  assert.equal(snap.mevBoost.up, true);
  assert.equal(snap.mevBoost.memoryBytes, 4e7);

  assert.equal(snap.host.cpuIowaitPct, 2.3);
  assert.equal(snap.host.cpuCores, 8);
  assert.equal(snap.host.load1, 1.5);
  assert.equal(snap.host.ramUsedBytes, 20 * 1024 ** 3);
  assert.equal(snap.host.swapUsedBytes, 0.5 * 1024 ** 3);
  assert.equal(snap.host.clockSynced, true);
  assert.equal(snap.host.clockOffsetSec, 0.0012);
  assert.equal(snap.host.tempMaxC, 61.5);
  assert.deepEqual(snap.host.temps, [
    { label: "CPU", celsius: 61.5 },
    { label: "NVMe", celsius: 45 },
  ]);
  assert.equal(snap.host.diskReadIops, 310);
  assert.equal(snap.host.diskWriteIops, 950);
  assert.equal(snap.host.projectedMonthlyBytes, ((20e6 + 12e6) / 8) * 86400 * 30);
  assert.equal(snap.host.filesystems.length, 1);
  assert.equal(snap.host.filesystems[0].mountpoint, "/");
  assert.equal(snap.host.filesystems[0].availBytes, 600 * 1024 ** 3);
  assert.equal(snap.host.filesystems[0].daysUntilFull, 100);
});

test("release checker parses client versions, caches GitHub lookups, and feeds client update alerts", async () => {
  assert.equal(compareSemver("v7.3.1", "v7.3.2"), -1);
  assert.equal(compareSemver("v7.3.1", "v7.3.1"), 0);
  assert.equal(compareSemver("v7.4.0", "v7.3.9"), 1);

  const parsedPrysm = parseClientVersion("Prysm/v7.3.1-96d418c (linux amd64)");
  assert.equal(parsedPrysm.clientId, "prysm");
  assert.equal(parsedPrysm.repo, "OffchainLabs/prysm");
  assert.equal(parsedPrysm.currentVersion, "v7.3.1");

  const parsedReth = parseClientVersion("1.3.4", "reth");
  assert.equal(parsedReth.clientId, "reth");
  assert.equal(parsedReth.repo, "paradigmxyz/reth");
  assert.equal(parsedReth.currentVersion, "v1.3.4");

  await withTempDir(async (dir) => {
    let fetchCount = 0;
    const mockFetchRelease = async (repo) => {
      fetchCount += 1;
      if (repo === "OffchainLabs/prysm") {
        return {
          latestVersion: "v7.4.0",
          tagName: "v7.4.0",
          releaseUrl: "https://github.com/OffchainLabs/prysm/releases/tag/v7.4.0",
          publishedAt: "2026-12-01T00:00:00Z",
        };
      }
      if (repo === "paradigmxyz/reth") {
        return {
          latestVersion: "v1.3.4",
          tagName: "v1.3.4",
          releaseUrl: "https://github.com/paradigmxyz/reth/releases/tag/v1.3.4",
          publishedAt: "2026-11-20T00:00:00Z",
        };
      }
      return null;
    };

    const checker = createReleaseChecker({ dataDir: dir, fetchReleaseImpl: mockFetchRelease });
    const first = await checker.checkStack({
      consensusVersion: "Prysm/v7.3.1-96d418c (linux amd64)",
      executionVersion: "1.3.4",
      executionHint: "reth",
    });
    assert.equal(fetchCount, 2);
    assert.equal(first.consensus.updateAvailable, true);
    assert.equal(first.consensus.latestVersion, "v7.4.0");
    assert.equal(first.execution.updateAvailable, false);

    // Second check hits in-memory/disk cache without re-fetching
    const second = await checker.checkStack({
      consensusVersion: "Prysm/v7.3.1-96d418c (linux amd64)",
      executionVersion: "1.3.4",
      executionHint: "reth",
    });
    assert.equal(fetchCount, 2);
    assert.equal(second.consensus.updateAvailable, true);

    // Fresh checker instance reloads persisted cache from DATA_DIR
    const reloaded = createReleaseChecker({ dataDir: dir, fetchReleaseImpl: mockFetchRelease });
    const third = await reloaded.checkStack({
      consensusVersion: "Prysm/v7.3.1-96d418c (linux amd64)",
    });
    assert.equal(fetchCount, 2);
    assert.equal(third.consensus.latestVersion, "v7.4.0");

    // Alert rule fires once when clientUpdateEnabled is true
    const store = createStore({ dataDir: dir });
    store.updateSettings({
      rules: { clientUpdateEnabled: true },
      channels: { ntfyUrl: "https://ntfy.sh/pw-update-test" },
    });
    const notifications = [];
    const manager = createAlertManager({
      store,
      nodeLabel: "nuc-01",
      fetchImpl: async (url, opts) => {
        notifications.push({ url, opts });
        return { ok: true, status: 200 };
      },
    });
    const res1 = await manager.evaluateAndNotify({
      beacon: { connected: false },
      prometheus: { connected: false },
      updates: first,
    });
    assert.equal(res1.active.length, 1);
    assert.equal(res1.active[0].rule, "client_update");
    assert.equal(notifications.length, 1);

    // Subsequent polls do not re-notify for the same release version
    await manager.evaluateAndNotify({
      beacon: { connected: false },
      prometheus: { connected: false },
      updates: first,
    });
    assert.equal(notifications.length, 1);
  });
});

test("alert manager alerts on unreachable sources, holds resolution while down, respects ack, and enforces timeouts", async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dataDir: dir });
    store.updateSettings({
      rules: { nodeUnreachablePolls: 2, cooldownMinutes: 10 },
      channels: { ntfyUrl: "https://ntfy.sh/pw-reliability-test" },
    });

    let fakeNow = Date.parse("2026-12-07T00:00:00Z");
    const sent = [];
    const manager = createAlertManager({
      store,
      nodeLabel: "nuc-01",
      nowImpl: () => fakeNow,
      fetchImpl: async (url, opts) => {
        sent.push({ url, title: opts.headers?.Title || "", body: opts.body });
        return { ok: true, status: 200 };
      },
    });

    // 1. Trigger a warning missed-attestation alert and a Prometheus target-down alert
    const res1 = await manager.evaluateAndNotify({
      beacon: {
        configured: true,
        connected: true,
        node: { isSyncing: false, syncDistance: 0, elOffline: false, currentEpoch: 100 },
        finality: { justifiedEpoch: 100, finalizedEpoch: 99, gap: 1 },
        syncCommittee: { watchedInCommittee: [] },
        validators: [{ index: "42", consecutiveMisses: 2 }],
        proposals: [],
      },
      prometheus: {
        configured: true,
        connected: true,
        targets: [{ job: "execution", instance: "10.0.0.1:6060", health: "down", lastError: "refused" }],
        consensus: { peers: 40 },
        execution: { peers: 20 },
        host: { diskMaxPct: 50 },
      },
    });
    assert.equal(res1.active.length, 2);
    assert.equal(sent.length, 2);

    // 2. Acknowledge active alerts; advancing past cooldown must NOT resend
    manager.acknowledgeAll();
    fakeNow += 20 * 60 * 1000;
    await manager.evaluateAndNotify({
      beacon: {
        configured: true,
        connected: true,
        node: { isSyncing: false, syncDistance: 0, elOffline: false, currentEpoch: 101 },
        finality: { justifiedEpoch: 101, finalizedEpoch: 100, gap: 1 },
        syncCommittee: { watchedInCommittee: [] },
        validators: [{ index: "42", consecutiveMisses: 2 }],
        proposals: [],
      },
      prometheus: {
        configured: true,
        connected: true,
        targets: [{ job: "execution", instance: "10.0.0.1:6060", health: "down", lastError: "refused" }],
        consensus: { peers: 40 },
        execution: { peers: 20 },
        host: { diskMaxPct: 50 },
      },
    });
    assert.equal(sent.length, 2);

    // 3. Severity escalation (warning -> critical) overrides acknowledgement and re-notifies
    fakeNow += 60 * 1000;
    const resEscalated = await manager.evaluateAndNotify({
      beacon: {
        configured: true,
        connected: true,
        node: { isSyncing: false, syncDistance: 0, elOffline: false, currentEpoch: 102 },
        finality: { justifiedEpoch: 102, finalizedEpoch: 101, gap: 1 },
        syncCommittee: { watchedInCommittee: [] },
        validators: [{ index: "42", consecutiveMisses: 4 }],
        proposals: [],
      },
      prometheus: {
        configured: true,
        connected: true,
        targets: [{ job: "execution", instance: "10.0.0.1:6060", health: "down", lastError: "refused" }],
        consensus: { peers: 40 },
        execution: { peers: 20 },
        host: { diskMaxPct: 50 },
      },
    });
    assert.equal(sent.length, 3);
    const attAlert = resEscalated.active.find((a) => a.key === "missed_attestations:42");
    assert.equal(attAlert.severity, "critical");
    assert.equal(attAlert.acknowledged, false);

    // 4. Both Beacon and Prometheus go down: existing alerts MUST NOT resolve or send [RESOLVED]
    const sentBeforeOutage = sent.length;
    fakeNow += 15 * 1000;
    const outage1 = await manager.evaluateAndNotify({
      beacon: { configured: true, connected: false, error: "ECONNREFUSED" },
      prometheus: { configured: true, connected: false, error: "ECONNREFUSED" },
    });
    assert.equal(outage1.active.length, 2);
    assert.equal(sent.length, sentBeforeOutage);
    assert.ok(!sent.some((s) => s.title.includes("[RESOLVED]")));

    // 5. Second consecutive outage poll hits threshold (2) -> fires unreachable CRITICAL alerts
    fakeNow += 15 * 1000;
    const outage2 = await manager.evaluateAndNotify({
      beacon: { configured: true, connected: false, error: "ECONNREFUSED" },
      prometheus: { configured: true, connected: false, error: "ECONNREFUSED" },
    });
    assert.equal(outage2.active.length, 4);
    assert.ok(outage2.active.some((a) => a.key === "source:beacon_unreachable"));
    assert.ok(outage2.active.some((a) => a.key === "source:prometheus_unreachable"));
    assert.equal(sent.length, sentBeforeOutage + 2);

    // 6. Both recover cleanly -> unreachable + cleared alerts resolve
    fakeNow += 60 * 1000;
    const recovered = await manager.evaluateAndNotify({
      beacon: {
        configured: true,
        connected: true,
        node: { isSyncing: false, syncDistance: 0, elOffline: false, currentEpoch: 105 },
        finality: { justifiedEpoch: 105, finalizedEpoch: 104, gap: 1 },
        syncCommittee: { watchedInCommittee: [] },
        validators: [{ index: "42", consecutiveMisses: 0 }],
        proposals: [],
      },
      prometheus: {
        configured: true,
        connected: true,
        targets: [{ job: "execution", instance: "10.0.0.1:6060", health: "up", lastError: "" }],
        consensus: { peers: 40 },
        execution: { peers: 20 },
        host: { diskMaxPct: 50 },
      },
    });
    assert.equal(recovered.active.length, 0);
    assert.ok(sent.some((s) => s.title.includes("[RESOLVED]")));

    // 7. Hanging webhook times out cleanly in parallel without blocking other channels
    const deliveries = await dispatchNotification(
      {
        webhookUrl: "https://example.invalid/hang",
        ntfyUrl: "https://ntfy.sh/pw-fast",
      },
      { rule: "test", severity: "critical", title: "Timeout test", message: "hello" },
      {
        timeoutMs: 60,
        fetchImpl: (url) => {
          if (url.includes("hang")) return new Promise(() => {});
          return Promise.resolve({ ok: true, status: 200 });
        },
      },
    );
    const webhookRes = deliveries.find((d) => d.channel === "webhook");
    const ntfyRes = deliveries.find((d) => d.channel === "ntfy");
    assert.equal(webhookRes.ok, false);
    assert.match(webhookRes.error, /timed out/i);
    assert.equal(ntfyRes.ok, true);
  });
});

test("Beacon client handles last-slot proposals, transient fetch errors, block fetch caching, and Gnosis spec", async () => {
  const gnosisSpec = parseChainSpec({
    SECONDS_PER_SLOT: "5",
    SLOTS_PER_EPOCH: "16",
    EPOCHS_PER_SYNC_COMMITTEE_PERIOD: "512",
    CONFIG_NAME: "gnosis",
    DEPOSIT_CHAIN_ID: "100",
  });
  assert.equal(gnosisSpec.secondsPerSlot, 5);
  assert.equal(gnosisSpec.slotsPerEpoch, 16);
  assert.equal(gnosisSpec.epochsPerSyncCommitteePeriod, 512);
  assert.equal(gnosisSpec.currencySymbol, "mGNO");

  // Protocol weights: source(14) + target(26) without head(14) = 40/54 = 74.1%
  assert.equal(
    computeEffectiveness([{ status: "suboptimal", sourceHit: true, targetHit: true, headHit: false }]),
    74.1,
  );
  // Exact ideal_rewards ratio takes precedence when present
  assert.equal(
    computeEffectiveness([
      { status: "suboptimal", sourceHit: true, targetHit: true, headHit: false, rewardGwei: 12000, idealRewardGwei: 15000 },
    ]),
    80,
  );

  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: { BEACON_API_URL: "http://100.64.0.10:5052", VALIDATOR_INDICES: "100" },
    });

    let phase = 1;
    const blockFetchCounts = new Map();

    const mockFetch = async (url, opts = {}) => {
      const p = new URL(url).pathname;
      if (p === "/eth/v1/config/spec") {
        return {
          data: {
            SECONDS_PER_SLOT: "5",
            SLOTS_PER_EPOCH: "16",
            EPOCHS_PER_SYNC_COMMITTEE_PERIOD: "512",
            CONFIG_NAME: "gnosis",
            DEPOSIT_CHAIN_ID: "100",
          },
        };
      }
      if (p === "/eth/v1/beacon/genesis") return { data: { genesis_time: "1638993340" } };
      if (p === "/eth/v1/node/version") return { data: { version: "Lighthouse/v7.0.0" } };
      if (p === "/eth/v1/beacon/states/head/finality_checkpoints") {
        return { data: { current_justified: { epoch: "10" }, finalized: { epoch: "9" } } };
      }
      if (p === "/eth/v1/node/syncing") {
        // Epoch 10 on Gnosis (16 slots/epoch) is slots 160..175; last slot is 175.
        // Phase 1: headSlot=174 (epoch 10, slot 175 scheduled, slot 170 transient error)
        // Phase 2: headSlot=176 (epoch 11, slot 175 404 missed, slot 170 succeeds proposed)
        // Phase 3: headSlot=177 (epoch 11, settled slots 170 & 175 must NOT be re-fetched)
        const slot = phase === 1 ? "174" : phase === 2 ? "176" : "177";
        return { data: { head_slot: slot, sync_distance: "0", is_syncing: false, el_offline: false } };
      }
      if (p === "/eth/v1/beacon/states/head/validators") {
        return {
          data: [
            {
              index: "100",
              balance: "32010000000",
              status: "active_ongoing",
              validator: {
                pubkey: "0x" + "22".repeat(48),
                withdrawal_credentials: "0x01" + "00".repeat(31),
                effective_balance: "32000000000",
                slashed: false,
                activation_epoch: "0",
              },
            },
          ],
        };
      }
      if (p === "/eth/v1/beacon/states/head/sync_committees") {
        return { data: { validators: ["100"] } };
      }
      if (p === "/eth/v1/validator/duties/proposer/10") {
        return {
          data: [
            { slot: "170", validator_index: "100" },
            { slot: "175", validator_index: "100" },
          ],
        };
      }
      if (p === "/eth/v1/validator/duties/proposer/11") {
        return { data: [] };
      }
      if (p.startsWith("/eth/v1/beacon/rewards/attestations/") && opts.method === "POST") {
        return {
          data: {
            ideal_rewards: [{ effective_balance: "32000000000", source: "4000", target: "7600", head: "4000" }],
            total_rewards: [{ validator_index: "100", source: "4000", target: "7600", head: "0" }],
          },
        };
      }
      if (p.startsWith("/eth/v2/beacon/blocks/")) {
        const slot = Number(p.split("/").pop());
        blockFetchCounts.set(slot, (blockFetchCounts.get(slot) || 0) + 1);
        if (slot === 170) {
          if (phase === 1) {
            throw new Error("Simulated transient network timeout");
          }
          return { data: { message: { body: { execution_payload: { withdrawals: [] } } } } };
        }
        if (slot === 175) {
          const err = new Error("Beacon API 404 on /eth/v2/beacon/blocks/175");
          err.status = 404;
          throw err;
        }
      }
      throw new Error(`Unexpected mock URL ${p}`);
    };

    const client = createBeaconClient({ store, fetchImpl: mockFetch });

    // Phase 1: slot 170 hits transient timeout -> stays scheduled (NOT missed); slot 175 scheduled
    phase = 1;
    const snap1 = await client.collectSnapshot();
    assert.equal(snap1.clock.secondsPerSlot, 5);
    assert.equal(snap1.clock.slotsPerEpoch, 16);
    assert.equal(snap1.clock.epochsPerSyncCommitteePeriod, 512);
    assert.equal(snap1.clock.currencySymbol, "mGNO");
    assert.equal(snap1.node.currentEpoch, 10);
    assert.equal(snap1.validators[0].attestations[0].inclusionDelay, undefined);
    assert.equal(snap1.validators[0].attestations[0].efficiencyPct, 74.4);
    assert.equal(snap1.proposals.find((x) => x.slot === 170).status, "scheduled");
    assert.equal(snap1.proposals.find((x) => x.slot === 175).status, "scheduled");

    // Sync committee alert on Gnosis uses 512 epochs/period (~11h)
    const scFindings = evaluateAlertConditions({
      rules: store.getState().rules,
      beacon: snap1,
      prometheus: { connected: true },
    });
    const sc = scFindings.find((f) => f.rule === "sync_committee");
    assert.ok(sc);
    assert.match(sc.message, /~11h window/);

    // Phase 2: epoch rolls over to 11; slot 175 is checked and marked missed via 404,
    // and slot 170 retries and settles as proposed
    phase = 2;
    const snap2 = await client.collectSnapshot();
    assert.equal(snap2.proposals.find((x) => x.slot === 175).status, "missed");
    assert.equal(snap2.proposals.find((x) => x.slot === 170).status, "proposed");
    assert.equal(blockFetchCounts.get(170), 2);
    assert.equal(blockFetchCounts.get(175), 1);

    // Phase 3: subsequent poll must NOT re-fetch already-settled blocks
    phase = 3;
    await client.collectSnapshot();
    assert.equal(blockFetchCounts.get(170), 2);
    assert.equal(blockFetchCounts.get(175), 1);
  });
});

test("Balance history retains 7+ days compactly and APR handles withdrawal sweeps accurately", async () => {
  await withTempDir((dir) => {
    const store = createStore({ dataDir: dir });
    const HOUR_MS = 3600 * 1000;
    const baseTs = Date.parse("2026-12-01T00:00:00Z");

    // 1. Short 25h history must NOT fabricate a 7d delta
    const shortHistory = [];
    for (let h = 0; h <= 25; h += 1) {
      shortHistory.push({
        ts: baseTs + h * HOUR_MS,
        epoch: h * 9,
        balanceGwei: 32_000_000_000 + h * 114_000,
        effectiveGwei: 32_000_000_000,
      });
    }
    const shortStats = computeRewardStats(shortHistory, 32_000_000_000);
    assert.ok(shortStats.delta24hGwei > 0);
    assert.equal(shortStats.delta7dGwei, null);
    assert.equal(shortStats.delta30dGwei, null);
    assert.ok(shortStats.apr24hPct > 2.5 && shortStats.apr24hPct < 4.0);
    assert.equal(shortStats.apr7dPct, null);
    assert.equal(shortStats.apr30dPct, null);
    assert.ok(shortStats.estimatedAprPct > 2.5 && shortStats.estimatedAprPct < 4.0);
    assert.equal(shortStats.historySpanHours, 25);

    // 2. Full 7.5-day history stored via recordBalanceSnapshot (even at fast 80s Gnosis epochs)
    // stays compact AND covers real 7d delta with an automatic withdrawal sweep inside the window
    const EPOCH_MS = 80 * 1000;
    const totalEpochs = Math.floor((7.5 * 24 * HOUR_MS) / EPOCH_MS);
    let bal = 32_000_000_000;
    const sweepEpoch = Math.floor(totalEpochs * 0.6);
    for (let ep = 0; ep <= totalEpochs; ep += 1) {
      bal += 2_600; // ~3.2% APR at 80s epochs on 32e9 effective balance
      if (ep === sweepEpoch) {
        bal = 32_000_000_000; // automatic sweep skims accumulated rewards back to 32e9
      }
      store.recordBalanceSnapshot("77", {
        ts: baseTs + ep * EPOCH_MS,
        epoch: ep,
        balanceGwei: bal,
        effectiveGwei: 32_000_000_000,
      });
    }

    const stored = store.getState().history.balances["77"];
    assert.ok(stored.length <= 500, `Expected compact history (<= 500 pts), got ${stored.length} points`);
    const spanDays = (stored[stored.length - 1].ts - stored[0].ts) / (24 * HOUR_MS);
    assert.ok(spanDays >= 7.0, `Expected >= 7 days span, got ${spanDays.toFixed(2)} days`);

    const statsWithSweep = computeRewardStats(stored, 32_000_000_000);
    assert.ok(statsWithSweep.delta24hGwei > 0);
    assert.ok(statsWithSweep.delta7dGwei > 0);
    assert.equal(statsWithSweep.delta30dGwei, null);
    assert.ok(statsWithSweep.apr24hPct > 2.5 && statsWithSweep.apr24hPct < 4.5);
    assert.ok(statsWithSweep.apr7dPct > 2.5 && statsWithSweep.apr7dPct < 4.5);
    assert.equal(statsWithSweep.apr30dPct, null);
    assert.ok(
      statsWithSweep.estimatedAprPct !== null &&
        statsWithSweep.estimatedAprPct > 2.5 &&
        statsWithSweep.estimatedAprPct < 4.5,
      `Expected ~3.2% APR despite sweep, got ${statsWithSweep.estimatedAprPct}`,
    );

    // 3. Full 31-day history stored via recordBalanceSnapshot stays compact via tiered downsampling
    // and computes accurate 24h, 7d, and 30d (1m) APR across multiple withdrawal sweeps
    let monthBal = 32_000_000_000;
    const totalHours = 31 * 24;
    for (let h = 0; h <= totalHours; h += 1) {
      monthBal += 114_000; // ~3.12% APR on 32e9 effective balance
      if (h > 0 && h % (8 * 24) === 0) {
        monthBal = 32_000_000_000; // automatic sweep every 8 days
      }
      store.recordBalanceSnapshot("88", {
        ts: baseTs + h * HOUR_MS,
        epoch: h * 9,
        balanceGwei: monthBal,
        effectiveGwei: 32_000_000_000,
      });
    }

    const storedMonth = store.getState().history.balances["88"];
    assert.ok(
      storedMonth.length <= 560,
      `Expected compact 31-day history (<= 560 pts), got ${storedMonth.length} points`,
    );
    const monthSpanDays = (storedMonth[storedMonth.length - 1].ts - storedMonth[0].ts) / (24 * HOUR_MS);
    assert.ok(monthSpanDays >= 30.5, `Expected >= 30.5 days span, got ${monthSpanDays.toFixed(2)} days`);

    const monthStats = computeRewardStats(storedMonth, 32_000_000_000);
    assert.ok(monthStats.delta24hGwei > 0);
    assert.ok(monthStats.delta7dGwei > 0);
    assert.ok(monthStats.delta30dGwei > 0);
    assert.ok(
      monthStats.apr24hPct > 2.5 && monthStats.apr24hPct < 4.0,
      `Expected ~3.12% 24h APR, got ${monthStats.apr24hPct}`,
    );
    assert.ok(
      monthStats.apr7dPct > 2.5 && monthStats.apr7dPct < 4.0,
      `Expected ~3.12% 7d APR, got ${monthStats.apr7dPct}`,
    );
    assert.ok(
      monthStats.apr30dPct > 2.5 && monthStats.apr30dPct < 4.0,
      `Expected ~3.12% 30d APR, got ${monthStats.apr30dPct}`,
    );
  });
});

test("HTTP server enables GitHub release checks by default and skips them when disabled", async () => {
  await withTempDir(async (dir) => {
    const liveClock = computeClockPosition();
    let releaseCalls = 0;
    const app = createApp({
      dataDir: dir,
      prometheusUrl: "http://127.0.0.1:1",
      pollIntervalMs: 0,
      env: { BEACON_API_URL: "http://100.64.0.10:5052" },
      fetchImpl: async (url) => {
        const p = new URL(url).pathname;
        if (p === "/eth/v1/node/syncing") {
          return {
            data: {
              head_slot: String(liveClock.slot),
              sync_distance: "0",
              is_syncing: false,
              el_offline: false,
            },
          };
        }
        if (p === "/eth/v1/node/version") return { data: { version: "Lighthouse/v7.0.0" } };
        if (p === "/eth/v1/beacon/states/head/finality_checkpoints") {
          return {
            data: {
              current_justified: { epoch: String(liveClock.epoch - 1) },
              finalized: { epoch: String(liveClock.epoch - 2) },
            },
          };
        }
        if (p === "/eth/v1/beacon/genesis") return { data: { genesis_time: "1606824023" } };
        if (p === "/eth/v1/config/spec") return { data: {} };
        return { data: {} };
      },
      fetchReleaseImpl: async () => {
        releaseCalls += 1;
        return {
          latestVersion: "v7.1.0",
          tagName: "v7.1.0",
          releaseUrl: "https://github.com/sigp/lighthouse/releases/tag/v7.1.0",
          publishedAt: "2026-12-01T00:00:00Z",
        };
      },
    });

    // Default clientUpdateEnabled is true -> queries GitHub and surfaces update info
    const snapOn = await app.refresh();
    assert.equal(releaseCalls, 1);
    assert.equal(snapOn.updates.consensus.updateAvailable, true);
    assert.equal(snapOn.updates.consensus.latestVersion, "v7.1.0");
    assert.equal(snapOn.alerts.active.length, 1);
    assert.equal(snapOn.alerts.active[0].acknowledged, false);

    // Disabling clientUpdateEnabled skips GitHub checks and resolves update alerts
    app.store.updateSettings({ rules: { clientUpdateEnabled: false } });
    const snapOff = await app.refresh();
    assert.equal(releaseCalls, 1);
    assert.equal(snapOff.updates.consensus, null);
    assert.equal(snapOff.alerts.active.length, 0);
  });
});

test("acknowledged client_update alerts persist across restart/startup polls without data and resolve when updated", async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dataDir: dir });
    const manager = createAlertManager({ store, nodeLabel: "nuc-01" });

    const outdatedUpdates = {
      consensus: {
        clientId: "prysm",
        displayName: "Prysm",
        layer: "consensus",
        currentVersion: "v7.3.1",
        latestVersion: "v7.3.3",
        updateAvailable: true,
        releaseUrl: "https://github.com/OffchainLabs/prysm/releases/tag/v7.3.3",
      },
      execution: {
        clientId: "geth",
        displayName: "Geth",
        layer: "execution",
        currentVersion: "v1.17.10",
        latestVersion: "v1.17.11",
        updateAvailable: true,
        releaseUrl: "https://github.com/ethereum/go-ethereum/releases/tag/v1.17.11",
      },
    };

    const res1 = await manager.evaluateAndNotify({
      beacon: { configured: true, connected: true },
      prometheus: { configured: true, connected: true },
      updates: outdatedUpdates,
    });
    assert.equal(res1.active.length, 2);

    manager.acknowledgeAll();

    // Simulate container restart: first poll happens before Prometheus/Beacon return versions
    const resRestart = await manager.evaluateAndNotify({
      beacon: { configured: true, connected: false },
      prometheus: { configured: true, connected: false },
      updates: { consensus: null, execution: null },
    });
    assert.equal(resRestart.active.length, 2);
    assert.equal(resRestart.active.every((a) => a.acknowledged === true), true);

    // Next poll once clients report again must keep both alerts acknowledged
    const resRecovered = await manager.evaluateAndNotify({
      beacon: { configured: true, connected: true },
      prometheus: { configured: true, connected: true },
      updates: outdatedUpdates,
    });
    assert.equal(resRecovered.active.length, 2);
    assert.equal(resRecovered.active.every((a) => a.acknowledged === true), true);

    // Once Geth is actually updated, only Geth resolves while Prysm stays acknowledged
    const resGethUpdated = await manager.evaluateAndNotify({
      beacon: { configured: true, connected: true },
      prometheus: { configured: true, connected: true },
      updates: {
        consensus: outdatedUpdates.consensus,
        execution: {
          ...outdatedUpdates.execution,
          currentVersion: "v1.17.11",
          updateAvailable: false,
        },
      },
    });
    assert.equal(resGethUpdated.active.length, 1);
    assert.equal(resGethUpdated.active[0].key, "client_update:prysm:v7.3.3");
    assert.equal(resGethUpdated.active[0].acknowledged, true);
  });
});

test("inactivity leak zero rewards do not trigger false missed attestation alerts while real misses still do", async () => {
  // Unit-level checks for classifyAttestationReward
  assert.equal(
    classifyAttestationReward(
      { source: "0", target: "0", head: "0", inactivity: "0" },
      { inInactivityLeak: true },
    ).status,
    "leak",
  );
  assert.equal(
    classifyAttestationReward(
      { source: "-4000", target: "-7600", head: "0", inactivity: "-20000" },
      { inInactivityLeak: true },
    ).status,
    "missed",
  );
  assert.equal(
    classifyAttestationReward(
      { source: "0", target: "-7600", head: "0", inactivity: "-20000" },
      { inInactivityLeak: true },
    ).status,
    "suboptimal",
  );
  assert.equal(
    classifyAttestationReward(
      { source: "4000", target: "-7600", head: "0" },
      { inInactivityLeak: false },
    ).status,
    "suboptimal",
  );
  assert.equal(
    classifyAttestationReward(
      { source: "0", target: "0", head: "0" },
      { inInactivityLeak: false },
    ).status,
    "unknown",
  );

  // Effectiveness ignores leak/unknown epochs so finality stalls don't drag it to 0%
  assert.equal(
    computeEffectiveness([
      { status: "optimal", sourceHit: true, targetHit: true, headHit: true },
      { status: "leak", sourceHit: null, targetHit: null, headHit: null },
      { status: "unknown", sourceHit: null, targetHit: null, headHit: null },
    ]),
    100,
  );
  assert.equal(
    computeEffectiveness([{ status: "leak", sourceHit: null, targetHit: null, headHit: null }]),
    null,
  );

  // End-to-end Beacon client test across two inactivity-leak epochs:
  // validator 101 attests timely (all 0s), validator 102 actually misses (negative rewards).
  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: { BEACON_API_URL: "http://100.64.0.10:5052", VALIDATOR_INDICES: "101,102" },
    });

    let epoch = 300010;
    const mockFetch = async (url, opts = {}) => {
      const p = new URL(url).pathname;
      if (p === "/eth/v1/config/spec") {
        return { data: { SECONDS_PER_SLOT: "12", SLOTS_PER_EPOCH: "32", CONFIG_NAME: "mainnet" } };
      }
      if (p === "/eth/v1/node/syncing") {
        return {
          data: {
            head_slot: String(epoch * 32 + 5),
            sync_distance: "0",
            is_syncing: false,
            el_offline: false,
          },
        };
      }
      if (p === "/eth/v1/node/version") return { data: { version: "Prysm/v7.3.3" } };
      if (p === "/eth/v1/beacon/states/head/finality_checkpoints") {
        return {
          data: {
            current_justified: { epoch: "300001" },
            finalized: { epoch: "300000" },
          },
        };
      }
      if (p === "/eth/v1/beacon/genesis") return { data: { genesis_time: "1606824023" } };
      if (p === "/eth/v1/beacon/states/head/validators") {
        return {
          data: [
            {
              index: "101",
              balance: "32000000000",
              status: "active_ongoing",
              validator: {
                pubkey: "0x" + "11".repeat(48),
                withdrawal_credentials: "0x01" + "00".repeat(31),
                effective_balance: "32000000000",
                slashed: false,
              },
            },
            {
              index: "102",
              balance: "31990000000",
              status: "active_ongoing",
              validator: {
                pubkey: "0x" + "22".repeat(48),
                withdrawal_credentials: "0x01" + "00".repeat(31),
                effective_balance: "32000000000",
                slashed: false,
              },
            },
          ],
        };
      }
      if (p === "/eth/v1/beacon/states/head/sync_committees") return { data: { validators: [] } };
      if (p.startsWith("/eth/v1/validator/duties/proposer/")) return { data: [] };
      if (p.startsWith("/eth/v1/beacon/rewards/attestations/") && opts.method === "POST") {
        return {
          data: {
            ideal_rewards: [
              { effective_balance: "32000000000", source: "0", target: "0", head: "0" },
            ],
            total_rewards: [
              { validator_index: "101", source: "0", target: "0", head: "0", inactivity: "0" },
              {
                validator_index: "102",
                source: "-4000",
                target: "-7600",
                head: "0",
                inactivity: "-25000",
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected mock URL ${p}`);
    };

    const client = createBeaconClient({ store, fetchImpl: mockFetch });
    await client.collectSnapshot();
    epoch = 300011;
    const snap = await client.collectSnapshot();

    const v101 = snap.validators.find((v) => v.index === "101");
    const v102 = snap.validators.find((v) => v.index === "102");
    assert.equal(v101.consecutiveMisses, 0);
    assert.equal(v101.attestations.every((a) => a.status === "leak"), true);
    assert.equal(v101.effectivenessPct, null);
    assert.equal(v102.consecutiveMisses, 2);
    assert.equal(v102.attestations.every((a) => a.status === "missed"), true);

    const findings = evaluateAlertConditions({
      rules: store.getState().rules,
      beacon: snap,
      prometheus: { connected: true },
    });
    assert.equal(findings.some((f) => f.key === "missed_attestations:101"), false);
    assert.equal(findings.some((f) => f.key === "missed_attestations:102"), true);
  });
});

test("alert manager tracks delivery failures per channel, retries failed channels, and respects backoff", async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: { NTFY_URL: "https://ntfy.sh/env-secret-topic" },
    });
    // NTFY_URL from env is exposed safely without writing to state.json
    assert.equal(store.getEffectiveChannels().ntfyUrl, "https://ntfy.sh/env-secret-topic");
    assert.equal(store.getSafeSettingsView().channels.ntfyConfigured, true);
    assert.equal(store.getState().channels.ntfyUrl, "");

    store.updateSettings({
      rules: { cooldownMinutes: 30 },
      channels: {
        webhookUrl: "https://discord.com/api/webhooks/1/secret",
        telegramBotToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ1234",
        telegramChatId: "-100123456",
      },
    });

    let fakeNow = Date.parse("2026-12-08T00:00:00Z");
    let failTelegram = true;
    let failAll = false;
    const calls = [];

    const manager = createAlertManager({
      store,
      nodeLabel: "nuc-01",
      nowImpl: () => fakeNow,
      fetchImpl: async (url) => {
        const ch = url.includes("discord.com")
          ? "discord"
          : url.includes("telegram.org")
            ? "telegram"
            : "ntfy";
        calls.push({ ch, ts: fakeNow });
        if (failAll) return { ok: false, status: 503 };
        if (ch === "telegram" && failTelegram) return { ok: false, status: 502 };
        return { ok: true, status: 200 };
      },
    });

    const criticalBeacon = {
      configured: true,
      connected: true,
      node: { isSyncing: false, syncDistance: 0, elOffline: false, currentEpoch: 100 },
      finality: { justifiedEpoch: 100, finalizedEpoch: 99, gap: 1 },
      syncCommittee: { watchedInCommittee: [] },
      validators: [{ index: "42", consecutiveMisses: 4 }],
      proposals: [],
    };
    const healthyProm = { configured: true, connected: true, targets: [] };

    // 1. Partial failure: discord + ntfy succeed, telegram returns 502
    const r1 = await manager.evaluateAndNotify({ beacon: criticalBeacon, prometheus: healthyProm });
    assert.equal(calls.length, 3);
    assert.deepEqual(r1.active[0].pendingRetryChannels, ["telegram"]);
    assert.equal(r1.active[0].deliveryRetryCount, 1);
    assert.match(r1.active[0].lastDeliveryError, /telegram: HTTP 502/);
    assert.ok(r1.active[0].lastNotifiedAt);

    // 2. Next poll (15s later): retries ONLY telegram (no spam to discord/ntfy); still failing -> enters 60s backoff
    fakeNow += 15 * 1000;
    const r2 = await manager.evaluateAndNotify({ beacon: criticalBeacon, prometheus: healthyProm });
    assert.equal(calls.length, 4);
    assert.equal(calls[3].ch, "telegram");
    assert.equal(r2.active[0].deliveryRetryCount, 2);

    // 3. 15s later: still inside 60s backoff -> no call yet
    fakeNow += 15 * 1000;
    await manager.evaluateAndNotify({ beacon: criticalBeacon, prometheus: healthyProm });
    assert.equal(calls.length, 4);

    // 4. After 60s backoff elapses and telegram recovers: retries ONLY telegram and clears error
    failTelegram = false;
    fakeNow += 45 * 1000;
    const r4 = await manager.evaluateAndNotify({ beacon: criticalBeacon, prometheus: healthyProm });
    assert.equal(calls.length, 5);
    assert.equal(calls[4].ch, "telegram");
    assert.deepEqual(r4.active[0].pendingRetryChannels, []);
    assert.equal(r4.active[0].deliveryRetryCount, 0);
    assert.equal(r4.active[0].lastDeliveryError, null);

    // 5. Total failure on a notifyOnce (client_update) alert: lastNotifiedAt stays null and retries on next poll
    const callsBeforeUpdate = calls.length;
    failAll = true;
    const updates = {
      consensus: {
        clientId: "prysm",
        displayName: "Prysm",
        layer: "consensus",
        currentVersion: "v7.3.1",
        latestVersion: "v7.3.3",
        updateAvailable: true,
        releaseUrl: "https://github.com/OffchainLabs/prysm/releases/tag/v7.3.3",
      },
      execution: null,
    };
    fakeNow += 15 * 1000;
    const u1 = await manager.evaluateAndNotify({
      beacon: criticalBeacon,
      prometheus: healthyProm,
      updates,
    });
    const upd1 = u1.active.find((a) => a.rule === "client_update");
    assert.equal(upd1.lastNotifiedAt, null);
    assert.deepEqual(upd1.pendingRetryChannels.sort(), ["ntfy", "telegram", "webhook"]);
    assert.equal(calls.length, callsBeforeUpdate + 3);

    // Next poll once channels recover: notifyOnce alert retries and succeeds, then never resends
    failAll = false;
    fakeNow += 15 * 1000;
    const u2 = await manager.evaluateAndNotify({
      beacon: criticalBeacon,
      prometheus: healthyProm,
      updates,
    });
    const upd2 = u2.active.find((a) => a.rule === "client_update");
    assert.ok(upd2.lastNotifiedAt);
    assert.deepEqual(upd2.pendingRetryChannels, []);
    assert.equal(calls.length, callsBeforeUpdate + 6);

    fakeNow += 60 * 60 * 1000; // 1 hour later: notifyOnce alert must NOT resend
    await manager.evaluateAndNotify({
      beacon: { ...criticalBeacon, validators: [{ index: "42", consecutiveMisses: 0 }] },
      prometheus: healthyProm,
      updates,
    });
    // Only the [RESOLVED] notification for missed_attestations:42 fires (3 channels), NOT client_update
    assert.equal(calls.length, callsBeforeUpdate + 9);
  });
});

test("dead-man's-switch heartbeat monitor pings on schedule, retries failures, and supports test endpoint", async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: { HEARTBEAT_URL: "https://hc-ping.com/secret-uuid-1234" },
    });

    // HEARTBEAT_URL from env is masked and never written into state.json
    assert.equal(store.getEffectiveChannels().heartbeatUrl, "https://hc-ping.com/secret-uuid-1234");
    assert.equal(store.getState().channels.heartbeatUrl, "");
    const safe = store.getSafeSettingsView();
    assert.equal(safe.channels.heartbeatConfigured, true);
    assert.ok(!safe.channels.heartbeatPreview.includes("secret-uuid-1234"));

    let fakeNow = Date.parse("2026-12-08T01:00:00Z");
    let failPing = false;
    const pings = [];

    const hb = createHeartbeatMonitor({
      store,
      nowImpl: () => fakeNow,
      fetchImpl: async (url, opts) => {
        pings.push({ url, method: opts.method, ts: fakeNow });
        if (failPing) return { ok: false, status: 503 };
        return { ok: true, status: 200 };
      },
    });

    // 1. First poll pings immediately
    const s1 = await hb.pingIfDue();
    assert.equal(pings.length, 1);
    assert.equal(pings[0].method, "GET");
    assert.equal(s1.configured, true);
    assert.equal(s1.ok, true);
    assert.equal(s1.lastError, null);
    assert.ok(s1.lastPingAt);

    // 2. Within default 5-minute interval -> skipped
    fakeNow += 2 * 60 * 1000;
    await hb.pingIfDue();
    assert.equal(pings.length, 1);

    // 3. After 5 minutes -> pings again; simulate failure
    failPing = true;
    fakeNow += 3 * 60 * 1000;
    const sFail = await hb.pingIfDue();
    assert.equal(pings.length, 2);
    assert.equal(sFail.ok, false);
    assert.match(sFail.lastError, /HTTP 503/);

    // 4. Retries after 60s backoff instead of waiting full 5 minutes
    fakeNow += 30 * 1000;
    await hb.pingIfDue();
    assert.equal(pings.length, 2);

    failPing = false;
    fakeNow += 30 * 1000;
    const sRec = await hb.pingIfDue();
    assert.equal(pings.length, 3);
    assert.equal(sRec.ok, true);
    assert.equal(sRec.lastError, null);

    // 5. Changing heartbeat URL triggers an immediate ping on next poll
    store.updateSettings({ channels: { heartbeatUrl: "https://uptime.local/api/push/newtoken" } });
    fakeNow += 15 * 1000;
    await hb.pingIfDue();
    assert.equal(pings.length, 4);
    assert.equal(pings[3].url, "https://uptime.local/api/push/newtoken");

    // 6. HTTP endpoint POST /api/heartbeat/test forces a ping and snapshot exposes snapshotAt
    const app = createApp({
      dataDir: dir,
      pollIntervalMs: 0,
      env: { HEARTBEAT_URL: "https://hc-ping.com/http-test-uuid" },
      fetchImpl: async (url) => {
        if (String(url).includes("hc-ping.com") || String(url).includes("uptime.local")) {
          return { ok: true, status: 200 };
        }
        throw new Error("no beacon");
      },
    });
    const refreshed = await app.refresh();
    assert.ok(refreshed.snapshotAt);
    assert.equal(refreshed.heartbeat.ok, true);

    const testRes = await invokeApp(app, {
      method: "POST",
      url: "/api/heartbeat/test",
      headers: { origin: "http://localhost:8080" },
    });
    assert.equal(testRes.status, 200);
    assert.equal(testRes.json().ok, true);
    assert.equal(testRes.json().heartbeat.ok, true);
  });
});

test("validator grouping persists across reloads and works via HTTP API", async () => {
  await withTempDir(async (dir) => {
    const app = createApp({
      dataDir: dir,
      pollIntervalMs: 0,
      env: {},
    });

    // Batch add with a group
    const addRes = await invokeApp(app, {
      method: "POST",
      url: "/api/validators",
      headers: {
        origin: "http://localhost:8080",
        "content-type": "application/json",
      },
      body: JSON.stringify({ validators: "101, 102", group: "  Home   NUC  " }),
    });
    assert.equal(addRes.status, 200);
    const added = addRes.json();
    assert.deepEqual(added.validators, ["101", "102"]);
    assert.deepEqual(added.validatorGroups, { 101: "Home NUC", 102: "Home NUC" });

    // Reassign validator 102 to a new group
    const moveRes = await invokeApp(app, {
      method: "PUT",
      url: "/api/validators/102/group",
      headers: {
        origin: "http://localhost:8080",
        "content-type": "application/json",
      },
      body: JSON.stringify({ group: "Pectra 0x02" }),
    });
    assert.equal(moveRes.status, 200);
    assert.equal(moveRes.json().group, "Pectra 0x02");
    assert.deepEqual(moveRes.json().validatorGroups, { 101: "Home NUC", 102: "Pectra 0x02" });

    // Reject overly long group names
    const badRes = await invokeApp(app, {
      method: "PUT",
      url: "/api/validators/102/group",
      headers: {
        origin: "http://localhost:8080",
        "content-type": "application/json",
      },
      body: JSON.stringify({ group: "x".repeat(45) }),
    });
    assert.equal(badRes.status, 400);

    // Clearing group removes entry; deleting validator cleans up its group too
    const clearRes = await invokeApp(app, {
      method: "PUT",
      url: "/api/validators/101/group",
      headers: {
        origin: "http://localhost:8080",
        "content-type": "application/json",
      },
      body: JSON.stringify({ group: "" }),
    });
    assert.equal(clearRes.status, 200);
    assert.deepEqual(clearRes.json().validatorGroups, { 102: "Pectra 0x02" });

    // Reload from disk preserves validatorGroups
    const reloaded = createStore({ dataDir: dir, env: {} });
    assert.equal(reloaded.getValidatorGroup("102"), "Pectra 0x02");
    assert.equal(reloaded.getValidatorGroup("101"), "");

    const delRes = await invokeApp(app, {
      method: "DELETE",
      url: "/api/validators/102",
      headers: { origin: "http://localhost:8080" },
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(delRes.json().validatorGroups, {});
  });
});

test("extractClientVersion skips runtime info metrics and identifies consensus and execution clients", () => {
  assert.deepEqual(
    extractClientVersion(
      [
        { metric: { __name__: "go_info", version: "go1.26.10" }, value: [1700000000, "1"] },
        {
          metric: { __name__: "prysm_version", version: "v7.3.3", commit: "5b7e5119" },
          value: [1700000000, "1"],
        },
      ],
      { expectedLayer: "consensus" },
    ),
    { version: "v7.3.3", clientHint: "prysm" },
  );

  assert.deepEqual(
    extractClientVersion(
      [
        { metric: { __name__: "nodejs_version_info", version: "v20.18.0" }, value: [1700000000, "1"] },
        { metric: { __name__: "lodestar_version", version: "v1.26.0" }, value: [1700000000, "1"] },
      ],
      { expectedLayer: "consensus" },
    ),
    { version: "v1.26.0", clientHint: "lodestar" },
  );

  assert.deepEqual(
    extractClientVersion(
      [
        { metric: { __name__: "jvm_info", version: "21.0.4+7-LTS" }, value: [1700000000, "1"] },
        { metric: { __name__: "beacon_teku_version", version: "25.1.0" }, value: [1700000000, "1"] },
      ],
      { expectedLayer: "consensus" },
    ),
    { version: "25.1.0", clientHint: "teku" },
  );
});

test("consensus client updates are detected from Prometheus metrics even when Beacon API is not configured", async () => {
  await withTempDir(async (dir) => {
    const requestedRepos = [];
    const app = createApp({
      dataDir: dir,
      prometheusUrl: "http://prometheus:9090",
      pollIntervalMs: 0,
      env: {},
      prometheusFetchImpl: async (url) => {
        if (url.includes("/api/v1/targets")) {
          return {
            status: "success",
            data: {
              activeTargets: [
                { labels: { job: "consensus", component: "consensus" }, health: "up" },
                { labels: { job: "execution", component: "execution" }, health: "up" },
              ],
            },
          };
        }
        const q = new URL(url).searchParams.get("query") || "";
        if (q === '{job="consensus",__name__=~".*(info|version).*"}') {
          return {
            status: "success",
            data: {
              result: [
                { metric: { __name__: "go_info", version: "go1.26.10" }, value: [1700000000, "1"] },
                { metric: { __name__: "prysm_version", version: "v7.3.3" }, value: [1700000000, "1"] },
              ],
            },
          };
        }
        if (q === '{job="execution",__name__=~".*(info|version).*"}') {
          return {
            status: "success",
            data: {
              result: [
                { metric: { __name__: "go_info", version: "go1.26.10" }, value: [1700000000, "1"] },
                {
                  metric: { __name__: "geth_info", version: "1.17.10-stable-1df30b18" },
                  value: [1700000000, "1"],
                },
              ],
            },
          };
        }
        return { status: "success", data: { result: [] } };
      },
      fetchReleaseImpl: async (repo) => {
        requestedRepos.push(repo);
        if (repo === "OffchainLabs/prysm") {
          return {
            latestVersion: "v7.3.4",
            tagName: "v7.3.4",
            releaseUrl: "https://github.com/OffchainLabs/prysm/releases/tag/v7.3.4",
            publishedAt: "2026-12-07T18:00:00Z",
          };
        }
        if (repo === "ethereum/go-ethereum") {
          return {
            latestVersion: "v1.17.11",
            tagName: "v1.17.11",
            releaseUrl: "https://github.com/ethereum/go-ethereum/releases/tag/v1.17.11",
            publishedAt: "2026-12-03T04:15:36Z",
          };
        }
        return null;
      },
    });

    const snap = await app.refresh();
    assert.equal(snap.beacon.configured, false);
    assert.equal(snap.prometheus.consensus.version, "v7.3.3");
    assert.equal(snap.prometheus.consensus.clientHint, "prysm");
    assert.deepEqual(requestedRepos.sort(), ["OffchainLabs/prysm", "ethereum/go-ethereum"]);
    assert.equal(snap.updates.consensus.clientId, "prysm");
    assert.equal(snap.updates.consensus.currentVersion, "v7.3.3");
    assert.equal(snap.updates.consensus.latestVersion, "v7.3.4");
    assert.equal(snap.updates.consensus.updateAvailable, true);
    assert.equal(snap.updates.execution.clientId, "geth");
    assert.equal(snap.updates.execution.updateAvailable, true);
    assert.deepEqual(
      snap.alerts.active.map((a) => a.key).sort(),
      ["client_update:geth:v1.17.11", "client_update:prysm:v7.3.4"],
    );
  });
});

test("release checker revalidates after 1h using ETag and picks up newly published releases", async () => {
  await withTempDir(async (dir) => {
    let fakeNow = Date.parse("2026-12-08T00:00:00Z");
    const calls = [];
    let stage = 0;

    const checker = createReleaseChecker({
      dataDir: dir,
      nowImpl: () => fakeNow,
      fetchReleaseImpl: async (repo, opts = {}) => {
        calls.push({ repo, etag: opts.etag || null });
        stage += 1;
        if (stage === 1) {
          return {
            latestVersion: "v7.3.3",
            tagName: "v7.3.3",
            releaseUrl: "https://github.com/OffchainLabs/prysm/releases/tag/v7.3.3",
            publishedAt: "2026-12-01T00:00:00Z",
            etag: '"etag-v733"',
          };
        }
        if (stage === 2) {
          return { notModified: true, etag: '"etag-v733"' };
        }
        return {
          latestVersion: "v7.3.4",
          tagName: "v7.3.4",
          releaseUrl: "https://github.com/OffchainLabs/prysm/releases/tag/v7.3.4",
          publishedAt: "2026-12-08T02:00:00Z",
          etag: '"etag-v734"',
        };
      },
    });

    const r1 = await checker.checkStack({ consensusVersion: "v7.3.3", consensusHint: "prysm" });
    assert.equal(r1.consensus.updateAvailable, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].etag, null);

    // Within 1h TTL -> served from cache without calling GitHub
    fakeNow += 30 * 60 * 1000;
    const r2 = await checker.checkStack({ consensusVersion: "v7.3.3", consensusHint: "prysm" });
    assert.equal(r2.consensus.latestVersion, "v7.3.3");
    assert.equal(calls.length, 1);

    // Past 1h TTL -> sends ETag, handles 304 Not Modified while preserving cached release
    fakeNow += 31 * 60 * 1000;
    const r3 = await checker.checkStack({ consensusVersion: "v7.3.3", consensusHint: "prysm" });
    assert.equal(r3.consensus.latestVersion, "v7.3.3");
    assert.equal(r3.consensus.updateAvailable, false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].etag, '"etag-v733"');

    // Past next 1h TTL -> picks up newly published v7.3.4
    fakeNow += 61 * 60 * 1000;
    const r4 = await checker.checkStack({ consensusVersion: "v7.3.3", consensusHint: "prysm" });
    assert.equal(r4.consensus.latestVersion, "v7.3.4");
    assert.equal(r4.consensus.updateAvailable, true);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].etag, '"etag-v733"');
  });
});

test("withdrawal sweep cursor extraction and validator eligibility handle 0x01, 0x02, 0x00, wrap-around, and exited validators", () => {
  // Leading EIP-7002 pending partial withdrawal (idx 900000) is separated from the automatic sweep tail
  const cursor1 = extractSweepCursorFromWithdrawals(
    [
      { validator_index: "900000", amount: "1000000000" },
      { validator_index: "120000", amount: "15000000" },
      { validator_index: "120004", amount: "16000000" },
      { validator_index: "120011", amount: "14000000" },
    ],
    { totalValidators: 2_000_000, maxValidatorsPerSweep: 16384 },
  );
  assert.equal(cursor1.validatorIndex, 120011);
  assert.equal(cursor1.firstSweepIndex, 120000);
  assert.equal(cursor1.sweepCount, 3);

  // Wrap-around across registry boundary (totalValidators = 2,000,000)
  const cursorWrap = extractSweepCursorFromWithdrawals(
    [
      { validator_index: "1999990", amount: "15000000" },
      { validator_index: "1999998", amount: "15000000" },
      { validator_index: "3", amount: "15000000" },
      { validator_index: "9", amount: "15000000" },
    ],
    { totalValidators: 2_000_000, maxValidatorsPerSweep: 16384 },
  );
  assert.equal(cursorWrap.validatorIndex, 9);
  assert.equal(cursorWrap.firstSweepIndex, 1999990);
  assert.equal(cursorWrap.sweepCount, 4);

  // Eligibility classification across credential types and statuses
  const active01 = classifyValidatorSweepEligibility(
    {
      index: "500000",
      status: "active_ongoing",
      balanceGwei: 32_040_000_000,
      effectiveBalanceGwei: 32_000_000_000,
      withdrawalType: { code: "0x01" },
    },
    300000,
  );
  assert.equal(active01.eligible, true);
  assert.equal(active01.kind, "partial");
  assert.equal(active01.sweepableExcessGwei, 40_000_000);

  const compounding02 = classifyValidatorSweepEligibility(
    {
      index: "1108455",
      status: "active_ongoing",
      balanceGwei: 64_180_000_000,
      effectiveBalanceGwei: 64_000_000_000,
      withdrawalType: { code: "0x02" },
    },
    300000,
  );
  assert.equal(compounding02.eligible, false);
  assert.equal(compounding02.kind, "compounding");
  assert.equal(compounding02.reason, "compounding");

  const capped02 = classifyValidatorSweepEligibility(
    {
      index: "1108456",
      status: "active_ongoing",
      balanceGwei: 2_048_100_000_000,
      effectiveBalanceGwei: 2_048_000_000_000,
      withdrawalType: { code: "0x02" },
    },
    300000,
  );
  assert.equal(capped02.eligible, true);
  assert.equal(capped02.kind, "partial");
  assert.equal(capped02.sweepableExcessGwei, 100_000_000);

  const legacy00 = classifyValidatorSweepEligibility(
    {
      index: "100",
      status: "active_ongoing",
      balanceGwei: 33_000_000_000,
      effectiveBalanceGwei: 32_000_000_000,
      withdrawalType: { code: "0x00" },
    },
    300000,
  );
  assert.equal(legacy00.eligible, false);
  assert.equal(legacy00.reason, "bls_credentials");

  const lowEff01 = classifyValidatorSweepEligibility(
    {
      index: "200",
      status: "active_ongoing",
      balanceGwei: 31_600_000_000,
      effectiveBalanceGwei: 31_000_000_000,
      withdrawalType: { code: "0x01" },
    },
    300000,
  );
  assert.equal(lowEff01.eligible, false);
  assert.equal(lowEff01.reason, "below_max_effective_balance");

  // Non-uniform density bins: first half 100% sweepable, second half 0% sweepable (scan-capped)
  const arcFast = computeSweepArcEstimate({
    cursorIndex: 1_000_000,
    targetIndex: 1_500_000,
    totalValidators: 2_000_000,
    densityBins: [1, 0],
    proposalRate: 1.0,
  });
  const arcSlow = computeSweepArcEstimate({
    cursorIndex: 0,
    targetIndex: 500_000,
    totalValidators: 2_000_000,
    densityBins: [1, 0],
    proposalRate: 1.0,
  });
  assert.ok(arcFast.slotsFromCursor < 100, "empty half is fast (16,384 scan cap per block)");
  assert.ok(arcSlow.slotsFromCursor > 30_000, "dense half takes ~500k/16 slots");

  // Exited validator waiting for future withdrawable_epoch advances past withdrawable_epoch
  const sweepContext = {
    cursorValidatorIndex: 499_000,
    cursorSlot: 9_600_000,
    totalValidators: 1_000_000,
    sweepableRatio: 0.5,
    densityBins: [0.5, 0.5, 0.5, 0.5],
    cycleDurationSeconds: Math.round((500_000 / 16 / 0.99) * 12),
    confidence: "high",
  };
  const exitedEst = estimateValidatorNextSweep({
    validator: {
      index: "500000",
      status: "exited_unslashed",
      balanceGwei: 32_050_000_000,
      effectiveBalanceGwei: 32_000_000_000,
      withdrawalType: { code: "0x01" },
      withdrawableEpoch: "300500",
    },
    sweepContext,
    currentEpoch: 300000,
    headSlot: 9_600_000,
    genesisTime: 1606824023,
  });
  assert.equal(exitedEst.eligible, true);
  assert.equal(exitedEst.kind, "full");
  assert.ok(exitedEst.estimatedEpoch >= 300500);
  // Exited validator no longer earns rewards -> estimated payout equals current full balance
  assert.equal(exitedEst.estimatedPayoutEth, 32.05);

  // Freshly-swept active 0x01 validator (0.0001 ETH accrued, ~4.4 days to sweep) projects
  // full future attestation earnings onto estimatedPayoutEth instead of only 0.0001 ETH.
  const freshlySweptEst = estimateValidatorNextSweep({
    validator: {
      index: "499000",
      status: "active_ongoing",
      balanceGwei: 32_000_100_000,
      effectiveBalanceGwei: 32_000_000_000,
      withdrawalType: { code: "0x01" },
      attestations: [
        { epoch: 299997, status: "optimal", rewardGwei: 11_000, idealRewardGwei: 11_000 },
        { epoch: 299998, status: "optimal", rewardGwei: 11_000, idealRewardGwei: 11_000 },
      ],
    },
    sweepContext,
    currentEpoch: 300000,
    headSlot: 9_600_000,
    genesisTime: 1606824023,
  });
  assert.equal(freshlySweptEst.eligible, true);
  assert.equal(freshlySweptEst.sweepableExcessEth, 0.0001);
  assert.ok(
    freshlySweptEst.estimatedPayoutEth > 0.01,
    `expected projected payout > 0.01 ETH, got ${freshlySweptEst.estimatedPayoutEth}`,
  );
});

test("Beacon client probes registry density, tracks head sweep cursor, and estimates next sweep end-to-end", async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: {
        BEACON_API_URL: "http://100.64.0.10:5052",
        VALIDATOR_INDICES: "25000, 75000, 90000",
      },
    });

    const TOTAL_VALS = 100_000;
    let headSlot = 9_600_100;
    let probeRequests = 0;

    const makeValidatorRecord = (idx) => {
      if (idx === 90_000) {
        return {
          index: String(idx),
          balance: "64120000000",
          status: "active_ongoing",
          validator: {
            pubkey: "0x" + "22".repeat(48),
            withdrawal_credentials:
              "0x02000000000000000000000071c7656ec7ab88b098defb751b7401b5f6d8976f",
            effective_balance: "64000000000",
            slashed: false,
            activation_epoch: "10000",
            withdrawable_epoch: "18446744073709551615",
          },
        };
      }
      // Half of the registry (even indices, plus our watched 25000 & 75000) are active 0x01;
      // odd indices are exited withdrawal_done.
      const active = idx % 2 === 0;
      return {
        index: String(idx),
        balance: active ? "32025000000" : "0",
        status: active ? "active_ongoing" : "withdrawal_done",
        validator: {
          pubkey: "0x" + "11".repeat(48),
          withdrawal_credentials:
            "0x01000000000000000000000071c7656ec7ab88b098defb751b7401b5f6d8976f",
          effective_balance: active ? "32000000000" : "0",
          slashed: false,
          activation_epoch: "10000",
          withdrawable_epoch: active ? "18446744073709551615" : "50000",
        },
      };
    };

    const mockFetch = async (url, opts = {}) => {
      const parsed = new URL(url);
      const p = parsed.pathname;
      if (p === "/eth/v1/node/syncing") {
        return {
          data: {
            head_slot: String(headSlot),
            sync_distance: "0",
            is_syncing: false,
            el_offline: false,
          },
        };
      }
      if (p === "/eth/v1/node/version") return { data: { version: "Lighthouse/v7.0.0" } };
      if (p === "/eth/v1/beacon/states/head/finality_checkpoints") {
        return { data: { current_justified: { epoch: "300002" }, finalized: { epoch: "300001" } } };
      }
      if (p === "/eth/v1/beacon/genesis") return { data: { genesis_time: "1606824023" } };
      if (p === "/eth/v1/config/spec") {
        return {
          data: {
            SECONDS_PER_SLOT: "12",
            SLOTS_PER_EPOCH: "32",
            MAX_WITHDRAWALS_PER_PAYLOAD: "16",
            MAX_VALIDATORS_PER_WITHDRAWALS_SWEEP: "16384",
            MAX_EFFECTIVE_BALANCE: "32000000000",
            MAX_EFFECTIVE_BALANCE_ELECTRA: "2048000000000",
          },
        };
      }
      if (p === "/eth/v1/beacon/states/head/validators") {
        const ids = parsed.searchParams.getAll("id").map(Number);
        // Count non-watched registry probe requests
        if (!(ids.length === 3 && ids.includes(25000) && ids.includes(75000))) {
          probeRequests += 1;
        }
        return {
          data: ids
            .filter((id) => Number.isInteger(id) && id >= 0 && id < TOTAL_VALS)
            .map(makeValidatorRecord),
        };
      }
      if (p === "/eth/v1/beacon/states/head/sync_committees") return { data: { validators: [] } };
      if (p.startsWith("/eth/v1/validator/duties/proposer/")) return { data: [] };
      if (p.startsWith("/eth/v1/beacon/rewards/attestations/") && opts.method === "POST") {
        return { data: { total_rewards: [] } };
      }
      if (p === "/eth/v2/beacon/blocks/head") {
        return {
          data: {
            message: {
              slot: String(headSlot),
              body: {
                execution_payload: {
                  withdrawals: [
                    { validator_index: "60000", amount: "12000000", address: "0x" + "aa".repeat(20) },
                    { validator_index: "60002", amount: "12000000", address: "0x" + "aa".repeat(20) },
                    { validator_index: "60004", amount: "12000000", address: "0x" + "aa".repeat(20) },
                  ],
                },
              },
            },
          },
        };
      }
      throw new Error(`Unexpected mock URL ${p}`);
    };

    const client = createBeaconClient({ store, fetchImpl: mockFetch });
    const snap1 = await client.collectSnapshot();

    assert.equal(snap1.withdrawalSweep.available, true);
    assert.equal(snap1.withdrawalSweep.cursorValidatorIndex, 60004);
    assert.ok(
      Math.abs(snap1.withdrawalSweep.totalValidators - TOTAL_VALS) <= 500,
      `expected totalValidators near ${TOTAL_VALS}, got ${snap1.withdrawalSweep.totalValidators}`,
    );
    assert.ok(
      snap1.withdrawalSweep.sweepableRatio >= 0.35 && snap1.withdrawalSweep.sweepableRatio <= 0.65,
      `expected sweepableRatio near 0.5, got ${snap1.withdrawalSweep.sweepableRatio}`,
    );

    const v25 = snap1.validators.find((v) => v.index === "25000");
    const v75 = snap1.validators.find((v) => v.index === "75000");
    const v90 = snap1.validators.find((v) => v.index === "90000");

    // #75000 is 15k indices ahead of cursor 60004; #25000 wraps around (~65k indices ahead)
    assert.equal(v75.nextSweep.eligible, true);
    assert.equal(v75.nextSweep.kind, "partial");
    assert.equal(v25.nextSweep.eligible, true);
    assert.ok(v75.nextSweep.etaSeconds < v25.nextSweep.etaSeconds);
    assert.equal(snap1.withdrawalSweep.nextWatchedSweep.validatorIndex, "75000");

    // #90000 is 0x02 compounding below 2048 ETH -> not eligible for automatic partial sweep
    assert.equal(v90.nextSweep.eligible, false);
    assert.equal(v90.nextSweep.reason, "compounding");

    // Second poll reuses cached registry profile without issuing extra probe requests
    const probesAfterFirst = probeRequests;
    assert.ok(probesAfterFirst > 0);
    headSlot += 1;
    const snap2 = await client.collectSnapshot();
    assert.equal(probeRequests, probesAfterFirst);
    assert.equal(snap2.withdrawalSweep.available, true);

    // Sample snapshot also exposes withdrawalSweep estimates and 0x02 compounding status
    const app = createApp({ dataDir: dir, pollIntervalMs: 0 });
    const sample = await invokeApp(app, { url: "/api/snapshot?sample=1" });
    const sampleJson = sample.json();
    assert.equal(sampleJson.beacon.withdrawalSweep.available, true);
    const sample01 = sampleJson.beacon.validators.find((v) => v.index === "482910");
    const sample02 = sampleJson.beacon.validators.find((v) => v.index === "1108455");
    assert.equal(sample01.nextSweep.eligible, true);
    assert.ok(sample01.nextSweep.etaSeconds > 0);
    assert.equal(sample02.nextSweep.eligible, false);
    assert.equal(sample02.nextSweep.reason, "compounding");
  });
});

test("Beacon client falls back to single-ID binary search when node rejects out-of-range batch IDs (Prysm)", async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: {
        BEACON_API_URL: "http://100.64.0.10:3500",
        VALIDATOR_INDICES: "840144, 1446981",
      },
    });

    const TOTAL_VALS = 1_900_000;
    const headSlot = 15_822_960;

    const makeVal = (idx) => {
      const active = idx % 2 === 0 || idx === 1446981;
      return {
        index: String(idx),
        balance: active ? "32030000000" : "0",
        status: active ? "active_ongoing" : "withdrawal_done",
        validator: {
          pubkey: "0x" + "33".repeat(48),
          withdrawal_credentials:
            "0x01000000000000000000000071c7656ec7ab88b098defb751b7401b5f6d8976f",
          effective_balance: active ? "32000000000" : "0",
          slashed: false,
          activation_epoch: "100000",
          withdrawable_epoch: active ? "18446744073709551615" : "200000",
        },
      };
    };

    const mockFetch = async (url, opts = {}) => {
      const parsed = new URL(url);
      const p = parsed.pathname;
      if (p === "/eth/v1/node/syncing") {
        return { data: { head_slot: String(headSlot), sync_distance: "0", is_syncing: false, el_offline: false } };
      }
      if (p === "/eth/v1/node/version") return { data: { version: "Prysm/v7.3.3" } };
      if (p === "/eth/v1/beacon/states/head/finality_checkpoints") {
        return { data: { current_justified: { epoch: "494466" }, finalized: { epoch: "494465" } } };
      }
      if (p === "/eth/v1/beacon/genesis") return { data: { genesis_time: "1606824023" } };
      if (p === "/eth/v1/config/spec") {
        return { data: { SECONDS_PER_SLOT: "12", SLOTS_PER_EPOCH: "32", MAX_WITHDRAWALS_PER_PAYLOAD: "16" } };
      }
      if (p === "/eth/v1/beacon/states/head/validators") {
        const ids = parsed.searchParams.getAll("id").map(Number);
        // Simulate strict Prysm behavior: reject entire batch with HTTP 400 if any id >= TOTAL_VALS
        if (ids.some((id) => id >= TOTAL_VALS)) {
          const err = new Error("Beacon API 400 on /eth/v1/beacon/states/head/validators");
          err.status = 400;
          throw err;
        }
        return { data: ids.map(makeVal) };
      }
      if (p.startsWith("/eth/v1/beacon/states/head/validators/")) {
        const id = Number(p.split("/").pop());
        if (!Number.isInteger(id) || id < 0 || id >= TOTAL_VALS) {
          const err = new Error("Not found");
          err.status = 404;
          throw err;
        }
        return { data: makeVal(id) };
      }
      if (p === "/eth/v1/beacon/states/head/sync_committees") return { data: { validators: [] } };
      if (p.startsWith("/eth/v1/validator/duties/proposer/")) return { data: [] };
      if (p.startsWith("/eth/v1/beacon/rewards/attestations/") && opts.method === "POST") {
        return { data: { total_rewards: [] } };
      }
      if (p === "/eth/v2/beacon/blocks/head") {
        return {
          data: {
            message: {
              slot: String(headSlot),
              body: {
                execution_payload: {
                  withdrawals: [
                    { validator_index: "1400000", amount: "15000000", address: "0x" + "aa".repeat(20) },
                    { validator_index: "1400012", amount: "15000000", address: "0x" + "aa".repeat(20) },
                  ],
                },
              },
            },
          },
        };
      }
      throw new Error(`Unexpected mock URL ${p}`);
    };

    const client = createBeaconClient({ store, fetchImpl: mockFetch });
    const snap = await client.collectSnapshot();

    assert.equal(snap.connected, true);
    assert.equal(snap.withdrawalSweep.available, true);
    assert.equal(snap.withdrawalSweep.cursorValidatorIndex, 1400012);
    assert.ok(
      Math.abs(snap.withdrawalSweep.totalValidators - TOTAL_VALS) <= 600,
      `expected totalValidators near ${TOTAL_VALS}, got ${snap.withdrawalSweep.totalValidators}`,
    );
    const v840 = snap.validators.find((v) => v.index === "840144");
    const v1446 = snap.validators.find((v) => v.index === "1446981");
    assert.equal(v840.nextSweep.eligible, true);
    assert.equal(v1446.nextSweep.eligible, true);
    assert.ok(v1446.nextSweep.etaSeconds < v840.nextSweep.etaSeconds);
  });
});

test("withdrawal sweep estimation uses near-field local sampling, exact countdown, EIP-7002 throughput, and velocity safeguards", async () => {
  // 1. Unit checks: EIP-7002-only block flagged as ambiguous; velocity fallback & near-horizon EIP-7002 slowdown
  const eip7002Only = extractSweepCursorFromWithdrawals(
    [
      { validator_index: "45000", amount: "1000000000" },
      { validator_index: "90000", amount: "1000000000" },
    ],
    { totalValidators: 200_000, maxValidatorsPerSweep: 16384 },
  );
  assert.equal(eip7002Only.sweepCount, 1);
  assert.equal(eip7002Only.ambiguous, true);

  // Coarse bin falsely 0% -> observed cursor velocity prevents bogus "< 1m" estimate
  const velArc = computeSweepArcEstimate({
    cursorIndex: 150_000,
    targetIndex: 152_000,
    totalValidators: 200_000,
    densityBins: [0.5, 0.5, 0.5, 0],
    observedIndicesPerSlot: 20,
    proposalRate: 1.0,
  });
  assert.equal(velArc.precision, "velocity");
  assert.equal(velArc.slotsFromCursor, 100); // 2000 / 20 = 100 slots (~20 min), not 1 slot

  // EIP-7002 pending partials cutting automatic sweep to 8/block doubles near-term ETA without doubling full cycle
  const nominalArc = computeSweepArcEstimate({
    cursorIndex: 100_000,
    targetIndex: 101_600,
    totalValidators: 200_000,
    densityBins: [1, 1],
    proposalRate: 1.0,
  });
  const slowedArc = computeSweepArcEstimate({
    cursorIndex: 100_000,
    targetIndex: 101_600,
    totalValidators: 200_000,
    densityBins: [1, 1],
    effectiveSweepPerBlock: 8,
    proposalRate: 1.0,
  });
  assert.equal(nominalArc.slotsFromCursor, 100);
  assert.equal(slowedArc.slotsFromCursor, 200);
  assert.equal(slowedArc.cycleSlots, nominalArc.cycleSlots);

  // Stale cursorSlot behind headSlot never produces an estimatedSlot in the past
  const clampedEst = estimateValidatorNextSweep({
    validator: {
      index: "500100",
      status: "active_ongoing",
      balanceGwei: 32_020_000_000,
      effectiveBalanceGwei: 32_000_000_000,
      withdrawalType: { code: "0x01" },
    },
    sweepContext: {
      cursorValidatorIndex: 500_000,
      cursorSlot: 9_600_000,
      totalValidators: 1_000_000,
      densityBins: [0.5, 0.5],
      sweepableRatio: 0.5,
      confidence: "high",
    },
    currentEpoch: 300_000,
    headSlot: 9_600_020,
    genesisTime: 1606824023,
  });
  assert.ok(clampedEst.estimatedSlot > 9_600_020);

  // 2. End-to-end Beacon client test: dense 1,600-validator active cluster inside a mostly-exited bin
  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: {
        BEACON_API_URL: "http://100.64.0.10:5052",
        VALIDATOR_INDICES: "151600",
      },
    });

    const TOTAL_VALS = 200_000;
    let headSlot = 9_600_000;
    let headWithdrawals = [
      // 8 leading EIP-7002 pending partials + 8 automatic sweep withdrawals (full 16-item payload)
      { validator_index: "100", amount: "1000000000" },
      { validator_index: "200", amount: "1000000000" },
      { validator_index: "300", amount: "1000000000" },
      { validator_index: "400", amount: "1000000000" },
      { validator_index: "500", amount: "1000000000" },
      { validator_index: "600", amount: "1000000000" },
      { validator_index: "700", amount: "1000000000" },
      { validator_index: "800", amount: "1000000000" },
      { validator_index: "149993", amount: "15000000" },
      { validator_index: "149994", amount: "15000000" },
      { validator_index: "149995", amount: "15000000" },
      { validator_index: "149996", amount: "15000000" },
      { validator_index: "149997", amount: "15000000" },
      { validator_index: "149998", amount: "15000000" },
      { validator_index: "149999", amount: "15000000" },
      { validator_index: "150000", amount: "15000000" },
    ];

    // Everything in [100_000, 200_000) is exited EXCEPT the dense cluster [150_000..151_600]
    // where 100% of validators are active 0x01 (except inside [151_401..151_599] where 4/5 are active = 160 exact).
    const isActiveVal = (idx) => {
      if (idx === 151_600) return true;
      if (idx >= 151_401 && idx <= 151_599) return (idx - 151_401) % 5 !== 0; // 159/199 -> 159 active
      if (idx >= 150_000 && idx <= 151_400) return true;
      return idx < 100_000 && idx % 2 === 0;
    };

    const makeRecord = (idx) => {
      const active = isActiveVal(idx);
      return {
        index: String(idx),
        balance: active ? "32025000000" : "0",
        status: active ? "active_ongoing" : "withdrawal_done",
        validator: {
          pubkey: "0x" + "11".repeat(48),
          withdrawal_credentials:
            "0x01000000000000000000000071c7656ec7ab88b098defb751b7401b5f6d8976f",
          effective_balance: active ? "32000000000" : "0",
          slashed: false,
          activation_epoch: "10000",
          withdrawable_epoch: active ? "18446744073709551615" : "50000",
        },
      };
    };

    const mockFetch = async (url, opts = {}) => {
      const parsed = new URL(url);
      const p = parsed.pathname;
      if (p === "/eth/v1/node/syncing") {
        return { data: { head_slot: String(headSlot), sync_distance: "0", is_syncing: false, el_offline: false } };
      }
      if (p === "/eth/v1/node/version") return { data: { version: "Lighthouse/v7.0.0" } };
      if (p === "/eth/v1/beacon/states/head/finality_checkpoints") {
        return { data: { current_justified: { epoch: "300002" }, finalized: { epoch: "300001" } } };
      }
      if (p === "/eth/v1/beacon/genesis") return { data: { genesis_time: "1606824023" } };
      if (p === "/eth/v1/config/spec") {
        return {
          data: {
            SECONDS_PER_SLOT: "12",
            SLOTS_PER_EPOCH: "32",
            MAX_WITHDRAWALS_PER_PAYLOAD: "16",
            MAX_VALIDATORS_PER_WITHDRAWALS_SWEEP: "16384",
            MAX_PENDING_PARTIALS_PER_WITHDRAWALS_SWEEP: "8",
            MAX_EFFECTIVE_BALANCE: "32000000000",
            MAX_EFFECTIVE_BALANCE_ELECTRA: "2048000000000",
          },
        };
      }
      if (p === "/eth/v1/beacon/states/head/validators") {
        const ids = parsed.searchParams.getAll("id").map(Number);
        return {
          data: ids
            .filter((id) => Number.isInteger(id) && id >= 0 && id < TOTAL_VALS)
            .map(makeRecord),
        };
      }
      if (p === "/eth/v1/beacon/states/head/sync_committees") return { data: { validators: [] } };
      if (p.startsWith("/eth/v1/validator/duties/proposer/")) return { data: [] };
      if (p.startsWith("/eth/v1/beacon/rewards/attestations/") && opts.method === "POST") {
        return { data: { total_rewards: [] } };
      }
      if (p === "/eth/v2/beacon/blocks/head") {
        return {
          data: {
            message: {
              slot: String(headSlot),
              body: { execution_payload: { withdrawals: headWithdrawals } },
            },
          },
        };
      }
      throw new Error(`Unexpected mock URL ${p}`);
    };

    const client = createBeaconClient({ store, fetchImpl: mockFetch });
    const snap1 = await client.collectSnapshot();
    const v1 = snap1.validators[0];

    // Near-field local sampling detects the dense cluster AND 8/block EIP-7002 rate (~1560 sweepable / 8 * 12s ≈ 2360s)
    assert.equal(snap1.withdrawalSweep.effectiveSweepPerBlock, 8);
    assert.equal(v1.nextSweep.precision, "local");
    assert.ok(
      v1.nextSweep.etaSeconds >= 1900 && v1.nextSweep.etaSeconds <= 2800,
      `expected ~39m ETA under dense cluster + 8/blk EIP-7002 load, got ${v1.nextSweep.etaSeconds}s`,
    );

    // Next, test exact near-field countdown (<= 240 indices ahead) with 16/block normal sweep
    const store2 = createStore({
      dataDir: dir,
      env: {
        BEACON_API_URL: "http://100.64.0.10:5052",
        VALIDATOR_INDICES: "151600",
      },
    });
    headSlot = 9_600_200;
    headWithdrawals = Array.from({ length: 16 }, (_, i) => ({
      validator_index: String(151_385 + i),
      amount: "15000000",
    })); // cursor = 151_400, 16 automatic sweeps/block, 200 indices ahead of 151_600

    let exactQueryCount = 0;
    let proposerDuties = [];
    const blockBySlot = new Map();
    const mockFetchExact = async (url, opts) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/eth/v1/beacon/states/head/validators") {
        const ids = parsed.searchParams.getAll("id").map(Number);
        if (!(ids.length === 1 && ids[0] === 151_600)) exactQueryCount += 1;
      }
      if (parsed.pathname.startsWith("/eth/v1/validator/duties/proposer/")) {
        return { data: proposerDuties };
      }
      if (parsed.pathname.startsWith("/eth/v2/beacon/blocks/")) {
        const key = parsed.pathname.split("/").pop();
        if (blockBySlot.has(key)) return blockBySlot.get(key);
      }
      return mockFetch(url, opts);
    };

    const client2 = createBeaconClient({ store: store2, fetchImpl: mockFetchExact });
    const snapExact = await client2.collectSnapshot();
    const vExact = snapExact.validators[0];
    // Exactly 159 sweepable validators in [151_401..151_599]
    assert.equal(vExact.nextSweep.precision, "exact");
    assert.equal(vExact.nextSweep.validatorsAhead, 159);
    assert.equal(snapExact.withdrawalSweep.effectiveSweepPerBlock, 16);
    // ceil((159 + 1) / 16) = 10 blocks -> ~120s (10 slots / 0.99 = 10 slots = 120s)
    assert.ok(
      vExact.nextSweep.etaSeconds >= 108 && vExact.nextSweep.etaSeconds <= 144,
      `expected exact ~120s ETA for 159 sweepable ahead, got ${vExact.nextSweep.etaSeconds}s`,
    );

    // An EIP-7002-only block 2 slots later must NOT overwrite the sweep cursor to an arbitrary index
    const queriesBefore = exactQueryCount;
    headSlot += 2;
    proposerDuties = [{ slot: String(headSlot), validator_index: "151600" }];
    blockBySlot.set(String(headSlot), {
      data: {
        message: {
          slot: String(headSlot),
          body: {
            execution_payload: {
              withdrawals: [
                { validator_index: "1234", amount: "1000000000" },
                { validator_index: "90000", amount: "1000000000" },
              ],
            },
          },
        },
      },
    });
    const snapAfterEip7002Only = await client2.collectSnapshot();
    assert.equal(snapAfterEip7002Only.withdrawalSweep.cursorValidatorIndex, 151_400);
    assert.equal(exactQueryCount, queriesBefore);

    // Advancing the real sweep cursor inside the exact window updates exact validatorsAhead in memory
    // with ZERO additional validator probe calls.
    headSlot += 2;
    proposerDuties = [{ slot: String(headSlot), validator_index: "151600" }];
    blockBySlot.set(String(headSlot), {
      data: {
        message: {
          slot: String(headSlot),
          body: {
            execution_payload: {
              withdrawals: Array.from({ length: 16 }, (_, i) => ({
                validator_index: String(151_485 + i),
                amount: "15000000",
              })),
            },
          },
        },
      },
    });
    const snapAdvanced = await client2.collectSnapshot();
    const vAdvanced = snapAdvanced.validators[0];
    assert.equal(snapAdvanced.withdrawalSweep.cursorValidatorIndex, 151_500);
    assert.equal(vAdvanced.nextSweep.precision, "exact");
    // In [151_501..151_599] (99 indices): indices where (idx - 151_401) % 5 === 0 are skipped -> 20 skipped, 79 active
    assert.equal(vAdvanced.nextSweep.validatorsAhead, 79);
    assert.equal(exactQueryCount, queriesBefore);
  });
});

test("bulk validator grouping and 7-day attestation archive work across store reloads and HTTP API", async () => {
  await withTempDir(async (dir) => {
    const app = createApp({
      dataDir: dir,
      pollIntervalMs: 0,
      env: { VALIDATOR_INDICES: "100, 200, 300, 400" },
    });

    // Bulk-assign multiple validators to a group via PUT /api/validators/group
    const bulkAssign = await invokeApp(app, {
      method: "PUT",
      url: "/api/validators/group",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ validators: ["100", "200", "300"], group: "Home NUC" }),
    });
    assert.equal(bulkAssign.status, 200);
    assert.deepEqual(bulkAssign.json().updated, ["100", "200", "300"]);
    assert.equal(bulkAssign.json().group, "Home NUC");
    assert.equal(bulkAssign.json().validatorGroups["100"], "Home NUC");
    assert.equal(bulkAssign.json().validatorGroups["300"], "Home NUC");
    assert.equal(bulkAssign.json().validatorGroups["400"], undefined);

    // Bulk-clear group on a subset
    const bulkClear = await invokeApp(app, {
      method: "PUT",
      url: "/api/validators/group",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ validators: ["200", "300"], group: "" }),
    });
    assert.equal(bulkClear.status, 200);
    assert.equal(bulkClear.json().validatorGroups["100"], "Home NUC");
    assert.equal(bulkClear.json().validatorGroups["200"], undefined);
    assert.equal(bulkClear.json().validatorGroups["300"], undefined);

    // Record 120 attestation epochs (> 64 state.json cap, well within 7-day 1,600 epoch archive)
    for (let i = 0; i < 120; i += 1) {
      const status = i % 30 === 0 ? "missed" : i % 15 === 0 ? "suboptimal" : "optimal";
      app.store.recordAttestationEpoch("100", {
        epoch: 400_000 + i,
        status,
        sourceHit: status !== "missed",
        targetHit: status !== "missed",
        headHit: status === "optimal",
        rewardGwei: status === "missed" ? -10_000 : status === "suboptimal" ? 8_000 : 12_000,
        idealRewardGwei: 12_000,
        efficiencyPct: status === "missed" ? 0 : status === "suboptimal" ? 66.7 : 100,
      });
    }
    app.store.save();

    // state.json keeps compact 64-epoch tail while per-validator archive retains all 120 epochs
    assert.equal(app.store.getState().history.attestations["100"].length, 64);

    // Reload from disk in a fresh app instance to confirm persistence
    const reloaded = createApp({ dataDir: dir, pollIntervalMs: 0 });
    assert.equal(reloaded.store.getState().validatorGroups["100"], "Home NUC");

    const page1 = await invokeApp(reloaded, {
      url: "/api/validators/100/attestations?limit=50&offset=0&filter=all",
    });
    assert.equal(page1.status, 200);
    const p1 = page1.json();
    assert.equal(p1.totalAll, 120);
    assert.equal(p1.total, 120);
    assert.equal(p1.records.length, 50);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.records[0].epoch, 400_119);
    assert.equal(p1.missedCount, 4);
    assert.equal(p1.issuesCount, 8);

    // Second page returns older epochs beyond the 64-epoch state.json window
    const page2 = await invokeApp(reloaded, {
      url: "/api/validators/100/attestations?limit=100&offset=50&filter=all",
    });
    assert.equal(page2.status, 200);
    const p2 = page2.json();
    assert.equal(p2.records.length, 70);
    assert.equal(p2.hasMore, false);
    assert.equal(p2.records[p2.records.length - 1].epoch, 400_000);

    // Filter=missed returns only the 4 missed epochs
    const missedRes = await invokeApp(reloaded, {
      url: "/api/validators/100/attestations?filter=missed",
    });
    assert.equal(missedRes.status, 200);
    assert.equal(missedRes.json().records.length, 4);
    assert.ok(missedRes.json().records.every((r) => r.status === "missed"));

    // Sample endpoint also serves paginated attestation history
    const sampleRes = await invokeApp(reloaded, {
      url: "/api/validators/619402/attestations?sample=1&limit=50&filter=issues",
    });
    assert.equal(sampleRes.status, 200);
    assert.ok(sampleRes.json().totalAll === 160);
    assert.ok(sampleRes.json().records.every((r) => r.status !== "optimal"));
  });
});

test("daily attestation rewards aggregate per local day for validators and groups", async () => {
  await withTempDir(async (dir) => {
    const app = createApp({
      dataDir: dir,
      pollIntervalMs: 0,
      env: { VALIDATOR_INDICES: "100, 200" },
    });

    // Anchor "now" to a fixed time so epochs map to known days.
    const genesisTime = 1606824023;
    const secondsPerEpoch = 384;
    const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0); // 2026-12-08 12:00 UTC
    const nowEpoch = Math.floor((nowMs / 1000 - genesisTime) / secondsPerEpoch);
    const epochsPerDay = 86400 / secondsPerEpoch; // 225

    // Validator 100: two full days of epochs; one missed epoch today.
    for (let i = 0; i < epochsPerDay + 10; i += 1) {
      const epoch = nowEpoch - i;
      const missed = i === 3;
      app.store.recordAttestationEpoch("100", {
        epoch,
        status: missed ? "missed" : "optimal",
        rewardGwei: missed ? -10_000 : 12_000,
        idealRewardGwei: 12_000,
      });
    }
    // Validator 200: a few epochs today only.
    for (let i = 0; i < 5; i += 1) {
      app.store.recordAttestationEpoch("200", {
        epoch: nowEpoch - i,
        status: i === 0 ? "suboptimal" : "optimal",
        rewardGwei: i === 0 ? 8_000 : 12_000,
        idealRewardGwei: 12_000,
      });
    }

    const options = { genesisTime, secondsPerEpoch, tzOffsetMinutes: 0, days: 7, nowMs };
    const single = app.store.getDailyAttestationRewards(["100"], options);
    assert.equal(single.length, 7);
    assert.equal(single[6].date, "2026-12-08");
    assert.equal(single[0].date, "2026-12-02");
    const totalEpochs = single.reduce((a, d) => a + d.epochs, 0);
    assert.equal(totalEpochs, epochsPerDay + 10);
    assert.equal(single.reduce((a, d) => a + d.missed, 0), 1);
    assert.equal(single[6].missed, 1);

    const group = app.store.getDailyAttestationRewards(["100", "200", "bogus"], options);
    assert.equal(group[6].epochs, single[6].epochs + 5);
    assert.equal(group[6].suboptimal, 1);
    assert.equal(group[6].rewardGwei, single[6].rewardGwei + 4 * 12_000 + 8_000);

    // Local timezone shifts day boundaries (UTC+13 => -780 minutes offset).
    const nz = aggregateDailyRewards([[{ epoch: nowEpoch, rewardGwei: 1, idealRewardGwei: 1 }]], {
      ...options,
      tzOffsetMinutes: -780,
    });
    assert.equal(nz[6].date, "2026-12-09");
    assert.equal(nz[6].epochs, 1);

    // Exact sync committee and proposal rewards are bucketed by day; tips & MEV tracked separately.
    const dayStart = Date.UTC(2026, 11, 8);
    const hour = 3_600_000;
    const withExtras = aggregateDailyRewards([[]], options, {
      syncByValidator: [[{ epoch: nowEpoch, rewardGwei: 30_000 }, { epoch: nowEpoch - epochsPerDay, rewardGwei: 20_000 }]],
      proposals: [
        { status: "proposed", timestamp: new Date(dayStart + 3 * hour).toISOString(), clRewardGwei: 40_000_000, elRewardGwei: 55_000_000 },
        { status: "proposed", timestamp: new Date(dayStart + 4 * hour).toISOString(), clRewardGwei: 10_000_000 },
        { status: "missed", timestamp: new Date(dayStart + 5 * hour).toISOString() },
        { status: "proposed", timestamp: "not-a-date", clRewardGwei: 1 },
      ],
    });
    assert.equal(withExtras[6].syncGwei, 30_000);
    assert.equal(withExtras[5].syncGwei, 20_000);
    assert.equal(withExtras[6].proposals, 2);
    assert.equal(withExtras[6].proposalGwei, 50_000_000);
    assert.equal(withExtras[6].elGwei, 55_000_000);
    assert.equal(withExtras[6].proposalsMissingEl, 1);

    // Store wires sync rewards (accumulated per epoch) and proposals into the daily view.
    app.store.recordSyncReward("100", nowEpoch, 1_000);
    app.store.recordSyncReward("100", nowEpoch, 500);
    app.store.recordProposal({
      slot: 1,
      epoch: nowEpoch,
      validatorIndex: "100",
      status: "proposed",
      timestamp: new Date(dayStart + 1 * hour).toISOString(),
      clRewardGwei: 33_000_000,
    });
    const viaStore = app.store.getDailyAttestationRewards(["100"], options);
    assert.equal(viaStore[6].syncGwei, 1_500);
    assert.equal(viaStore[6].proposalGwei, 33_000_000);

    // HTTP endpoint validates input and returns 7 daily buckets.
    const ok = await invokeApp(app, { url: "/api/validators/rewards/daily?ids=100,200&days=7&tz=0" });
    assert.equal(ok.status, 200);
    assert.equal(ok.json().validators, 2);
    assert.equal(ok.json().days.length, 7);

    const bad = await invokeApp(app, { url: "/api/validators/rewards/daily?ids=100,abc" });
    assert.equal(bad.status, 400);
    const empty = await invokeApp(app, { url: "/api/validators/rewards/daily" });
    assert.equal(empty.status, 400);

    // Sample mode produces a full week with some missed attestations for 619402.
    const sample = await invokeApp(app, { url: "/api/validators/rewards/daily?ids=482910,619402&sample=1&tz=-780" });
    assert.equal(sample.status, 200);
    const sampleDays = sample.json().days;
    assert.equal(sampleDays.length, 7);
    assert.ok(sampleDays.slice(0, 6).every((d) => d.epochs > 0));
    assert.ok(sampleDays.some((d) => d.missed > 0));
  });
});

test("Beacon client flags stalled wall-clock head, stale finality, optimistic sync, and backfills downtime attestation gaps", async () => {
  const genesis = 1606824023;
  // Wall clock at epoch 496,611 slot 23/32 (slot 15,891,575)
  const liveSlot = 496_611 * 32 + 23;
  const liveNowMs = (genesis + liveSlot * 12 + 5) * 1000;
  const liveClock = computeClockPosition(genesis, liveNowMs);
  assert.equal(liveClock.slot, liveSlot);
  assert.equal(liveClock.epoch, 496_611);

  // 1. Stalled node stuck ~42h behind (epoch 496,215, finalized 496,213 gap 1) reporting is_syncing=false
  const stalledHealth = evaluateBeaconSyncHealth({
    syncData: {
      head_slot: String(496_215 * 32 + 10),
      sync_distance: "0",
      is_syncing: false,
      is_optimistic: false,
      el_offline: false,
    },
    finalityData: {
      current_justified: { epoch: "496214" },
      finalized: { epoch: "496213" },
    },
    clock: liveClock,
  });
  assert.equal(stalledHealth.headStale, true);
  assert.equal(stalledHealth.reportedIsSyncing, false);
  assert.equal(stalledHealth.isSyncing, true);
  assert.equal(stalledHealth.clockSlotLag, liveSlot - (496_215 * 32 + 10));
  assert.equal(stalledHealth.syncDistance, stalledHealth.clockSlotLag);
  assert.equal(stalledHealth.finalityGap, 1);
  assert.equal(stalledHealth.clockFinalityLag, 398);
  assert.equal(stalledHealth.finalityStale, true);
  assert.equal(stalledHealth.finalityHealthy, false);

  // 2. End-to-end: stalled head marks validator liveness "stale" and triggers critical stalled alert;
  //    then optimistic sync triggers optimistic warning;
  //    then synced recovery backfills recent missed epochs and flags validator "offline",
  //    and finally flips back to "online" once attesting again.
  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: { BEACON_API_URL: "http://100.64.0.10:5052", VALIDATOR_INDICES: "482910" },
    });

    // Seed pre-outage history ending at epoch 496,213 (optimal)
    store.recordAttestationEpoch("482910", {
      epoch: 496_213,
      status: "optimal",
      sourceHit: true,
      targetHit: true,
      headHit: true,
      rewardGwei: 8192,
      idealRewardGwei: 8192,
      efficiencyPct: 100,
    });
    store.save();

    let mode = "stalled";
    const rewardEpochsRequested = [];
    const prunedBeforeEpoch = 496_605;

    const mockFetch = async (url, opts = {}) => {
      const p = new URL(url).pathname;
      if (p === "/eth/v1/config/spec") {
        return { data: { SECONDS_PER_SLOT: "12", SLOTS_PER_EPOCH: "32", CONFIG_NAME: "mainnet" } };
      }
      if (p === "/eth/v1/beacon/genesis") {
        return { data: { genesis_time: String(genesis) } };
      }
      if (p === "/eth/v1/node/version") {
        return { data: { version: "Lighthouse/v7.0.0" } };
      }
      if (p === "/eth/v1/node/syncing") {
        if (mode === "stalled") {
          return {
            data: {
              head_slot: String(496_215 * 32 + 10),
              sync_distance: "0",
              is_syncing: false,
              is_optimistic: false,
              el_offline: false,
            },
          };
        }
        if (mode === "optimistic") {
          return {
            data: {
              head_slot: String(liveSlot),
              sync_distance: "0",
              is_syncing: false,
              is_optimistic: true,
              el_offline: false,
            },
          };
        }
        if (mode === "recovered_online") {
          return {
            data: {
              head_slot: String(liveSlot + 32),
              sync_distance: "0",
              is_syncing: false,
              is_optimistic: false,
              el_offline: false,
            },
          };
        }
        return {
          data: {
            head_slot: String(liveSlot),
            sync_distance: "0",
            is_syncing: false,
            is_optimistic: false,
            el_offline: false,
          },
        };
      }
      if (p === "/eth/v1/beacon/states/head/finality_checkpoints") {
        if (mode === "stalled") {
          return { data: { current_justified: { epoch: "496214" }, finalized: { epoch: "496213" } } };
        }
        const ep = mode === "recovered_online" ? 496_612 : 496_611;
        return {
          data: {
            current_justified: { epoch: String(ep - 1) },
            finalized: { epoch: String(ep - 2) },
          },
        };
      }
      if (p === "/eth/v1/beacon/states/head/validators") {
        return {
          data: [
            {
              index: "482910",
              balance: "32040000000",
              status: "active_ongoing",
              validator: {
                pubkey: "0x" + "11".repeat(48),
                withdrawal_credentials:
                  "0x01000000000000000000000071c7656ec7ab88b098defb751b7401b5f6d8976f",
                effective_balance: "32000000000",
                slashed: false,
                activation_epoch: "209712",
              },
            },
          ],
        };
      }
      if (p === "/eth/v1/beacon/states/head/sync_committees") return { data: { validators: [] } };
      if (p.startsWith("/eth/v1/validator/duties/proposer/")) return { data: [] };
      if (p.startsWith("/eth/v2/beacon/blocks/")) return { data: null };
      if (p.startsWith("/eth/v1/beacon/rewards/attestations/") && opts.method === "POST") {
        const ep = Number(p.split("/").pop());
        rewardEpochsRequested.push(ep);
        if (mode !== "stalled" && ep < prunedBeforeEpoch) {
          const err = new Error(`Beacon API 404 on ${p}`);
          err.status = 404;
          throw err;
        }
        if (ep === 496_213 || ep >= 496_610) {
          return {
            data: {
              ideal_rewards: [
                { effective_balance: "32000000000", source: "2100", target: "3900", head: "2192" },
              ],
              total_rewards: [
                { validator_index: "482910", source: "2100", target: "3900", head: "2192" },
              ],
            },
          };
        }
        return {
          data: {
            ideal_rewards: [
              { effective_balance: "32000000000", source: "2100", target: "3900", head: "2192" },
            ],
            total_rewards: [
              { validator_index: "482910", source: "-2100", target: "-3900", head: "0" },
            ],
          },
        };
      }
      throw new Error(`Unexpected mock URL ${p}`);
    };

    let currentNowMs = liveNowMs;
    const client = createBeaconClient({
      store,
      fetchImpl: mockFetch,
      nowImpl: () => currentNowMs,
    });

    // Phase 1: Stalled node
    const stalledSnap = await client.collectSnapshot();
    assert.equal(stalledSnap.node.headStale, true);
    assert.equal(stalledSnap.node.isSyncing, true);
    assert.equal(stalledSnap.finality.stale, true);
    assert.equal(stalledSnap.finality.healthy, false);
    assert.equal(stalledSnap.validators[0].liveness, "stale");

    const stalledFindings = evaluateAlertConditions({
      rules: store.getState().rules,
      beacon: stalledSnap,
      prometheus: { connected: true },
    });
    const stallAlert = stalledFindings.find((f) => f.key === "beacon:syncing");
    assert.ok(stallAlert);
    assert.equal(stallAlert.severity, "critical");
    assert.match(stallAlert.title, /stalled/i);

    // Phase 2: CL caught up to live head, EL still optimistic (and downtime epochs backfilled newest-first)
    mode = "optimistic";
    const optSnap = await client.collectSnapshot();
    assert.equal(optSnap.node.headStale, false);
    assert.equal(optSnap.node.isSyncing, false);
    assert.equal(optSnap.node.isOptimistic, true);
    assert.equal(optSnap.finality.stale, false);
    assert.equal(optSnap.finality.healthy, true);

    // Backfill fetched 496,609 and walked backward through 496,608..496,605, stopping at pruned 496,604
    assert.ok(rewardEpochsRequested.includes(496_609));
    assert.ok(rewardEpochsRequested.includes(496_608));
    assert.ok(rewardEpochsRequested.includes(496_605));
    assert.ok(optSnap.validators[0].consecutiveMisses >= 5);
    assert.equal(optSnap.validators[0].liveness, "offline");

    const optFindings = evaluateAlertConditions({
      rules: store.getState().rules,
      beacon: optSnap,
      prometheus: { connected: true },
    });
    assert.ok(optFindings.some((f) => f.key === "beacon:optimistic"));
    assert.ok(optFindings.some((f) => f.key === "missed_attestations:482910"));
    assert.equal(optFindings.some((f) => f.key === "beacon:syncing"), false);

    // Phase 3: EL finished syncing, validator attested in epoch 496,610 (head at 496,612)
    mode = "recovered_online";
    currentNowMs = (genesis + (liveSlot + 32) * 12 + 5) * 1000;
    const onlineSnap = await client.collectSnapshot();
    assert.equal(onlineSnap.node.isOptimistic, false);
    assert.equal(onlineSnap.node.isSyncing, false);
    assert.equal(onlineSnap.validators[0].consecutiveMisses, 0);
    assert.equal(onlineSnap.validators[0].liveness, "online");

    const onlineFindings = evaluateAlertConditions({
      rules: store.getState().rules,
      beacon: onlineSnap,
      prometheus: { connected: true },
    });
    assert.equal(onlineFindings.length, 0);
  });
});
