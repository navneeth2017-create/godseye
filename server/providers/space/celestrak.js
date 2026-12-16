import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { celestrakTleUrl } from '../../../src/data/spaceProviderRequests.js';
import { providerCooldownMs } from './cooldown.js';
import { admitSameSiteKeyless } from '../common/same-site.js';
import { readResponseTextCapped } from '../common/http.js';

/**
 * Vite plugin: CelesTrak TLE proxy.
 *
 * CelesTrak does not send CORS headers, so this middleware fetches
 * satellite TLE data server-side and forwards it to the browser.
 * Upstream URL: https://celestrak.org/NORAD/elements/gp.php
 *
 * @returns {import('vite').Plugin}
 */
/**
 * CelesTrak GP/TLE proxy with a memory + disk cache.
 * Upstream: https://celestrak.org/NORAD/elements/gp.php?GROUP=<group>&FORMAT=tle
 * CelesTrak asks clients not to re-fetch GP data more than ~every 2 h and
 * throttles offenders; every dev reload used to refetch every group. Cache TTL
 * 6 h; on upstream failure the freshest stale copy is served (a stale TLE
 * beats an empty satellites layer). Pattern mirrors openSkyProxy's
 * cache+serve-stale. Adapted from skylight's TleStore (MIT).
 */
