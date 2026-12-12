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
command -v sha256sum >/dev/null
XRAY_BIN="/usr/local/bin/xray"
if [[ ! -x "$XRAY_BIN" ]]; then
  echo "未找到 ${XRAY_BIN}，拒绝安装。" >&2
  exit 1
fi

INSTALL_DIR="/opt/misub-agent"
CONFIG_DIR="/etc/misub-agent"
STATE_DIR="/var/lib/misub-agent"
CONFIG_DEST="${CONFIG_DIR}/config.json"
AGENT_DEST="${INSTALL_DIR}/misub_agent.py"
UNIT_DEST="/etc/systemd/system/misub-agent.service"
AGENT_RELEASE_REF="a76151f69d4abcd75d434a03fbf85d1b9ccd43b7"
RAW_BASE="https://raw.githubusercontent.com/anyi2/MiSub/${AGENT_RELEASE_REF}/agent"
EXPECTED_AGENT_SHA256="81fa91035fb6c095363961d288de41e89ea6cd6cffd44ae40c41a29ac738f234"
EXPECTED_UNIT_SHA256="8e4d6146a6c219e4bb4a7f798f7588d64501f92b1e0097f4d59e085d3254a7a5"

install -d -m 0755 "$INSTALL_DIR"
install -d -m 0700 "$CONFIG_DIR" "$STATE_DIR"

TMP_AGENT="$(mktemp)"
TMP_UNIT="$(mktemp)"
TMP_CONFIG="$(mktemp "${CONFIG_DIR}/config.json.XXXXXX")"
TMP_PREV_AGENT="$(mktemp)"
TMP_PREV_UNIT="$(mktemp)"
TMP_PREV_CONFIG="$(mktemp)"
STATE_FILE=""
HAD_AGENT=0
HAD_UNIT=0
HAD_CONFIG=0
STATE_CREATED=0
PERSISTENT_CHANGES=0

cleanup() {
  local result=$?
  trap - EXIT

  if [[ "$result" -ne 0 && "$PERSISTENT_CHANGES" -eq 1 ]]; then
    echo "安装未成功，正在恢复之前的 Agent 文件与配置……" >&2

    if [[ "$HAD_AGENT" -eq 1 ]]; then
      install -m 0755 "$TMP_PREV_AGENT" "$AGENT_DEST" || true
    else
      rm -f -- "$AGENT_DEST"
    fi

    if [[ "$HAD_UNIT" -eq 1 ]]; then
      install -m 0644 "$TMP_PREV_UNIT" "$UNIT_DEST" || true
    else
      rm -f -- "$UNIT_DEST"
    fi

    if [[ "$HAD_CONFIG" -eq 1 ]]; then
      install -m 0600 "$TMP_PREV_CONFIG" "$CONFIG_DEST" || true
    else
      rm -f -- "$CONFIG_DEST"
    fi

    if [[ "$STATE_CREATED" -eq 1 && -n "$STATE_FILE" ]]; then
      rm -f -- "$STATE_FILE"
    fi

    systemctl daemon-reload || true
    if [[ "$HAD_CONFIG" -eq 1 && "$HAD_UNIT" -eq 1 ]]; then
      systemctl restart misub-agent.service || true
    else
      systemctl disable --now misub-agent.service >/dev/null 2>&1 || true
    fi
  fi

  rm -f -- "$TMP_AGENT" "$TMP_UNIT" "$TMP_CONFIG"
  rm -f -- "$TMP_PREV_AGENT" "$TMP_PREV_UNIT" "$TMP_PREV_CONFIG"
  exit "$result"
}
trap cleanup EXIT

# Stage everything first. The running Agent keeps its previous config until all
# preflight checks (including the local StatsService call) have succeeded.
curl -fsSL "${RAW_BASE}/misub_agent.py" -o "$TMP_AGENT"
curl -fsSL "${RAW_BASE}/misub-agent.service" -o "$TMP_UNIT"
verify_sha256() {
  local file="$1"
  local expected="$2"
  local label="$3"
  local actual
  actual="$(sha256sum "$file" | cut -d ' ' -f1)"
  if [[ "$actual" != "$expected" ]]; then
    echo "${label} 校验失败，拒绝安装。" >&2
    echo "Expected SHA-256: ${expected}" >&2
    echo "Actual SHA-256:   ${actual}" >&2
    exit 1
  fi
}

verify_sha256 "$TMP_AGENT" "$EXPECTED_AGENT_SHA256" "MiSub Agent"
verify_sha256 "$TMP_UNIT" "$EXPECTED_UNIT_SHA256" "MiSub systemd unit"
echo "MiSub Agent and systemd unit checksum verification passed."
python3 -m py_compile "$TMP_AGENT"
install -m 0600 "$CONFIG_SOURCE" "$TMP_CONFIG"

STATE_FILE="$(python3 - "$TMP_CONFIG" "$STATE_DIR" <<'PY'
import json, os, re, sys
path, state_dir = sys.argv[1:]
with open(path, encoding="utf-8") as stream:
    cfg = json.load(stream)

