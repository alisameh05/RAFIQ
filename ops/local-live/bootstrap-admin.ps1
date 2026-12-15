<#
.SYNOPSIS
Provision the first RAFIQ Owner for local-live Admin A01-A09.

.DESCRIPTION
Checks that the untracked .env.local holds the admin database connections and the MFA key,
applies migrations, then runs the audited `fixture.admin_operator bootstrap-owner` command
through the `migrate` container. The Owner starts in enrollmentRequired and sets up an
authenticator at /admin. The script prints variable names only, never their values.

.EXAMPLE
.\ops\local-live\bootstrap-admin.ps1 -Subject user_2abc... -Email owner@example.com
#>
param(
    [Parameter(Mandatory = $true)][string]$Subject,
    [Parameter(Mandatory = $true)][string]$Email,
    [switch]$SkipMigrate
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
Push-Location $RepoRoot

function Read-EnvFile([string]$Path) {
    $values = @{}
    foreach ($line in Get-Content $Path) {
        if ($line -match '^\s*(#|$)') { continue }
        if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
            $value = $Matches[2].Trim()
            if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or
                    ($value.StartsWith("'") -and $value.EndsWith("'")))) {
                $value = $value.Substring(1, $value.Length - 2)
            }
            $values[$Matches[1]] = $value
        }
    }
    return $values
}

try {
    $ignored = git check-ignore .env.local 2>$null
    if ($ignored -ne ".env.local") {
        throw ".env.local is not ignored by Git. Check .gitignore before continuing."
    }
    $envFile = Join-Path $RepoRoot ".env.local"
    if (-not (Test-Path $envFile)) {
        throw "Missing .env.local. Copy .env.local.example to .env.local and complete it first (docs/LOCAL_LIVE.md)."
    }
    $values = Read-EnvFile $envFile

    $roles = [ordered]@{
        RAFIQ_MIGRATE_DATABASE_URL       = "rafiq_local_migration"
        RAFIQ_ADMIN_AUTH_DATABASE_URL    = "rafiq_local_admin_auth"
        RAFIQ_ADMIN_SUPPORT_DATABASE_URL = "rafiq_local_admin_support"
        RAFIQ_ADMIN_METRICS_DATABASE_URL = "rafiq_local_admin_metrics"
    }
    $problems = @()
    foreach ($name in @($roles.Keys) + "RAFIQ_ADMIN_MFA_KEY") {
        $value = $values[$name]
        if ([string]::IsNullOrWhiteSpace($value) -or $value -match "REPLACE_ME|YOUR_PROJECT_REF") {
            $problems += "$name is not set"
        }
        elseif ($roles.Contains($name) -and $value -notmatch "://$($roles[$name])[.:@]") {
            $problems += "$name must connect as $($roles[$name])"
        }
    }
    if ($values["RAFIQ_ADMIN_MFA_KEY"] -and $values["RAFIQ_ADMIN_MFA_KEY"].Trim().Length -lt 32) {
        $problems += "RAFIQ_ADMIN_MFA_KEY must be at least 32 characters"
    }
    if ($problems.Count -gt 0) {
        throw "Complete .env.local before bootstrapping:`n  - " + ($problems -join "`n  - ")
    }
    if ($Subject -cnotmatch '^user_[A-Za-z0-9]{1,128}$') {
        throw "-Subject must be the Clerk user ID (user_...) from the Clerk Dashboard."
    }
    if ($Email -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') {
        throw "-Email must be the Owner's registered email address."
    }

    $compose = @("compose", "-f", "compose.local-live.yaml", "--env-file", ".env.local")
    & docker @compose config --quiet
    if ($LASTEXITCODE -ne 0) { throw "compose.local-live.yaml validation failed." }

    if (-not $SkipMigrate) {
        & docker @compose run --build --rm migrate
        if ($LASTEXITCODE -ne 0) { throw "Migration failed." }
    }

    & docker @compose run --rm migrate python -m fixture.admin_operator bootstrap-owner --subject $Subject --email $Email
    if ($LASTEXITCODE -ne 0) { throw "Owner bootstrap failed. An Owner may already exist; see docs/LOCAL_LIVE.md." }

    Write-Host "Owner provisioned. Restart the stack (.\ops\local-live\start.ps1), sign in at http://127.0.0.1:3000/admin as that user and set up the authenticator."
}
finally {
    Pop-Location
}
