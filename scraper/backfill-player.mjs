// Completa `player` (el reproductor propio del sitio) en fichas que ya están en
// el catálogo. Útil para las fichas importadas antes de guardar ese dato.
//
// Se pide la página de origen desde Chrome (Cloudflare) y se guarda solo
// { trembed, trid, trtype, server }: el id del reproductor, nunca la URL del
// vídeo. El reproductor se arma en data/servers.json con esos marcadores.
//
// Uso:
//   node scraper/backfill-player.mjs                 # todas las que falten
//   node scraper/backfill-player.mjs --limit 50 --dry-run
//   node scraper/backfill-player.mjs --source pelicinehd --cdp http://127.0.0.1:9222

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, parsePlayer } from "./pelicinehd.mjs";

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
const DRY_RUN = hasFlag("dry-run");
const SOURCE = arg("source", "pelicinehd");
const CDP = arg("cdp", process.env.CHROME_CDP || "http://127.0.0.1:9222");

function resolveDataDir() {
  const candidates = [process.env.PELIS_DATA_DIR, path.resolve(__dirname, "..", "data"), path.resolve(__dirname, "..", "site", "data")]
    .filter(Boolean)
    .map((p) => path.resolve(p));
  return candidates.find((p) => existsSync(path.join(p, "catalog.json"))) || candidates[0];
}

const OUT = resolveDataDir();
const CATALOG_PATH = path.join(OUT, "catalog.json");
const catalog = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));

const targets = [...(catalog.movies || []), ...(catalog.series || [])].filter(
  (item) => item.sourceUrl && !item.player && (!SOURCE || item.source === SOURCE)
);
const selected = LIMIT > 0 ? targets.slice(0, LIMIT) : targets;
console.log(`[player] ${targets.length} fichas sin reproductor; proceso ${selected.length}${SOURCE ? ` (origen ${SOURCE})` : ""}`);
if (!selected.length) process.exit(0);

async function main() {
  const session = await connect({ cdp: CDP });
  let done = 0;
  let without = 0;
  let failed = 0;
  try {
    for (const item of selected) {
      try {
        const html = await session.fetchText(item.sourceUrl);
        const player = parsePlayer(html);
        if (player) {
          if (!DRY_RUN) item.player = player;
          done++;
          console.log(`[player] ${DRY_RUN ? "haría" : "ok"} ${item.type} ${item.title} -> trid=${player.trid} (${player.server || "sin nombre"})`);
        } else {
          without++;
          console.log(`[player] sin reproductor: ${item.type} ${item.title}`);
        }
      } catch (e) {
        failed++;
        console.log(`[player] error ${item.type} ${item.title}: ${e.message}`);
      }
      if (!DRY_RUN && done % 100 === 0 && done) writeFileSync(CATALOG_PATH, JSON.stringify(catalog));
    }
    if (!DRY_RUN && done) {
      writeFileSync(CATALOG_PATH, JSON.stringify(catalog));
      console.log(`[player] catálogo actualizado: ${CATALOG_PATH}`);
    }
    console.log(`[player] resumen: ${done} con reproductor, ${without} sin reproductor, ${failed} con error${DRY_RUN ? " (dry-run)" : ""}`);
  } finally {
    await session.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`[player] ${e.message}`);
    process.exit(1);
  });
