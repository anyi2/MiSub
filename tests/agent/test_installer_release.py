import hashlib
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
AGENT_RELEASE_REF = "02d13069d9da8e4b4c9d1621dd7b18395bc53f15"
INSTALLER_RELEASE_REF = "55f12e5c08faa4db93e949badb25127ece22c5bd"
EXPECTED_AGENT_SHA256 = "6b417fd5f185adde2737fefdd3875d9b85a28e96ec206b3461283191c9701ee9"
EXPECTED_UNIT_SHA256 = "8e4d6146a6c219e4bb4a7f798f7588d64501f92b1e0097f4d59e085d3254a7a5"


class AgentInstallerReleaseTests(unittest.TestCase):
    def test_installer_uses_an_immutable_agent_release_ref(self):
        installer = (ROOT / "agent" / "install.sh").read_text(encoding="utf-8")
        self.assertIn(f'AGENT_RELEASE_REF="{AGENT_RELEASE_REF}"', installer)
        self.assertIn(
            'RAW_BASE="https://raw.githubusercontent.com/anyi2/MiSub/${AGENT_RELEASE_REF}/agent"',
            installer,
        )
        self.assertNotIn("anyi/traffic-integration/agent", installer)

    def test_pinned_agent_assets_match_the_installer_checksums(self):
        agent = (ROOT / "agent" / "misub_agent.py").read_bytes()
        unit = (ROOT / "agent" / "misub-agent.service").read_bytes()
        self.assertEqual(hashlib.sha256(agent).hexdigest(), EXPECTED_AGENT_SHA256)
        self.assertEqual(hashlib.sha256(unit).hexdigest(), EXPECTED_UNIT_SHA256)

        installer = (ROOT / "agent" / "install.sh").read_text(encoding="utf-8")
        self.assertIn(f'EXPECTED_AGENT_SHA256="{EXPECTED_AGENT_SHA256}"', installer)
        self.assertIn(f'EXPECTED_UNIT_SHA256="{EXPECTED_UNIT_SHA256}"', installer)

    def test_profile_panel_downloads_installer_from_the_pinned_commit(self):
        panel = (ROOT / "src" / "components" / "profiles" / "TrafficUsagePanel.vue").read_text(
            encoding="utf-8"
        )
        pinned_url = (
            "https://raw.githubusercontent.com/anyi2/MiSub/"
            f"{INSTALLER_RELEASE_REF}/agent/install.sh"
        )
        self.assertIn(pinned_url, panel)
        self.assertNotIn("anyi/traffic-integration/agent/install.sh", panel)

    def test_manual_install_documentation_uses_the_same_pinned_installer(self):
        readme = (ROOT / "agent" / "README.md").read_text(encoding="utf-8")
        pinned_url = (
            "https://raw.githubusercontent.com/anyi2/MiSub/"
            f"{INSTALLER_RELEASE_REF}/agent/install.sh"
        )
        self.assertIn(pinned_url, readme)
        self.assertNotIn("anyi/traffic-integration/agent/install.sh", readme)


if __name__ == "__main__":
    unittest.main()
