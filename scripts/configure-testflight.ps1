param(
  [Parameter(Mandatory)][string]$AppleKey,
  [Parameter(Mandatory)][guid]$Issuer,
  [Parameter(Mandatory)][string]$DistributionBackup,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{24}$')][string]$Team,
  [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9-]+$')][string]$Owner,
  [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$')][string]$BundlePrefix
)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser
if ([IO.Path]::GetFileName($AppleKey) -cnotmatch '^AuthKey_([A-Z0-9]{10})\.p8$') { throw 'Expected AuthKey_KEYID.p8' }
$keyId=$Matches[1]
$data=@{
  owner=$Owner
  team=$Team
  values=@{
    APP_STORE_CONNECT_KEY_IDENTIFIER=$keyId
    APP_STORE_CONNECT_ISSUER_ID=$Issuer.ToString()
    APP_STORE_CONNECT_PRIVATE_KEY=[IO.File]::ReadAllText($AppleKey)
    CERTIFICATE_PRIVATE_KEY=[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($DistributionBackup),$null,$scope))
  }
}
$dir=Join-Path $PSScriptRoot '..\data'
$bytes=[Text.Encoding]::UTF8.GetBytes(($data | ConvertTo-Json -Depth 4 -Compress))
[IO.File]::WriteAllBytes((Join-Path $dir 'testflight.dpapi'),[Security.Cryptography.ProtectedData]::Protect($bytes,$null,$scope))
[IO.File]::WriteAllText((Join-Path $dir 'testflight.json'),(@{prefix=$BundlePrefix;owner=$Owner} | ConvertTo-Json))
