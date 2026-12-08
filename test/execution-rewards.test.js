import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Readable, Writable } from "node:stream";
import { createStore, validateExecutionRpcUrl } from "../app/lib/store.js";
import { createApp } from "../app/server.js";
import { createBeaconClient, extractExecutionBlockInfo } from "../app/lib/beacon.js";
import {
  createExecutionClient,
  computeExecutionReward,
  decodeExtraData,
  isAllowedExecutionMethod,
} from "../app/lib/execution.js";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocketwatch-exec-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

const GWEI = 1_000_000_000n;
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const PROPOSER_FEE_RECIPIENT = "0x71c7656ec7ab88b098defb751b7401b5f6d8976f";
const BUILDER = "0x95222290dd7278aa3ddd389cc1e1d165cc4bafe5";

test("execution RPC URL validation refuses the Engine API and JWT-looking URLs", () => {
  assert.equal(validateExecutionRpcUrl("http://100.64.0.10:8545/"), "http://100.64.0.10:8545");
  assert.equal(validateExecutionRpcUrl(""), "");
  assert.throws(() => validateExecutionRpcUrl("http://100.64.0.10:8551"), /Engine API/);
  assert.throws(() => validateExecutionRpcUrl("http://node:8545/jwt.hex"), /JWT/);
  assert.throws(() => validateExecutionRpcUrl("ftp://node:8545"), /http/);
  assert.throws(() => validateExecutionRpcUrl("http://user:pw@node:8545"), /credentials/);
});

test("execution client only sends allow-listed read-only methods", async () => {
  assert.equal(isAllowedExecutionMethod("eth_getBlockByNumber"), true);
  assert.equal(isAllowedExecutionMethod("eth_sendRawTransaction"), false);
  assert.equal(isAllowedExecutionMethod("admin_peers"), false);
  assert.equal(isAllowedExecutionMethod("debug_traceTransaction"), false);

  const sent = [];
  const client = createExecutionClient({
    getUrl: () => "http://node:8545",
    fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(init.body).method);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }), { status: 200 });
    },
  });
  await assert.rejects(() => client.call("eth_sendRawTransaction", ["0x00"]), /not allowed/);
  await assert.rejects(() => client.call("personal_unlockAccount", []), /not allowed/);
  assert.equal(await client.getChainId(), 1);
  assert.deepEqual(sent, ["eth_chainId"]);

  const unconfigured = createExecutionClient({ getUrl: () => "" });
  assert.equal(unconfigured.isConfigured(), false);
  await assert.rejects(() => unconfigured.getChainId(), /not configured/);
});

test("execution rewards: priority fees for local blocks and builder payment for MEV-Boost blocks", () => {
  assert.equal(decodeExtraData("0x6265617665726275696c642e6f7267"), "beaverbuild.org");
  assert.equal(decodeExtraData("0xd883010e06846765746888676f312e32322e34856c696e7578"), "");

  const baseFee = 10n * GWEI;
  const local = computeExecutionReward(
    { miner: PROPOSER_FEE_RECIPIENT, baseFeePerGas: hex(baseFee), transactions: [{ from: "0xaaa", to: "0xbbb", value: "0x0" }] },
    [
      { gasUsed: hex(21_000), effectiveGasPrice: hex(baseFee + 2n * GWEI) }, // 2 gwei tip
      { gasUsed: hex(100_000), effectiveGasPrice: hex(baseFee + 1n * GWEI) }, // 1 gwei tip
      { gasUsed: hex(50_000), effectiveGasPrice: hex(baseFee) }, // no tip
    ],
  );
  assert.equal(local.elKind, "local");
  assert.equal(local.elRewardGwei, 21_000 * 2 + 100_000 * 1);
  assert.equal(local.paidTo, PROPOSER_FEE_RECIPIENT);

  const mev = computeExecutionReward(
    {
      miner: BUILDER,
      baseFeePerGas: hex(baseFee),
      extraData: "0x6265617665726275696c642e6f7267",
      transactions: [
        { from: "0xaaa", to: "0xbbb", value: "0x0" },
        { from: BUILDER, to: PROPOSER_FEE_RECIPIENT, value: hex(61_840_000n * GWEI) },
      ],
    },
    [],
  );
  assert.equal(mev.elKind, "mev-boost");
  assert.equal(mev.elRewardGwei, 61_840_000);
  assert.equal(mev.builder, "beaverbuild.org");
  assert.equal(mev.paidTo, PROPOSER_FEE_RECIPIENT);
});

