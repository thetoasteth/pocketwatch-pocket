import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../app/lib/store.js";
import { createBeaconClient, computeEffectiveness, computeWindowEarnings } from "../app/lib/beacon.js";
import { createExecutionClient } from "../app/lib/execution.js";
import { createAlertManager } from "../app/lib/alerts.js";
import { createPrometheusClient } from "../app/lib/prometheus.js";

const genesis = 1606824023;
const epoch = 490_000;
const health = ["/node/syncing", "/node/version", "/finality_checkpoints", "/beacon/genesis", "/config/spec"];

function fixture(t, validatorPerformance = null) {
  const dataDir = mkdtempSync(join(tmpdir(), "pocketwatch-load-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const env = { BEACON_API_URL: "http://mock.invalid:3500", VALIDATOR_INDICES: "42,43" };
  const store = createStore({ dataDir, env });
  const calls = [];
  const node = {
    slot: epoch * 32 + 16,
    lag: 0,
    sync: {},
    live: true,
    prefix: "0x01",
    fail: () => false,
    count: (path) => calls.filter((c) => c.path.includes(path)).length,
    optional: () => calls.filter((c) => !health.some((h) => c.path.endsWith(h))),
    now: () => (genesis + node.slot * 12) * 1000,
  };
  let busy = 0;
  let peak = 0;
  const fetchImpl = async (url, opts = {}) => {
    const { pathname: path, searchParams, hostname } = new URL(url);
    calls.push({ path, hostname, ...opts });
    const head = node.slot - node.lag;
    const ep = Math.floor(head / 32);
    if (path.endsWith("/node/syncing")) {
      return { data: { head_slot: String(head), is_syncing: false, sync_distance: "0", ...node.sync } };
    }
    if (path.endsWith("/node/version")) return { data: { version: "Prysm/v7.4.0" } };
    if (path.endsWith("/finality_checkpoints")) {
      return { data: { current_justified: { epoch: ep - 1 }, finalized: { epoch: ep - 2 } } };
    }
    if (path.endsWith("/genesis")) return { data: { genesis_time: genesis } };
    if (path.endsWith("/config/spec")) return { data: { SLOTS_PER_EPOCH: 32, SECONDS_PER_SLOT: 12, DEPOSIT_CHAIN_ID: 1 } };
    peak = Math.max(peak, ++busy);
    await Promise.resolve();
    busy--;
    if (node.fail(path)) throw new Error("timeout");
    if (path.endsWith("/validators")) {
      return { data: searchParams.getAll("id").filter((id) => Number(id) < 2300000).map((index) => ({
        index, status: "active_ongoing", balance: node.balance || "32010000000",
        validator: { pubkey: "0x" + index.padStart(96, "0"), effective_balance: "32000000000", withdrawal_credentials: node.prefix + "00".repeat(31) },
      })) };
    }
    if (path.endsWith("/sync_committees")) return { data: { validators: ["42"] } };
    if (path.includes("/duties/proposer/")) return { data: node.duties || [{ slot: head - 1, validator_index: "42" }] };
    if (path.includes("/validator/liveness/")) {
      return { data: opts.body.map((index) => ({ index, is_live: node.live })) };
    }
    if (path.includes("/blocks/")) return { data: { message: { slot: head - 1, body: {} } } };
    throw new Error("Unexpected request " + path);
  };
  const client = (options = {}) => createBeaconClient({ store, fetchImpl, validatorPerformance, nowImpl: node.now, ...options });
  return { store, node, calls, client, poll: client().collectSnapshot, peak: () => peak, dataDir, env };
}

test("default mode batches activity and caches duties and committee without any reward replay", async (t) => {
  const { store, node, calls, poll, peak, client } = fixture(t);
  store.recordAttestationEpoch("42", { epoch: epoch - 60, status: "missed" });
  const snap = await poll();
  assert.ok(!("detailedRewards" in snap));
  assert.equal(snap.pollingPaused, false);
  assert.equal(snap.validators[0].liveness, "online");
  assert.equal(snap.validators[0].effectivenessPct, null);
  assert.equal(computeEffectiveness(snap.validators[1].attestations), null);
  assert.equal(snap.proposals[0].status, "proposed");
  assert.deepEqual(snap.syncCommittee.watchedInCommittee, ["42"]);
  const live = calls.find((c) => c.path.includes("/liveness/"));
  assert.equal(live.path, "/eth/v1/validator/liveness/" + (epoch - 1));
  assert.equal(live.method, "POST");
  assert.deepEqual(live.body, ["42", "43"]);
  const validatorReads = node.count("/head/validators");
  for (let i = 0; i < 7; i++) {
    node.slot += 2;
    await poll();
  }
  assert.equal(node.count("/liveness/"), 1);
  assert.equal(node.count("/head/validators"), validatorReads + 2);
  assert.equal(node.count("/blocks/head"), 1, "empty withdrawals should not cause a retry loop");
  assert.equal(node.count("/duties/proposer/"), 1);
  assert.equal(node.count("/sync_committees"), 1);
  assert.equal(peak(), 1);
  node.slot += 50;
  await poll();
  assert.equal(node.count("/duties/proposer/"), 2, "no skipped epoch catch-up");
  assert.equal(node.count("/sync_committees"), 1);
  await client().collectSnapshot();
  assert.equal(node.count("/liveness/"), 2, "saved observations survive a restart");
  assert.equal(node.count("/rewards/"), 0);
});

test("obsolete reward options cannot re-enable Beacon reward requests", async (t) => {
  const { store, node, poll, env, dataDir } = fixture(t);
  assert.throws(() => store.updateSettings({ detailedRewards: true }), /no longer supported/);
  writeFileSync(join(dataDir, "state.json"), JSON.stringify({ detailedRewards: true }));
  const restored = createStore({ dataDir, env });
  assert.ok(!("detailedRewards" in restored.getState()));
  assert.ok(!("detailedRewards" in restored.getSafeSettingsView()));
  store.recordAttestationEpoch("42", { epoch: epoch - 100, status: "missed" });
  await poll();
  node.slot += 35 * 32;
  await poll();
  assert.equal(node.count("/liveness/"), 2);
  assert.equal(node.count("/rewards/"), 0);
});

test("sync, head lag, optimistic execution and offline execution pause all validator and sweep traffic", async (t) => {
  const { store, node, calls, poll } = fixture(t);
  await poll();
  node.slot += 32;
  for (const sync of [{ is_syncing: true }, { is_optimistic: true }, { el_offline: true }, { sync_distance: "20" }, {}]) {
    node.sync = sync;
    node.lag = Object.keys(sync).length ? 0 : 6;
    calls.length = 0;
    const snap = await poll();
    assert.equal(snap.connected, true);
    assert.equal(snap.pollingPaused, true);
    assert.equal(snap.validators[0].liveness, "stale");
    assert.deepEqual(node.optional(), []);
    assert.equal(store.getState().history.balances["42"].length, 1);
  }
  node.lag = 0;
  assert.equal((await poll()).pollingPaused, false);
  assert.equal(node.count("/rewards/"), 0);
});

test("timeouts stop the same poll, suppress retries and increase the shared cooldown", async (t) => {
  const { store, node, calls, poll } = fixture(t);
  node.fail = (path) => path.includes("/liveness/") || path.includes("/blocks/");
  const first = await poll();
  assert.equal(Date.parse(first.cooldownUntil) - node.now(), 60_000);
  assert.equal(node.count("/liveness/"), 1);
  assert.equal(node.count("/blocks/"), 0);
  calls.length = 0;
  node.slot += 4;
  await poll();
  assert.deepEqual(node.optional(), []);
  node.slot += 1;
  const next = await poll();
  assert.equal(node.count("/liveness/"), 0);
  assert.equal(Date.parse(next.cooldownUntil) - node.now(), 120_000);
  calls.length = 0;
  node.slot += 9;
  await poll();
  assert.deepEqual(node.optional(), []);
  node.fail = () => false;
  node.slot += 1;
  assert.equal((await poll()).pollingPaused, false);
  assert.equal(node.count("/liveness/"), 0);
});

test("liveness gaps break streaks and unavailable data cannot resolve an activity alert", async (t) => {
  const { store, node, poll } = fixture(t);
  const alerts = createAlertManager({ store });
  const check = async () => {
    const beacon = await poll();
    const result = await alerts.evaluateAndNotify({ beacon, prometheus: { connected: true } });
    return result.active.find((a) => a.key === "missed_attestations:42");
  };
  node.live = false;
  assert.equal(await check(), undefined);
  node.slot += 64;
  assert.equal(await check(), undefined);
  node.slot += 32;
  assert.match((await check()).title, /No activity/);
  node.sync = { is_syncing: true };
  assert.ok(await check());
  node.sync = {};
  node.slot += 32;
  node.fail = (p) => p.includes("/liveness/");
  assert.ok(await check());
  node.fail = () => false;
  node.slot += 32;
  node.live = true;
  assert.equal(await check(), undefined);
});

test("lightweight daily changes use observed balances and sweeps without inventing reward records", (t) => {
  const { store, node } = fixture(t);
  store.recordBalanceSnapshot("42", { ts: node.now() - 384000, epoch: epoch - 1, balanceGwei: 32010000000 });
  store.recordBalanceSnapshot("42", { ts: node.now(), epoch, balanceGwei: 32000003000 });
  store.recordWithdrawal({ slot: node.slot, epoch, validatorIndex: "42", amountGwei: 10000000 });
  store.recordAttestationEpoch("42", { epoch, livenessOnly: true, status: "live" });
  const today = store.getDailyAttestationRewards(["42"], { nowMs: node.now(), genesisTime: genesis }).at(-1);
  assert.equal(today.balanceChangeGwei, 3000);
  assert.equal(today.epochs, 0);
});

test("lightweight activity waits for inclusion and skips late checks near a rollover", async (t) => {
  const { node, poll } = fixture(t);
  node.slot = epoch * 32;
  assert.equal((await poll()).validators[0].liveness, "unknown");
  node.slot += 31;
  assert.equal((await poll()).validators[0].liveness, "unknown");
  assert.equal(node.count("/liveness/"), 0);
  node.slot += 17;
  assert.equal((await poll()).validators[0].liveness, "online");
  assert.equal(node.count("/liveness/" + epoch), 1);
  assert.equal(node.count("/rewards/"), 0);
});

test("ineligible validators skip registry sampling and a URL change refreshes duty caches", async (t) => {
  const { store, node, calls, poll } = fixture(t);
  node.prefix = "0x02";
  await poll();
  assert.equal(node.count("/head/validators"), 1);
  assert.equal(node.count("/blocks/head"), 0);
  store.updateSettings({ beaconApiUrl: "http://other.invalid:3500" });
  calls.length = 0;
  await poll();
  assert.equal(node.count("/sync_committees"), 1);
  assert.equal(node.count("/duties/proposer/"), 1);
  assert.ok(calls.every((c) => c.hostname === "other.invalid"));
});

test("committee is refreshed at the period boundary without looking up past proposer duties", async (t) => {
  const { node, poll } = fixture(t);
  const boundary = (Math.floor(epoch / 256) + 1) * 256;
  node.slot = boundary * 32 - 3;
  await poll();
  node.slot += 4;
  await poll();
  assert.equal(node.count("/sync_committees"), 2);
  assert.equal(node.count("/duties/proposer/" + (boundary - 1)), 1);
  assert.equal(node.count("/duties/proposer/" + boundary), 1);
});

const key42 = "0x" + "42".padStart(96, "0");
const key43 = "0x" + "43".padStart(96, "0");
const boundary = genesis + epoch * 384;
const clock = { epoch, genesisTime: genesis, slotsPerEpoch: 32, secondsPerSlot: 12 };

function metrics(key, end = boundary, votes = [1, 1, 0]) {
  const values = {
    validator_balance: ["32", "32.000010000", "32.000010000", "32.000017001"],
    validator_correctly_voted_source: [1, 1, 1, votes[0]],
    validator_correctly_voted_target: [1, 1, 1, votes[1]],
    validator_correctly_voted_head: [1, 1, 1, votes[2]],
  };
  return Object.entries(values).map(([name, series]) => ({
    metric: { job: "validator", instance: "vc:8081", pubkey: key, __name__: name },
    values: [-414, -354, -30, 30].map((offset, i) => [end + offset, String(series[i])]),
  }));
}

function prometheusFixture(rows) {
  const queries = [];
  const { validatorPerformance } = createPrometheusClient({
    fetchImpl: async (url) => {
      queries.push(new URL(url));
      return { status: "success", data: { resultType: "matrix", result: rows } };
    },
  });
  return { queries, validatorPerformance };
}

test("Prysm vote reports replace provisional activity and use no liveness or reward calls", async (t) => {
  const { queries, validatorPerformance } = prometheusFixture([
    ...metrics(key42), ...metrics(key43, boundary, [1, 1, 1]),
  ]);
  const { node, store, poll } = fixture(t, validatorPerformance);
  store.recordAttestationEpoch("42", { epoch: epoch - 2, livenessOnly: true, status: "inactive" });
  node.slot = epoch * 32 + 1;
  await poll();
  assert.equal(queries.length, 0);
  node.slot += 15;
  const snap = await poll();
  await poll();
  assert.equal(queries.length, 1);
  assert.equal(queries[0].hostname, "prometheus");
  assert.equal(queries[0].pathname, "/api/v1/query");
  assert.equal(queries[0].searchParams.get("time"), String(boundary + 60));
  const expr = queries[0].searchParams.get("query");
  assert.ok(expr.includes('job="validator"') && expr.includes(key42) && expr.includes(key43));
  assert.match(expr, /validator_correctly_voted_target/);
  assert.equal(node.count("/liveness/"), 0);
  assert.equal(node.count("/rewards/"), 0);
  const [a, b] = snap.validators;
  assert.equal(a.effectivenessPct, 74.1);
  assert.equal(a.participationSource, "prometheus");
  assert.equal(a.voteEpochCount, 1);
  assert.equal(a.attestations.length, 1);
  assert.equal(a.attestations[0].epoch, epoch - 2);
  assert.equal(a.attestations[0].status, "suboptimal");
  assert.equal(a.attestations[0].balanceDeltaGwei, 7001);
  assert.equal(a.attestations[0].rewardGwei, undefined);
  assert.equal(b.effectivenessPct, 100);
  const day = store.getDailyAttestationRewards(["42", "43"], { genesisTime: genesis, nowMs: node.now() })
    .find((d) => d.voteCount);
  assert.equal(day.voteCount, 2);
  assert.equal(day.voteFractionSum, 1 + 40 / 54);
  assert.equal(day.epochs, 0);
  assert.equal(day.rewardGwei, 0);
  assert.equal(store.getAttestationHistory("42").records[0].headHit, false);
  node.slot += 32;
  const stale = await poll();
  assert.equal(stale.validators[0].effectivenessPct, null);
  assert.equal(stale.validators[0].participationSource, "liveness");
});

test("incomplete or stale metrics fall back only for the affected keys and never fabricate deltas", async (t) => {
  const a = metrics(key42);
  a.forEach((s) => s.values.splice(0, 2));
  const { validatorPerformance } = prometheusFixture([...a, ...metrics(key43).slice(0, 3)]);
  const { calls, poll } = fixture(t, validatorPerformance);
  const snap = await poll();
  assert.deepEqual(calls.find((c) => c.path.includes("/liveness/")).body, ["43"]);
  assert.equal(snap.validators[0].attestations[0].balanceDeltaGwei, null);
  assert.equal(snap.validators[0].effectivenessPct, 74.1);
  assert.equal(snap.validators[1].effectivenessPct, null);
});

test("reject ambiguous targets, malformed gauges, unchanged reports and unsynchronized scrapes", async () => {
  for (const change of [
    (rows) => { rows[2].metric.instance = "other:8081"; },
    (rows) => { rows.push(rows[1]); },
    (rows) => { rows[0].values[3][1] = "NaN"; },
    (rows) => { rows[1].values[3][1] = "2"; },
    (rows) => { rows[3].values[3][0]--; },
    (rows) => { for (const row of rows) row.values[3][1] = row.values[2][1]; },
  ]) {
    const rows = metrics(key42);
    change(rows);
    const { validatorPerformance } = prometheusFixture(rows);
    assert.equal((await validatorPerformance([key42], clock)).size, 0);
  }
});

test("Prometheus outage falls back to activity alone without querying Beacon rewards", async (t) => {
  const { node, poll } = fixture(t, async () => { throw new Error("Prometheus unavailable"); });
  const snap = await poll();
  assert.equal(snap.connected, true);
  assert.equal(node.count("/liveness/"), 1);
  assert.equal(node.count("/rewards/"), 0);
  assert.equal(snap.validators[0].effectivenessPct, null);
});

function gauge(job, name, value, ts, labels = {}) {
  return { metric: { job, instance: job + ":8080", __name__: name, ...labels }, values: [[ts, String(value)]] };
}

test("fresh Prysm scrapes replace finality, version and committee, while cached balances retain their observation time", async (t) => {
  const { node, client, store } = fixture(t);
  node.prefix = "0x02";
  let offset = 0;
  let differentEpoch = false;
  const queries = [];
  const prom = createPrometheusClient({
    nowImpl: node.now,
    fetchImpl: async (url) => {
      const expr = new URL(url).searchParams.get("query");
      queries.push(expr);
      const ts = node.now() / 1000 + offset;
      const result = expr.includes("validator_in_sync_committee") ? [
        gauge("validator", "up", 1, ts),
        gauge("validator", "validator_in_sync_committee", 0, ts, { pubkey: key42 }),
        gauge("validator", "validator_in_sync_committee", 1, ts, { pubkey: key43 }),
      ] : [
        gauge("consensus", "up", 1, ts),
        gauge("consensus", "beacon_head_slot", node.slot - 1, ts),
        gauge("consensus", "head_finalized_epoch", epoch - 2, ts),
        gauge("consensus", "beacon_finalized_epoch", epoch - (differentEpoch ? 3 : 2), ts),
        gauge("consensus", "beacon_current_justified_epoch", epoch - 1, ts),
        gauge("consensus", "prysm_version", 1, ts, { version: "v7.4.0" }),
      ];
      return { status: "success", data: { resultType: "matrix", result } };
    },
  });
  const poll = client({ beaconSignals: prom.beaconSignals, validatorCommittee: prom.validatorCommittee }).collectSnapshot;
  const first = await poll();
  assert.equal(first.node.version, "v7.4.0");
  assert.equal(first.finality.source, "prometheus");
  assert.deepEqual(first.syncCommittee.watchedInCommittee, ["43"]);
  assert.ok(queries.some((q) => q.includes(key42) && q.includes(key43)));
  node.slot += 4;
  const cached = await poll();
  assert.equal(cached.balancesAsOf, first.balancesAsOf);
  assert.equal(store.getState().history.balances["42"][0].ts, Date.parse(first.balancesAsOf));
  for (const path of ["/node/version", "/finality_checkpoints", "/sync_committees"]) assert.equal(node.count(path), 0);
  assert.equal(node.count("/head/validators"), 1);
  assert.equal(node.count("/node/syncing"), 2);
  node.slot++;
  differentEpoch = true;
  assert.equal((await poll()).finality.source, "beacon");
  assert.equal(node.count("/head/validators"), 2);
  differentEpoch = false;
  offset = -60;
  store.addValidator("44");
  assert.equal((await poll()).finality.source, "beacon");
  assert.equal(node.count("/head/validators"), 3);
  assert.equal(node.count("/sync_committees"), 1);
  assert.equal(node.count("/node/version"), 1);
});

test("host and RSS pressure block optional traffic even during a metrics outage until sustained recovery", async (t) => {
  const { node, calls, client, store } = fixture(t, async ([key], clock) =>
    new Map([[key, { epoch: clock.epoch - 2, sourceHit: true, targetHit: true, headHit: true }]]));
  const gib = 1024 ** 3;
  let rss = 8;
  let free = 12;
  let offline = false;
  const prom = createPrometheusClient({
    nowImpl: node.now,
    fetchImpl: async () => {
      if (offline) throw new Error("no scrape");
      const ts = node.now() / 1000;
      return { status: "success", data: { result: [
        gauge("consensus", "up", 1, ts),
        gauge("consensus", "process_resident_memory_bytes", rss * gib, ts),
        gauge("node_exporter", "up", 1, ts),
        gauge("node_exporter", "node_memory_MemTotal_bytes", 32 * gib, ts),
        gauge("node_exporter", "node_memory_MemAvailable_bytes", free * gib, ts),
      ] } };
    },
  });
  const poll = client({ beaconSignals: prom.beaconSignals }).collectSnapshot;
  assert.equal((await poll()).pollingPaused, false);
  calls.length = 0;
  rss = 17;
  node.slot += 32;
  const paused = await poll();
  assert.equal(paused.memoryPressure, "consensus");
  assert.equal(paused.validators[0].liveness, "stale");
  assert.equal(paused.finality, null);
  const localVote = store.getState().history.attestations["42"].at(-1);
  assert.equal(localVote.epoch, epoch - 1);
  assert.equal(localVote.voteSource, "prometheus");
  rss = 13;
  free = 2;
  assert.equal((await poll()).memoryPressure, "host");
  offline = true;
  node.slot += 6;
  assert.equal((await poll()).pollingPaused, true);
  offline = false;
  free = 4;
  assert.equal((await poll()).memoryPressure, "host");
  free = 8;
  assert.equal((await poll()).memoryPressure, "recovering");
  for (let i = 0; i < 4; i++) {
    node.slot++;
    assert.equal((await poll()).pollingPaused, true);
  }
  assert.ok(calls.every((c) => c.path.endsWith("/node/syncing")));
  node.slot++;
  assert.equal((await poll()).pollingPaused, false);
  assert.ok(node.optional().length);
});

const hex = (n) => "0x" + n.toString(16);
const hash = (n) => "0x" + n.toString(16).padStart(64, "0");
const withdrawal = (index, validator, amount) => ({
  index: hex(index), validatorIndex: hex(validator), amount: hex(amount), address: "0x" + "ab".repeat(20),
});

function executionFixture(node) {
  const blocks = new Map();
  const calls = [];
  let latest = 0;
  const add = (number, slot, withdrawals = []) => {
    latest = number;
    blocks.set(number, {
      number: hex(number), hash: hash(number), parentHash: hash(number - 1),
      timestamp: hex(genesis + slot * 12), withdrawals,
    });
  };
  const execution = createExecutionClient({
    getUrl: () => "http://local.invalid:8545",
    fetchImpl: async (url, opts) => {
      const { method, params } = JSON.parse(opts.body);
      calls.push({ method, params });
      const result = method === "eth_chainId" ? hex(node.chainId ?? 1)
        : blocks.get(params[0] === "latest" ? latest : Number(params[0]));
      return Response.json({ result });
    },
  });
  return { execution, add, blocks, calls };
}

test("execution RPC supplies the sweep cursor and exact withdrawals across missed slots and cached polls", async (t) => {
  const { node, client, store } = fixture(t);
  node.duties = [];
  const { execution, add, calls } = executionFixture(node);
  const poll = client({ execution }).collectSnapshot;
  const start = node.slot;
  add(100, start, [withdrawal(80, 1000000, 10000)]);
  const snap = await poll();
  assert.equal(snap.withdrawalSweep.cursorValidatorIndex, 1000000);
  node.slot += 2;
  await poll();
  add(101, start + 1, [withdrawal(81, 42, 9000000), withdrawal(82, 42, 1000000)]);
  add(102, start + 3);
  add(103, start + 5);
  node.slot = start + 5;
  node.balance = "32000000000";
  const found = await poll();
  assert.equal(node.count("/blocks/"), 0);
  assert.deepEqual(calls.filter((c) => c.method === "eth_getBlockByNumber").map((c) => c.params),
    [["latest", false], ["latest", false], [hex(102), false], [hex(101), false]]);
  assert.deepEqual(found.withdrawals.map((w) => w.amountGwei).sort((a, b) => a - b), [1000000, 9000000]);
  const w = found.withdrawals[0];
  assert.equal(w.slot, start + 1);
  assert.equal(w.validatorIndex, "42");
  assert.equal(w.address, "0x" + "ab".repeat(20));
  assert.equal(Date.parse(w.timestamp), (genesis + (start + 1) * 12) * 1000);
  store.recordWithdrawal({ ...w });
  assert.equal(found.withdrawals.length, 2);
});

test("wrong-chain, stale, malformed or disconnected execution blocks fall back without partial records", async (t) => {
  for (const mode of ["network", "lag", "amount", "parent", "missing"]) {
    const { node, client } = fixture(t);
    node.duties = [];
    const { execution, add, blocks } = executionFixture(node);
    const poll = client({ execution }).collectSnapshot;
    add(100, node.slot);
    await poll();
    node.slot += 5;
    node.balance = "32000000000";
    for (let i = 101; i <= 105; i++) add(i, node.slot - 105 + i);
    blocks.get(105).withdrawals = [withdrawal(81, 42, 10000000)];
    if (mode === "network") node.chainId = 100;
    if (mode === "lag") blocks.get(105).timestamp = hex(genesis + (node.slot - 1) * 12);
    if (mode === "amount") blocks.get(105).withdrawals[0].amount = "0xffffffffffffffff";
    if (mode === "parent") blocks.get(104).hash = hash(987);
    if (mode === "missing") blocks.delete(103);
    const snap = await poll();
    assert.equal(snap.withdrawals.length, 0, mode);
    assert.equal(node.count("/blocks/"), 5, mode);
  }
});

test("near sweeps refresh balances sooner and never send a duplicate request on manual refresh", async (t) => {
  const { node, client } = fixture(t);
  node.duties = [];
  const { execution, add } = executionFixture(node);
  add(100, node.slot, [withdrawal(80, 31, 100000)]);
  const poll = client({ execution }).collectSnapshot;
  const first = await poll();
  assert.ok(first.withdrawalSweep.nextWatchedSweep.etaSeconds < 1800);
  node.slot += 2;
  const second = await poll();
  assert.notEqual(second.balancesAsOf, first.balancesAsOf);
  const reads = node.count("/head/validators");
  assert.equal((await poll()).balancesAsOf, second.balancesAsOf);
  assert.equal(node.count("/head/validators"), reads);
});

test("balance windows include withdrawals after the last sample of the previous epoch exactly once", () => {
  const slot = epoch * 32;
  const balances = [
    { ts: 1000, epoch: epoch - 1, slot: slot - 3, balanceGwei: 32010000000 },
    { ts: 61000, epoch, slot: slot + 2, balanceGwei: 32000007000 },
  ];
  const withdrawals = [slot - 3, slot - 1, slot + 3].map((s) => ({
    epoch: Math.floor(s / 32), slot: s, amountGwei: 10000000,
  }));
  assert.equal(computeWindowEarnings(balances, 0, 32000000000, withdrawals).earnedGwei, 7000);
});

function syncMetrics(node) {
  const mock = { lag: 0, age: 0, change: () => {} };
  const prom = createPrometheusClient({
    nowImpl: node.now,
    fetchImpl: async (url) => {
      const expr = new URL(url).searchParams.get("query");
      const ts = node.now() / 1000 - mock.age;
      const slot = node.slot - mock.lag;
      const ep = Math.floor(slot / 32);
      const data = {
        up: [1, 1],
        beacon_head_slot: [slot - 1, slot],
        beacon_clock_time_slot: [slot - 1, slot],
        head_finalized_epoch: [ep - 2, ep - 2],
        beacon_finalized_epoch: [ep - 2, ep - 2],
        beacon_current_justified_epoch: [ep - 1, ep - 1],
        forkchoice_updated_valid_node_count: [slot - 10, slot - 9],
        forkchoice_updated_invalid_node_count: [0, 0],
        forkchoice_updated_optimistic_node_count: [7, 7],
        new_payload_invalid_node_count: [0, 0],
        new_payload_optimistic_node_count: [2, 2],
      };
      mock.change(data);
      const names = new RegExp("^(" + expr.match(/__name__=~"([^"]+)"/)[1] + ")$");
      const result = Object.entries(data).filter(([name]) => names.test(name)).map(([name, [a, b]]) => {
        const row = gauge("consensus", name, b, ts);
        row.values.unshift([ts - 15, String(a)]);
        return row;
      });
      return { status: "success", data: { resultType: "matrix", result } };
    },
  });
  mock.beaconSignals = prom.beaconSignals;
  return mock;
}

test("healthy Prysm metrics replace scheduled sync REST checks after one baseline per URL", async (t) => {
  const { node, client, store } = fixture(t);
  const metrics = syncMetrics(node);
  const poll = client({ beaconSignals: metrics.beaconSignals }).collectSnapshot;
  assert.equal((await poll()).node.syncSource, "beacon");
  for (let i = 0; i < 240; i++) {
    node.slot += i % 4 === 3 ? 2 : 1;
    const snap = await poll();
    assert.equal(snap.node.syncSource, "prometheus");
    assert.equal(snap.node.headSlot, node.slot);
    assert.equal(snap.node.reportedIsSyncing, null);
    assert.equal(snap.node.isOptimistic, null);
    assert.equal(snap.node.elOffline, null);
    assert.equal(snap.pollingPaused, false);
  }
  assert.equal(node.count("/node/syncing"), 1);
  assert.equal(node.count("/finality_checkpoints"), 0);
  store.updateSettings({ beaconApiUrl: "http://other.invalid:3500" });
  assert.equal((await poll()).node.syncSource, "beacon");
  assert.equal(node.count("/node/syncing"), 2);
});

test("incomplete or suspect sync metrics force direct verification and a fault requires direct recovery", async (t) => {
  const { node, client } = fixture(t);
  const metrics = syncMetrics(node);
  const poll = client({ beaconSignals: metrics.beaconSignals }).collectSnapshot;
  await poll();
  for (const change of [
    (s) => { s.up[1] = 0; },
    (s) => { s.beacon_head_slot[0] = s.beacon_head_slot[1]; },
    (s) => { s.beacon_clock_time_slot[1] += 5; },
    (s) => { s.beacon_head_slot[1] += 1; },
    (s) => { s.forkchoice_updated_valid_node_count[1] = 0; },
    (s) => { s.new_payload_optimistic_node_count[1]++; },
    (s) => { s.forkchoice_updated_invalid_node_count[1]++; },
    (s) => { delete s.new_payload_invalid_node_count; },
    (s) => { s.beacon_syncing = [0, 1]; },
    (s) => { s.head_finalized_epoch[1]--; },
  ]) {
    metrics.change = change;
    node.slot++;
    assert.equal((await poll()).node.syncSource, "beacon");
  }
  metrics.change = () => {};
  metrics.age = 36;
  assert.equal((await poll()).node.syncSource, "beacon");
  metrics.age = 0;
  node.slot += 5;
  metrics.lag = 4;
  node.sync = { is_optimistic: true };
  const fault = await poll();
  assert.equal(fault.node.isOptimistic, true);
  assert.equal(fault.pollingPaused, true);
  metrics.lag = 0;
  node.sync = { el_offline: true };
  const stillFaulty = await poll();
  assert.equal(stillFaulty.node.syncSource, "beacon");
  assert.equal(stillFaulty.node.elOffline, true);
  assert.equal(stillFaulty.pollingPaused, true);
  node.sync = {};
  assert.equal((await poll()).node.syncSource, "beacon");
  node.slot++;
  assert.equal((await poll()).node.syncSource, "prometheus");
});

test("a withdrawal newer than the Prometheus head remains visible without Beacon block downloads", async (t) => {
  const { node, client } = fixture(t);
  node.duties = [];
  const metrics = syncMetrics(node);
  const { execution, add } = executionFixture(node);
  const poll = client({ execution, beaconSignals: metrics.beaconSignals }).collectSnapshot;
  add(100, node.slot);
  await poll();
  for (let i = 1; i <= 4; i++) add(100 + i, node.slot + i);
  node.slot += 5;
  add(105, node.slot, [withdrawal(80, 42, 10000000)]);
  metrics.lag = 1;
  node.balance = "32000000000";
  const snap = await poll();
  assert.equal(snap.node.syncSource, "prometheus");
  assert.equal(snap.node.headSlot, node.slot - 1);
  assert.equal(snap.withdrawals[0].slot, node.slot);
  assert.equal(node.count("/node/syncing"), 1);
  assert.equal(node.count("/blocks/"), 0);
});
