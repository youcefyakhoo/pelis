// Completa `player.embed` en las fichas importadas de PeliCineHD.
//
// El envoltorio de pelicinehd.com (?trembed=...&trid=...&trtype=...) NO se
// puede incrustar (Cloudflare 403 a iframes de otro dominio), pero devuelve
// el iframe del reproductor final (voe.sx, filemoon, streamwish...), que SÍ
// permite iframe. Guardamos solo esa URL pública del reproductor.
//
// En series el reproductor va por episodio: se lee la página de cada episodio
// y se guarda `ep.player = { trembed, trid, trtype, server, embed }`.
//
// Uso:
//   node scraper/backfill-embeds.mjs                 # películas y series
//   node scraper/backfill-embeds.mjs --movies        # solo películas
//   node scraper/backfill-embeds.mjs --series        # solo series
//   node scraper/backfill-embeds.mjs --limit 20 --dry-run

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, parseEmbedUrl, parseEpisodes, parsePlayer } from "./pelicinehd.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = argv[i + 1];
  return next && !next.startsWith("--") ? next : true;
};
const hasFlag = (name) => argv.includes(`--${name}`);

const LIMIT = Number(arg("limit", 0)) || 0;
const BATCH = Number(arg("batch", 12)) || 12;
const DRY_RUN = hasFlag("dry-run");
const DO_MOVIES = hasFlag("series") ? false : true;
const DO_SERIES = hasFlag("movies") ? false : true;
const CDP = arg("cdp", process.env.CHROME_CDP || "http://127.0.0.1:9222");

function resolveDataDir() {
  const candidates = [process.env.PELIS_DATA_DIR, path.resolve(__dirname, "..", "data"), path.resolve(__dirname, "..", "site", "data")]
    .filter(Boolean)
    .map((p) => path.resolve(p));
  return candidates.find((p) => existsSync(path.join(p, "catalog.json"))) || candidates[0];
}

const CATALOG_PATH = path.join(resolveDataDir(), "catalog.json");
const catalog = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));

const wrapperUrl = (p) =>
  `https://pelicinehd.com/?trembed=${p.trembed || 0}&trid=${p.trid}&trtype=${p.trtype || 1}`;

const save = () => {
  if (!DRY_RUN) writeFileSync(CATALOG_PATH, JSON.stringify(catalog));
};

async function main() {
  const session = await connect({ cdp: CDP });
  try {
    if (DO_MOVIES) {
      const targets = catalog.movies.filter((m) => m.player && m.player.trid && !m.player.embed);
      const selected = LIMIT > 0 ? targets.slice(0, LIMIT) : targets;
      console.log(`[embeds] ${targets.length} películas sin embed directo; proceso ${selected.length}`);
      const urls = selected.map((m) => wrapperUrl(m.player));
      const results = await session.fetchMany(urls, { batch: BATCH });
      let ok = 0, without = 0, failed = 0;
      selected.forEach((item, i) => {
        const r = results[i];
        if (r && r.ok) {
          const embed = parseEmbedUrl(r.text);
          if (embed) {
            if (!DRY_RUN) item.player.embed = embed;
            ok++;
          } else without++;
        } else {
          failed++;
          console.log(`[embeds] error ${item.title}: ${r && r.error}`);
        }
      });
      save();
      console.log(`[embeds] películas: ${ok} con embed, ${without} sin iframe, ${failed} con error`);
    }

    if (DO_SERIES) {
      const series = catalog.series.filter((s) => s.source === "pelicinehd" && s.sourceUrl);
      console.log(`[embeds] ${series.length} series de PeliCineHD`);
      const sRes = await session.fetchMany(series.map((s) => s.sourceUrl), { batch: BATCH });
      const epUrls = new Map(); // show index -> Map("SxE" -> url)
      series.forEach((show, i) => {
        const r = sRes[i];
        if (!r || !r.ok) { console.log(`[embeds] error serie ${show.title}: ${r && r.error}`); return; }
        epUrls.set(i, new Map(parseEpisodes(r.text).map((e) => [`${e.season}x${e.episode}`, e.url]).filter(([, u]) => u)));
      });

      // Paso 1: página de cada episodio -> trid del reproductor
      const epRefs = [];
      series.forEach((show, i) => {
        const map = epUrls.get(i);
        if (!map) return;
        const eps = LIMIT > 0 ? (show.episodes || []).slice(0, LIMIT) : (show.episodes || []);
        for (const ep of eps) {
          const url = map.get(`${ep.season}x${ep.episode}`);
          if (url) epRefs.push({ i, ep, url });
        }
      });
      console.log(`[embeds] ${epRefs.length} páginas de episodio`);
      const epRes = await session.fetchMany(epRefs.map((x) => x.url), { batch: BATCH });
      const playerRefs = [];
      epRes.forEach((r, j) => {
        if (!r || !r.ok) return;
        const p = parsePlayer(r.text);
        if (p) playerRefs.push({ epRef: epRefs[j], player: p });
      });
      console.log(`[embeds] ${playerRefs.length} episodios con reproductor; resolviendo embeds`);

      // Paso 2: envoltorio de cada reproductor -> URL directa
      const wRes = await session.fetchMany(playerRefs.map((x) => wrapperUrl(x.player)), { batch: BATCH });
      let ok = 0, without = 0;
      wRes.forEach((r, j) => {
        if (!r || !r.ok) return;
        const embed = parseEmbedUrl(r.text);
        if (!embed) { without++; return; }
        const { i, ep } = playerRefs[j].epRef;
        if (!DRY_RUN) series[i].episodes.find((e) => e === ep).player = { ...playerRefs[j].player, embed };
        ok++;
      });
      save();
      console.log(`[embeds] episodios: ${ok} con embed, ${without} sin iframe, ${epRefs.length - playerRefs.length} sin reproductor`);
    }
  } finally {
    await session.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`[embeds] ${e.message}`);
    process.exit(1);
  });
