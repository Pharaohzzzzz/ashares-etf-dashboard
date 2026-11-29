function Test-DashboardProcessEntry {
  param(
    [string]$CommandLine,
    [string]$EntryPath,
    [string]$NodePath
  )

  $match = [regex]::Match($CommandLine, '^\s*(?:"[^"]+"|\S+)\s+(?:"(?<entry>[^"]+)"|(?<entry>\S+))(?=\s|$)')
  $actualEntry = $match.Groups['entry'].Value
  if ($actualEntry -notmatch '^(?:[a-zA-Z]:[\\/]|[\\/]{2})') { return $false }

  try {
    $actual = ([string](& $NodePath -p "require('node:fs').realpathSync.native(process.argv[1])" $actualEntry 2>$null)).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $actual) { return $false }
    $expected = ([string](& $NodePath -p "require('node:fs').realpathSync.native(process.argv[1])" $EntryPath 2>$null)).Trim()
    return $LASTEXITCODE -eq 0 -and $actual -ieq $expected
  } catch {
    return $false
  }
}