test("beacon client records exact proposal, sync committee, and execution rewards", async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dataDir: dir,
      env: {
        BEACON_API_URL: "http://100.64.0.10:5052",
        VALIDATOR_INDICES: "482910",
        EXECUTION_RPC_URL: "http://100.64.0.10:8545/v3/super-secret-rpc-token",
      },
    });
    const headSlot = 9_600_100;
    const proposalSlot = 9_600_099;
    const blockHash = "0x" + "ab".repeat(32);
    const syncSlotsQueried = [];

    const mockBeacon = async (url, opts = {}) => {
      const p = new URL(url).pathname;
      if (p === "/eth/v1/node/syncing") return { data: { head_slot: String(headSlot), sync_distance: "0", is_syncing: false } };
      if (p === "/eth/v1/node/version") return { data: { version: "Lighthouse/v7.0.0" } };
      if (p === "/eth/v1/beacon/states/head/finality_checkpoints") {
        return { data: { current_justified: { epoch: "300002" }, finalized: { epoch: "300001" } } };
      }
      if (p === "/eth/v1/beacon/genesis") return { data: { genesis_time: "1606824023" } };
      if (p === "/eth/v1/beacon/states/head/validators") {
        return {
          data: [
            {
              index: "482910",
              balance: "32050000000",
              status: "active_ongoing",
              validator: {
                pubkey: "0x" + "11".repeat(48),
                withdrawal_credentials: "0x01000000000000000000000071c7656ec7ab88b098defb751b7401b5f6d8976f",
                effective_balance: "32000000000",
                slashed: false,
                activation_epoch: "100000",
              },
            },
          ],
        };
      }
      if (p === "/eth/v1/beacon/states/head/sync_committees") return { data: { validators: ["482910"] } };
      if (p.startsWith("/eth/v1/validator/duties/proposer/")) {
        return { data: [{ slot: String(proposalSlot), validator_index: "482910" }] };
      }
      if (p === `/eth/v2/beacon/blocks/${proposalSlot}`) {
        return {
          data: {
            message: {
              slot: String(proposalSlot),
              body: {
                execution_payload: {
                  block_number: "21400118",
                  block_hash: blockHash,
                  fee_recipient: BUILDER,
                  withdrawals: [],
                },
              },
            },
          },
        };
      }
      if (p === `/eth/v1/beacon/rewards/blocks/${proposalSlot}`) {
        return { data: { proposer_index: "482910", total: "35210000", attestations: "33000000", sync_aggregate: "2210000" } };
      }
      if (p.startsWith("/eth/v1/beacon/rewards/sync_committee/") && opts.method === "POST") {
        syncSlotsQueried.push(Number(p.split("/").pop()));
        assert.deepEqual(opts.body, ["482910"]);
        return { data: [{ validator_index: "482910", reward: "10500" }] };
      }
      if (p.startsWith("/eth/v1/beacon/rewards/attestations/")) return { data: { total_rewards: [] } };
      throw new Error(`Unexpected mock URL ${p}`);
    };

    const rpcCalls = [];
    const mockExecutionFetch = async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      rpcCalls.push(method);
      let result;
      if (method === "eth_getBlockByNumber") {
        assert.equal(params[0], hex(21_400_118));
        result = {
          hash: blockHash,
          miner: BUILDER,
          baseFeePerGas: hex(8n * GWEI),
          extraData: "0x6265617665726275696c642e6f7267",
          transactions: [
            { hash: "0x01", from: "0xaaa", to: "0xbbb", value: "0x0" },
            { hash: "0x02", from: BUILDER, to: PROPOSER_FEE_RECIPIENT, value: hex(61_840_000n * GWEI) },
          ],
        };
      } else {
        throw new Error(`unexpected RPC ${method}`);
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
    };

    const execution = createExecutionClient({
      getUrl: () => store.getEffectiveExecutionRpcUrl(),
      fetchImpl: mockExecutionFetch,
    });
    const client = createBeaconClient({ store, fetchImpl: mockBeacon, execution });
    const snap = await client.collectSnapshot();

    const proposal = snap.proposals.find((p) => p.slot === proposalSlot);
    assert.equal(proposal.status, "proposed");
    assert.equal(proposal.blockNumber, 21_400_118);
    assert.equal(proposal.feeRecipient, BUILDER);
    assert.equal(proposal.clRewardGwei, 35_210_000);
    assert.equal(proposal.elRewardGwei, 61_840_000);
    assert.equal(proposal.elKind, "mev-boost");
    assert.equal(proposal.builder, "beaverbuild.org");
    // MEV-Boost payment is read from the block itself, so receipts are never requested.
    assert.deepEqual(rpcCalls, ["eth_getBlockByNumber"]);

    // Sync committee reward for the slot just behind head was recorded (with slot dedupe).
    assert.deepEqual(syncSlotsQueried, [headSlot - 1]);
    const syncEpoch = Math.floor((headSlot - 1) / 32);
    assert.deepEqual(store.getState().history.syncRewards["482910"], [
      { epoch: syncEpoch, rewardGwei: 10_500, lastSlot: headSlot - 1 },
    ]);
    // Replaying the same slot after a restart must not double-count it.
    store.recordSyncReward("482910", syncEpoch, 10_500, headSlot - 1);
    assert.equal(store.getState().history.syncRewards["482910"][0].rewardGwei, 10_500);

    // Settings expose only a masked preview of the RPC URL (never the raw URL or secret path).
    const view = store.getSafeSettingsView();
    assert.equal(view.executionRpcConfigured, true);
    assert.equal(view.executionRpcFromEnv, true);
    assert.ok(!("executionRpcUrl" in view));
    assert.ok(!JSON.stringify(view).includes("super-secret-rpc-token"));
    assert.match(view.executionRpcPreview, /^http:\/\/100\.64\.0\.10:8545\/.*••••$/);

    assert.deepEqual(extractExecutionBlockInfo({ data: { message: { body: {} } } }), {});
  });
});

