'use strict';
// GIF search for the table chat, using GIPHY (https://developers.giphy.com).
// Off unless GIPHY_API_KEY is set. Searches go through this server, so players' browsers never
// see the API key, results are filtered to family-friendly ratings, and chat messages can only
// use GIFs that came back from one of our own searches (no arbitrary image links).

const API = 'https://api.giphy.com/v1/gifs';
const RATINGS = ['g', 'pg', 'pg-13'];
const LIMIT = 12; // fewer, bigger GIFs are easier to see (especially on phones)

function createGifs({ apiKey = process.env.GIPHY_API_KEY, rating = process.env.GIF_RATING, fetchImpl = globalThis.fetch } = {}) {
  const key = String(apiKey || '').trim();
  const rate = RATINGS.includes(String(rating || '').toLowerCase()) ? String(rating).toLowerCase() : 'g';
  const known = new Map(); // id -> { url, w, h, title }  (GIFs our searches returned)
  const cache = new Map(); // query -> { at, results }
  const CACHE_MS = 10 * 60_000;

  const okUrl = (u) => {
    try { const x = new URL(u); return x.protocol === 'https:' && /(^|\.)giphy\.com$/.test(x.hostname); } catch { return false; }
  };

  function remember(item) {
    known.set(item.id, item);
    if (known.size > 5000) known.delete(known.keys().next().value);
  }

  async function search(q, offset = 0) {
    if (!key) throw new Error('GIFs are not set up on this server.');
    q = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 50);
    offset = Math.max(0, Math.min(200, Number(offset) || 0));
    const ck = `${q.toLowerCase()}|${offset}`;
    const hit = cache.get(ck);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.results;
    const params = new URLSearchParams({ api_key: key, limit: String(LIMIT), offset: String(offset), rating: rate, bundle: 'messaging_non_clips' });
    if (q) { params.set('q', q); params.set('lang', 'en'); }
    const res = await fetchImpl(`${API}/${q ? 'search' : 'trending'}?${params}`, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error('GIF search is unavailable right now.');
    const body = await res.json();
    const results = [];
    for (const g of body.data || []) {
      if (!g || !/^[A-Za-z0-9]{4,40}$/.test(g.id || '')) continue;
      if (g.rating && !RATINGS.slice(0, RATINGS.indexOf(rate) + 1).includes(g.rating)) continue;
      const im = g.images || {};
      const full = im.fixed_width || im.fixed_height || im.downsized;
      const small = full || im.fixed_width_small; // previews are shown large enough to need the 200px version
      const url = full && (full.webp || full.url);
      const preview = small && (small.webp || small.url);
      if (!okUrl(url) || !okUrl(preview)) continue;
      const item = { id: g.id, url, preview, w: Number(full.width) || 200, h: Number(full.height) || 150, title: String(g.title || 'GIF').slice(0, 80) };
      remember(item);
      results.push(item);
    }
    cache.set(ck, { at: Date.now(), results });
    if (cache.size > 300) cache.delete(cache.keys().next().value);
    return results;
  }

  /** The GIF for a chat message, if it came from one of our searches. */
  function resolve(id) {
    const g = known.get(String(id || ''));
    return g ? { id: g.id, url: g.url, w: g.w, h: g.h, title: g.title } : null;
  }

  return { enabled: !!key, rating: rate, search, resolve };
}

module.exports = { createGifs };