export function celestrakProxy() {
  const TLE_TTL_MS = 6 * 3600_000;
  const CACHE_DIR = path.join(process.cwd(), '.gev-cache');
  const groups = new Set([
    'stations',
    'visual',
    'gps-ops',
    'glo-ops',
    'galileo',
    'geo',
    'starlink',
    // Space Missions (`getActiveTle`) reads the full active catalog.
    'active',
  ]);
  let cooldownUntil = 0;
  const mem = new Map(); // group -> { at: epochMs, body: string }
  const inflight = new Map(); // group -> Promise<{at, body}|null>

  const diskPath = (group) => path.join(CACHE_DIR, `celestrak-${group}.json`);

  async function readDisk(group) {
    try {
      const parsed = JSON.parse(await fsp.readFile(diskPath(group), 'utf8'));
      if (typeof parsed?.body === 'string' && Number.isFinite(parsed?.at))
        return parsed;
    } catch {
      /* no disk cache yet */
    }
    return null;
  }

  async function writeDisk(group, entry) {
    try {
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      await fsp.writeFile(diskPath(group), JSON.stringify(entry), 'utf8');
    } catch (err) {
      console.warn('[celestrak-proxy] cache write failed');
    }
  }

  /** The largest group (`active`) measures ~2.7 MB; this bounds a runaway body. */
  const CELESTRAK_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

  // CelesTrak doesn't answer some cloud hosts (from Railway every connection times out), so when it fails the
  // groups come from the copy .github/workflows/tle-mirror.yml keeps on the tle-data branch (refreshed every 6 h).
  // After a CelesTrak failure it isn't asked again for 30 minutes, so the layer never waits on a dead host.
  const MIRROR_URL = (
    process.env.TLE_MIRROR_URL ||
    'https://raw.githubusercontent.com/navneeth2017-create/godseye/tle-data/tle'
  ).replace(/\/+$/, '');
  let primaryDownUntil = 0;

  // The mirror republishes a group's last good copy, however old, when CelesTrak refuses it, so the copy is dated by
  // its content: TLE line 1 carries each element set's epoch (columns 19-32, YYDDD.DDDDDDDD). Some objects in every
  // group are refitted within hours, so a newest epoch more than 3 days old means the copy itself is old.
  const MIRROR_STALE_MS = 3 * 86400_000;
  function newestTleEpochMs(body) {
    let newest = -Infinity;
    for (const line of body.split('\n')) {
      if (!line.startsWith('1 ')) continue;
      const yy = line.slice(18, 20);
      const day = parseFloat(line.slice(20, 32));
      if (!/^\d\d$/.test(yy) || !(day >= 1)) continue;
      const year = Number(yy) < 57 ? 2000 + Number(yy) : 1900 + Number(yy);
      newest = Math.max(newest, Date.UTC(year, 0, 1) + (day - 1) * 86400_000);
    }
    return newest;
  }

  async function fetchUpstream(group) {
    if (Date.now() >= primaryDownUntil) {
      try {
        return await fetchCelestrak(group);
      } catch (err) {
        primaryDownUntil = Date.now() + 30 * 60_000;
        console.warn(
          `[celestrak-proxy] CelesTrak failed (${group}: ${err?.cause?.code || err?.message || err}) — using the mirror for 30 min`,
        );
      }
    }
    if (!MIRROR_URL || process.env.TLE_MIRROR_URL === 'off') {
      throw new Error('CelesTrak down and no mirror');
    }
    const signal = AbortSignal.timeout(20000);
    const res = await fetch(`${MIRROR_URL}/${encodeURIComponent(group)}.txt`, {
      signal,
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`mirror HTTP ${res.status}`);
    }
    const body = await readResponseTextCapped(
      res,
      CELESTRAK_MAX_RESPONSE_BYTES,
      signal,
    );
    if (!/^1 /m.test(body)) throw new Error('no TLE lines in mirror response');
    // `at` stays the fetch time (it paces the refresh); an old copy is flagged so it is sent as STALE-ERROR
    const old = !(Date.now() - newestTleEpochMs(body) <= MIRROR_STALE_MS);
    return { at: Date.now(), body, ...(old ? { stale: true } : {}) };
  }

  async function fetchCelestrak(group) {
    const url = celestrakTleUrl(group);
    const signal = AbortSignal.timeout(20000);
    const res = await fetch(url.toString(), {
      signal,
      // CelesTrak 403s bulk groups (e.g. `active`) unless the request carries a
      // descriptive User-Agent with a contact point.
      headers: {
        'User-Agent':
          'gods-eye-view-celestrak-proxy/1.0 (+https://github.com/navneeth2017-create/godseye)',
      },
    });
    if (!res.ok) {
      // Group refreshes run in parallel: a later failure without Retry-After
      // must never shorten a longer deadline an earlier one already set.
      primaryDownUntil = Math.max(
        primaryDownUntil,
        Date.now() + providerCooldownMs(res),
      );
      void res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    const body = await readResponseTextCapped(
      res,
      CELESTRAK_MAX_RESPONSE_BYTES,
      signal,
    );
    // An upstream error page parses to zero TLEs — treat as failure, keep cache.
    if (!/^1 /m.test(body)) throw new Error('no TLE lines in response');
    return { at: Date.now(), body };
  }

  const installMiddleware = (server) => {
    server.middlewares.use('/api/celestrak', async (req, res) => {
      const group = String(req.url || '')
        .replace(/^\//, '')
        .split('?')[0];
      // Keyless and needed to render the satellites layer: refuse cross-site
      // browsers but keep the documented reverse-proxy deployment working.
      if (admitSameSiteKeyless(req, res)) return;
      if (req.method !== 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      if (!groups.has(group)) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('invalid group');
        return;
      }
      const send = (status, body, cacheStatus, entry) => {
        // Guard against a double-send (e.g. a throw AFTER a response already
        // went out routing into the catch's send): writeHead after headersSent
        // throws "Cannot set headers after they are sent".
        if (res.headersSent) return;
        res.writeHead(status, {
          'Content-Type': 'text/plain',
          // an old mirror copy reads as stale to the satellites layer, however it was served
          'x-tle-cache': entry?.stale ? 'STALE-ERROR' : cacheStatus,
          'Cache-Control': 'no-store',
          ...(entry
            ? { 'X-TLE-Cached-At': new Date(entry.at).toISOString() }
            : {}),
          ...(cooldownUntil > 0 && Date.now() < cooldownUntil
            ? {
                'Retry-After': String(
                  Math.ceil((cooldownUntil - Date.now()) / 1000),
                ),
              }
            : {}),
        });
        res.end(body);
      };
      try {
        const now = Date.now();
        let entry = mem.get(group);
        if (!entry) {
          entry = await readDisk(group);
          if (entry) mem.set(group, entry);
        }
        if (entry && now - entry.at < TLE_TTL_MS) {
          send(200, entry.body, 'HIT', entry);
          return;
        }
        if (Date.now() < cooldownUntil) {
          send(
            entry ? 200 : 502,
            entry?.body || 'celestrak upstream cooling down',
            entry ? 'STALE-ERROR' : 'NONE',
            entry,
          );
          return;
        }
        // Stale or missing → refresh, single-flight per group.
        if (!inflight.has(group)) {
          inflight.set(
            group,
            fetchUpstream(group)
              .then(async (fresh) => {
                mem.set(group, fresh);
                await writeDisk(group, fresh);
                return fresh;
              })
              .catch((err) => {
                if (Date.now() >= cooldownUntil)
                  cooldownUntil = Date.now() + 60000;
                console.warn(
                  `[celestrak-proxy] refresh failed (${group}: ${err?.cause?.code || err?.message || err}) — serving cache if any`,
                );
                return null;
              })
              .finally(() => inflight.delete(group)),
          );
        }
        const fresh = await inflight.get(group);
        if (fresh) {
          send(200, fresh.body, 'MISS', fresh);
        } else if (entry) {
          send(200, entry.body, 'STALE-ERROR', entry); // upstream down — stale beats empty
        } else {
          send(502, 'celestrak fetch failed and no cache available', 'NONE');
        }
      } catch (err) {
        console.error('[celestrak-proxy] request failed');
        send(500, 'celestrak proxy error', 'ERROR');
      }
    });
  };
  return {
    name: 'celestrak-proxy',
    configureServer: installMiddleware,
    configurePreviewServer: installMiddleware,
  };
}
