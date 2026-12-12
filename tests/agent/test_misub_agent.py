import json
import sqlite3
import sys
import tempfile
import urllib.error
import unittest
from unittest.mock import patch
from pathlib import Path

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
if str(REPOSITORY_ROOT) not in sys.path:
    sys.path.insert(0, str(REPOSITORY_ROOT))

from agent import misub_agent


class JsoncParserTests(unittest.TestCase):
    def test_removes_comments_without_corrupting_urls_or_strings(self):
        source = r'''
        {
          // line comment
          "url": "https://example.test/path//segment",
          "text": "literal /* text */ stays",
          /* block comment */
          "enabled": true
        }
        '''
        parsed = json.loads(misub_agent.strip_json_comments(source))
        self.assertEqual(parsed["url"], "https://example.test/path//segment")
        self.assertEqual(parsed["text"], "literal /* text */ stays")
        self.assertTrue(parsed["enabled"])

    def test_rejects_unterminated_block_comment(self):
        with self.assertRaises(ValueError):
            misub_agent.strip_json_comments('{"x": 1 /* missing end')


class CounterPersistenceTests(unittest.TestCase):
    def test_initial_state_is_bound_to_agent_identity(self):
        state = misub_agent.initial_state({
            "agent_id": "agent-one",
            "sources": [{"source_id": "source-one"}],
        })
        self.assertEqual(state["agent_id"], "agent-one")
        self.assertEqual(state["sequence"], 0)
        self.assertIn("source-one", state["sources"])

    def test_initial_baseline_does_not_charge_pre_agent_traffic(self):
        config = {"sources": [{"source_id": "source-a"}]}
        state = {
            "sources": {
                "source-a": {
                    "last_raw_upload": None,
                    "last_raw_download": None,
                    "total_upload": 0,
                    "total_download": 0,
                }
            }
        }
        misub_agent.seed_initial_baselines(
            state,
            config,
            {"source-a": "private@xray.invalid"},
            {"private@xray.invalid": {"uplink": 500, "downlink": 900}},
        )
        self.assertEqual(state["sources"]["source-a"]["last_raw_upload"], 500)
        self.assertEqual(state["sources"]["source-a"]["last_raw_download"], 900)
        self.assertEqual(state["sources"]["source-a"]["total_upload"], 0)
        self.assertEqual(state["sources"]["source-a"]["total_download"], 0)

        raw, total = misub_agent.add_counter_delta(500, 540, 0)
        self.assertEqual((raw, total), (540, 40))

    def test_initial_sample_uses_current_counter_as_first_baseline(self):
        raw, total = misub_agent.add_counter_delta(None, 128, 0)
        self.assertEqual(raw, 128)
        self.assertEqual(total, 128)

    def test_normal_sample_adds_only_increment(self):
        raw, total = misub_agent.add_counter_delta(128, 200, 128)
        self.assertEqual(raw, 200)
        self.assertEqual(total, 200)

    def test_xray_restart_adds_new_generation_without_decreasing_total(self):
        raw, total = misub_agent.add_counter_delta(200, 17, 200)
        self.assertEqual(raw, 17)
        self.assertEqual(total, 217)

    def test_xray_snapshot_retries_if_process_changes_during_query(self):
        with patch.object(
            misub_agent,
            "read_xray_process_identity",
            side_effect=["pid-old", "pid-new", "pid-new", "pid-new"],
        ):
            with patch.object(
                misub_agent,
                "read_xray_stats",
                side_effect=[{"user-old": {"uplink": 999}}, {"user-new": {"uplink": 7}}],
            ):
                identity, counters = misub_agent.read_consistent_xray_snapshot(
                    {"xray_service": "xray.service"}
                )
        self.assertEqual(identity, "pid-new")
        self.assertEqual(counters, {"user-new": {"uplink": 7}})

    def test_process_identity_change_resets_only_raw_baselines(self):
        state = {
            "xray_instance_id": "100:1000",
            "sources": {
                "source-a": {
                    "last_raw_upload": 900,
                    "last_raw_download": 800,
                    "total_upload": 1900,
                    "total_download": 1800,
                }
            },
        }
        changed = misub_agent.update_xray_generation(state, "101:2000")
        self.assertTrue(changed)
        self.assertEqual(state["sources"]["source-a"]["last_raw_upload"], None)
        self.assertEqual(state["sources"]["source-a"]["last_raw_download"], None)
        self.assertEqual(state["sources"]["source-a"]["total_upload"], 1900)
        self.assertEqual(state["sources"]["source-a"]["total_download"], 1800)

    def test_report_contains_cumulative_snapshot_and_monotonic_sequence(self):
        config = {
            "agent_id": "agent-test",
            "sources": [{"source_id": "source-test"}],
        }
        state = {
            "sequence": 8,
            "sources": {
                "source-test": {
                    "total_upload": 1234,
                    "total_download": 5678,
                }
            },
        }
        report = misub_agent.create_report(config, state)
        self.assertEqual(report["sequence"], 9)
        self.assertEqual(report["sources"][0]["upload_bytes"], 1234)
        self.assertEqual(report["sources"][0]["download_bytes"], 5678)

    def test_jsonc_xray_config_resolves_exact_port_and_user_level(self):
        config = {
            "xray_config_path": None,
            "sources": [{"source_id": "source-test", "inbound_port": 443, "user_level": 1}],
        }
        source = r'''
        {
          // production inbound
          "inbounds": [{
            "port": 443,
            "protocol": "vless",
            "settings": {
              "clients": [
                {"id": "not-uploaded", "level": 0, "email": "ignored@xray.invalid"},
                {"id": "private-user-id", "level": 1, "email": "private@xray.invalid"}
              ]
            }
          }]
        }
        '''
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            path.write_text(source, encoding="utf-8")
            config["xray_config_path"] = str(path)
            resolved = misub_agent.resolve_source_emails(config)
        self.assertEqual(resolved, {"source-test": "private@xray.invalid"})




