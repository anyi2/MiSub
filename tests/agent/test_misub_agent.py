import json
import sys
import tempfile
import unittest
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


if __name__ == "__main__":
    unittest.main()
