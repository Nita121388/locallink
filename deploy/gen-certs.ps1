param(
    [string]$OutDir = "$PSScriptRoot\..\server\certs",
    [string]$ServerIp = "192.168.11.15"
)
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$caKey = Join-Path $OutDir "ca.key"
$caCrt = Join-Path $OutDir "ca.crt"
$srvKey = Join-Path $OutDir "server.key"
$srvCsr = Join-Path $OutDir "server.csr"
$srvCrt = Join-Path $OutDir "server.crt"
$cnfFile = Join-Path $OutDir "openssl-tmp.cnf"
$extFile = Join-Path $OutDir "server.ext"

# 显式提供最小 OpenSSL 配置，避开 Windows 上缺失 Common Files\ssl\openssl.cnf 的经典坑
@"
[req]
distinguished_name = req_dn
prompt = no

[req_dn]
CN = $ServerIp
"@ | Set-Content -Encoding ASCII $cnfFile

if (-not (Test-Path $caKey)) {
    $caCnf = Join-Path $OutDir "ca-tmp.cnf"
@"
[req]
distinguished_name = req_dn
prompt = no
x509_extensions = v3_ca

[req_dn]
CN = LocalLink Internal Root CA

[v3_ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
"@ | Set-Content -Encoding ASCII $caCnf

    openssl genrsa -out $caKey 4096
    openssl req -x509 -new -nodes -key $caKey -sha256 -days 3650 -config $caCnf -out $caCrt
    Remove-Item -Force -ErrorAction SilentlyContinue $caCnf
}

@"
authorityKeyIdentifier=keyid,issuer
basicConstraints=CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:$ServerIp, IP:127.0.0.1
"@ | Set-Content -Encoding ASCII $extFile

openssl genrsa -out $srvKey 2048
openssl req -new -key $srvKey -config $cnfFile -out $srvCsr
openssl x509 -req -in $srvCsr -CA $caCrt -CAkey $caKey -CAcreateserial -out $srvCrt -days 825 -sha256 -extfile $extFile
Remove-Item -Force -ErrorAction SilentlyContinue $srvCsr, $extFile, $cnfFile

$fpLine = openssl x509 -in $srvCrt -noout -fingerprint -sha256
$fp = ($fpLine -replace '^.*=', '' -replace ':', '').Trim().ToLowerInvariant()
Write-Host "服务端证书已生成: $srvCrt"
Write-Host "SHA-256 指纹 (pinnedCertSha256): $fp"
