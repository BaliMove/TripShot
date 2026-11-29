#!/usr/bin/env bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

# ==============================================================================
# TripShot.world - Mac Studio M5 Ultra 96GB
# 24시간 무중단 Cloudflare 고정 터널(Named Tunnel) 원클릭 세팅 스크립트
#
# 실행 방법 (맥 스튜디오 터미널에서):
#   chmod +x setup-m5-cloudflare-tunnel.sh
#   ./setup-m5-cloudflare-tunnel.sh
# ==============================================================================

TUNNEL_NAME="${TUNNEL_NAME:-tripshot-m5-ultra}"
COMFY_DOMAIN="${COMFY_DOMAIN:-comfy.tripshot.world}"
OLLAMA_DOMAIN="${OLLAMA_DOMAIN:-ollama.tripshot.world}"
COMFY_PORT="${COMFY_PORT:-8188}"
OLLAMA_PORT="${OLLAMA_PORT:-11434}"

echo "================================================================"
echo " 🚀 TripShot M5 Ultra 24시간 고정 Cloudflare 터널 설정"
echo "    - ComfyUI : https://${COMFY_DOMAIN} -> http://127.0.0.1:${COMFY_PORT}"
echo "    - Ollama  : https://${OLLAMA_DOMAIN} -> http://127.0.0.1:${OLLAMA_PORT}"
echo "================================================================"

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "📦 cloudflared 설치 중 (Homebrew)..."
  brew install cloudflare/cloudflare/cloudflared
fi

if [ ! -f "$HOME/.cloudflared/cert.pem" ]; then
  echo "🔑 Cloudflare 로그인 창이 열립니다. tripshot.world 도메인을 선택해 승인해 주세요..."
  cloudflared tunnel login
fi

if ! cloudflared tunnel list | grep -q "${TUNNEL_NAME}"; then
  echo "🛠️ 고정 터널 생성: ${TUNNEL_NAME}"
  cloudflared tunnel create "${TUNNEL_NAME}"
fi

TUNNEL_ID=$(cloudflared tunnel list -o json | python3 -c "import sys,json; data=json.load(sys.stdin); print(next(t['id'] for t in data if t['name']=='${TUNNEL_NAME}'))")
CRED_FILE="$HOME/.cloudflared/${TUNNEL_ID}.json"

echo "🌐 DNS CNAME 연결 중..."
cloudflared tunnel route dns "${TUNNEL_NAME}" "${COMFY_DOMAIN}" || true
cloudflared tunnel route dns "${TUNNEL_NAME}" "${OLLAMA_DOMAIN}" || true

mkdir -p "$HOME/.cloudflared"
cat > "$HOME/.cloudflared/config.yml" <<EOF
tunnel: ${TUNNEL_ID}
credentials-file: ${CRED_FILE}

ingress:
  - hostname: ${COMFY_DOMAIN}
    service: http://127.0.0.1:${COMFY_PORT}
  - hostname: ${OLLAMA_DOMAIN}
    service: http://127.0.0.1:${OLLAMA_PORT}
  - service: http_status:404
EOF

echo "⚙️ macOS launchd 백그라운드 서비스 등록 (재부팅 시 자동 실행)..."
sudo cloudflared service install || true
sudo launchctl kickstart -k system/com.cloudflare.cloudflared || true

echo ""
echo "✅ 설정 완료! 이제 재부팅해도 주소가 절대 바뀌지 않습니다."
echo "👉 아래 2줄을 tripshot/functions/.env 에 붙여넣고 Firebase Functions를 배포하세요:"
echo ""
echo "COMFYUI_TUNNEL_URL=https://${COMFY_DOMAIN}"
echo "OLLAMA_TUNNEL_URL=https://${OLLAMA_DOMAIN}"
echo ""
echo "🔎 상태 확인: curl https://${COMFY_DOMAIN}/system_stats"
