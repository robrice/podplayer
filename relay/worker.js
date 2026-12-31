// VERSION 2 (2026-12-31) podplayer-relay
// Fetches a podcast feed for the Podplayer web app and returns it with a CORS header.
// Only answers pages served from Podplayer's site (or a local test server), only passes back
// RSS/Atom/OPML text (never audio), and keeps nothing: no logs, no storage, no cache.
// ?where=<audio url> follows an audio link's redirects and returns only the final address, for
// hosts (Substack) whose first hop blocks web apps but whose final file server allows them.
const SITE = 'https://robrice.github.io';
const allowed = origin => origin === SITE || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

export default {
  async fetch(req) {
    const origin = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': allowed(origin) ? origin : SITE, Vary: 'Origin' };
    const reply = (body, status = 200, extra = {}) => new Response(body, { status, headers: { ...cors, ...extra } });

    if (req.method === 'OPTIONS') return reply(null, 204, { 'Access-Control-Allow-Methods': 'GET' });
    if (req.method !== 'GET' || !allowed(origin)) return reply('Forbidden', 403);

    const where = new URL(req.url).searchParams.get('where') || '';
    if (where) return reply(JSON.stringify({ url: await finalAddress(where) }), 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });

    const url = new URL(req.url).searchParams.get('url') || '';
    if (!/^https?:\/\//i.test(url)) return reply('Missing url', 400);

    let up;
    try {
      up = await fetch(url, {
        headers: { 'User-Agent': 'Podplayer feed relay', Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
        redirect: 'follow',
        cf: { cacheTtl: 0 },
      });
    } catch (err) {
      return reply(`Could not reach the feed: ${err.message}`, 502);
    }
    if (!up.ok) return reply(`Upstream error ${up.status}`, 502);
    const body = await up.text();
    if (!/<(rss|feed|opml)[\s>]/i.test(body.slice(0, 5000))) return reply('Not a podcast feed', 415);
    return reply(body, 200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-store' });
  },
};

// Follow up to 6 redirects without downloading the audio itself.
async function finalAddress(start) {
  let url = start;
  for (let hop = 0; hop < 6 && /^https?:\/\//i.test(url); hop++) {
    let res;
    try { res = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': 'Podplayer feed relay', Range: 'bytes=0-0' } }); }
    catch { return url; }
    res.body?.cancel();
    const next = res.headers.get('Location');
    if (res.status < 300 || res.status > 399 || !next) return url;
    url = new URL(next, url).href;
  }
  return url;
}
