import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const RENDER_SCRIPT = path.join(ROOT, "prometheus", "render-config.sh");

function runRender(envOverrides = {}, args = []) {
  const cleanEnv = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    ...envOverrides,
  };
  return spawnSync("/bin/sh", [RENDER_SCRIPT, ...args], {
    env: cleanEnv,
    encoding: "utf8",
  });
}

/**
 * Strict parser for the Prometheus YAML structure produced by render-config.sh.
 * Verifies exact YAML indentation, quoting, keys, and scalar values without
 * requiring third-party npm packages.
 */
function parsePrometheusYaml(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const result = { global: {}, scrape_configs: [] };

  let section = null;
  let currentJob = null;
  let inStaticConfigs = false;
  let currentStatic = null;
  let inTargets = false;
  let inLabels = false;

  const unquote = (raw) => {
    const trimmed = raw.trim();
    if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
      const inner = trimmed.slice(1, -1);
      assert.ok(!inner.includes("'"), `Unescaped single quote inside YAML string: ${trimmed}`);
      return inner;
    }
    return trimmed;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    assert.ok(!line.includes("\t"), `YAML must not contain tabs (line ${i + 1})`);

    if (line === "global:") {
      section = "global";
      continue;
    }
    if (line === "scrape_configs:") {
      section = "scrape_configs";
      continue;
    }

    if (section === "global") {
      const m = line.match(/^  ([a-z_]+):\s+(.+)$/);
      assert.ok(m, `Invalid global YAML line ${i + 1}: ${line}`);
      result.global[m[1]] = unquote(m[2]);
      continue;
    }

    if (section === "scrape_configs") {
      let m = line.match(/^  - job_name:\s+(.+)$/);
      if (m) {
        currentJob = { job_name: unquote(m[1]), static_configs: [] };
        result.scrape_configs.push(currentJob);
        inStaticConfigs = false;
        currentStatic = null;
        inTargets = false;
        inLabels = false;
        continue;
      }

      assert.ok(currentJob, `Unexpected line before job_name at line ${i + 1}: ${line}`);

      if (line === "    static_configs:") {
        inStaticConfigs = true;
        inTargets = false;
        inLabels = false;
        continue;
      }

      m = line.match(/^    ([a-z_]+):\s+(.+)$/);
      if (m) {
        currentJob[m[1]] = unquote(m[2]);
        continue;
      }

      if (inStaticConfigs && line === "      - targets:") {
        currentStatic = { targets: [], labels: {} };
        currentJob.static_configs.push(currentStatic);
        inTargets = true;
        inLabels = false;
        continue;
      }

      if (inTargets) {
        m = line.match(/^          - (.+)$/);
        if (m) {
          currentStatic.targets.push(unquote(m[1]));
          continue;
        }
      }

      if (inStaticConfigs && line === "        labels:") {
        inTargets = false;
        inLabels = true;
        continue;
      }

      if (inLabels) {
        m = line.match(/^          ([a-z_]+):\s+(.+)$/);
        if (m) {
          currentStatic.labels[m[1]] = unquote(m[2]);
          continue;
        }
      }

      assert.fail(`Unexpected YAML structure at line ${i + 1}: ${line}`);
    }

    assert.fail(`Unexpected top-level YAML line ${i + 1}: ${line}`);
  }

  // Optional cross-check with Ruby's Psych YAML parser when available on the host.
  const rubyCheck = spawnSync(
    "ruby",
    ["-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.safe_load(STDIN.read))"],
    { input: yamlText, encoding: "utf8" },
  );
  if (rubyCheck.status === 0 && rubyCheck.stdout.trim()) {
    const rubyParsed = JSON.parse(rubyCheck.stdout);
    assert.deepEqual(rubyParsed, result);
  }

  return result;
}

test("generates self-scrape-only config when all target URLs are empty", () => {
  const res = runRender();
  assert.equal(res.status, 0, res.stderr);

  const parsed = parsePrometheusYaml(res.stdout);
  assert.equal(parsed.global.scrape_interval, "15s");
  assert.equal(parsed.global.scrape_timeout, "10s");
  assert.equal(parsed.global.evaluation_interval, "15s");
  assert.equal(parsed.scrape_configs.length, 1);

  const selfJob = parsed.scrape_configs[0];
  assert.equal(selfJob.job_name, "prometheus");
  assert.equal(selfJob.scheme, "http");
  assert.equal(selfJob.metrics_path, "/metrics");
  assert.deepEqual(selfJob.static_configs, [
    {
      targets: ["127.0.0.1:9090"],
      labels: { node: "local-validator", component: "prometheus" },
    },
  ]);
});

