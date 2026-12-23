// Rellena los ids de TMDB (y de IMDb cuando la ficha lo tiene) de títulos del
// catálogo que llegaron sin ellos, p. ej. las fichas de PeliCineHD.
//
// Sin esos ids el reproductor no puede resolver los servidores de
// data/servers.json: las plantillas usan {tmdb} e {imdb}.
//
// La web de TMDB también está detrás de Cloudflare, así que la búsqueda se hace
// desde Chrome (mismo puente CDP que scraper/pelicinehd.mjs). No inventa ids:
// si el título no coincide con ningún resultado, la ficha se queda igual.
//
// TMDB limita el ritmo (HTTP 429): el script espera con backoff creciente y
// reintenta el mismo título en vez de contarlo como "sin coincidencia".
//
// Uso:
//   node scripts/fill-tmdb-ids.mjs                 # todas las que no tengan tmdb
//   node scripts/fill-tmdb-ids.mjs --limit 20
//   node scripts/fill-tmdb-ids.mjs --source pelicinehd --dry-run
//   node scripts/fill-tmdb-ids.mjs --cdp http://127.0.0.1:9222

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "../scraper/pelicinehd.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = argv[i + 1];
  return next && !next.startsWith("--") ? next : true;
};
const hasFlag = (name) => argv.includes(`--${name}`);

const LIMIT = Number(arg("limit", 0)) || 0;
const DRY_RUN = hasFlag("dry-run");
const DEBUG = hasFlag("debug");
const SOURCE = arg("source", null);
const CDP = arg("cdp", process.env.CHROME_CDP || "http://127.0.0.1:9222");
const DELAY_MS = Math.max(0, Number(arg("delay", process.env.FILL_DELAY_MS || 800)));

function resolveDataDir() {
  const explicit = arg("catalog");
  if (typeof explicit === "string") return path.dirname(path.resolve(explicit));
  const candidates = [process.env.PELIS_DATA_DIR, path.join(ROOT, "data"), path.join(ROOT, "site", "data")]
    .filter(Boolean)
    .map((p) => path.resolve(p));
  return candidates.find((p) => existsSync(path.join(p, "catalog.json"))) || candidates[0];
}

const DATA_DIR = resolveDataDir();
const CATALOG_PATH = path.join(DATA_DIR, "catalog.json");
const catalog = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));

const targets = [...(catalog.movies || []), ...(catalog.series || [])].filter(
  (item) => !String(item.tmdb || "").trim() && (!SOURCE || item.source === SOURCE)
);
const selected = LIMIT > 0 ? targets.slice(0, LIMIT) : targets;
console.log(`[fill] ${targets.length} fichas sin id de TMDB; proceso ${selected.length}${SOURCE ? ` (origen ${SOURCE})` : ""}`);

if (!selected.length) process.exit(0);

