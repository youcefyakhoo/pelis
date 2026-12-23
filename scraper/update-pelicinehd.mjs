// Agrega fichas nuevas de PeliCineHD al catálogo existente.
//
// Es ADITIVO por diseño: nunca borra ni sobrescribe fichas, no toca
// meta.base ni meta.generatedAt (que usa el updater de DooPlay) y no cambia
// los ids, géneros ni países que ya existen. Si un título ya está (mismo slug,
// o mismo título + año), se salta.
//
// Necesita Chrome abierto con debugging remoto (puerto 9222) porque Cloudflare
// bloquea a cualquier cliente que no sea un navegador. Ver scraper/pelicinehd.mjs.
//
// Uso:
//   node scraper/update-pelicinehd.mjs                 # 25 fichas
//   node scraper/update-pelicinehd.mjs --limit 100
//   node scraper/update-pelicinehd.mjs --all           # todo (~3.800)
//   node scraper/update-pelicinehd.mjs --type series
//   node scraper/update-pelicinehd.mjs --dry-run
//   node scraper/update-pelicinehd.mjs --cdp http://127.0.0.1:9222

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, discover, parseEmbedUrl, parseItemPage } from "./pelicinehd.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- argumentos ----
function parseArgs(argv) {
  const opts = { limit: 25, type: "all", dryRun: false, cdp: process.env.CHROME_CDP || "http://127.0.0.1:9222", all: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--limit") opts.limit = Math.max(1, Number(argv[++i]) || 25);
    else if (a === "--type") opts.type = argv[++i] || "all";
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--all") opts.all = true;
    else if (a === "--cdp") opts.cdp = argv[++i] || opts.cdp;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

// ---- catálogo ----
function resolveDataDir() {
  const candidates = [
    process.env.PELIS_DATA_DIR,
    path.resolve(__dirname, "..", "data"),
    path.resolve(__dirname, "..", "site", "data"),
  ]
    .filter(Boolean)
    .map((p) => path.resolve(p));
  return candidates.find((p) => existsSync(path.join(p, "catalog.json"))) || candidates[0];
}

const OUT = resolveDataDir();
const CATALOG_PATH = path.join(OUT, "catalog.json");
if (!existsSync(CATALOG_PATH)) {
  console.error(`[pelicinehd] no existe ${CATALOG_PATH}`);
  process.exit(1);
}
const catalog = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));
catalog.movies ||= [];
catalog.series ||= [];
catalog.genres ||= {};
catalog.genresList ||= [];
catalog.countries ||= {};
catalog.countriesList ||= [];

const norm = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&amp;/g, "&")
    .toLowerCase()
    .replace(/[^a-z0-9&]+/g, " ")
    .trim();

const existingSlugs = new Set([...catalog.movies, ...catalog.series].map((x) => `${x.type}:${x.slug}`));
const existingTitles = new Set(
  [...catalog.movies, ...catalog.series].map((x) => `${x.type}:${norm(x.title)}|${x.year || ""}`)
);

let nextId = Math.max(0, ...[...catalog.movies, ...catalog.series].map((x) => Number(x.id) || 0)) + 1;

// ---- géneros ----
const genreByName = new Map();
for (const [id, name] of Object.entries(catalog.genres)) genreByName.set(norm(name), Number(id));
let nextGenreId = Math.max(900000, ...Object.keys(catalog.genres).map(Number).filter(Number.isFinite)) + 1;
const newGenres = new Map();

function genreId({ slug, name }) {
  const key = norm(name);
  if (genreByName.has(key)) return genreByName.get(key);
  const id = nextGenreId++;
  genreByName.set(key, id);
  catalog.genres[id] = name;
  catalog.genresList.push({ id, name, slug, count: 0, taxonomy: "genre" });
  newGenres.set(id, { name, slug, count: 0 });
  return id;
}

// ---- fusión ----
function toCatalogItem(raw) {
  const episodes = (raw.episodes || []).map((ep) => ({
    id: null, // se rellena al asignar el id de la ficha
    season: ep.season,
    episode: ep.episode,
    title: ep.title,
    date: ep.date,
  }));
  const item = {
    id: nextId++,
    type: raw.type,
    title: raw.title,
    originalTitle: null,
    slug: raw.slug,
    date: raw.date || null,
    poster: raw.poster,
    backdrop: null,
    year: raw.year,
    rating: raw.rating,
    tmdbRating: null,
    imdbVotes: null,
    tmdbVotes: null,
    rated: null,
    runtime: raw.runtime,
    tmdb: null,
    externalId: null,
    genres: raw.genres.map(genreId),
    countries: [],
    country: null,
    director: raw.director,
    cast: raw.cast,
    keywords: [],
    keywordIds: [],
    synopsis: raw.synopsis,
    source: "pelicinehd",
    sourceUrl: raw.sourceUrl,
    player: raw.player || null,
  };
  if (raw.type === "series") {
    item.creator = [];
    item.seasons = raw.seasons;
    item.episodes = episodes.map((ep) => ({ ...ep, id: String(item.id) }));
    item.episodesCount = item.episodes.length;
  }
  return item;
}

