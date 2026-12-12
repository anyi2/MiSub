#!/usr/bin/env python3
"""MiSub Xray traffic Agent. Standard library only; no inbound listener."""

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from datetime import datetime, timezone
from pathlib import Path


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def atomic_write_json(path, value):
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = target.with_name(target.name + ".tmp")
    raw = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    fd = os.open(str(temp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(str(temp), str(target))
        dfd = os.open(str(target.parent), os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
        os.chmod(target, 0o600)
    finally:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass


def strip_json_comments(text):
    """Remove // and /* */ comments while preserving comment-like text in JSON strings."""
    output = []
    in_string = False
    escaped = False
    index = 0
    while index < len(text):
        char = text[index]
        next_char = text[index + 1] if index + 1 < len(text) else ""

        if in_string:
            output.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            index += 1
            continue

        if char == '"':
            in_string = True
            output.append(char)
            index += 1
            continue

        if char == "/" and next_char == "/":
            index += 2
            while index < len(text) and text[index] not in "\r\n":
                index += 1
            continue

        if char == "/" and next_char == "*":
            index += 2
            while index + 1 < len(text) and not (
                text[index] == "*" and text[index + 1] == "/"
            ):
                if text[index] in "\r\n":
                    output.append(text[index])
                index += 1
            if index + 1 >= len(text):
                raise ValueError("Unterminated JSONC block comment.")
            index += 2
            continue

        output.append(char)
        index += 1

    return "".join(output)


def read_json(path):
    with open(path, "r", encoding="utf-8-sig") as stream:
        return json.loads(strip_json_comments(stream.read()))


def validate_config(config):
    required = ("agent_id", "token", "report_url", "xray_binary", "xray_api", "xray_config_path", "state_path")
    if any(not config.get(key) for key in required):
        raise ValueError("Missing required Agent configuration.")
    if not str(config["report_url"]).startswith("https://"):
        raise ValueError("report_url must use HTTPS.")
    if config["xray_api"] not in ("127.0.0.1:10085", "localhost:10085"):
        raise ValueError("StatsService must remain bound to 127.0.0.1:10085.")
    service = config.get("xray_service", "xray.service")
    if not isinstance(service, str) or not service or len(service) > 100:
        raise ValueError("xray_service must be a valid systemd unit name.")
    sources = config.get("sources")
    if not isinstance(sources, list) or not 1 <= len(sources) <= 50:
        raise ValueError("sources must contain 1 to 50 entries.")
    seen = set()
    for source in sources:
        sid = source.get("source_id")
        if not isinstance(sid, str) or not sid or sid in seen:
            raise ValueError("Every source requires a unique source_id.")
        seen.add(sid)
        if not isinstance(source.get("inbound_port"), int) or not 1 <= source["inbound_port"] <= 65535:
            raise ValueError("Every source requires a valid inbound_port.")
        if not isinstance(source.get("user_level"), int) or source["user_level"] < 0:
            raise ValueError("Every source requires a valid user_level.")
    interval = int(config.get("poll_interval_seconds", 15))
    if not 10 <= interval <= 300:
        raise ValueError("poll_interval_seconds must be between 10 and 300.")
    config["poll_interval_seconds"] = interval


def resolve_source_emails(config):
    xcfg = read_json(config["xray_config_path"])
    inbounds = xcfg.get("inbounds")
    if not isinstance(inbounds, list):
        raise ValueError("Xray configuration has no inbounds array.")
    result = {}
    for source in config["sources"]:
        matches = []
        for inbound in inbounds:
            try:
                port = int(inbound.get("port", 0))
            except (TypeError, ValueError):
                continue
            if port != source["inbound_port"] or inbound.get("protocol") != "vless":
                continue
            for client in inbound.get("settings", {}).get("clients", []):
                try:
                    level = int(client.get("level", 0))
                except (TypeError, ValueError):
                    level = 0
                email = client.get("email")
                if level == source["user_level"] and isinstance(email, str) and email:
                    matches.append(email)
        if len(matches) != 1:
            raise ValueError("A source must resolve to exactly one VLESS user by inbound_port and user_level.")
        result[source["source_id"]] = matches[0]
    return result


def read_xray_stats(config):
    command = [
        config["xray_binary"], "api", "statsquery",
        "--server=" + config["xray_api"], "-pattern", "user>>>",
    ]
    result = subprocess.run(command, check=True, capture_output=True, text=True, timeout=12)
    payload = json.loads(result.stdout or "{}")
    stats = payload.get("stat", [])
    if not isinstance(stats, list):
        raise ValueError("Invalid Xray StatsService response.")
    counters = {}
    for item in stats:
        name = item.get("name", "")
        if not isinstance(name, str):
            continue
        # Xray key: user>>>email>>>traffic>>>uplink|downlink (four segments).
        parts = name.split(">>>")
        if len(parts) != 4 or parts[0] != "user" or parts[2] != "traffic":
            continue
        direction = parts[3]
        if direction not in ("uplink", "downlink"):
            continue
        try:
            value = int(item.get("value", 0))
        except (TypeError, ValueError):
            continue
        if value >= 0:
            counters.setdefault(parts[1], {})[direction] = value
    return counters


def seed_initial_baselines(state, config, identities, stats):
    """Capture current Xray counters as a starting baseline without charging past usage."""
    for source in config["sources"]:
        source_id = source["source_id"]
        observed = stats.get(identities[source_id])
        if not observed:
            continue
        slot = state["sources"].setdefault(
            source_id,
            {"last_raw_upload": None, "last_raw_download": None, "total_upload": 0, "total_download": 0},
        )
        if "uplink" in observed:
            slot["last_raw_upload"] = observed["uplink"]
        if "downlink" in observed:
            slot["last_raw_download"] = observed["downlink"]


def prime_initial_baselines(config, state):
    update_xray_generation(state, read_xray_process_identity(config))
    identities = resolve_source_emails(config)
    stats = read_xray_stats(config)
    seed_initial_baselines(state, config, identities, stats)


def read_xray_process_identity(config):
    """Return a stable identity for the current systemd-managed Xray process, if available."""
    service = str(config.get("xray_service", "xray.service")).strip()
    if not service or len(service) > 100:
        return None
    try:
        result = subprocess.run(
            ["systemctl", "show", service, "-p", "MainPID", "--value"],
            check=True,
            capture_output=True,
            text=True,
            timeout=5,
        )
        pid = int(result.stdout.strip())
        if pid <= 0:
            return None
        stat_text = Path("/proc", str(pid), "stat").read_text(encoding="utf-8")
        close_paren = stat_text.rfind(")")
        if close_paren < 0:
            return None
        fields_from_state = stat_text[close_paren + 2:].split()
        if len(fields_from_state) <= 19:
            return None
        start_ticks = fields_from_state[19]
        return f"{pid}:{start_ticks}"
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def update_xray_generation(state, current_identity):
    """Reset only raw counter baselines when Xray's process instance changes."""
    if not current_identity:
        return False
    previous_identity = state.get("xray_instance_id")
    changed = bool(previous_identity and previous_identity != current_identity)
    if changed:
        for slot in state.get("sources", {}).values():
            slot["last_raw_upload"] = None
            slot["last_raw_download"] = None
    state["xray_instance_id"] = current_identity
    return changed


def initial_state(config):
    return {
        "version": 1,
        "agent_id": config["agent_id"],
        "sequence": 0,
        "xray_instance_id": None,
        "sources": {
            item["source_id"]: {
                "last_raw_upload": None,
                "last_raw_download": None,
                "total_upload": 0,
                "total_download": 0,
            }
            for item in config["sources"]
        },
        "pending_report": None,
    }


def add_counter_delta(previous, current, total):
    # Xray counters reset after restart; start a new counter generation without reducing totals.
    delta = current if previous is None or current < previous else current - previous
    return current, total + delta


def read_consistent_xray_snapshot(config, attempts=3):
    """Read counters only when the Xray process identity is stable around the API call."""
    for _ in range(attempts):
        before = read_xray_process_identity(config)
        counters = read_xray_stats(config)
        after = read_xray_process_identity(config)
        if before == after:
            return after, counters
    raise RuntimeError("Xray restarted during StatsService sampling; delaying this report.")


def update_totals(config, state):
    process_identity, stats = read_consistent_xray_snapshot(config)
    update_xray_generation(state, process_identity)
    identities = resolve_source_emails(config)
    for source in config["sources"]:
        sid = source["source_id"]
        observed = stats.get(identities[sid])
        # Missing stat keys are not treated as zero; Xray may create them only after traffic.
        if not observed:
            continue
        slot = state["sources"].setdefault(
            sid,
            {"last_raw_upload": None, "last_raw_download": None, "total_upload": 0, "total_download": 0},
        )
        if "uplink" in observed:
            slot["last_raw_upload"], slot["total_upload"] = add_counter_delta(
                slot.get("last_raw_upload"), observed["uplink"], int(slot.get("total_upload", 0))
            )
        if "downlink" in observed:
            slot["last_raw_download"], slot["total_download"] = add_counter_delta(
                slot.get("last_raw_download"), observed["downlink"], int(slot.get("total_download", 0))
            )


def create_report(config, state):
    seq = int(state.get("sequence", 0)) + 1
    sources = []
    for source in config["sources"]:
        slot = state["sources"].get(source["source_id"], {})
        sources.append({
            "source_id": source["source_id"],
            "upload_bytes": int(slot.get("total_upload", 0)),
            "download_bytes": int(slot.get("total_download", 0)),
        })
    return {
        "agent_id": config["agent_id"],
        "sequence": seq,
        "reported_at": now_iso(),
        "sources": sources,
    }


def post_report(config, report):
    req = urllib.request.Request(
        config["report_url"],
        data=json.dumps(report, separators=(",", ":")).encode("utf-8"),
        headers={
            "Authorization": "Bearer " + config["token"],
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "MiSub-Agent/1",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            payload = json.loads(response.read().decode("utf-8") or "{}")
            if response.status != 200 or not payload.get("success"):
                raise RuntimeError("MiSub rejected the traffic report.")
            return payload
    except urllib.error.HTTPError as error:
        if error.code == 409:
            raise RuntimeError("Agent sequence is stale; local state was preserved.")
        if error.code in (401, 403):
            raise RuntimeError("Agent authentication or source binding was rejected.")
        raise RuntimeError("MiSub report endpoint HTTP " + str(error.code))




def build_health_url(config):
    """Derive the read-only health URL from the configured report endpoint."""
    parsed = urlsplit(str(config["report_url"]))
    expected_path = "/api/traffic/v1/report"
    if (
        parsed.scheme != "https"
        or not parsed.netloc
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path.rstrip("/") != expected_path
    ):
        raise ValueError("report_url must use the MiSub HTTPS traffic report endpoint.")

    query = [(key, value) for key, value in parse_qsl(parsed.query, keep_blank_values=True)
             if key != "agent_id"]
    query.append(("agent_id", str(config["agent_id"])))
    health_path = parsed.path[: -len("report")] + "health"
    return urlunsplit((parsed.scheme, parsed.netloc, health_path, urlencode(query), ""))


def check_remote_health(config):
    """Authenticate against MiSub and verify enabled source bindings without writing usage."""
    request = urllib.request.Request(
        build_health_url(config),
        headers={
            "Authorization": "Bearer " + config["token"],
            "Accept": "application/json",
            "User-Agent": "MiSub-Agent/1",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            payload = json.loads(response.read().decode("utf-8") or "{}")
            if response.status != 200 or not payload.get("success"):
                raise RuntimeError("MiSub rejected the Agent preflight.")
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise RuntimeError("MiSub rejected the Agent identity or source bindings.")
        raise RuntimeError("MiSub Agent preflight HTTP " + str(error.code))
    except urllib.error.URLError as error:
        raise RuntimeError("MiSub Agent preflight network request failed.") from error
    except (OSError, ValueError, json.JSONDecodeError) as error:
        raise RuntimeError("MiSub Agent preflight response was invalid or unavailable.") from error

    if payload.get("agent_id") != config["agent_id"]:
        raise RuntimeError("MiSub Agent preflight returned a different Agent identity.")

    enabled_ids = payload.get("enabled_source_ids")
    if (
        not isinstance(enabled_ids, list)
        or any(not isinstance(source_id, str) for source_id in enabled_ids)
    ):
        raise RuntimeError("MiSub Agent preflight returned invalid source bindings.")

    configured_ids = [source["source_id"] for source in config["sources"]]
    if sorted(enabled_ids) != sorted(configured_ids):
        raise RuntimeError("MiSub enabled source bindings do not match the local Agent configuration.")

    return payload

def save_state(config, state):
    atomic_write_json(config["state_path"], state)


def run_cycle(config, state):
    pending = state.get("pending_report")
    if pending:
        result = post_report(config, pending)
        state["pending_report"] = None
        save_state(config, state)
        return result.get("status", "accepted")

    update_totals(config, state)
    report = create_report(config, state)
    state["sequence"] = report["sequence"]
    state["pending_report"] = report
    save_state(config, state)  # Persist before network I/O.
    result = post_report(config, report)
    state["pending_report"] = None
    save_state(config, state)
    return result.get("status", "accepted")


def main():
    parser = argparse.ArgumentParser(description="MiSub Xray traffic Agent")
    parser.add_argument("--config", default="/etc/misub-agent/config.json")
    parser.add_argument("--init-state", action="store_true")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()

    try:
        config = read_json(args.config)
        validate_config(config)
    except Exception as error:
        print(
            "Agent configuration is invalid or unreadable: " + type(error).__name__,
            file=sys.stderr,
        )
        return 2

    if args.check:
        resolve_source_emails(config)
        subprocess.run(
            [config["xray_binary"], "api", "statsquery", "--server=" + config["xray_api"], "-pattern", "user>>>"],
            check=True, capture_output=True, text=True, timeout=12,
        )
        check_remote_health(config)
        print("MiSub Agent preflight OK: local StatsService, Agent authentication, and source bindings are valid.")
        return 0

    state_path = Path(config["state_path"])
    if args.init_state:
        if state_path.exists():
            print("State already exists; refusing to overwrite it.", file=sys.stderr)
            return 2
        state = initial_state(config)
        prime_initial_baselines(config, state)
        atomic_write_json(state_path, state)
        print("Initial Agent state created with current counters as baseline.")
        return 0

    if not state_path.exists():
        print("Agent state is missing. Refusing to initialize from zero.", file=sys.stderr)
        return 2
    try:
        state = read_json(state_path)
    except Exception as error:
        print(
            "Agent state is corrupt or unreadable; refusing to reset counters: " + type(error).__name__,
            file=sys.stderr,
        )
        return 2

    if not isinstance(state, dict) or state.get("version") != 1 or not isinstance(state.get("sources"), dict):
        print("Agent state is invalid. Refusing to overwrite it.", file=sys.stderr)
        return 2
    if state.get("agent_id") != config["agent_id"]:
        print(
            "Agent state belongs to a different Agent identity. Use its dedicated state file or create a new Agent identity.",
            file=sys.stderr,
        )
        return 2

    if args.once:
        print("MiSub Agent report: " + str(run_cycle(config, state)))
        return 0

    while True:
        try:
            print("Traffic report: " + str(run_cycle(config, state)), flush=True)
        except Exception as error:
            # Do not print request bodies, source identity, Xray email, or bearer token.
            print("Traffic Agent cycle failed: " + type(error).__name__, file=sys.stderr, flush=True)
        time.sleep(config["poll_interval_seconds"])


if __name__ == "__main__":
    raise SystemExit(main())