test("skips empty targets and only emits configured jobs for partial setups", () => {
  const res = runRender({
    EL_METRICS_URL: "http://100.64.0.10:6060/debug/metrics/prometheus",
    CL_METRICS_URL: "   ",
    VC_METRICS_URL: "",
    NODE_EXPORTER_URL: "http://100.64.0.10:9100/metrics",
    MEV_BOOST_METRICS_URL: "",
  });
  assert.equal(res.status, 0, res.stderr);

  const parsed = parsePrometheusYaml(res.stdout);
  assert.deepEqual(
    parsed.scrape_configs.map((j) => j.job_name),
    ["prometheus", "execution", "node_exporter"],
  );

  const elJob = parsed.scrape_configs[1];
  assert.equal(elJob.scheme, "http");
  assert.equal(elJob.metrics_path, "/debug/metrics/prometheus");
  assert.deepEqual(elJob.static_configs[0].targets, ["100.64.0.10:6060"]);
  assert.deepEqual(elJob.static_configs[0].labels, {
    node: "local-validator",
    component: "execution",
  });
});

test("parses full URLs with custom paths, HTTPS, IPv6, root path, default path, and custom labels", () => {
  const res = runRender({
    EL_METRICS_URL: "  http://100.64.0.10:6060/debug/metrics/prometheus  ",
    CL_METRICS_URL: "http://100.64.0.10:5054/metrics",
    VC_METRICS_URL: "https://validator.tailnet.ts.net:5064",
    NODE_EXPORTER_URL: "http://[fd7a:115c:a1e0::1]:9100/metrics",
    MEV_BOOST_METRICS_URL: "http://100.64.0.10:18551/",
    SCRAPE_INTERVAL: "30s",
    NODE_LABEL: "home-nuc-1",
  });
  assert.equal(res.status, 0, res.stderr);

  const parsed = parsePrometheusYaml(res.stdout);
  assert.equal(parsed.global.scrape_interval, "30s");
  assert.equal(parsed.global.scrape_timeout, "10s");
  assert.deepEqual(
    parsed.scrape_configs.map((j) => j.job_name),
    ["prometheus", "execution", "consensus", "validator", "node_exporter", "mev_boost"],
  );

  const byJob = Object.fromEntries(parsed.scrape_configs.map((j) => [j.job_name, j]));

  assert.equal(byJob.execution.scheme, "http");
  assert.equal(byJob.execution.metrics_path, "/debug/metrics/prometheus");
  assert.deepEqual(byJob.execution.static_configs[0].targets, ["100.64.0.10:6060"]);

  assert.equal(byJob.consensus.scheme, "http");
  assert.equal(byJob.consensus.metrics_path, "/metrics");
  assert.deepEqual(byJob.consensus.static_configs[0].targets, ["100.64.0.10:5054"]);

  assert.equal(byJob.validator.scheme, "https");
  assert.equal(byJob.validator.metrics_path, "/metrics");
  assert.deepEqual(byJob.validator.static_configs[0].targets, ["validator.tailnet.ts.net:5064"]);

  assert.equal(byJob.node_exporter.scheme, "http");
  assert.equal(byJob.node_exporter.metrics_path, "/metrics");
  assert.deepEqual(byJob.node_exporter.static_configs[0].targets, ["[fd7a:115c:a1e0::1]:9100"]);

  assert.equal(byJob.mev_boost.scheme, "http");
  assert.equal(byJob.mev_boost.metrics_path, "/");
  assert.deepEqual(byJob.mev_boost.static_configs[0].targets, ["100.64.0.10:18551"]);

  for (const job of parsed.scrape_configs) {
    assert.equal(job.static_configs[0].labels.node, "home-nuc-1");
  }
});

test("clamps scrape_timeout to scrape_interval when scrape_interval is shorter than 10s", () => {
  const shortSec = runRender({ SCRAPE_INTERVAL: "5s" });
  assert.equal(shortSec.status, 0, shortSec.stderr);
  const parsedSec = parsePrometheusYaml(shortSec.stdout);
  assert.equal(parsedSec.global.scrape_interval, "5s");
  assert.equal(parsedSec.global.scrape_timeout, "5s");

  const shortMs = runRender({ SCRAPE_INTERVAL: "500ms" });
  assert.equal(shortMs.status, 0, shortMs.stderr);
  const parsedMs = parsePrometheusYaml(shortMs.stdout);
  assert.equal(parsedMs.global.scrape_interval, "500ms");
  assert.equal(parsedMs.global.scrape_timeout, "500ms");
});

