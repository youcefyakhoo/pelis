// Diagnóstico del origen (WordPress REST API) usado por el scraper.
//
// Sirve para saber POR QUÉ falla `scraper/update.mjs` cuando el worker se pone
// en rojo: prueba cada host candidato con distintos perfiles de cabeceras y
// publica el resultado como anotaciones de GitHub Actions (::error:: /
// ::notice::), que se ven en la pestaña Actions sin necesidad de abrir el log.
//
// Uso local:
//   node scripts/probe-upstream.mjs
//   PELIS_BASES="https://ev.pelislatinohd.com,https://pelislatinohd.com" \
//   node scripts/probe-upstream.mjs
//
// Nunca escribe en el catálogo ni modifica datos: es solo lectura.

import dns from "node:dns/promises";
import { appendFileSync } from "node:fs";

const FIELD = "movies?per_page=1&_fields=id,date,slug";

const BASES = (process.env.PELIS_BASES ||
  process.env.PELIS_BASE ||
  "https://www.pelislatinohd.com,https://ev.pelislatinohd.com,https://pelislatinohd.com")
  .split(",")
  .map((s) => s.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const UA_BROWSER =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const PROFILES = {
  // Lo que manda el scraper hoy.
  minimal: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
  // Navegador de verdad: los WAF suelen filtrar por estas cabeceras.
  browser: {
    "User-Agent": UA_BROWSER,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "es-PE,es;q=0.9,en;q=0.8",
    "Accept-Encoding": "gzip, deflate, br",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    Referer: "https://www.google.com/",
    Connection: "close",
  },
};

const TIMEOUT_MS = Math.max(3000, Number(process.env.PROBE_TIMEOUT_MS || 20000));

// GitHub Actions corta a 10 anotaciones por paso, así que NO se emite una por
// prueba: se acumulan y al final se publica un único resumen.
const isActions = process.env.GITHUB_ACTIONS === "true";
const rows = [];
const hosts = [];
let failures = 0;
const emit = (level, msg) => {
  const clean = String(msg).replace(/\r?\n/g, " ⏎ ");
  if (level === "error") failures++;
  rows.push(`${level === "error" ? "✗" : "✓"} ${clean}`);
  console.log(`[probe] ${level === "error" ? "FALLO" : "  ok "} ${clean}`);
};

function summary() {
  const head = failures
    ? `${failures} de ${rows.length} pruebas fallaron`
    : `las ${rows.length} pruebas respondieron bien`;
  console.log(`[probe] resumen: ${head}`);

  // Detalle completo en el "Summary" del run (no entra en el límite de 10
  // anotaciones y se lee cómodo en el navegador).
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `## Diagnóstico del origen\n\n${rows.map((r) => `- ${r}`).join("\n")}\n`
      );
    } catch {}
  }

  // Una anotación corta POR HOST: portada + API. Así se ve de un vistazo qué
  // dominio sigue sirviendo el sitio y cuál perdió /wp-json.
  for (const h of hosts) {
    const line =
      `${h.host} · portada=${h.home} · api=${h.api}` +
      (h.ok ? " · USABLE" : "");
    if (isActions) console.log(`::${h.ok ? "notice" : "error"}::${line}`);
  }
  return failures;
}

async function probe(url, headers) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const ms = Date.now() - t0;
    const body = await res.text();
    const ctype = res.headers.get("content-type") || "";
    let note = "";
    if (res.ok && ctype.includes("json")) {
      try {
        const j = JSON.parse(body);
        note = Array.isArray(j)
          ? `array(${j.length}) id=${j[0] && j[0].id}`
          : `objeto ${Object.keys(j).slice(0, 4).join(",")}`;
      } catch {
        note = "json inválido";
      }
    } else {
      note = `${ctype.split(";")[0] || "sin content-type"} · ${body
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120)}`;
    }
    return {
      ok: res.ok && ctype.includes("json"),
      ms,
      status: res.status,
      server: res.headers.get("server") || "-",
      cfRay: res.headers.get("cf-ray") || "-",
      finalUrl: res.url,
      note,
      error: null,
    };
  } catch (e) {
    const cause = e && e.cause;
    return {
      ok: false,
      ms: Date.now() - t0,
      status: 0,
      server: "-",
      cfRay: "-",
      finalUrl: url,
      note: `${e.name}: ${e.message}`,
      error: cause ? `${cause.code || ""} ${cause.message || ""}`.trim() : e.code || "",
    };
  }
}