agent_id = cfg.get("agent_id", "")
if not isinstance(agent_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", agent_id):
    raise SystemExit("Invalid agent_id.")
if cfg.get("xray_api") not in ("127.0.0.1:10085", "localhost:10085"):
    raise SystemExit("Xray API must stay on 127.0.0.1:10085.")
if cfg.get("xray_binary") != "/usr/local/bin/xray":
    raise SystemExit("Unexpected Xray binary path; adjust config explicitly before install.")
if cfg.get("xray_config_path") != "/usr/local/etc/xray/config.json":
    raise SystemExit("Unexpected Xray config path; adjust config explicitly before install.")
if cfg.get("xray_service", "xray.service") != "xray.service":
    raise SystemExit("Unexpected Xray systemd unit; adjust config explicitly before install.")
expected_state = os.path.join(state_dir, "state-" + agent_id + ".json")
if cfg.get("state_path") != expected_state:
    raise SystemExit("state_path must be the Agent-specific file under /var/lib/misub-agent.")
if not str(cfg.get("report_url", "")).startswith("https://"):
    raise SystemExit("report_url must use HTTPS.")
print(expected_state)
PY
)"

# Check the staged Agent against the staged config; no live service files are changed.
python3 "$TMP_AGENT" --config "$TMP_CONFIG" --check

if [[ ! -f "$STATE_FILE" ]]; then
  CURRENT_AGENT_ID="$(python3 - "$TMP_CONFIG" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as stream:
    print(json.load(stream)["agent_id"])
PY
)"
  PREVIOUS_AGENT_ID=""
  if [[ -f "$CONFIG_DEST" ]]; then
    PREVIOUS_AGENT_ID="$(python3 - "$CONFIG_DEST" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as stream:
    print(json.load(stream).get("agent_id", ""))
PY
)"
  fi

  if [[ -n "$PREVIOUS_AGENT_ID" && "$PREVIOUS_AGENT_ID" == "$CURRENT_AGENT_ID" ]]; then
    echo "拒绝重置同一 Agent 的累计状态：状态文件已丢失。" >&2
    echo "请恢复原状态文件，或在 MiSub 中停用旧 Agent 并创建新的 Agent 身份。" >&2
    exit 4
  fi

  if [[ "$INITIALIZE_STATE" != "--initialize-state" ]]; then
    echo "该 Agent 尚无独立累计状态，需要首次初始化：" >&2
    echo "bash install.sh ${CONFIG_SOURCE} --initialize-state" >&2
    exit 3
  fi
  python3 "$TMP_AGENT" --config "$TMP_CONFIG" --init-state
  STATE_CREATED=1
fi

# Reject corrupt or cross-Agent state before touching a live installation.
python3 - "$STATE_FILE" "$TMP_CONFIG" <<'PY'
import json, sys
state_path, config_path = sys.argv[1:]
with open(config_path, encoding="utf-8") as stream:
    config = json.load(stream)
with open(state_path, encoding="utf-8") as stream:
    state = json.load(stream)
if state.get("version") != 1 or state.get("agent_id") != config.get("agent_id"):
    raise SystemExit("Agent state does not match this Agent identity.")
if not isinstance(state.get("sources"), dict):
    raise SystemExit("Agent state sources are invalid.")
PY

# Preserve the prior working installation so a failed restart can roll back.
if [[ -f "$AGENT_DEST" ]]; then
  install -m 0755 "$AGENT_DEST" "$TMP_PREV_AGENT"
  HAD_AGENT=1
fi
if [[ -f "$UNIT_DEST" ]]; then
  install -m 0644 "$UNIT_DEST" "$TMP_PREV_UNIT"
  HAD_UNIT=1
fi
if [[ -f "$CONFIG_DEST" ]]; then
  install -m 0600 "$CONFIG_DEST" "$TMP_PREV_CONFIG"
  HAD_CONFIG=1
fi

PERSISTENT_CHANGES=1
install -m 0755 "$TMP_AGENT" "$AGENT_DEST"
install -m 0644 "$TMP_UNIT" "$UNIT_DEST"
mv -f -- "$TMP_CONFIG" "$CONFIG_DEST"
chmod 0600 "$CONFIG_DEST"

systemctl daemon-reload
systemctl enable --now misub-agent.service
systemctl restart misub-agent.service
systemctl is-active --quiet misub-agent.service
systemctl --no-pager --full status misub-agent.service || true

# The persisted config stays in /etc (0600); remove the one-time setup copy.
if [[ "$CONFIG_SOURCE" != "$CONFIG_DEST" ]]; then
  rm -f -- "$CONFIG_SOURCE"
fi

PERSISTENT_CHANGES=0
STATE_CREATED=0

echo
echo "MiSub Agent 已安装。未修改 Xray 配置、防火墙、监听端口或 8443 Relay。"
