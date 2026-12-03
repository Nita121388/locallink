#!/usr/bin/env bash
set -euo pipefail

OUT_DIR="${1:-../server/certs}"
SERVER_IP="${2:-192.168.11.15}"

mkdir -p "$OUT_DIR"

echo "[1/3] 生成内网自建 Root CA（10 年有效期）..."
if [ ! -f "$OUT_DIR/ca.key" ]; then
  openssl genrsa -out "$OUT_DIR/ca.key" 4096
  openssl req -x509 -new -nodes -key "$OUT_DIR/ca.key" -sha256 -days 3650 \
    -subj "/CN=LocalLink Internal Root CA" \
    -out "$OUT_DIR/ca.crt"
fi

echo "[2/3] 生成服务端证书（SAN=IP:${SERVER_IP},IP:127.0.0.1，825 天）..."
cat > "$OUT_DIR/server.ext" <<EOF
authorityKeyIdentifier=keyid,issuer
basicConstraints=CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:${SERVER_IP}, IP:127.0.0.1
EOF

openssl genrsa -out "$OUT_DIR/server.key" 2048
openssl req -new -key "$OUT_DIR/server.key" \
  -subj "/CN=${SERVER_IP}" \
  -out "$OUT_DIR/server.csr"
openssl x509 -req -in "$OUT_DIR/server.csr" \
  -CA "$OUT_DIR/ca.crt" -CAkey "$OUT_DIR/ca.key" -CAcreateserial \
  -out "$OUT_DIR/server.crt" -days 825 -sha256 -extfile "$OUT_DIR/server.ext"

rm -f "$OUT_DIR/server.csr" "$OUT_DIR/server.ext"
chmod 600 "$OUT_DIR/ca.key" "$OUT_DIR/server.key"

echo "[3/3] 服务端证书 SHA-256 指纹（填入 Agent config.json 的 pinnedCertSha256）："
openssl x509 -in "$OUT_DIR/server.crt" -noout -fingerprint -sha256 | sed 's/.*=//; s/://g' | tr 'A-F' 'a-f'
echo "提示：将 $OUT_DIR/ca.crt 导入管理机浏览器“受信任的根证书颁发机构”即可消除告警。"
