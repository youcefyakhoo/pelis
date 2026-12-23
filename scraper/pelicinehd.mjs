// Adaptador del origen PeliCineHD (WordPress + tema ToroFilm).
//
// Este sitio NO expone sus fichas en la API REST (/movies, /series devuelven
// rest_no_route), así que hay que leer el HTML. Además está detrás de
// Cloudflare, que responde 403 "Just a moment..." a cualquier cliente HTTP que
// no sea un navegador real. Por eso las páginas se piden desde tu Chrome ya
// abierto (DevTools Protocol, puerto 9222 por defecto) y aquí solo se parsea:
// este módulo no escribe nada en el catálogo.
//
// Lo consume scraper/update-pelicinehd.mjs.

const SITE = "https://pelicinehd.com";
const DEFAULT_CDP = "http://127.0.0.1:9222";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- Chrome DevTools Protocol (sin dependencias: Node 22+ trae WebSocket) ----

async function listTargets(cdp) {
  const res = await fetch(`${cdp}/json/list`);
  if (!res.ok) throw new Error(`Chrome no responde en ${cdp} (${res.status}). Abre Chrome o usa --cdp.`);
  return res.json();
}

export async function connect({
  cdp = process.env.CHROME_CDP || DEFAULT_CDP,
  base = SITE,
  timeoutMs = 120000,
  log = console.log,
} = {}) {
  const origin = base.replace(/\/+$/, "");
  let target = (await listTargets(cdp)).find((t) => t.type === "page" && String(t.url).startsWith(origin));
  let createdTab = null;
  if (!target) {
    const res = await fetch(`${cdp}/json/new?${encodeURIComponent(`${origin}/`)}`, { method: "PUT" });
    if (!res.ok) throw new Error(`No se pudo abrir una pestaña en Chrome (${res.status}).`);
    target = await res.json();
    createdTab = target.id;
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message || JSON.stringify(msg.error))) : resolve(msg.result);
    }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error(`No se pudo conectar al CDP de Chrome en ${cdp}`)), { once: true });
  });

  const send = (method, params = {}, timeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP sin respuesta a ${method} en ${timeoutMs} ms`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  // Chrome congela los tabs en segundo plano y entonces Runtime.evaluate no
  // responde: traer el tab al frente antes de evaluar.
  await send("Page.bringToFront").catch(() => {});

  const evaluate = async (expression, timeoutMs = 30000) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) {
      const ex = r.exceptionDetails.exception;
      throw new Error((ex && (ex.description || ex.value)) || "error al evaluar en la página");
    }
    return r.result.value;
  };

  // Cloudflare intersticial: hay que esperar a que el navegador lo resuelva.
  const started = Date.now();
  const host = new URL(origin).host;
  let ready = false;
  while (Date.now() - started < timeoutMs) {
    const state = await evaluate("({ href: location.href, title: document.title, ready: document.readyState })");
    if (String(state.href).includes(host) && !/momento|moment/i.test(state.title)) {
      ready = true;
      break;
    }
    await sleep(1500);
  }
  if (!ready) {
    throw new Error(
      "Cloudflare no dejó entrar. Abre Chrome, visita " + origin + "/, resuelve el captcha si aparece y reintenta."
    );
  }

  log(`[pelicinehd] Chrome listo en ${origin}`);

  const fetchText = async (url, { retries = 1 } = {}) => {
    const abs = new URL(url, `${origin}/`).href;
    for (let attempt = 0; ; attempt++) {
      try {
        return await evaluate(
          `fetch(${JSON.stringify(abs)}, { credentials: "include" })
             .then(async (r) => {
               const t = await r.text();
               if (!r.ok) throw new Error(r.status + " " + ${JSON.stringify(abs)});
               return t;
             })`
        );
      } catch (e) {
        if (attempt >= retries) throw e;
        log(`[pelicinehd] reintento ${abs}: ${e.message}`);
        await sleep(3000);
      }
    }
  };

  // Lotes en paralelo: el navegador hace varias peticiones a la vez al mismo
  // origen, mucho más rápido que await secuencial para miles de fichas.
  const fetchMany = async (urls, { batch = 12 } = {}) => {
    const out = [];
    for (let i = 0; i < urls.length; i += batch) {
      const chunk = urls.slice(i, i + batch).map((u) => new URL(u, `${origin}/`).href);
      const expression =
        `Promise.allSettled(${JSON.stringify(chunk)}.map(u => ` +
        `fetch(u, { credentials: "include" }).then(async r => { ` +
        `const t = await r.text(); if (!r.ok) throw new Error(r.status + " " + u); return t; })))` +
        `.then(rs => rs.map(r => r.status === "fulfilled" ` +
        `? { ok: true, text: r.value } ` +
        `: { ok: false, error: String((r.reason && r.reason.message) || r.reason) }))`;
      const res = await evaluate(expression, 120000);
      out.push(...res);
    }
    return out;
  };

  const close = async () => {
    try {
      ws.close();
    } catch {}
    if (createdTab) {
      try {
        await fetch(`${cdp}/json/close/${createdTab}`);
      } catch {}
    }
  };

  return { evaluate, fetchText, fetchMany, close, base: origin };
}

// ---- utilidades de HTML ----

export function decodeEntities(s) {
  return String(s || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&(amp|quot|lt|gt|nbsp|hellip|ndash|mdash|rsquo|lsquo|ldquo|rdquo|apos);/g, (_, e) =>
      ({ amp: "&", quot: '"', lt: "<", gt: ">", nbsp: " ", hellip: "…", ndash: "–", mdash: "—", rsquo: "'", lsquo: "'", ldquo: "\u201C", rdquo: "\u201D", apos: "'" })[e]
    );
}

export function text(fragment) {
  return decodeEntities(String(fragment || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function anchorNames(fragment) {
  return [...String(fragment || "").matchAll(/<a[^>]*>([\s\S]*?)<\/a>/g)].map((m) => text(m[1])).filter(Boolean);
}

function articleBlock(html) {
  const start = html.indexOf('<article class="post single"');
  if (start < 0) return "";
  const end = html.indexOf("</article>", start);
  return html.slice(start, end < 0 ? undefined : end);
}

function normalizePoster(src) {
  if (!src) return null;
  let url = src.trim();
  if (url.startsWith("//")) url = `https:${url}`;
  if (!/^https?:/i.test(url)) return null;
  return url.replace(/\/t\/p\/w\d+\//, "/t/p/w300/");
}

function minutes(duration) {
  const s = String(duration || "");
  const h = s.match(/(\d+)\s*h/i);
  const m = s.match(/(\d+)\s*(m|min)/i);
  if (!h && !m) return null;
  return (h ? Number(h[1]) * 60 : 0) + (m ? Number(m[1]) : 0);
}

export function slugFromUrl(url) {
  const path = new URL(url).pathname.replace(/\/+$/, "");
  const slug = path.split("/").filter(Boolean).pop() || "";
  return decodeURIComponent(slug);
}

// ---- parser de fichas ----

export function parseItemPage(html, url) {
  const type = /\/series\//.test(new URL(url).pathname) ? "series" : "movie";
  const block = articleBlock(html);
  if (!block) return null;

  const h1 = block.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const title = text(h1 ? h1[1] : "");
  if (!title) return null;

  const genresBlock = block.match(/<span class="genres">([\s\S]*?)<\/span>/i);
  const genres = genresBlock
    ? [...genresBlock[1].matchAll(/<a[^>]*href="[^"]*\/category\/([^"/]+)\/?[^"]*"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => ({
        slug: decodeURIComponent(m[1]),
        name: text(m[2]),
      }))
    : [];

  const desc = block.match(/<div class="description">([\s\S]*?)<\/div>/i);
  const synopsis = desc ? text(desc[1]) : null;

  const people = {};
  for (const li of block.match(/<li>[\s\S]*?<\/li>/g) || []) {
    const label = text((li.match(/<span>([\s\S]*?)<\/span>/) || [])[1] || "").toLowerCase();
    const names = anchorNames(li);
    if (/director|creador/.test(label)) people.director = names;
    else if (/actor|reparto|elenco/.test(label)) people.cast = names;
  }

  const vote = block.match(/<span class="vote[^"]*"><span class="num">([\d.]+)<\/span>/i);
  const year = block.match(/<span class="year[^"]*">\s*(\d{4})\s*<\/span>/i);
  const duration = block.match(/<span class="duration[^"]*">([\s\S]*?)<\/span>/i);
  const seasons = block.match(/<span class="seasons">[\s\S]*?<span>(\d+)<\/span>/i);
  const episodesTotal = block.match(/<span class="episodes">[\s\S]*?<span>(\d+)<\/span>/i);
  const poster = block.match(/<div class="post-thumbnail[^"]*">[\s\S]*?<img[^>]*src="([^"]+)"/i);
  // La fecha de publicación real solo aparece en el JSON-LD (WebPage.datePublished).
  const published = html.match(/"datePublished"\s*:\s*"([^"]+)"/);

  const item = {
    type,
    title,
    slug: slugFromUrl(url),
    date: published ? published[1] : null,
    player: parsePlayer(html),
    poster: normalizePoster(poster && poster[1]),
    backdrop: null,
    year: year ? Number(year[1]) : null,
    rating: vote ? Number(vote[1]) : null,
    runtime: type === "movie" ? minutes(duration && duration[1]) : null,
    genres,
    director: (people.director || []).map((name) => ({ name, role: null, photo: null })),
    cast: (people.cast || []).map((name) => ({ name, role: null, photo: null })),
    synopsis,
    sourceUrl: url,
  };

  if (type === "series") {
    item.seasons = seasons ? Number(seasons[1]) : null;
    item.episodesTotal = episodesTotal ? Number(episodesTotal[1]) : null;
    item.episodes = parseEpisodes(html);
  }

  return item;
}

// Reproductor propio del sitio: el iframe apunta a
// /?trembed=<n>&trid=<id>&trtype=<n> y las opciones llevan el nombre del server.
export function parsePlayer(html) {
  const srcs = [...String(html).matchAll(/(?:src|data-src)="([^"]*trembed=[^"]*)"/gi)].map((m) =>
    m[1].replace(/&#0?38;/g, "&").replace(/&amp;/g, "&")
  );
  const servers = [...String(html).matchAll(/<span class="server">([\s\S]*?)<\/span>/gi)].map((m) => text(m[1]));
  const seen = new Set();
  const options = [];
  for (const src of srcs) {
    const trembed = src.match(/trembed=(\d+)/);
    const trid = src.match(/trid=(\d+)/);
    const trtype = src.match(/trtype=(\d+)/);
    if (!trid || seen.has(trid[1])) continue;
    seen.add(trid[1]);
    options.push({
      trembed: Number(trembed ? trembed[1] : 0),
      trid: Number(trid[1]),
      trtype: Number(trtype ? trtype[1] : 1),
      server: servers[options.length] || null,
    });
  }
  return options.length ? options[0] : null;
}

// URL del reproductor final que devuelve /?trembed=...&trid=...&trtype=...
// (voe.sx, filemoon.sx, streamwish.to, ...). Esos hosts SÍ permiten incrustar,
// a diferencia del envoltorio de pelicinehd.com (Cloudflare 403 a iframes).
export function parseEmbedUrl(html) {
  const m = String(html).match(/<iframe[^>]*\bsrc\s*=\s*"([^"]+)"/i);
  if (!m) return null;
  let url = m[1]
    .replace(/&#0?38;/g, "&")
    .replace(/&amp;/g, "&")
    .trim();
  if (url.startsWith("//")) url = `https:${url}`;
  if (!/^https?:\/\//i.test(url)) return null;
  return url;
}

export function parseEpisodes(html) {
  const out = [];
  const seen = new Set();
  for (const m of String(html).matchAll(/<article class="post[^"]*episodes[^"]*">([\s\S]*?)<\/article>/g)) {
    const block = m[1];
    const num = block.match(/<span class="num-epi">\s*(\d+)x(\d+)\s*<\/span>/i);
    if (!num) continue;
    const season = Number(num[1]);
    const episode = Number(num[2]);
    const key = `${season}x${episode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const t = block.match(/<h2[^>]*class="[^"]*entry-title[^"]*"[^>]*>([\s\S]*?)<\/h2>/i);
    const href = block.match(/<a href="([^"]+\/episode\/[^"]+)"[^>]*class="lnk-blk"/i);
    out.push({
      season: String(season),
      episode: String(episode),
      title: text(t ? t[1] : "") || `Episodio ${episode}`,
      date: null,
      url: href ? href[1] : null,
    });
  }
  out.sort((a, b) => Number(a.season) - Number(b.season) || Number(a.episode) - Number(b.episode));
  return out;
}

// ---- descubrimiento por sitemaps ----

export async function discover(session, { log = console.log } = {}) {
  const index = await session.fetchText("/sitemap_index.xml");
  const maps = [...index.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const result = { movies: [], series: [] };
  for (const map of maps) {
    const kind = /series/i.test(map) ? "series" : /movies/i.test(map) ? "movies" : null;
    if (!kind) continue;
    const xml = await session.fetchText(map);
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
      .map((m) => m[1])
      .filter((u) => new RegExp(`/${kind}/[^/]+/?$`).test(new URL(u).pathname));
    result[kind].push(...locs);
    log(`[pelicinehd] ${map}: ${locs.length} fichas`);
  }
  result.movies = [...new Set(result.movies)];
  result.series = [...new Set(result.series)];
  return result;
}