class RemoteHealthPreflightTests(unittest.TestCase):
    def setUp(self):
        self.config = {
            "agent_id": "agent_test-01",
            "token": "one-time-token-that-is-long-enough-for-bearer-auth",
            "report_url": "https://misub.example.test/api/traffic/v1/report",
            "sources": [
                {"source_id": "source_a", "inbound_port": 443, "user_level": 1},
            ],
        }

    def test_builds_read_only_health_url_from_report_endpoint(self):
        self.assertEqual(
            misub_agent.build_health_url(self.config),
            "https://misub.example.test/api/traffic/v1/health?agent_id=agent_test-01",
        )

    def test_rejects_report_urls_outside_the_misub_https_endpoint(self):
        config = {**self.config, "report_url": "http://misub.example.test/collect"}
        with self.assertRaises(ValueError):
            misub_agent.build_health_url(config)

    def test_accepts_matching_agent_and_enabled_source_bindings(self):
        class Response:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self):
                return json.dumps({
                    "success": True,
                    "status": "ready",
                    "agent_id": "agent_test-01",
                    "enabled_source_ids": ["source_a"],
                }).encode("utf-8")

        with patch.object(misub_agent.urllib.request, "urlopen", return_value=Response()) as open_url:
            result = misub_agent.check_remote_health(self.config)

        request = open_url.call_args.args[0]
        self.assertEqual(request.method, "GET")
        self.assertEqual(request.full_url, misub_agent.build_health_url(self.config))
        self.assertEqual(
            request.get_header("Authorization"),
            "Bearer " + self.config["token"],
        )
        self.assertEqual(result["status"], "ready")

    def test_rejects_source_binding_mismatch_without_submitting_usage(self):
        class Response:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self):
                return json.dumps({
                    "success": True,
                    "status": "ready",
                    "agent_id": "agent_test-01",
                    "enabled_source_ids": ["different_source"],
                }).encode("utf-8")

        with patch.object(misub_agent.urllib.request, "urlopen", return_value=Response()) as open_url:
            with self.assertRaisesRegex(RuntimeError, "source bindings"):
                misub_agent.check_remote_health(self.config)
        self.assertEqual(open_url.call_count, 1)

    def test_rejects_invalid_or_revoked_bearer_token(self):
        error = urllib.error.HTTPError(
            misub_agent.build_health_url(self.config), 401, "Unauthorized", {}, None
        )
        with patch.object(misub_agent.urllib.request, "urlopen", side_effect=error):
            with self.assertRaisesRegex(RuntimeError, "identity or source bindings"):
                misub_agent.check_remote_health(self.config)


class TrafficMigrationTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        migration_path = REPOSITORY_ROOT / "migrations" / "traffic" / "0001_traffic_accounts.sql"
        self.db.executescript(migration_path.read_text(encoding="utf-8"))
        self.db.execute(
            "INSERT INTO traffic_accounts (id, profile_id, total_bytes) VALUES (?, ?, ?)",
            ("account-a", "profile-a", 1024),
        )
        self.db.execute(
            "INSERT INTO traffic_agents (id, name, adapter_type, token_hash) VALUES (?, ?, ?, ?)",
            ("agent-a", "ShanDun-De", "xray", "hash-a"),
        )
        self.db.execute(
            "INSERT INTO traffic_sources (id, agent_id, account_id, label) VALUES (?, ?, ?, ?)",
            ("source-a", "agent-a", "account-a", "VLESS 443"),
        )

    def tearDown(self):
        self.db.close()

    def report(self, sequence, upload, download, payload_hash):
        received_at = f"2026-12-10T00:00:{sequence:02d}Z"
        self.db.execute(
            """
            UPDATE traffic_agents
            SET last_sequence = ?, last_payload_hash = ?, last_seen_at = ?, updated_at = ?
            WHERE id = ? AND enabled = 1 AND last_sequence < ?
            """,
            (sequence, payload_hash, received_at, received_at, "agent-a", sequence),
        )
        self.db.execute(
            """
            INSERT INTO traffic_usage
                (agent_id, source_id, upload_bytes, download_bytes, sequence, reported_at)
            SELECT ?, ?, ?, ?, ?, ?
            WHERE EXISTS (
                SELECT 1 FROM traffic_agents
                WHERE id = ? AND enabled = 1
                  AND last_sequence = ? AND last_payload_hash = ?
            )
            ON CONFLICT(agent_id, source_id) DO UPDATE SET
                upload_bytes = excluded.upload_bytes,
                download_bytes = excluded.download_bytes,
                sequence = excluded.sequence,
                reported_at = excluded.reported_at
            WHERE excluded.sequence > traffic_usage.sequence
            """,
            (
                "agent-a", "source-a", upload, download, sequence, received_at,
                "agent-a", sequence, payload_hash,
            ),
        )
        self.db.commit()

    def usage(self):
        return self.db.execute(
            "SELECT upload_bytes, download_bytes, sequence FROM traffic_usage"
        ).fetchone()

    def test_migration_is_repeatable(self):
        migration_path = REPOSITORY_ROOT / "migrations" / "traffic" / "0001_traffic_accounts.sql"
        self.db.executescript(migration_path.read_text(encoding="utf-8"))
        self.assertIsNotNone(
            self.db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='traffic_usage'"
            ).fetchone()
        )

    def test_cumulative_report_upsert_is_monotonic_and_idempotent(self):
        self.report(1, 100, 200, "payload-1")
        self.assertEqual(self.usage(), (100, 200, 1))
        # Exact same sequence and payload is a safe network retry.
        self.report(1, 100, 200, "payload-1")
        self.assertEqual(self.usage(), (100, 200, 1))
        # Reusing a sequence with changed payload cannot overwrite the accepted snapshot.
        self.report(1, 999, 999, "mutated-payload")
        self.assertEqual(self.usage(), (100, 200, 1))
        self.report(2, 300, 400, "payload-2")
        self.assertEqual(self.usage(), (300, 400, 2))
        # A delayed older report cannot overwrite a newer cumulative snapshot.
        self.report(1, 50, 50, "old-payload")
        self.assertEqual(self.usage(), (300, 400, 2))

    def test_revoked_agent_cannot_write_new_usage_but_history_remains(self):
        self.report(1, 100, 200, "payload-1")
        self.db.execute("UPDATE traffic_agents SET enabled=0 WHERE id='agent-a'")
        self.report(2, 300, 400, "payload-2")
        self.assertEqual(self.usage(), (100, 200, 1))
        # Last trusted usage is still part of the Profile's total even after revocation.
        totals = self.db.execute(
            """
            SELECT SUM(u.upload_bytes), SUM(u.download_bytes)
            FROM traffic_sources s
            JOIN traffic_agents a ON a.id=s.agent_id
            JOIN traffic_usage u ON u.agent_id=s.agent_id AND u.source_id=s.id
            WHERE s.account_id='account-a' AND s.enabled=1
            """
        ).fetchone()
        self.assertEqual(totals, (100, 200))

    def test_disabled_account_rejects_new_source_reports(self):
        self.db.execute("UPDATE traffic_accounts SET enabled=0 WHERE id='account-a'")
        allowed = self.db.execute(
            """
            SELECT s.id
            FROM traffic_sources s
            INNER JOIN traffic_accounts a ON a.id=s.account_id AND a.enabled=1
            WHERE s.agent_id=? AND s.enabled=1 AND s.id IN (?)
            """,
            ("agent-a", "source-a"),
        ).fetchall()
        self.assertEqual(allowed, [])

    def test_active_agent_names_are_case_insensitively_unique(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO traffic_agents (id, name, adapter_type, token_hash) VALUES (?, ?, ?, ?)",
                ("agent-b", "shandun-de", "xray", "hash-b"),
            )
        self.db.execute("UPDATE traffic_agents SET enabled=0 WHERE id='agent-a'")
        self.db.execute(
            "INSERT INTO traffic_agents (id, name, adapter_type, token_hash) VALUES (?, ?, ?, ?)",
            ("agent-b", "shandun-de", "xray", "hash-b"),
        )


if __name__ == "__main__":
    unittest.main()
