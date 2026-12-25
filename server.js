'use strict';
/**
 * Indian Movies & Series — catalog-only Stremio/Nuvio addon.
 *
 * Zero dependencies: plain Node HTTP implementing the Stremio addon protocol
 * (manifest / catalog / meta) with CORS. No stream handler, no stream links —
 * playback is left to whatever stream addons the user already has installed.
 *
 * Data: TMDB API. Key comes from env TMDB_API_KEY (v3 api key, or a v4
 * read-access token starting with "eyJ" which is sent as a Bearer token).
 */
const http = require('http');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT || '7000', 10);
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const TMDB_BASE = (process.env.TMDB_BASE_URL || 'https://api.themoviedb.org/3').replace(/\/$/, '');
const IMG = 'https://image.tmdb.org/t/p';
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_MS || String(60 * 60 * 1000), 10);

// Indian original languages (ISO 639-1) used to filter search results.
const INDIAN_LANGS = new Set(['hi', 'pa', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'gu', 'or', 'as', 'ur']);

const CATALOGS = [
  { type: 'movie', id: 'hindi-movies', name: 'Hindi Movies', tmdb: 'discover/movie', params: { with_origin_country: 'IN', with_original_language: 'hi', sort_by: 'popularity.desc' } },
  { type: 'movie', id: 'punjabi-movies', name: 'Punjabi Movies', tmdb: 'discover/movie', params: { with_origin_country: 'IN', with_original_language: 'pa', sort_by: 'popularity.desc' } },
  { type: 'series', id: 'hindi-series', name: 'Hindi Series', tmdb: 'discover/tv', params: { with_origin_country: 'IN', with_original_language: 'hi', sort_by: 'popularity.desc' } },
  { type: 'series', id: 'punjabi-series', name: 'Punjabi Series', tmdb: 'discover/tv', params: { with_origin_country: 'IN', with_original_language: 'pa', sort_by: 'popularity.desc' } },
  { type: 'movie', id: 'top-rated-indian-movies', name: 'Top Rated Indian Movies', tmdb: 'discover/movie', params: { with_origin_country: 'IN', sort_by: 'vote_average.desc', 'vote_count.gte': '500' } },
  { type: 'movie', id: 'new-indian-releases', name: 'New Indian Releases', tmdb: 'discover/movie', params: { with_origin_country: 'IN', sort_by: 'primary_release_date.desc', 'vote_count.gte': '5' } },
];

const GENRES = {
  movie: { 28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime', 99: 'Documentary', 18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History', 27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Sci-Fi', 10770: 'TV Movie', 53: 'Thriller', 10752: 'War', 37: 'Western' },
  series: { 10759: 'Action & Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime', 99: 'Documentary', 18: 'Drama', 10751: 'Family', 10762: 'Kids', 9648: 'Mystery', 10763: 'News', 10764: 'Reality', 10765: 'Sci-Fi & Fantasy', 10766: 'Soap', 10767: 'Talk', 10768: 'War & Politics', 37: 'Western' },
};

const manifest = {
  id: 'community.indian.catalog',
  version: '1.0.0',
  name: 'Indian Movies & Series',
  description: 'Catalog only: Hindi and Punjabi movies and series, top rated and new Indian releases (TMDB). No streams — pair with your own stream addons.',
  resources: ['catalog', 'meta'],
  types: ['movie', 'series'],
  idPrefixes: ['tt', 'tmdb:'],
  catalogs: CATALOGS.map((c) => ({
    type: c.type,
    id: c.id,
    name: c.name,
    extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }],
  })),
  behaviorHints: { configurable: false },
};

// ---------- tiny cache ----------
const cache = new Map();
function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  cache.delete(key);
  return undefined;
}
function cacheSet(key, value) { cache.set(key, { at: Date.now(), value }); return value; }