// De los resultados de búsqueda se elige el primero cuya ficha de TMDB tenga
// el mismo año (o ±1). El título que muestra TMDB suele ser el original, así
// que el año es lo que evita asignar el id de otro título con nombre parecido.
// Preferible sin servidor que con el id equivocado.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const session = await connect({ base: "https://www.themoviedb.org", cdp: CDP });
  let filled = 0;
  let skipped = 0;
  let failed = 0;
  let rateWait = 0;
  let sinceRate = 0;
  let retryAfter = null;

  const backoff = async () => {
    rateWait = Math.min(rateWait ? rateWait * 2 : 60000, 600000);
    sinceRate = 0;
    console.log(`[fill] TMDB limitó las peticiones (429); espero ${Math.round(rateWait / 1000)} s`);
    await sleep(rateWait);
  };

  // Procesa un título. Devuelve "filled" | "skipped" | "failed" | "rate".
  const attempt = async (item) => {
    const kind = item.type === "series" ? "tv" : "movie";
    const label = `${item.type} ${item.title} (${item.year || "?"})`;

    const search = await session.evaluate(`
      (async () => {
        const res = await fetch(${JSON.stringify(`/search/${kind}?query=`)} + encodeURIComponent(${JSON.stringify(item.title)}));
        const html = await res.text();
        if (!res.ok) return { rate: res.status === 429 || /Too Many Requests/i.test(html.slice(0, 3000)), retryAfter: Number(res.headers.get("retry-after")) || null, items: [] };
        const doc = new DOMParser().parseFromString(html, "text/html");
        const map = new Map();
        for (const a of doc.querySelectorAll('a[href^="/${kind}/"]')) {
          const m = (a.getAttribute("href") || "").match(/^\\/${kind}\\/(\\d+)/);
          if (!m) continue;
          const id = m[1];
          let node = a, best = a;
          for (let k = 0; k < 7 && node; k++) {
            node = node.parentElement;
            if (!node) break;
            if (node.querySelector("h2")) best = node;
            if (node.querySelector("h2") && /\\b(19|20)\\d{2}\\b/.test(node.textContent || "")) { best = node; break; }
          }
          const h2 = best.querySelector("h2");
          const text = (best.textContent || "").replace(/\\s+/g, " ").trim();
          const year = (text.match(/\\b(19|20)\\d{2}\\b/) || [])[0] || null;
          const title = h2 ? h2.textContent.trim() : null;
          const prev = map.get(id);
          if (!prev || (title && !prev.title)) map.set(id, { id, title, year: year || (prev && prev.year) || null });
        }
        return { rate: false, items: [...map.values()].slice(0, 20) };
      })()
    `);
    if (search.rate) {
      retryAfter = search.retryAfter || null;
      return "rate";
    }

    const pool = (search.items || []).slice(0, 6);
    let chosen = null;
    for (const c of pool) {
      const info = await session.evaluate(`
        fetch(${JSON.stringify(`/${kind}/${c.id}`)})
          .then((r) => r.text().then((t) => ({ ok: r.ok, status: r.status, ra: Number(r.headers.get("retry-after")) || null, t })))
          .then(({ ok, status, ra, t }) => {
            if (!ok) return { rate: status === 429 || /Too Many Requests/i.test(t.slice(0, 3000)), retryAfter: ra, year: null, imdb: null };
            const d = new DOMParser().parseFromString(t, "text/html");
            const rel = (d.querySelector(".release") || {}).textContent || "";
            const h2 = [...d.querySelectorAll("h2")].map((e) => e.textContent).join(" ");
            const ym = rel.match(/\\d{4}/) || h2.match(/\\((\\d{4})\\)/);
            const im = t.match(/imdb\\.com\\/title\\/(tt\\d+)/);
            return { rate: false, year: ym ? Number(ym[0].replace(/\\D/g, "")) : null, imdb: im ? im[1] : null };
          })
      `);
      if (info.rate) {
        retryAfter = info.retryAfter || null;
        return "rate";
      }
      if (!item.year) {
        chosen = { ...c, ...info };
        break;
      }
      if (info.year && Math.abs(Number(item.year) - Number(info.year)) <= 1) {
        chosen = { ...c, ...info };
        break;
      }
      if (DEBUG) console.log(`[fill]   descarto ${c.id} ${c.title} (${info.year}) por año`);
    }

    if (!chosen) {
      console.log(`[fill] sin coincidencia de año: ${label}`);
      if (DEBUG) console.log(`[fill]   candidatos: ${JSON.stringify((search.items || []).slice(0, 6))}`);
      return "skipped";
    }
    if (!DRY_RUN) {
      item.tmdb = String(chosen.id);
      if (chosen.imdb) item.externalId = chosen.imdb;
    }
    console.log(`[fill] ${DRY_RUN ? "haría" : "ok"} ${label} -> tmdb=${chosen.id} año=${chosen.year || "?"}${chosen.imdb ? ` imdb=${chosen.imdb}` : ""}`);
    return "filled";
  };

  try {
    for (let i = 0; i < selected.length; i++) {
      const item = selected[i];
      if (DEBUG) console.log(`[fill] ${i + 1}/${selected.length}`);
      let outcome = "rate";
      while (outcome === "rate") {
        try {
          outcome = await attempt(item);
        } catch (e) {
          failed++;
          console.log(`[fill] error ${item.type} ${item.title}: ${e.message}`);
          outcome = "failed";
        }
        if (outcome === "rate") {
          // Si TMDB pide esperar horas, no tiene sentido quedarse colgado.
          if (retryAfter && retryAfter > 600) {
            console.log(`[fill] TMDB pide esperar ${retryAfter} s; paro por ahora (se retoma en otra corrida)`);
            break;
          }
          await backoff();
        }
      }
      if (outcome === "filled") {
        filled++;
        if (++sinceRate >= 20 && rateWait) rateWait = Math.max(60000, Math.floor(rateWait / 2));
        if (!DRY_RUN && filled % 15 === 0) writeFileSync(CATALOG_PATH, JSON.stringify(catalog));
      } else if (outcome === "skipped") {
        skipped++;
      }
      await sleep(DELAY_MS);
    }

    if (!DRY_RUN && filled) {
      catalog.meta = catalog.meta || {};
      catalog.meta.tmdbFill = { lastRun: new Date().toISOString(), filled, skipped, failed };
      writeFileSync(CATALOG_PATH, JSON.stringify(catalog));
      console.log(`[fill] catálogo actualizado: ${CATALOG_PATH}`);
    }
    console.log(`[fill] resumen: ${filled} con id, ${skipped} sin coincidencia, ${failed} con error${DRY_RUN ? " (dry-run)" : ""}`);
  } finally {
    await session.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`[fill] ${e.message}`);
    process.exit(1);
  });
