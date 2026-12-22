# Auto-actualizacion del catalogo desde PeliCineHD (tarea programada de Windows).
#
# PeliCineHD esta detras de Cloudflare y solo un navegador real pasa el
# challenge, asi que esto tiene que correr en tu PC con Chrome abierto
# (debugging remoto en el puerto 9222). Hace, en orden:
#
#   1. comprueba que Chrome/CDP responde (si no, sale sin error)
#   2. exige el arbol de trabajo limpio y hace git pull --ff-only
#   3. agrega fichas nuevas (aditivo, nunca borra) y regenera fichas sociales
#   4. si hubo cambios, commit y push a main (GitHub Pages publica solo)
#
# Uso manual:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/auto-update.ps1
#   powershell ... -File scripts/auto-update.ps1 -Movies 5 -Series 2
#
# Log: %LOCALAPPDATA%\pelis-auto-update\auto-update-YYYY-MM-DD.log

[CmdletBinding()]
param(
  [string]$Repo = (Split-Path -Parent $PSScriptRoot),
  [int]$Movies = 40,
  [int]$Series = 10,
  [string]$Cdp = "http://127.0.0.1:9222"
)

$ErrorActionPreference = "Stop"

$logDir = Join-Path $env:LOCALAPPDATA "pelis-auto-update"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir ("auto-update-" + (Get-Date -Format "yyyy-MM-dd") + ".log")

function Log([string]$msg) {
  $line = "[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] " + $msg
  Write-Output $line
  Add-Content -Path $logFile -Value $line
}

try {
  Log "inicio (repo=$Repo, peliculas=$Movies, series=$Series)"

  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) { $node = "C:\Program Files\nodejs\node.exe" }
  if (-not (Test-Path $node)) { Log "ERROR: no encuentro node"; exit 2 }

  $git = (Get-Command git -ErrorAction SilentlyContinue).Source
  if (-not $git) { Log "ERROR: no encuentro git"; exit 2 }

  # Sin Chrome con debugging no se puede pasar Cloudflare: salir en silencio.
  try {
    Invoke-RestMethod -Uri "$Cdp/json/version" -TimeoutSec 5 | Out-Null
  } catch {
    Log "Chrome sin debugging remoto en $Cdp; nada que hacer (salgo sin error)."
    exit 0
  }

  Set-Location $Repo

  $dirty = & $git status --porcelain
  if ($dirty) {
    Log "arbol de trabajo sucio; no toco nada:"
    $dirty | ForEach-Object { Log ("  " + $_) }
    exit 0
  }

  & $git pull --ff-only --quiet
  if ($LASTEXITCODE -ne 0) { Log "git pull fallo (divergencia o red); salgo."; exit 0 }

  $added = 0
  foreach ($job in @(@{ Type = "movie"; Limit = $Movies }, @{ Type = "series"; Limit = $Series })) {
    if ($job.Limit -le 0) { continue }
    Log ("buscando fichas nuevas: " + $job.Type + " (limit " + $job.Limit + ")")
    $out = & $node "scraper/update-pelicinehd.mjs" --type $job.Type --limit $job.Limit 2>&1
    $out | ForEach-Object { Log ("  " + $_) }
    if ($LASTEXITCODE -ne 0) { Log "ERROR: el scraper fallo"; exit 2 }
    $m = [regex]::Match(($out | Out-String), "(\d+) fichas nuevas")
    if ($m.Success) { $added += [int]$m.Groups[1].Value }
  }

  if ($added -eq 0) { Log "sin novedades; fin."; exit 0 }

  Log "regenerando fichas sociales..."
  & $node "scripts/generate-social-pages.mjs" 2>&1 | ForEach-Object { Log ("  " + $_) }

  & $git add -A "data/catalog.json" "data/meta" "detalle"
  $staged = & $git diff --cached --name-only
  if (-not $staged) { Log "nada que commitear; fin."; exit 0 }

  $msg = "chore: catalogo PeliCineHD " + (Get-Date -Format "yyyy-MM-dd HH:mm")
  & $git -c user.name="pelis-bot" -c user.email="pelis-bot@local" commit -m $msg --quiet
  & $git push --quiet origin HEAD:main
  if ($LASTEXITCODE -ne 0) { Log "ERROR: push fallo"; exit 2 }

  Log ("OK: " + $added + " fichas publicadas (" + $msg + ")")
  exit 0
} catch {
  Log ("ERROR: " + $_.Exception.Message)
  exit 2
}