test("writes generated YAML atomically to a target output path", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocketwatch-prom-"));
  const outPath = path.join(tmpDir, "prometheus.yml");
  try {
    const res = runRender(
      { EL_METRICS_URL: "http://100.64.0.10:6060/debug/metrics/prometheus" },
      [outPath],
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, "");

    const content = fs.readFileSync(outPath, "utf8");
    const parsed = parsePrometheusYaml(content);
    assert.equal(parsed.scrape_configs.length, 2);
    assert.deepEqual(fs.readdirSync(tmpDir), ["prometheus.yml"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("rejects invalid metrics URLs, YAML injection attempts, and invalid settings", () => {
  const invalidCases = [
    { name: "missing scheme", env: { EL_METRICS_URL: "100.64.0.10:6060/metrics" } },
    { name: "unsupported ftp scheme", env: { EL_METRICS_URL: "ftp://100.64.0.10:6060/metrics" } },
    { name: "unsupported file scheme", env: { CL_METRICS_URL: "file:///etc/passwd" } },
    { name: "embedded credentials", env: { EL_METRICS_URL: "http://admin:secret@100.64.0.10:6060/metrics" } },
    { name: "missing host", env: { EL_METRICS_URL: "http:///metrics" } },
    { name: "port out of range", env: { CL_METRICS_URL: "http://100.64.0.10:70000/metrics" } },
    { name: "port zero", env: { CL_METRICS_URL: "http://100.64.0.10:0/metrics" } },
    { name: "non-numeric port", env: { CL_METRICS_URL: "http://100.64.0.10:abc/metrics" } },
    { name: "unbracketed ipv6", env: { NODE_EXPORTER_URL: "http://::1:9100/metrics" } },
    { name: "unclosed ipv6 bracket", env: { NODE_EXPORTER_URL: "http://[::1:9100/metrics" } },
    { name: "internal whitespace", env: { VC_METRICS_URL: "http://100.64.0.10:5064/metrics extra" } },
    { name: "newline yaml injection", env: { EL_METRICS_URL: "http://100.64.0.10:6060/metrics\n  - job_name: evil" } },
    { name: "single quote injection", env: { EL_METRICS_URL: "http://100.64.0.10:6060/'metrics" } },
    { name: "query parameters", env: { EL_METRICS_URL: "http://100.64.0.10:6060/metrics?format=prom" } },
    { name: "url fragment", env: { EL_METRICS_URL: "http://100.64.0.10:6060/metrics#section" } },
    { name: "invalid scrape interval unit", env: { SCRAPE_INTERVAL: "15sec" } },
    { name: "zero scrape interval", env: { SCRAPE_INTERVAL: "0s" } },
    { name: "missing scrape interval unit", env: { SCRAPE_INTERVAL: "15" } },
    { name: "invalid node label quote", env: { NODE_LABEL: "my'validator" } },
    { name: "invalid node label newline", env: { NODE_LABEL: "node\nevil: true" } },
  ];

  for (const tc of invalidCases) {
    const res = runRender(tc.env);
    assert.notEqual(
      res.status,
      0,
      `Expected non-zero exit for invalid case "${tc.name}", got stdout:\n${res.stdout}`,
    );
    assert.match(
      res.stderr,
      /pocketwatch prometheus config error:/,
      `Expected descriptive error message for "${tc.name}", got stderr: ${res.stderr}`,
    );
  }
});

test("entrypoint and render scripts pass POSIX sh syntax checks", () => {
  execFileSync("/bin/sh", ["-n", RENDER_SCRIPT]);
  execFileSync("/bin/sh", ["-n", path.join(ROOT, "prometheus", "entrypoint.sh")]);
});

test("Compose excludes the Prometheus database from Pocket backups", () => {
  const manifest = fs.readFileSync(path.join(ROOT, "pocket.yaml"), "utf8");
  const compose = manifest.match(/^compose:\r?\n((?: +[^\n]*\n)+)/m)?.[1];
  assert.ok(compose);
  assert.match(compose, /^  volumeBindings:$/m);
  assert.match(compose, /^    prometheus-data:\s+type: managed\s+backupPolicy: exclude\s+workload: database$/m);
  assert.doesNotMatch(manifest, /^volumes:/m);
});
