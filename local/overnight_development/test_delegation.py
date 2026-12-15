"""Narrow Stage 2 boundary checks; no SSH, provider or executor access."""
import io
import json
import unittest
from unittest.mock import patch

from overnight_delegation import DelegationClient
from overnight_delegation_baseline import compare
from overnight_policy import PolicyError
from overnight_proposals import capability_fingerprint


class FakeProcess:
    def __init__(self):
        self.stdin = io.BytesIO()
        self.stdout = io.BytesIO()

    def poll(self):
        return 0

    def wait(self, timeout):
        return 0


class Stage2Boundary(unittest.TestCase):
    def test_cross_host_mismatch_is_explicit(self):
        left = {"head": "a", "files": {"src/a.py": {"sha256": "old"}}, "digest": "left"}
        right = {"head": "a", "files": {"src/a.py": {"sha256": "new"}}, "digest": "right"}
        result = compare(left, right)
        self.assertEqual(result["status"], "mismatch")
        self.assertIn("files", result["mismatched_fields"])

    def test_dispatched_ssh_request_is_never_replayed(self):
        client = object.__new__(DelegationClient)
        client.config = {"local_target": "local", "fallback_target": "tailscale"}
        routes = []
        client._connect = lambda route: routes.append(route) or FakeProcess()
        with patch("overnight_delegation._frame", side_effect=TimeoutError()):
            with self.assertRaisesRegex(PolicyError, "ambiguous"):
                client.call("job_status", {"job": "one"})
        self.assertEqual(routes, ["local"])

    def test_capability_review_tracks_permissions_but_not_current_revisions(self):
        catalogue = {"defaults": {"docs_revision": "a"},
                     "repositories": {"uk-aq-ops": {"review": {"revision": "a"},
                                                   "policy": {"read": ["local/overnight_development"],
                                                              "write": ["local/overnight_development"],
                                                              "git": [], "checks": {}}}}}
        manifest = {"development_profile": "daytime", "tasks": [{"repo": "uk-aq-ops"}],
                    "permission_ceiling": catalogue["repositories"]["uk-aq-ops"]["policy"]}
        original = capability_fingerprint({}, catalogue, manifest)
        catalogue["defaults"]["docs_revision"] = "b"
        catalogue["repositories"]["uk-aq-ops"]["review"]["revision"] = "b"
        self.assertEqual(original, capability_fingerprint({}, catalogue, manifest))
        manifest["permission_ceiling"] = {**manifest["permission_ceiling"], "write": []}
        self.assertNotEqual(original, capability_fingerprint({}, catalogue, manifest))


if __name__ == "__main__":
    unittest.main()
