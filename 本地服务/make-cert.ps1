# Generate a local HTTPS certificate for the Weisafety clinic service.
# Phones only allow camera access on https pages, so we need this.
#
# Called automatically by server.js on first start / when the LAN IP changes.
# Can also be run by hand:
#   powershell -NoProfile -ExecutionPolicy Bypass -File make-cert.ps1
#
# Output: cert\cert.pfx (used by Node), cert\cert.pem (readable copy)
# NOTE: this file is intentionally ASCII-only. Windows PowerShell 5.1 reads
#       UTF-8 files without a BOM as ANSI, which breaks non-ASCII literals.

$ErrorActionPreference = 'Stop'

$certDir = Join-Path $PSScriptRoot 'cert'
New-Item -ItemType Directory -Force -Path $certDir | Out-Null
$pfxPath = Join-Path $certDir 'cert.pfx'
$pemPath = Join-Path $certDir 'cert.pem'
$pass = 'weian-clinic'

function Add-Tlv([System.Collections.Generic.List[byte]]$list, [byte]$tag, [byte[]]$data) {
  $list.Add($tag)
  $len = $data.Length
  if ($len -lt 128) {
    $list.Add([byte]$len)
  } else {
    $tmp = [System.Collections.Generic.List[byte]]::new()
    $l = $len
    while ($l -gt 0) { $tmp.Insert(0, [byte]($l -band 0xFF)); $l = $l -shr 8 }
    $list.Add([byte](0x80 -bor $tmp.Count))
    $list.AddRange($tmp)
  }
  $list.AddRange($data)
}

# Put every local IPv4 (including 127.0.0.1) into the certificate SAN.
# If the machine changes network, server.js regenerates this automatically.
$ips = [System.Collections.Generic.List[string]]::new()
$ips.Add('127.0.0.1')
Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notlike '169.254.*' -and $_.IPAddress -ne '0.0.0.0' } |
  ForEach-Object { if (-not $ips.Contains($_.IPAddress)) { $ips.Add($_.IPAddress) } }

$names = [System.Collections.Generic.List[byte]]::new()
Add-Tlv $names 0x82 ([System.Text.Encoding]::ASCII.GetBytes('localhost'))
# A DNS name in a certificate must be ASCII; skip non-ASCII host names.
$hostName = [System.Net.Dns]::GetHostName()
if ($hostName -and $hostName -match '^[\x20-\x7E]+$') {
  Add-Tlv $names 0x82 ([System.Text.Encoding]::ASCII.GetBytes($hostName))
}
foreach ($ip in $ips) {
  try { Add-Tlv $names 0x87 ([System.Net.IPAddress]::Parse($ip).GetAddressBytes()) } catch { }
}
$san = [System.Collections.Generic.List[byte]]::new()
Add-Tlv $san 0x30 $names.ToArray()

$eku = [System.Collections.Generic.List[byte]]::new()
Add-Tlv $eku 0x30 ([byte[]](0x06, 0x08, 0x2B, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01))  # serverAuth

$rsa = [System.Security.Cryptography.RSA]::Create(2048)
$req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
  'CN=Weisafety Online Clinic',
  $rsa,
  [System.Security.Cryptography.HashAlgorithmName]::SHA256,
  [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
$req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509Extension]::new('2.5.29.17', $san.ToArray(), $false))
$req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509Extension]::new('2.5.29.37', $eku.ToArray(), $false))

$cert = $req.CreateSelfSigned([DateTimeOffset]::Now.AddDays(-2), [DateTimeOffset]::Now.AddDays(3650))
[System.IO.File]::WriteAllBytes($pfxPath, $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $pass))
$pem = "-----BEGIN CERTIFICATE-----`r`n" + [Convert]::ToBase64String($cert.GetRawCertData()) + "`r`n-----END CERTIFICATE-----`r`n"
[System.IO.File]::WriteAllText($pemPath, $pem, (New-Object System.Text.UTF8Encoding($false)))

# ---- Also export a PKCS#1 private key PEM for the Python backend ----
# Python ssl only reads PEM (not PFX). Export from the SAME $rsa object:
# re-importing the PFX yields a non-exportable CNG key on Windows.
function ConvertTo-DerInt([byte[]]$be) {
  # .NET returns all RSAParameters fields big-endian (verified), so no reversal here.
  $i = 0
  while ($i -lt $be.Length - 1 -and $be[$i] -eq 0) { $i++ }
  $v = [byte[]]$be[$i..($be.Length - 1)]
  if ($v[0] -band 0x80) { $v = [byte[]](@(0)) + $v }
  return $v
}

$pr = $rsa.ExportParameters($true)
$seq = [System.Collections.Generic.List[byte]]::new()
Add-Tlv $seq 0x02 ([byte[]](0x00))
Add-Tlv $seq 0x02 (ConvertTo-DerInt $pr.Modulus)
Add-Tlv $seq 0x02 (ConvertTo-DerInt $pr.Exponent)
Add-Tlv $seq 0x02 (ConvertTo-DerInt $pr.D)
Add-Tlv $seq 0x02 (ConvertTo-DerInt $pr.P)
Add-Tlv $seq 0x02 (ConvertTo-DerInt $pr.Q)
Add-Tlv $seq 0x02 (ConvertTo-DerInt $pr.DP)
Add-Tlv $seq 0x02 (ConvertTo-DerInt $pr.DQ)
Add-Tlv $seq 0x02 (ConvertTo-DerInt $pr.InverseQ)
$der = [System.Collections.Generic.List[byte]]::new()
Add-Tlv $der 0x30 $seq.ToArray()
$keyPem = "-----BEGIN RSA PRIVATE KEY-----`r`n" + [Convert]::ToBase64String($der.ToArray()) + "`r`n-----END RSA PRIVATE KEY-----`r`n"
[System.IO.File]::WriteAllText((Join-Path $certDir 'key.pem'), $keyPem, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ('[cert] certificate generated for: ' + ($ips -join ', '))