test("execution client falls back to per-transaction receipts when eth_getBlockReceipts is unsupported", async () => {
  const baseFee = 10n * GWEI;
  const blockHash = "0x" + "cd".repeat(32);
  const methods = [];
  const client = createExecutionClient({
    getUrl: () => "http://node:8545",
    fetchImpl: async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      methods.push(method);
      if (method === "eth_getBlockByNumber") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              hash: blockHash,
              miner: PROPOSER_FEE_RECIPIENT,
              baseFeePerGas: hex(baseFee),
              transactions: [
                { hash: "0xtx1", from: "0x1", to: "0x2", value: "0x0" },
                { hash: "0xtx2", from: "0x3", to: "0x4", value: "0x0" },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (method === "eth_getBlockReceipts") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Method not found" } }),
          { status: 200 },
        );
      }
      if (method === "eth_getTransactionReceipt") {
        const tip = params[0] === "0xtx1" ? 3n * GWEI : 1n * GWEI;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            result: { gasUsed: hex(21_000), effectiveGasPrice: hex(baseFee + tip) },
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  const reward = await client.getProposalExecutionReward(21_400_119, { expectedHash: blockHash });
  assert.equal(reward.elKind, "local");
  assert.equal(reward.elRewardGwei, 21_000 * 4);
  assert.deepEqual(methods, [
    "eth_getBlockByNumber",
    "eth_getBlockReceipts",
    "eth_getTransactionReceipt",
    "eth_getTransactionReceipt",
  ]);

  await assert.rejects(
    () => client.getProposalExecutionReward(21_400_119, { expectedHash: "0x" + "00".repeat(32) }),
    /hash does not match/,
  );
});

test("HTTP settings and /api/execution/status validate, mask, and test execution RPC", async () => {
  const invoke = (app, { method = "GET", url = "/", headers = {}, body = null } = {}) =>
    new Promise((resolve) => {
      const buf = body === null ? Buffer.alloc(0) : Buffer.from(body, "utf8");
      const req = Readable.from(buf.length ? [buf] : []);
      req.method = method;
      req.url = url;
      req.headers = { host: "127.0.0.1:8080", ...headers };
      req.socket = { remoteAddress: "127.0.0.1" };
      const chunks = [];
      let status = 200;
      const res = new Writable({
        write(c, _e, cb) {
          chunks.push(c);
          cb();
        },
      });
      res.writeHead = (code) => {
        status = code;
        return res;
      };
      res.on("finish", () => resolve({ status, json: () => JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      app.handleRequest(req, res);
    });

  await withTempDir(async (dir) => {
    const app = createApp({
      dataDir: dir,
      pollIntervalMs: 0,
      executionFetchImpl: async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }), { status: 200 }),
    });

    const unconf = await invoke(app, { url: "/api/execution/status" });
    assert.equal(unconf.status, 200);
    assert.equal(unconf.json().configured, false);

    const rejected = await invoke(app, {
      method: "PUT",
      url: "/api/settings",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ executionRpcUrl: "http://100.64.0.10:8551" }),
    });
    assert.equal(rejected.status, 400);
    assert.match(rejected.json().error, /Engine API/);

    const saved = await invoke(app, {
      method: "PUT",
      url: "/api/settings",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ executionRpcUrl: "http://100.64.0.10:8545/secret-key" }),
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json().executionRpcConfigured, true);
    assert.ok(!JSON.stringify(saved.json()).includes("secret-key"));

    const ok = await invoke(app, { url: "/api/execution/status" });
    assert.equal(ok.status, 200);
    assert.equal(ok.json().ok, true);
    assert.equal(ok.json().chainId, 1);

    const cleared = await invoke(app, {
      method: "PUT",
      url: "/api/settings",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ executionRpcUrl: "" }),
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json().executionRpcConfigured, false);
  });
});