// ---------- TMDB ----------
async function tmdb(path, params = {}) {
  if (!TMDB_API_KEY) {
    const err = new Error('TMDB_API_KEY is not set');
    err.code = 'NO_KEY';
    throw err;
  }
  const url = new URL(`${TMDB_BASE}/${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
  const headers = { accept: 'application/json' };
  if (TMDB_API_KEY.startsWith('eyJ')) headers.authorization = `Bearer ${TMDB_API_KEY}`; // v4 token
  else url.searchParams.set('api_key', TMDB_API_KEY); // v3 key
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`TMDB ${path} -> HTTP ${res.status}`);
  return res.json();
}

function yearOf(item) {
  const d = item.release_date || item.first_air_date || '';
  return d ? d.slice(0, 4) : undefined;
}

function toMetaPreview(item, type, imdbId) {
  const meta = {
    id: imdbId || `tmdb:${item.id}`,
    type,
    name: item.title || item.name || 'Unknown',
    posterShape: 'poster',
    description: item.overview || undefined,
    releaseInfo: yearOf(item),
    genres: (item.genre_ids || []).map((g) => GENRES[type][g]).filter(Boolean),
  };
  if (item.poster_path) meta.poster = `${IMG}/w500${item.poster_path}`;
  if (item.backdrop_path) meta.background = `${IMG}/w1280${item.backdrop_path}`;
  // Stremio's rating field; value is TMDB's vote average.
  if (item.vote_average) meta.imdbRating = item.vote_average.toFixed(1);
  return meta;
}

// Look up IMDb ids so stream addons / Cinemeta recognise the title.
// Best-effort and cached; falls back to tmdb: ids.
async function imdbIdFor(tmdbId, type) {
  const key = `imdb:${type}:${tmdbId}`;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;
  let imdb = null;
  try {
    const ext = await tmdb(`${type === 'movie' ? 'movie' : 'tv'}/${tmdbId}/external_ids`);
    if (ext && typeof ext.imdb_id === 'string' && ext.imdb_id.startsWith('tt')) imdb = ext.imdb_id;
  } catch (_) { /* keep null */ }
  return cacheSet(key, imdb);
}

async function enrich(items, type) {
  return Promise.all(items.map(async (item) => toMetaPreview(item, type, await imdbIdFor(item.id, type))));
}

function isIndian(item) {
  if (Array.isArray(item.origin_country) && item.origin_country.includes('IN')) return true;
  return INDIAN_LANGS.has(item.original_language);
}

async function catalogHandler(type, id, extra) {
  const def = CATALOGS.find((c) => c.type === type && c.id === id);
  if (!def) return { metas: [] };
  const skip = Math.max(0, parseInt(extra.skip || '0', 10) || 0);
  const page = Math.floor(skip / 20) + 1; // TMDB pages are 20 items
  const search = (extra.search || '').trim();

  const cacheKey = `catalog:${type}:${id}:${search}:${page}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  let items;
  if (search) {
    const data = await tmdb(type === 'movie' ? 'search/movie' : 'search/tv', {
      query: search, page, include_adult: 'false',
    });
    items = (data.results || []).filter(isIndian);
    // Keep language catalogs honest even in search.
    const lang = def.params.with_original_language;
    if (lang) items = items.filter((i) => i.original_language === lang);
  } else {
    const params = { ...def.params, page, include_adult: 'false' };
    if (id === 'new-indian-releases') params['primary_release_date.lte'] = new Date().toISOString().slice(0, 10);
    const data = await tmdb(def.tmdb, params);
    items = data.results || [];
  }
  return cacheSet(cacheKey, { metas: await enrich(items, type) });
}

async function resolveTmdbId(type, id) {
  if (id.startsWith('tmdb:')) return parseInt(id.slice(5), 10);
  if (id.startsWith('tt')) {
    const found = await tmdb(`find/${id}`, { external_source: 'imdb_id' });
    const list = type === 'movie' ? found.movie_results : found.tv_results;
    if (list && list[0]) return list[0].id;
  }
  return null;
}

async function metaHandler(type, id) {
  const cacheKey = `meta:${type}:${id}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const tmdbId = await resolveTmdbId(type, id);
  if (!tmdbId) return { meta: null };
  const kind = type === 'movie' ? 'movie' : 'tv';
  const d = await tmdb(`${kind}/${tmdbId}`, { append_to_response: 'external_ids,credits' });
  const imdbId = (d.external_ids && d.external_ids.imdb_id) || (id.startsWith('tt') ? id : null);
  const baseId = imdbId || `tmdb:${tmdbId}`;

  const meta = {
    id: baseId,
    type,
    name: d.title || d.name || 'Unknown',
    posterShape: 'poster',
    description: d.overview || undefined,
    releaseInfo: yearOf(d),
    genres: (d.genres || []).map((g) => g.name),
    cast: ((d.credits && d.credits.cast) || []).slice(0, 10).map((c) => c.name),
    director: ((d.credits && d.credits.crew) || []).filter((c) => c.job === 'Director').map((c) => c.name),
  };
  if (d.poster_path) meta.poster = `${IMG}/w500${d.poster_path}`;
  if (d.backdrop_path) meta.background = `${IMG}/w1280${d.backdrop_path}`;
  if (d.vote_average) meta.imdbRating = d.vote_average.toFixed(1);
  if (type === 'movie' && d.runtime) meta.runtime = `${d.runtime} min`;

  if (type === 'series' && Array.isArray(d.seasons)) {
    const seasons = d.seasons.filter((s) => s.season_number > 0);
    const seasonData = await Promise.all(seasons.map(async (s) => {
      try { return await tmdb(`tv/${tmdbId}/season/${s.season_number}`); } catch (_) { return null; }
    }));
    meta.videos = [];
    for (const sd of seasonData) {
      if (!sd || !Array.isArray(sd.episodes)) continue;
      for (const ep of sd.episodes) {
        meta.videos.push({
          id: `${baseId}:${ep.season_number}:${ep.episode_number}`,
          title: ep.name || `Episode ${ep.episode_number}`,
          season: ep.season_number,
          episode: ep.episode_number,
          released: ep.air_date ? `${ep.air_date}T00:00:00.000Z` : undefined,
          overview: ep.overview || undefined,
        });
      }
    }
  }
  return cacheSet(cacheKey, { meta });
}

// ---------- HTTP ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'cache-control': 'public, max-age=3600',
  });
  res.end(body);
}

function landing(req, res) {
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const manifestUrl = `${proto}://${host}/manifest.json`;
  const configured = Boolean(TMDB_API_KEY);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Indian Movies &amp; Series — Stremio/Nuvio catalog</title>
<body style="font-family:system-ui;background:#111;color:#eee;max-width:640px;margin:40px auto;padding:0 20px;line-height:1.5">
<h1>Indian Movies &amp; Series</h1>
<p>Catalog-only addon: Hindi &amp; Punjabi movies and series, top rated and new Indian releases. No streams — playback comes from your own stream addons.</p>
<p>TMDB key: <b>${configured ? 'configured' : 'NOT set — set TMDB_API_KEY and restart'}</b></p>
<p>Install URL:<br><code>${manifestUrl}</code></p>
<p><a style="color:#8ab4ff" href="stremio://${host}/manifest.json">Install in Stremio</a></p>
<p>In Nuvio / Stremio: Addons → paste the install URL above → Install.</p>
</body>`);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = decodeURIComponent(url.pathname);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, OPTIONS' });
      return res.end();
    }
    if (path === '/' || path === '/configure') return landing(req, res);
    if (path === '/health') return sendJson(res, 200, { ok: true, tmdbKeyConfigured: Boolean(TMDB_API_KEY) });
    if (path === '/manifest.json') return sendJson(res, 200, manifest);

    // /catalog/:type/:id.json  and  /catalog/:type/:id/:extra.json
    let m = path.match(/^\/catalog\/([^/]+)\/([^/]+?)(?:\/([^/]+?))?\.json$/);
    if (m) {
      const extra = {};
      if (m[3]) for (const pair of m[3].split('&')) {
        const [k, v] = pair.split('=');
        extra[k] = decodeURIComponent(v || '');
      }
      try {
        return sendJson(res, 200, await catalogHandler(m[1], m[2], extra));
      } catch (err) {
        // Stremio expects {metas: []}; surface the reason in an extra field + log.
        console.error('catalog error:', err.message);
        return sendJson(res, 200, { metas: [], error: err.code === 'NO_KEY' ? 'TMDB_API_KEY is not set on the server' : 'Catalog fetch failed' });
      }
    }

    // /meta/:type/:id.json
    m = path.match(/^\/meta\/([^/]+)\/([^/]+?)\.json$/);
    if (m) {
      try {
        return sendJson(res, 200, await metaHandler(m[1], m[2]));
      } catch (err) {
        console.error('meta error:', err.message);
        return sendJson(res, 200, { meta: null });
      }
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (err) {
    console.error(err);
    return sendJson(res, 500, { error: 'internal error' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Indian catalog addon listening on http://127.0.0.1:${PORT}/manifest.json`);
    if (!TMDB_API_KEY) console.warn('WARNING: TMDB_API_KEY is not set — manifest works, catalogs will be empty.');
  });
}

module.exports = { server, manifest, catalogHandler, metaHandler, toMetaPreview, isIndian };
