// Rellena el id de IMDb (externalId) de fichas que no lo tienen, usando el
// buscador público de IMDb (sin clave, sin Cloudflare, sin navegador).
//
// Sirve de complemento a fill-tmdb-ids.mjs: el reproductor resuelve
// https://vidsrc.sh/embed/movie?imdb={imdb} y https://embed69.org/f/{imdb}/ con
// este id, así que las películas recuperan servidores aunque TMDB esté
// limitando las peticiones (HTTP 429).
//
// Es conservador: exige que el título coincida y, cuando hay año en ambos
// lados, que sea el mismo (±1). Preferible sin servidor que con el id de otro
// título. No escribe nada si no encuentra coincidencia.
//
// Uso:
//   node scripts/fill-imdb-ids.mjs
//   node scripts/fill-imdb-ids.mjs --source pelicinehd --limit 20 --dry-run
//   node scripts/fill-imdb-ids.mjs --debug

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const DELAY_MS = Math.max(0, Number(arg("delay", process.env.FILL_DELAY_MS || 150)));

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
  (item) => !String(item.externalId || "").trim() && (!SOURCE || item.source === SOURCE)
);
const selected = LIMIT > 0 ? targets.slice(0, LIMIT) : targets;
console.log(`[imdb] ${targets.length} fichas sin id de IMDb; proceso ${selected.length}${SOURCE ? ` (origen ${SOURCE})` : ""}`);
if (!selected.length) process.exit(0);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const norm = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// Tipo de IMDb (campo q) compatible con la ficha del catálogo.
function typeScore(item, q) {
  const t = String(q || "").toLowerCase();
  const isSeries = /series|mini-series/.test(t);
  if (item.type === "series") return isSeries ? 20 : -60;
  if (isSeries) return -60;
  if (/video game|podcast|music|episode/.test(t)) return -60;
  return 10;
}

function score(item, cand) {
  const t = norm(item.title);
  const ct = norm(cand.l);
  if (!t || !ct) return -1;
  let s = typeScore(item, cand.q);
  if (s < 0) return -1;
  if (t === ct) s += 100;
  else if (ct.startsWith(t) || t.startsWith(ct) || ct.includes(t) || t.includes(ct)) s += 40;
  else return -1;
  const y = Number(item.year) || null;
  const cy = Number(cand.y) || null;
  if (y && cy) {
    const d = Math.abs(y - cy);
    if (d > 1) return -1;
    s += d === 0 ? 30 : 10;
  }
  return s;
}

async function search(title) {
  const url = `https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(title)}.json`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  return Array.isArray(json && json.d) ? json.d : [];
}

let filled = 0;
let skipped = 0;
let failed = 0;

for (const item of selected) {
  const label = `${item.type} ${item.title} (${item.year || "?"})`;
  try {
    const results = (await search(item.title)).filter((x) => /^tt\d+$/.test(String(x.id || "")));
    const ranked = results
      .map((c) => ({ ...c, s: score(item, c) }))
      .filter((c) => c.s >= 0)
      .sort((a, b) => b.s - a.s);
    // Los títulos suelen estar localizados (IMDb devuelve el original), así
    // que si ninguno coincide se acepta SOLO el primer resultado y SOLO si el
    // año es exacto: la relevancia de IMDb ya ordena por el título buscado.
    let best = ranked[0] || null;
    if (!best && results.length) {
      const first = results[0];
      const y = Number(item.year) || null;
      const fy = Number(first.y) || null;
      if (typeScore(item, first.q) >= 0 && y && fy && y === fy) best = { ...first, via: "primer resultado" };
    }
    if (!best) {
      skipped++;
      console.log(`[imdb] sin coincidencia: ${label}`);
      if (DEBUG) console.log(`[imdb]   resultados: ${JSON.stringify(results.slice(0, 5).map((x) => ({ id: x.id, l: x.l, y: x.y, q: x.q })))}`);
    } else {
      if (!DRY_RUN) item.externalId = best.id;
      filled++;
      console.log(`[imdb] ${DRY_RUN ? "haría" : "ok"} ${label} -> ${best.id} (${best.l} ${best.y || "?"})${best.via ? ` · ${best.via}` : ""}`);
      if (!DRY_RUN && filled % 50 === 0) writeFileSync(CATALOG_PATH, JSON.stringify(catalog));
    }
  } catch (e) {
    failed++;
    console.log(`[imdb] error ${label}: ${e.message}`);
  }
  await sleep(DELAY_MS);
}

if (!DRY_RUN && filled) {
  catalog.meta = catalog.meta || {};
  catalog.meta.imdbFill = { lastRun: new Date().toISOString(), filled, skipped, failed };
  writeFileSync(CATALOG_PATH, JSON.stringify(catalog));
  console.log(`[imdb] catálogo actualizado: ${CATALOG_PATH}`);
}
console.log(`[imdb] resumen: ${filled} con id, ${skipped} sin coincidencia, ${failed} con error${DRY_RUN ? " (dry-run)" : ""}`);
