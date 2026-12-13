param(
    [switch]$CheckOnly,
    [switch]$Stop
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
Push-Location $RepoRoot

try {
    if ($Stop) {
        # Compose interpolates the required variables even for `down`, so pass the same env file.
        docker compose -f compose.local-live.yaml --env-file .env.local down
        exit $LASTEXITCODE
    }

    $ignored = git check-ignore .env.local 2>$null
    if ($ignored -ne ".env.local") {
        throw ".env.local is not ignored by Git. Check .gitignore before continuing."
    }

    $envFile = Join-Path $RepoRoot ".env.local"
    if (-not (Test-Path $envFile)) {
        throw "Missing .env.local. Copy .env.local.example to .env.local and fill in your Supabase, Clerk dev, and Resend values."
    }

    $raw = Get-Content $envFile -Raw
    if ($raw -match "REPLACE_ME|YOUR_PROJECT_REF|YOUR_CLERK_DEV_SUBDOMAIN") {
        throw ".env.local still contains template placeholders (REPLACE_ME / YOUR_PROJECT_REF / YOUR_CLERK_DEV_SUBDOMAIN)."
    }

    docker compose -f compose.local-live.yaml --env-file .env.local config --quiet
    if ($LASTEXITCODE -ne 0) {
        throw "compose.local-live.yaml validation failed."
    }

    if ($CheckOnly) {
        Write-Host "local-live configuration check passed."
        exit 0
    }

    docker compose -f compose.local-live.yaml --env-file .env.local up --build --wait --wait-timeout 240
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to start local-live stack."
    }

    docker compose -f compose.local-live.yaml --env-file .env.local ps -a
    Write-Host "RAFIQ local-live is ready: Web http://127.0.0.1:3000 | API http://127.0.0.1:8000"
}
finally {
    Pop-Location
}
