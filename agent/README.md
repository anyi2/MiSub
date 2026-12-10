# MiSub Agent (Xray first)

The first adapter reads only the local Xray StatsService and reports cumulative per-user counters to MiSub over outbound HTTPS. It does not listen on any network port and does not modify Xray, UFW, or the VPS firewall.

## Current scope

- Xray only; first pilot is ShanDun-De.
- Xray API must stay at `127.0.0.1:10085`.
- A source is resolved locally by `inbound_port` + `user_level`; exactly one VLESS user must match.
- Xray email/UUID never leaves the VPS and is not printed to logs.
- Agent state is stored atomically at `/var/lib/misub-agent/state.json`.
- First initialization snapshots current Xray counters as the baseline; pre-install traffic is not charged to the new Agent.
- Xray process identity is sampled from systemd and `/proc`; a service restart resets only raw baselines, never accumulated totals. Counter decreases remain a fallback reset detector.
- A pending report is persisted before HTTPS transmission. Failed reports are retried with the same sequence.
- If the state file is missing or invalid, the service stops rather than reporting zero over existing cloud totals.

## MiSub configuration

Create a managed traffic account on the Profile card. Use “创建 Agent 与来源” and copy the one-time JSON configuration. The returned bearer token is stored hashed in D1 and cannot be viewed again. The config contains `agent_id`, `token`, `report_url`, and a source selector.

For the initial ShanDun-De pilot, the selector is port 443 and level 1. It must match exactly one VLESS client in the Xray config.

## Install

Place the generated JSON on the target VPS using a root-only file (mode 0600), for example `/root/misub-agent-config.json`. Then run the installer from this branch:

```bash
curl -fsSL https://raw.githubusercontent.com/anyi2/MiSub/anyi/traffic-integration/agent/install.sh -o /root/misub-agent-install.sh
chmod 700 /root/misub-agent-install.sh
bash /root/misub-agent-install.sh /root/misub-agent-config.json --initialize-state
```

The installer refuses unexpected hostnames (default: `ShanDun-De`), checks the local StatsService, and does not alter Xray or firewall configuration. Subsequent upgrades must omit `--initialize-state`; the installer preserves an existing state file.

## Operations

```bash
systemctl status misub-agent
journalctl -u misub-agent -n 100 --no-pager
systemctl restart misub-agent
```

Do not delete the state file while the Agent is in service. Back it up before replacing the VPS. A missing state is a hard stop by design; start a fresh Agent identity if the state cannot be recovered.

## Limitations

Xray counters are in memory. If Xray restarts between Agent polls, bytes not yet read by the Agent can be lost. A 15-second poll interval narrows but cannot eliminate this window. The Agent aggregates multiple devices using the same Xray user; it does not identify individual client devices.