// Ficha de la portada: dice si el host sigue sirviendo el sitio, si redirige
// a otro dominio (migración) y qué título devuelve.
async function probeHome(base) {
  const t0 = Date.now();
  try {
    const res = await fetch(`${base}/`, {
      headers: PROFILES.browser,
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const html = await res.text();
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [, ""])[1]
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 90);
    const moved = new URL(res.url).host !== new URL(base).host;
    return {
      ok: res.ok,
      ms: Date.now() - t0,
      status: res.status,
      finalUrl: res.url,
      note:
        `title="${title}"` +
        ` len=${html.length}` +
        (/wp-json|wp-content/i.test(html) ? " wp-markup" : "") +
        ` body="${html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 100)}"` +
        (moved ? " · REDIRIGE A OTRO HOST" : ""),
    };
  } catch (e) {
    return {
      ok: false,
      ms: Date.now() - t0,
      status: 0,
      finalUrl: `${base}/`,
      note: `${(e && e.cause && (e.cause.code || e.cause.message)) || e.message}`,
    };
  }
}

async function main() {
  console.log(`[probe] node ${process.version} · timeout ${TIMEOUT_MS} ms`);
  console.log(`[probe] bases: ${BASES.join(", ")}`);

  for (const base of BASES) {
    const host = new URL(base).host;
    try {
      const addrs = await dns.lookup(host, { all: true });
      console.log(`[probe] DNS ${host} -> ${addrs.map((a) => `${a.address}/${a.family}`).join(", ")}`);
    } catch (e) {
      emit("error", `DNS ${host} no resuelve: ${e.code || e.message}`);
    }

    const rec = { host, home: "?", api: "?", ok: false };
    hosts.push(rec);

    const home = await probeHome(base);
    rec.home = home.ok ? `${home.status}` : home.status ? `${home.status}` : (home.note || "sin respuesta").slice(0, 24);
    emit(
      home.ok ? "notice" : "error",
      `${host} [portada] ${home.ok ? "OK" : "FALLA"} status=${home.status} ${home.ms}ms final=${home.finalUrl} ${home.note}`
    );

    // Rutas alternativas de la API: a veces el WAF bloquea /wp-json/wp/v2/...
    // pero la API sigue viva en ?rest_route= o bajo /index.php.
    for (const p of [
      "/wp-json/",
      "/?rest_route=/wp/v2/movies&per_page=1&_fields=id",
      "/index.php/wp-json/wp/v2/movies?per_page=1&_fields=id",
      "/wp-json/wp/v2/posts?per_page=1",
      "/robots.txt",
    ]) {
      const r = await probe(`${base}${p}`, PROFILES.browser);
      emit(
        r.ok ? "notice" : "error",
        `${host} [ruta ${p.split("?")[0]}] ${r.ok ? "OK" : "FALLA"} status=${r.status} ` +
          `server=${r.server} ${r.note}`
      );
    }

    for (const [name, headers] of Object.entries(PROFILES)) {
      const url = `${base}/wp-json/wp/v2/${FIELD}`;
      const r = await probe(url, headers);
      const detail =
        `${host} [${name}] ${r.ok ? "OK" : "FALLA"} ` +
        `status=${r.status} ${r.ms}ms server=${r.server} cf-ray=${r.cfRay} ` +
        `final=${r.finalUrl} ${r.note}${r.error ? ` · causa=${r.error}` : ""}`;
      emit(r.ok ? "notice" : "error", detail);
      if (name === "minimal") rec.api = r.ok ? "OK" : String(r.status || r.note || "error").slice(0, 24);
      if (r.ok) rec.ok = true;
    }
  }
}

main()
  .then(() => {
    // Exit 0 siempre: este workflow es diagnóstico, no un gate.
    summary();
  })
  .catch((e) => {
    emit("error", `probe: ${e && (e.stack || e.message)}`);
    summary();
  });
