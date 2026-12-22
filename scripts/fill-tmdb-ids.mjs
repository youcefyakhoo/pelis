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
const DELAY_MS = Math.max(0, Number(arg("delay", process.env.FILL_DELAY_MS || 400)));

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
  try {
    for (let i = 0; i < selected.length; i++) {
      const item = selected[i];
      const kind = item.type === "series" ? "tv" : "movie";
      const label = `${i + 1}/${selected.length} ${item.type} ${item.title} (${item.year || "?"})`;
      try {
        // 1) búsqueda: devuelve las tarjetas con id, título y año
        const cands = await session.evaluate(`
          (async () => {
            const html = await (await fetch(${JSON.stringify(`/search/${kind}?query=`)} + encodeURIComponent(${JSON.stringify(item.title)}))).text();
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
            return [...map.values()].slice(0, 20);
          })()
        `);
        const pool = (cands || []).slice(0, 6);
        let chosen = null;
        for (const c of pool) {
          const info = await session.evaluate(`
            fetch(${JSON.stringify(`/${kind}/${c.id}`)})
              .then((r) => r.text())
              .then((t) => {
                const d = new DOMParser().parseFromString(t, "text/html");
                const rel = (d.querySelector(".release") || {}).textContent || "";
                const h2 = [...d.querySelectorAll("h2")].map((e) => e.textContent).join(" ");
                const ym = rel.match(/\\d{4}/) || h2.match(/\\((\\d{4})\\)/);
                const im = t.match(/imdb\\.com\\/title\\/(tt\\d+)/);
                return { year: ym ? Number(ym[0].replace(/\\D/g, "")) : null, imdb: im ? im[1] : null };
              })
          `);
          // Sin año en la ficha del catálogo no hay con qué confirmar: se toma
          // el primer resultado de TMDB (orden de relevancia). Con año, solo se
          // acepta una ficha de TMDB del mismo año (±1).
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
          skipped++;
          console.log(`[fill] sin coincidencia de año: ${label}`);
          if (DEBUG) console.log(`[fill]   candidatos: ${JSON.stringify((cands || []).slice(0, 6))}`);
          continue;
        }

        if (!DRY_RUN) {
          item.tmdb = String(chosen.id);
          if (chosen.imdb) item.externalId = chosen.imdb;
        }
        filled++;
        console.log(`[fill] ${DRY_RUN ? "haría" : "ok"} ${label} -> tmdb=${chosen.id} año=${chosen.year || "?"}${chosen.imdb ? ` imdb=${chosen.imdb}` : ""}`);

        if (!DRY_RUN && filled % 15 === 0) writeFileSync(CATALOG_PATH, JSON.stringify(catalog));
      } catch (e) {
        failed++;
        console.log(`[fill] error ${label}: ${e.message}`);
      }
      await sleep(DELAY_MS);
    }

    if (!DRY_RUN && filled) {
      catalog.meta = catalog.meta || {};
      catalog.meta.tmdbFill = {
        lastRun: new Date().toISOString(),
        filled,
        skipped,
        failed,
      };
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