async function main() {
  const session = await connect({ cdp: opts.cdp });
  try {
    const catalogUrls = await discover(session);
    const wanted = [];
    if (opts.type !== "series") wanted.push(...catalogUrls.movies.map((url) => ({ url, kind: "movie" })));
    if (opts.type !== "movie") wanted.push(...catalogUrls.series.map((url) => ({ url, kind: "series" })));

    const limit = opts.all ? Infinity : opts.limit;
    const added = [];
    let scanned = 0;
    let skipped = 0;

    // Guardado parcial: una corrida de --all dura decenas de minutos y si se
    // corta a mitad no se debe perder lo ya importado (los ids ya asignados
    // quedan en el catálogo y la siguiente corrida salta esos slugs).
    const savePartial = () => {
      const snap = {
        ...catalog,
        movies: [...catalog.movies, ...added.filter((x) => x.type === "movie")],
        series: [...catalog.series, ...added.filter((x) => x.type === "series")],
      };
      writeFileSync(CATALOG_PATH, JSON.stringify(snap));
      console.log(`[pelicinehd] guardado parcial (${added.length} fichas)`);
    };

    for (const { url } of wanted) {
      if (added.length >= limit) break;
      const slug = decodeURIComponent(new URL(url).pathname.replace(/\/+$/, "").split("/").pop());
      const type = /\/series\//.test(new URL(url).pathname) ? "series" : "movie";
      if (existingSlugs.has(`${type}:${slug}`)) {
        skipped++;
        continue;
      }
      scanned++;
      try {
        const html = await session.fetchText(url);
        const raw = parseItemPage(html, url);
        if (!raw) {
          console.log(`[pelicinehd] sin datos: ${url}`);
          continue;
        }
        const titleKey = `${raw.type}:${norm(raw.title)}|${raw.year || ""}`;
        if (existingTitles.has(titleKey)) {
          skipped++;
          continue;
        }
        const item = toCatalogItem(raw);
        // Resuelve el embed directo (voe, filemoon...) para que reproduzca
        // dentro de la web; el envoltorio de pelicinehd.com da 403 en iframes.
        if (item.player && item.player.trid) {
          try {
            const w =
              `https://pelicinehd.com/?trembed=${item.player.trembed || 0}` +
              `&trid=${item.player.trid}&trtype=${item.player.trtype || 1}`;
            item.player.embed = parseEmbedUrl(await session.fetchText(w));
          } catch (e) {
            console.log(`[pelicinehd] sin embed directo en ${item.title}: ${e.message}`);
          }
        }
        existingSlugs.add(`${raw.type}:${raw.slug}`);
        existingTitles.add(titleKey);
        added.push(item);
        console.log(`[pelicinehd] + ${raw.type} · ${raw.title} (${raw.year || "?"})`);
        if (!opts.dryRun && added.length % 100 === 0) savePartial();
      } catch (e) {
        console.log(`[pelicinehd] error en ${url}: ${e.message}`);
      }
    }

    // counts de los géneros nuevos
    for (const item of added) for (const g of item.genres) if (newGenres.has(g)) newGenres.get(g).count++;
    for (const [id, g] of newGenres) {
      const entry = catalog.genresList.find((x) => Number(x.id) === id);
      if (entry) entry.count = g.count;
    }

    console.log(
      `[pelicinehd] ${added.length} fichas nuevas (${added.filter((x) => x.type === "movie").length} películas, ` +
        `${added.filter((x) => x.type === "series").length} series) · ${skipped} ya existían`
    );

    if (!added.length) return;

    if (opts.dryRun) {
      console.log("[pelicinehd] --dry-run: no se escribió nada");
      return;
    }

    catalog.movies.push(...added.filter((x) => x.type === "movie"));
    catalog.series.push(...added.filter((x) => x.type === "series"));
    catalog.meta = catalog.meta || {};
    catalog.meta.pelicinehd = {
      base: session.base,
      lastRun: new Date().toISOString(),
      added: (catalog.meta.pelicinehd?.added || 0) + added.length,
      lastBatch: added.length,
    };

    writeFileSync(CATALOG_PATH, JSON.stringify(catalog));
    mkdirSync(path.join(OUT, "meta"), { recursive: true });
    writeFileSync(path.join(OUT, "meta", "genres.json"), JSON.stringify(catalog.genres));
    writeFileSync(path.join(OUT, "meta", "countries.json"), JSON.stringify(catalog.countries));
    console.log(`[pelicinehd] catálogo actualizado: ${CATALOG_PATH}`);
    console.log("[pelicinehd] siguiente paso: node scripts/generate-social-pages.mjs");
  } finally {
    await session.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`[pelicinehd] ${e.message}`);
    process.exit(1);
  });
