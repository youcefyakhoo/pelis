# Pelis

Catálogo estático de películas y series en español: fichas, temporadas,
episodios, buscador y navegación por género, país y etiquetas. Sin backend: HTML,
CSS y JavaScript que se sirven desde cualquier hosting estático (GitHub Pages,
Cloudflare Workers, Netlify…).

## Estructura

| Ruta                   | Contenido                                                        |
| ---------------------- | ---------------------------------------------------------------- |
| `index.html`           | Shell de la SPA (con `<base href="/">` para el fallback de rutas) |
| `js/app.js`            | Router, vistas, buscador y reproductor                           |
| `js/gam.js`            | Anuncios (Google Ad Manager)                                     |
| `data/catalog.json`    | Catálogo (metadatos, reparto, episodios) generado por el scraper |
| `data/servers.json`    | **Fuentes del reproductor** (ver [`PLAYER.md`](PLAYER.md))        |
| `detalle/<tipo>/<slug>/index.html` | Fichas estáticas con metadatos Open Graph              |
| `scraper/`             | Scraper completo + actualizador incremental                      |
| `scripts/`             | Generador de páginas sociales y comprobaciones                   |

## Reproductor

El sitio **no aloja ni transmite vídeo**. Al pulsar *Reproducir* se abre un
panel con fuentes configurables desde `data/servers.json`: tráiler oficial,
JustWatch, fichas de TMDB/IMDb y enlaces a plataformas de streaming. También
admite un `embed` propio si distribuyes contenido con derechos.

- Esquema y marcadores: [`PLAYER.md`](PLAYER.md)
- Cambiar o añadir fuentes: edita `data/servers.json` (no hace falta recompilar)
- Tráiler y disponibilidad reales: `node scripts/enrich-tmdb.mjs` (TMDB)

## Publicar cambios desde tu PC (Windows)

Doble clic en **`publicar.bat`** en la carpeta del proyecto. O desde la terminal:

```powershell
node scripts/publish.mjs              # revisa, hace commit en main y push
node scripts/publish.mjs -m "texto"   # con tu propio mensaje
node scripts/publish.mjs --dry-run    # solo enseña qué haría
node scripts/publish.mjs --watch      # espera a que Pages termine el build
```

El script se encarga de lo que suele romperse a mano:

- te avisa si estás en otra rama, **se lleva tus cambios sin commitear a `main`**
  (la que publica Pages) y sigue;
- sincroniza con el remoto y, si tu copia y GitHub han divergido, **para** con
  las dos salidas posibles en vez de inventarse un merge;
- **no publica documentos personales** (`memory/`, `temp/`, `sunat_*.html`,
  `gob_*.html`, `r_*.htm`, `.env`…): añade las reglas a `.gitignore` y, si algo
  se colase con `git add -f`, cancela el envío;
- bloquea ficheros grandes antes de que GitHub rechace el push;
- si no hay cambios, lo dice y no crea commits vacíos.

Solo toca `main`. Si además necesitas mover `master` (por ejemplo porque
Cloudflare despliega desde ahí), usa `--sync-master` una vez, o mejor elimina
`master`: no tiene ningún commit que no esté ya en `main`.

Después de publicar, la web tarda ~1 minuto:
`https://youcefyakhoo.github.io/pelis/`

## Desarrollo

No hay build. Para probar en local:

```bash
npm run dev
# abre http://localhost:8080
```

El servidor de desarrollo (`scripts/dev-server.mjs`) replica el fallback del
hosting: las rutas sin fichero (`/genero/accion`, `/pais/mexico`, `/tag/anime`…)
devuelven `index.html`. Con `python3 -m http.server` esas rutas dan 404 si se
escriben a mano, porque no hace rewriting.

Comprobaciones:

```bash
node scripts/check-player-sources.mjs   # esquema y resolución de fuentes
npm install                              # solo para los tests con jsdom
node scripts/check-routes.mjs            # rutas reales y fallback SPA, sin errores JS
node scripts/check-player-ui.mjs         # render del panel del reproductor
npm run check                            # todo, en raíz y bajo /pelis/
```

## Catálogo

```bash
node scraper/scrape.mjs    # reconstrucción completa -> data/catalog.json
node scraper/update.mjs    # sólo novedades (lo ejecuta GitHub Actions cada 6 h)
node scripts/enrich-tmdb.mjs             # tráiler y plataformas (requiere TMDB_API_KEY)
node scripts/generate-social-pages.mjs   # fichas con Open Graph
```

`enrich-tmdb` es opcional: sin credenciales termina sin cambios. Con el secreto
`TMDB_API_KEY` configurado, el workflow añade tráiler oficial de YouTube y la
disponibilidad real por plataforma (región `PE` por defecto) al catálogo.

El workflow `.github/workflows/update-catalog.yml` actualiza el catálogo y las
fichas sociales de forma programática.

### Fuente PeliCineHD (sólo local, vía Chrome)

`pelicinehd.com` usa el tema ToroFilm: no expone sus fichas en la API REST y está
detrás de Cloudflare, que responde `403` a cualquier cliente que no sea un
navegador real. Por eso **no puede actualizarse desde GitHub Actions**: el
adaptador `scraper/pelicinehd.mjs` pide las páginas desde tu Chrome abierto
(DevTools Protocol, puerto `9222`) y `scraper/update-pelicinehd.mjs` las agrega
al catálogo.

Requisitos: Chrome abierto con debugging remoto y haber visitado el sitio una vez
(si Cloudflare muestra un captcha, resuélvelo en Chrome y reintenta).

