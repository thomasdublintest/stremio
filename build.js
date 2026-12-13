#!/usr/bin/env node
/*
 * IPTV-org Stremio addon: static build
 * -------------------------------------
 * Downloads every stream listed at https://iptv-org.github.io and writes a
 * complete Stremio addon as plain JSON files into ./dist. Those files can be
 * hosted anywhere static (GitHub Pages, Netlify, Cloudflare Pages). No server.
 *
 *   node build.js              (needs Node.js 18+, no packages)
 *
 * Environment variables (all optional):
 *   INCLUDE_NSFW=1   also include channels iptv-org marks as adult
 *   OUT_DIR          output folder (default ./dist)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API = process.env.IPTV_API_BASE || 'https://iptv-org.github.io/api';
const OUT = path.resolve(process.env.OUT_DIR || path.join(__dirname, 'dist'));
const INCLUDE_NSFW = process.env.INCLUDE_NSFW === '1';
const PAGE = 100;
const PREFIX = 'iptvorg-'; // only URL-safe characters, so static hosting needs no encoding tricks

async function getJSON(name) {
  const res = await fetch(`${API}/${name}.json`, { headers: { 'User-Agent': 'iptv-org-stremio-static' } });
  if (!res.ok) throw new Error(`${name}.json: HTTP ${res.status}`);
  return res.json();
}

function pickLogo(logos) {
  if (!logos || !logos.length) return undefined;
  const score = l => (l.feed ? 0 : 1e6) + (l.in_use === false ? 0 : 5e5) + (l.format === 'SVG' ? 0 : 1000) + (l.width || 0);
  return logos.slice().sort((a, b) => score(b) - score(a))[0].url;
}

const safeId = s => s.replace(/[^A-Za-z0-9._-]/g, '_');

async function load() {
  const [channels, streams, logos, categories, countries, feeds, blocklist] = await Promise.all([
    getJSON('channels'), getJSON('streams'), getJSON('logos'), getJSON('categories'),
    getJSON('countries'), getJSON('feeds').catch(() => []), getJSON('blocklist').catch(() => []),
  ]);

  const blocked = new Set(blocklist.map(b => b.channel));
  const catName = new Map(categories.map(c => [c.id, c.name]));
  const countryName = new Map(countries.map(c => [c.code, c.name]));
  const feedName = new Map(feeds.map(f => [`${f.channel}@${f.id}`, f.name]));
  const chanById = new Map(channels.map(c => [c.id, c]));
  const logosBy = new Map();
  for (const l of logos) {
    if (!logosBy.has(l.channel)) logosBy.set(l.channel, []);
    logosBy.get(l.channel).push(l);
  }

  const items = new Map();
  for (const s of streams) {
    if (!s.url) continue;
    const ch = s.channel ? chanById.get(s.channel) : null;
    if (ch && blocked.has(ch.id)) continue;
    if (ch && ch.is_nsfw && !INCLUDE_NSFW) continue;

    const key = ch ? safeId(ch.id) : 'u_' + crypto.createHash('sha1').update(s.url).digest('hex').slice(0, 16);
    let item = items.get(key);
    if (!item) {
      const cats = ch ? (ch.categories || []).map(id => catName.get(id) || id) : [];
      const country = ch && ch.country ? (countryName.get(ch.country) || ch.country) : '';
      item = {
        id: PREFIX + key,
        name: ch ? ch.name : (s.title || 'Unknown channel'),
        logo: ch ? pickLogo(logosBy.get(ch.id)) : undefined,
        genres: cats.length ? cats : ['Uncategorized'],
        country: country || 'Unknown',
        website: ch && ch.website,
        altNames: ch ? (ch.alt_names || []) : [],
        network: ch && ch.network,
        closed: ch && ch.closed,
        streams: [],
      };
      items.set(key, item);
    }

    const feed = s.feed && ch ? feedName.get(`${ch.id}@${s.feed}`) || s.feed : null;
    const label = [feed, s.quality, ...(s.labels || [])].filter(Boolean).join(' · ');
    const headers = {};
    if (s.user_agent) headers['User-Agent'] = s.user_agent;
    if (s.referrer) {
      headers['Referer'] = s.referrer;
      try { headers['Origin'] = new URL(s.referrer).origin; } catch {}
    }
    const stream = {
      url: s.url,
      name: 'IPTV-org',
      title: [s.title || item.name, label].filter(Boolean).join('\n'),
      behaviorHints: { notWebReady: true },
    };
    if (Object.keys(headers).length) stream.behaviorHints.proxyHeaders = { request: headers };
    item.streams.push(stream);
  }

  const list = [...items.values()].sort((a, b) => a.name.localeCompare(b.name));
  // Genre names end up in file names, so leave out any containing / or &.
  const used = f => [...new Set(list.flatMap(f))].filter(g => !/[\/&]/.test(g)).sort((a, b) => a.localeCompare(b));
  return { list, categories: used(i => i.genres), countries: used(i => [i.country]), logosBy };
}

// ------------------------------------------------------------ writing ----

let fileCount = 0;
function write(rel, data) {
  const file = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  fileCount++;
}

const preview = i => ({ id: i.id, type: 'tv', name: i.name, poster: i.logo, posterShape: 'square', logo: i.logo, genres: i.genres });

function fullMeta(i) {
  const lines = [
    `Country: ${i.country}`,
    `Categories: ${i.genres.join(', ')}`,
    i.network && `Network: ${i.network}`,
    i.altNames.length && `Also known as: ${i.altNames.join(', ')}`,
    i.closed && `Closed: ${i.closed}`,
    `${i.streams.length} stream${i.streams.length === 1 ? '' : 's'} available`,
  ].filter(Boolean);
  return { ...preview(i), background: i.logo, description: lines.join('\n'), website: i.website || undefined };
}

// Stremio asks for e.g. /catalog/tv/<id>/genre=News&skip=100.json.
// Genre values may arrive with spaces as "%20" (the host decodes it to a space)
// or as "+" (left as is), so names with spaces get both versions.
function genreNames(g) {
  return g.includes(' ') ? [g, g.replace(/ /g, '+')] : [g];
}

function writeCatalog(catId, list, genre) {
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  for (let p = 0; p < pages; p++) {
    const body = { metas: list.slice(p * PAGE, (p + 1) * PAGE).map(preview) };
    const skip = p * PAGE;
    const names = [];
    if (!genre) {
      names.push(p === 0 ? `${catId}.json` : `${catId}/skip=${skip}.json`);
    } else {
      for (const g of genreNames(genre)) {
        names.push(`${catId}/genre=${g}${p ? `&skip=${skip}` : ''}.json`);
        if (p) names.push(`${catId}/skip=${skip}&genre=${g}.json`);
      }
    }
    for (const n of names) write(`catalog/tv/${n}`, body);
  }
}

function landing(d) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>IPTV-org for Stremio</title><style>
body{font-family:system-ui,sans-serif;background:#0f0d1a;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}
main{max-width:36rem;padding:2rem;text-align:center}a.btn{display:inline-block;background:#7b5bf5;color:#fff;padding:.9rem 1.6rem;border-radius:.6rem;text-decoration:none;font-weight:600;margin:1rem 0}
code{background:#221d38;padding:.3rem .5rem;border-radius:.3rem;word-break:break-all}p{line-height:1.5;color:#bbb}</style></head>
<body><main><h1>IPTV-org for Stremio</h1>
<p>${d.list.length.toLocaleString('en')} channels · ${d.streamCount.toLocaleString('en')} streams<br>Updated ${new Date().toUTCString()}</p>
<a class="btn" id="install" href="#">Install in Stremio</a>
<p>Or paste this into Stremio's addon search box:<br><code id="url"></code></p></main>
<script>
const u = new URL('manifest.json', location.href).href;
document.getElementById('url').textContent = u;
document.getElementById('install').href = u.replace(/^https?:\\/\\//, 'stremio://');
</script></body></html>`;
}


// ------------------------------------------------- Irish TV shortcuts ----
// A second, separate addon in dist/irish/. Each channel is a shortcut that
// opens the RTÉ Player app (or website). No video is fetched or copied.

const RTE_TV_APP = 'com.twentyfouri.tvbridge.rte'; // RTÉ Player for Android TV / Google TV
const IRISH = [
  { key: 'rte-one',  name: 'RTÉ One',  logoId: 'RTEOne.ie',  about: "RTÉ's main channel: news, drama, entertainment and the Late Late Show." },
  { key: 'rte-2',    name: 'RTÉ2',     logoId: 'RTE2.ie',    about: 'Sport, entertainment, comedy and films.' },
  { key: 'rte-news', name: 'RTÉ News', logoId: 'RTENews.ie', about: 'Rolling news and current affairs.' },
  { key: 'rte-kids', name: 'RTÉjr / RTÉ Kids', logoId: 'RTEjr.ie', about: "Children's programmes." },
];

function irishStreams(ch) {
  return [
    { name: 'RTÉ Player', title: `▶ Watch ${ch.name}\nOpens the RTÉ Player app`, externalUrl: `intent:#Intent;package=${RTE_TV_APP};end` },
    { name: 'RTÉ Player', title: `▶ Watch ${ch.name} (option 2)\nOpens RTÉ Player through the Play Store`, externalUrl: `market://launch?id=${RTE_TV_APP}` },
    { name: 'RTÉ Player', title: `🌐 Watch ${ch.name} on rte.ie\nFor phones and computers`, externalUrl: 'https://www.rte.ie/player/' },
  ];
}

function writeIrish(d) {
  const dir = 'irish';
  const logo = ch => pickLogo(d.logosBy.get(ch.logoId));
  const prev = ch => ({ id: `irishtv-${ch.key}`, type: 'tv', name: ch.name, poster: logo(ch), posterShape: 'square', logo: logo(ch) });
  write(`${dir}/manifest.json`, {
    id: 'org.irishtv.shortcuts',
    version: '1.0.0',
    name: 'Irish TV Channels',
    description: 'Shortcuts to the live RTÉ channels. Each one opens the RTÉ Player app.',
    resources: ['catalog', 'meta', 'stream'],
    types: ['tv'],
    idPrefixes: ['irishtv-'],
    catalogs: [{ type: 'tv', id: 'irish-tv', name: 'Irish TV Channels' }],
    behaviorHints: { configurable: false },
  });
  write(`${dir}/catalog/tv/irish-tv.json`, { metas: IRISH.map(prev) });
  for (const ch of IRISH) {
    write(`${dir}/meta/tv/irishtv-${ch.key}.json`, { meta: { ...prev(ch), background: logo(ch), description: `${ch.about}\n\nOpens in the RTÉ Player app.` } });
    write(`${dir}/stream/tv/irishtv-${ch.key}.json`, { streams: irishStreams(ch) });
  }
  write(`${dir}/index.html`, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Irish TV Channels for Stremio</title><style>
body{font-family:system-ui,sans-serif;background:#0f0d1a;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}
main{max-width:36rem;padding:2rem;text-align:center}a.btn{display:inline-block;background:#1d8a4e;color:#fff;padding:.9rem 1.6rem;border-radius:.6rem;text-decoration:none;font-weight:600;margin:1rem 0}
code{background:#221d38;padding:.3rem .5rem;border-radius:.3rem;word-break:break-all}p{line-height:1.5;color:#bbb}</style></head>
<body><main><h1>Irish TV Channels</h1><p>Shortcuts to RTÉ One, RTÉ2, RTÉ News and RTÉjr that open the RTÉ Player app.</p>
<a class="btn" id="install" href="#">Install in Stremio</a>
<p>Or paste this into Stremio's addon search box:<br><code id="url"></code></p></main>
<script>
const u = new URL('manifest.json', location.href).href;
document.getElementById('url').textContent = u;
document.getElementById('install').href = u.replace(/^https?:\\/\\//, 'stremio://');
</script></body></html>`);
}

async function main() {
  console.log(`Downloading from ${API} …`);
  const d = await load();
  d.streamCount = d.list.reduce((n, i) => n + i.streams.length, 0);
  console.log(`${d.list.length} channels, ${d.streamCount} streams`);

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  write('manifest.json', {
    id: 'org.iptv.community.stremio.static',
    version: '2.0.' + Math.floor(Date.now() / 86400000),
    name: 'IPTV-org',
    description: `Every publicly available stream from iptv-org.github.io (${d.list.length} channels, ${d.streamCount} streams). Updated daily.`,
    logo: 'https://avatars.githubusercontent.com/u/58262212',
    resources: ['catalog', 'meta', 'stream'],
    types: ['tv'],
    idPrefixes: [PREFIX],
    catalogs: [
      { type: 'tv', id: 'iptvorg-category', name: 'IPTV-org · Categories', extra: [{ name: 'genre', options: d.categories }, { name: 'skip' }] },
      { type: 'tv', id: 'iptvorg-country', name: 'IPTV-org · Countries', extra: [{ name: 'genre', options: d.countries, isRequired: true }, { name: 'skip' }] },
    ],
    behaviorHints: { configurable: false },
  });

  writeCatalog('iptvorg-category', d.list, null);
  for (const g of d.categories) writeCatalog('iptvorg-category', d.list.filter(i => i.genres.includes(g)), g);
  for (const c of d.countries) writeCatalog('iptvorg-country', d.list.filter(i => i.country === c), c);

  for (const i of d.list) {
    write(`meta/tv/${i.id}.json`, { meta: fullMeta(i) });
    write(`stream/tv/${i.id}.json`, { streams: i.streams });
  }

  writeIrish(d);
  write('index.html', landing(d));
  write('.nojekyll', '');
  console.log(`Wrote ${fileCount} files to ${OUT}`);
}

main().catch(e => { console.error(e); process.exit(1); });
