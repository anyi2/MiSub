#!/usr/bin/env bash
set -euo pipefail

EXPECTED_HOST="${EXPECTED_HOST:-ShanDun-De}"
CONFIG_SOURCE="${1:-}"
INITIALIZE_STATE="${2:-}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "请使用 root 执行。" >&2
  exit 1
fi

HOST="$(hostname -s)"
if [[ "$HOST" != "$EXPECTED_HOST" ]]; then
  echo "主机名不匹配：期望 ${EXPECTED_HOST}，当前 ${HOST}。拒绝安装。" >&2
  echo "确认目标主机后可通过 EXPECTED_HOST=当前主机名 显式覆盖。" >&2
  exit 1
fi

if [[ -z "$CONFIG_SOURCE" || ! -f "$CONFIG_SOURCE" ]]; then
  echo "用法：bash install.sh /root/misub-agent-config.json [--initialize-state]" >&2
  exit 2
fi

command -v python3 >/dev/null
command -v curl >/dev/null
XRAY_BIN="/usr/local/bin/xray"
if [[ ! -x "$XRAY_BIN" ]]; then
  echo "未找到 ${XRAY_BIN}，拒绝安装。" >&2
  exit 1
fi

INSTALL_DIR="/opt/misub-agent"
CONFIG_DIR="/etc/misub-agent"
STATE_DIR="/var/lib/misub-agent"
RAW_BASE="https://raw.githubusercontent.com/anyi2/MiSub/anyi/traffic-integration/agent"

install -d -m 0755 "$INSTALL_DIR"
install -d -m 0700 "$CONFIG_DIR" "$STATE_DIR"

TMP_AGENT="$(mktemp)"
TMP_UNIT="$(mktemp)"
trap 'rm -f "$TMP_AGENT" "$TMP_UNIT"' EXIT

curl -fsSL "${RAW_BASE}/misub_agent.py" -o "$TMP_AGENT"
python3 -m py_compile "$TMP_AGENT"
install -m 0755 "$TMP_AGENT" "${INSTALL_DIR}/misub_agent.py"

install -m 0600 "$CONFIG_SOURCE" "${CONFIG_DIR}/config.json"

python3 - "${CONFIG_DIR}/config.json" "$STATE_DIR" <<'PY'
import json, sys
path, state_dir = sys.argv[1:]
with open(path, encoding="utf-8") as f:
    cfg = json.load(f)
if cfg.get("xray_api") not in ("127.0.0.1:10085", "localhost:10085"):
    raise SystemExit("Xray API must stay on 127.0.0.1:10085")
if cfg.get("xray_binary") != "/usr/local/bin/xray":
    raise SystemExit("Unexpected Xray binary path; adjust config explicitly before install")
if cfg.get("state_path") != state_dir + "/state.json":
    raise SystemExit("state_path must be /var/lib/misub-agent/state.json")
if not str(cfg.get("report_url", "")).startswith("https://"):
    raise SystemExit("report_url must use HTTPS")
PY

/usr/bin/python3 "${INSTALL_DIR}/misub_agent.py" --config "${CONFIG_DIR}/config.json" --check

if [[ ! -f "${STATE_DIR}/state.json" ]]; then
  if [[ "$INITIALIZE_STATE" != "--initialize-state" ]]; then
    echo "首次安装需要显式确认初始化累计状态：" >&2
    echo "bash install.sh ${CONFIG_SOURCE} --initialize-state" >&2
    exit 3
  fi
  /usr/bin/python3 "${INSTALL_DIR}/misub_agent.py" --config "${CONFIG_DIR}/config.json" --init-state
fi

curl -fsSL "${RAW_BASE}/misub-agent.service" -o "$TMP_UNIT"
install -m 0644 "$TMP_UNIT" /etc/systemd/system/misub-agent.service
systemctl daemon-reload
systemctl enable --now misub-agent.service
systemctl restart misub-agent.service
systemctl is-active --quiet misub-agent.service
systemctl --no-pager --full status misub-agent.service || true

# The persistent copy under /etc is mode 0600 in a 0700 directory.
# Remove the one-time setup copy after the service is confirmed active.
if [[ "$CONFIG_SOURCE" != "$CONFIG_DIR/config.json" ]]; then
  rm -f -- "$CONFIG_SOURCE"
fi

echo
echo "MiSub Agent 已安装。未修改 Xray 配置、防火墙、监听端口或 8443 Relay。"