```bash
node scraper/update-pelicinehd.mjs                  # 25 fichas
node scraper/update-pelicinehd.mjs --limit 100
node scraper/update-pelicinehd.mjs --type series --limit 40
node scraper/update-pelicinehd.mjs --all            # ~3.800 fichas
node scraper/update-pelicinehd.mjs --dry-run        # no escribe nada
node scripts/generate-social-pages.mjs              # fichas Open Graph
```

Es **aditivo**: nunca borra ni sobrescribe fichas, no toca `meta.base` ni
`meta.generatedAt` (los usa el updater de DooPlay) y salta títulos que ya existen
(mismo slug o mismo título + año). Los items nuevos llevan `source: "pelicinehd"`
y `sourceUrl`.

### Reproductores

El envoltorio de PeliCineHD (`/?trembed=...&trid=...&trtype=...`) **no se puede
incrustar**: su Cloudflare devuelve `403` a iframes de otro dominio. Pero ese
envoltorio devuelve el iframe del reproductor final (`voe.sx`, `filemoon.sx`,
`streamwish.to`...), que sí permite iframe. El catálogo guarda en
`item.player.embed` (y en `ep.player.embed` para series) esa URL pública, y el
selector la ofrece primero:

```bash
node scraper/backfill-player.mjs   # rellena trembed/trid/trtype desde la ficha
node scraper/backfill-embeds.mjs   # resuelve player.embed (películas y episodios)
```

Como respaldo siguen `Embed69` (por IMDb, cubre ~96% del catálogo Antiguo),
`VidSrc` (por IMDb/TMDB, muchos títulos nuevos devuelven 404) y el enlace a
PeliCineHD en pestaña nueva. Para completar los ids de TMDB/IMDb:

```bash
node scripts/fill-tmdb-ids.mjs --source pelicinehd   # busca en TMDB (vía Chrome)
node scripts/fill-imdb-ids.mjs --source pelicinehd   # buscador público de IMDb
```

`auto-update.ps1` ya ejecuta `fill-imdb-ids` después de cada tanda.

Para automatizarlo en tu PC (Programador de tareas de Windows, cada 6 h):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/auto-update.ps1
```

Hace una tanda (40 películas + 10 series por defecto), regenera las fichas y
hace commit + push a `main`. Necesita Chrome abierto con debugging remoto y el
PC encendido; si algo falta, sale sin error y lo deja en el log
(`%LOCALAPPDATA%\pelis-auto-update\`).

### Si el origen se cae o cambia de dominio

El catálogo se nutre de la API WordPress del sitio de origen. Cuando ese sitio
cambia de dominio, `/wp-json` deja de responder y **ningún catálogo puede
actualizarse**: no es un fallo del worker, es que no hay de dónde leer.

El updater lo detecta antes de tocar nada:

1. Prueba los orígenes candidatos, por orden: variable de repositorio
   `PELIS_BASES` → `meta.base` del último catálogo válido → los hosts por
   defecto del scraper.
2. Si **ninguno** responde, deja el catálogo intacto, publica un aviso
   (`::notice::`) explicando qué hosts probó y **termina con éxito** (`exit 0`).
   Así el job no se pinta de rojo cada 6 horas escondiendo el motivo real.

Cuando el sitio reaparezca (en el mismo dominio o en otro), basta con:

```
Settings > Secrets and variables > Actions > Variables
  PELIS_BASES = https://nuevo-dominio.com
```

…y el siguiente run vuelve a actualizar. No hay que tocar código.

Para ver qué host está vivo en un momento dado, lanza el workflow
**probe-upstream** (Actions > probe-upstream > Run workflow) o en local:

```bash
node scripts/probe-upstream.mjs
PELIS_BASES="https://otro-dominio.com" node scripts/probe-upstream.mjs
```

Publica una línea por host (`portada` + `api`) en las anotaciones del run.
Variables de entorno útiles: `PELIS_BASE`/`PELIS_BASES` (origen),
`PELIS_HTTP_TIMEOUT_MS` (25 s por defecto) y `PELIS_DATA_DIR`.

## Despliegue y rutas

GitHub Pages sirve este repo como **project site**, así que el sitio vive en
`https://youcefyakhoo.github.io/pelis/`, no en la raíz del dominio:

| Correcto                                                            | Incorrecto (404)                          |
| ------------------------------------------------------------------- | ----------------------------------------- |
| `https://youcefyakhoo.github.io/pelis/`                              | `https://youcefyakhoo.github.io/`          |
| `https://youcefyakhoo.github.io/pelis/detalle/movie/<slug>/`         | `https://youcefyakhoo.github.io/detalle/movie/<slug>/` |

Cada página deduce la raíz del despliegue con un script en el `<head>`
(`<base href>`), de modo que los mismos ficheros funcionan tanto en
`/pelis/` como en un dominio propio en `/`. El router (`js/app.js`) usa el
mismo prefijo en `routeUrl()`, `pushState()` y los enlaces internos.

GitHub Pages no reescribe rutas: cuando se entra directo a `/pelis/genero/accion`
(o cualquier ruta del router) el servidor devuelve `404.html`, que es la misma
shell de la SPA, así que la página se renderiza igual. Alternativa: desplegar en
un host con rewrites (Cloudflare Pages, Netlify) usando `_redirects`.

Para probar ambos escenarios en local:

```bash
npm run dev          # http://localhost:8080/
npm run dev:pages    # http://localhost:8080/pelis/
```

## Aviso legal

Este proyecto es una demo de catálogo. No aloja, enlaza ni transmite contenido
audiovisual de terceros. Las fuentes del reproductor deben apuntar únicamente a
servicios oficiales o a contenido propio/licenciado; consulta `PLAYER.md`.
