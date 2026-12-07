import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DASHBOARDS_DIR = path.join(ROOT, "grafana", "provisioning", "dashboards", "json");

const EXPECTED_DASHBOARDS = [
  "overview-setup.json",
  "validator-consensus.json",
  "execution-client.json",
  "host-system.json",
];

function panelsOverlap(a, b) {
  return (
    a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h &&
    a.y + a.h > b.y
  );
}

test("all expected Grafana dashboards exist, parse cleanly, and use the provisioned Prometheus datasource", () => {
  const files = fs.readdirSync(DASHBOARDS_DIR).filter((f) => f.endsWith(".json")).sort();
  assert.deepEqual(files, [...EXPECTED_DASHBOARDS].sort());

  const seenUids = new Set();

  for (const file of EXPECTED_DASHBOARDS) {
    const raw = fs.readFileSync(path.join(DASHBOARDS_DIR, file), "utf8");
    const dashboard = JSON.parse(raw);

    assert.ok(dashboard.uid && typeof dashboard.uid === "string", `${file} missing uid`);
    assert.ok(!seenUids.has(dashboard.uid), `Duplicate dashboard uid: ${dashboard.uid}`);
    seenUids.add(dashboard.uid);

    assert.ok(dashboard.title && typeof dashboard.title === "string", `${file} missing title`);
    assert.ok(Array.isArray(dashboard.panels) && dashboard.panels.length > 0, `${file} has no panels`);

    const panelIds = new Set();
    for (let i = 0; i < dashboard.panels.length; i += 1) {
      const panel = dashboard.panels[i];
      assert.ok(Number.isInteger(panel.id), `${file} panel ${i} missing integer id`);
      assert.ok(!panelIds.has(panel.id), `${file} duplicate panel id ${panel.id}`);
      panelIds.add(panel.id);

      assert.ok(panel.gridPos, `${file} panel ${panel.id} missing gridPos`);
      assert.ok(panel.gridPos.x >= 0 && panel.gridPos.w > 0 && panel.gridPos.x + panel.gridPos.w <= 24);
      assert.ok(panel.gridPos.y >= 0 && panel.gridPos.h > 0);

      for (let j = i + 1; j < dashboard.panels.length; j += 1) {
        const other = dashboard.panels[j];
        assert.ok(
          !panelsOverlap(panel.gridPos, other.gridPos),
          `${file} panels ${panel.id} and ${other.id} overlap`,
        );
      }

      if (panel.type !== "text") {
        assert.deepEqual(panel.datasource, { type: "prometheus", uid: "prometheus" });
        assert.ok(Array.isArray(panel.targets) && panel.targets.length > 0);
        for (const target of panel.targets) {
          assert.deepEqual(target.datasource, { type: "prometheus", uid: "prometheus" });
          assert.ok(target.expr && typeof target.expr === "string");
        }
      }
    }
  }
});

test("overview home dashboard covers live scrape status and safe client quick-start instructions", () => {
  const overview = JSON.parse(
    fs.readFileSync(path.join(DASHBOARDS_DIR, "overview-setup.json"), "utf8"),
  );

  const hasUpPanel = overview.panels.some(
    (p) => Array.isArray(p.targets) && p.targets.some((t) => t.expr === "up"),
  );
  assert.ok(hasUpPanel, "Overview dashboard must display live Prometheus `up` status");

  const markdownPanel = overview.panels.find((p) => p.type === "text");
  assert.ok(markdownPanel, "Overview dashboard must include a markdown quick-start panel");
  const md = markdownPanel.options.content;

  for (const term of [
    "Geth",
    "Reth",
    "Nethermind",
    "Besu",
    "Lighthouse",
    "Prysm",
    "Teku",
    "Nimbus",
    "Lodestar",
    "node_exporter",
    "5062",
    "8551",
    "Tailscale",
  ]) {
    assert.ok(md.includes(term), `Quick-start guide should mention ${term}`);
  }
});

test("Grafana provisioning and Containerfiles uphold read-only Pockets sandbox rules", () => {
  const dsYaml = fs.readFileSync(
    path.join(ROOT, "grafana", "provisioning", "datasources", "prometheus.yml"),
    "utf8",
  );
  assert.match(dsYaml, /uid:\s*prometheus/);
  assert.match(dsYaml, /url:\s*http:\/\/prometheus:9090/);
  assert.match(dsYaml, /isDefault:\s*true/);

  const composeYaml = fs.readFileSync(path.join(ROOT, "compose.yaml"), "utf8");
  assert.doesNotMatch(composeYaml, /privileged\s*:\s*true/i);
  assert.doesNotMatch(composeYaml, /network_mode\s*:\s*host/i);
  assert.doesNotMatch(composeYaml, /docker\.sock/i);
  assert.match(composeYaml, /mem_limit:\s*1g/);
  assert.match(composeYaml, /mem_limit:\s*512m/);
  assert.match(composeYaml, /GF_AUTH_ANONYMOUS_ORG_ROLE:\s*"?Viewer"?/);
  assert.doesNotMatch(composeYaml, /GF_AUTH_ANONYMOUS_ORG_ROLE:\s*"?Admin"?/i);
  assert.doesNotMatch(composeYaml, /GF_SECURITY_ALLOW_EMBEDDING:\s*"?true"?/i);

  const grafanaCf = fs.readFileSync(path.join(ROOT, "grafana", "Containerfile"), "utf8");
  assert.match(grafanaCf, /GF_AUTH_ANONYMOUS_ORG_ROLE=Viewer/);
  assert.doesNotMatch(grafanaCf, /GF_AUTH_ANONYMOUS_ORG_ROLE=Admin/i);
  assert.match(grafanaCf, /GF_SECURITY_ALLOW_EMBEDDING=false/);
  assert.doesNotMatch(grafanaCf, /GF_SECURITY_ALLOW_EMBEDDING=true/i);

  for (const rel of ["app/Containerfile", "prometheus/Containerfile", "grafana/Containerfile"]) {
    const cf = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.doesNotMatch(cf, /curl\s+[^|\n]*\|\s*(ba)?sh/i, `${rel} must not use curl | sh`);
    const userMatches = [...cf.matchAll(/^USER\s+(\S+)/gm)];
    assert.ok(userMatches.length > 0, `${rel} must declare a USER`);
    const finalUser = userMatches[userMatches.length - 1][1];
    assert.notEqual(finalUser, "root", `${rel} final USER must be non-root`);
    assert.notEqual(finalUser, "0", `${rel} final USER must be non-root`);
  }
});
