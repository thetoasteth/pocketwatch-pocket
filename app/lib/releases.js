import fs from "node:fs";
import path from "node:path";

const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000;
const ERROR_BACKOFF_MS = 30 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 256 * 1024;

export const CLIENT_REPOS = {
  prysm: { displayName: "Prysm", repo: "OffchainLabs/prysm", layer: "consensus" },
  lighthouse: { displayName: "Lighthouse", repo: "sigp/lighthouse", layer: "consensus" },
  teku: { displayName: "Teku", repo: "Consensys/teku", layer: "consensus" },
  nimbus: { displayName: "Nimbus", repo: "status-im/nimbus-eth2", layer: "consensus" },
  lodestar: { displayName: "Lodestar", repo: "ChainSafe/lodestar", layer: "consensus" },
  grandine: { displayName: "Grandine", repo: "grandinetech/grandine", layer: "consensus" },
  geth: { displayName: "Geth", repo: "ethereum/go-ethereum", layer: "execution" },
  reth: { displayName: "Reth", repo: "paradigmxyz/reth", layer: "execution" },
  nethermind: { displayName: "Nethermind", repo: "NethermindEth/nethermind", layer: "execution" },
  besu: { displayName: "Besu", repo: "hyperledger/besu", layer: "execution" },
  erigon: { displayName: "Erigon", repo: "erigontech/erigon", layer: "execution" },
};

const CLIENT_ALIASES = [
  ["prysm", /\bprysm\b/i],
  ["lighthouse", /\blighthouse\b/i],
  ["teku", /\bteku\b/i],
  ["nimbus", /\bnimbus\b/i],
  ["lodestar", /\blodestar\b/i],
  ["grandine", /\bgrandine\b/i],
  ["geth", /\b(geth|go-ethereum)\b/i],
  ["reth", /\breth\b/i],
  ["nethermind", /\bnethermind\b/i],
  ["besu", /\bbesu\b/i],
  ["erigon", /\berigon\b/i],
];

export function extractSemver(raw) {
  const m = String(raw || "").match(/(?:^|[^0-9])v?(\d+)\.(\d+)\.(\d+)/i);
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  const patch = Number.parseInt(m[3], 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  return { major, minor, patch, normalized: `v${major}.${minor}.${patch}` };
}

export function compareSemver(a, b) {
  const va = typeof a === "object" && a !== null ? a : extractSemver(a);
  const vb = typeof b === "object" && b !== null ? b : extractSemver(b);
  if (!va || !vb) return null;
  if (va.major !== vb.major) return va.major < vb.major ? -1 : 1;
  if (va.minor !== vb.minor) return va.minor < vb.minor ? -1 : 1;
  if (va.patch !== vb.patch) return va.patch < vb.patch ? -1 : 1;
  return 0;
}

export function parseClientVersion(rawVersion, hintName = "") {
  const raw = String(rawVersion || "").trim();
  const hint = String(hintName || "").trim();
  if (!raw && !hint) return null;

  let clientId = null;
  for (const [id, regex] of CLIENT_ALIASES) {
    if (regex.test(raw)) {
      clientId = id;
      break;
    }
  }
  if (!clientId && hint) {
    for (const [id, regex] of CLIENT_ALIASES) {
      if (regex.test(hint)) {
        clientId = id;
        break;
      }
    }
  }
  if (!clientId) return null;

  const semver = extractSemver(raw);
  if (!semver) return null;

  const meta = CLIENT_REPOS[clientId];
  return {
    clientId,
    displayName: meta.displayName,
    repo: meta.repo,
    layer: meta.layer,
    currentVersion: semver.normalized,
    rawVersion: raw,
  };
}

async function defaultFetchGitHubRelease(repo, { timeoutMs = DEFAULT_TIMEOUT_MS, etag = null } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "PocketWatch-Validator-Monitor",
    };
    if (etag) {
      headers["If-None-Match"] = etag;
    }
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (res.status === 304) {
      return {
        notModified: true,
        etag: res.headers?.get?.("etag") || etag || null,
      };
    }
    if (!res.ok) {
      throw new Error(`GitHub API ${res.status} for ${repo}`);
    }
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
      throw new Error("GitHub API response exceeded 256 KiB limit");
    }
    const data = JSON.parse(text);
    if (data.draft || data.prerelease) return null;
    const latest = extractSemver(data.tag_name || data.name);
    if (!latest) return null;
    const releaseUrl =
      typeof data.html_url === "string" && data.html_url.startsWith("https://github.com/")
        ? data.html_url
        : `https://github.com/${repo}/releases`;
    return {
      latestVersion: latest.normalized,
      tagName: String(data.tag_name || latest.normalized),
      releaseUrl,
      publishedAt: typeof data.published_at === "string" ? data.published_at : null,
      etag: res.headers?.get?.("etag") || null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createReleaseChecker({
  dataDir,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  errorBackoffMs = ERROR_BACKOFF_MS,
  fetchReleaseImpl = defaultFetchGitHubRelease,
  nowImpl = () => Date.now(),
} = {}) {
  const cachePath = dataDir ? path.join(dataDir, "releases-cache.json") : null;
  const cache = Object.create(null);
  const inFlight = new Map();

  if (cachePath) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      if (fs.existsSync(cachePath)) {
        const loaded = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        if (loaded && typeof loaded === "object") {
          Object.assign(cache, loaded);
        }
      }
    } catch {
      // Ignore corrupt or missing cache file
    }
  }

  function persistCache() {
    if (!cachePath) return;
    try {
      const tmp = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), "utf8");
      fs.renameSync(tmp, cachePath);
    } catch {
      // Non-fatal cache write failure
    }
  }

  async function getLatestRelease(repo) {
    const now = nowImpl();
    const cached = cache[repo];
    if (cached) {
      const ttl = cached.ok ? cacheTtlMs : errorBackoffMs;
      if (now - Number(cached.checkedAtMs || 0) < ttl) {
        return cached.ok ? cached : null;
      }
    }

    if (inFlight.has(repo)) {
      return inFlight.get(repo);
    }

    const promise = (async () => {
      try {
        const info = await fetchReleaseImpl(repo, {
          etag: cached && cached.ok ? cached.etag || null : null,
        });
        if (info && info.notModified && cached && cached.ok) {
          const checkedAtMs = nowImpl();
          cache[repo] = {
            ...cached,
            etag: info.etag || cached.etag || null,
            checkedAtMs,
            checkedAt: new Date(checkedAtMs).toISOString(),
          };
          persistCache();
          return cache[repo];
        }
        if (info && info.latestVersion) {
          const checkedAtMs = nowImpl();
          cache[repo] = {
            ok: true,
            ...info,
            checkedAtMs,
            checkedAt: new Date(checkedAtMs).toISOString(),
          };
          persistCache();
          return cache[repo];
        }
        cache[repo] = { ok: false, checkedAtMs: nowImpl() };
        persistCache();
        return null;
      } catch {
        // Preserve previous known-good info if available, otherwise back off
        if (cached && cached.ok) {
          cache[repo] = { ...cached, checkedAtMs: nowImpl() - cacheTtlMs + errorBackoffMs };
          persistCache();
          return cached;
        }
        cache[repo] = { ok: false, checkedAtMs: nowImpl() };
        persistCache();
        return null;
      } finally {
        inFlight.delete(repo);
      }
    })();

    inFlight.set(repo, promise);
    return promise;
  }

  async function checkClient(rawVersion, hintName = "") {
    const parsed = parseClientVersion(rawVersion, hintName);
    if (!parsed) return null;
    const latest = await getLatestRelease(parsed.repo);
    if (!latest) {
      return {
        ...parsed,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: `https://github.com/${parsed.repo}/releases`,
        publishedAt: null,
        checkedAt: null,
      };
    }

    const cmp = compareSemver(parsed.currentVersion, latest.latestVersion);
    return {
      ...parsed,
      latestVersion: latest.latestVersion,
      updateAvailable: cmp !== null && cmp < 0,
      releaseUrl: latest.releaseUrl,
      publishedAt: latest.publishedAt || null,
      checkedAt: latest.checkedAt || null,
    };
  }

  async function checkStack({
    consensusVersion = "",
    consensusHint = "",
    executionVersion = "",
    executionHint = "",
  } = {}) {
    const [consensus, execution] = await Promise.all([
      consensusVersion ? checkClient(consensusVersion, consensusHint) : Promise.resolve(null),
      executionVersion ? checkClient(executionVersion, executionHint) : Promise.resolve(null),
    ]);
    return { consensus, execution };
  }

  return {
    checkClient,
    checkStack,
  };
}
