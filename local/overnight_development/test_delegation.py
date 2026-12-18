"""Narrow Stage 2 boundary checks; no SSH, provider or executor access."""
from contextlib import nullcontext
from copy import deepcopy
from datetime import datetime, timedelta
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from overnight_delegation import DelegationClient
from overnight_delegation_baseline import _roots, compare, observe
from overnight_daytime_policy import eligible, execution_limits, inherit_execution, status, validate
from overnight_policy import LONDON, PolicyError, fingerprint
from overnight_preparation import compile_request, prepare_run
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


    def test_client_repository_identity_never_requires_executor_account(self):
        registration = {"environment": "TEST", "owner": "TEST-uk-aq", "repository": "uk-aq-ops"}
        entry = {"registration": registration, "local_checkout": {"root": "/fixture/ops"}}
        docs = {"repository": "uk-aq-system-docs"}
        registry = {"repositories": {"uk-aq-ops": entry}, "system_docs": docs}
        operator = Mock()
        operator.catalogue.return_value = {"toolbox": {"resolved_catalogue": registry}}
        operator.controller_config.side_effect = PolicyError("Executor account required")
        client = object.__new__(DelegationClient)
        client.operator = operator
        request = {"objectives": [{"free_form": {"task": {"repo": "TEST-uk-aq-ops"}}}]}
        with patch("overnight_installation.profile_for", return_value="toolbox-client"):
            canonical = client.canonical_task_request(request)
            self.assertEqual(canonical["objectives"][0]["free_form"]["task"]["repo"], "uk-aq-ops")
            self.assertEqual(_roots(operator, "TEST-uk-aq-ops"), (entry, docs, "uk-aq-ops"))
            with (patch("overnight_delegation_baseline.checkout_identity", return_value=(Path("/fixture/ops"), [])),
                  patch("overnight_delegation_baseline.checkout_lock", return_value=nullcontext()),
                  patch("overnight_delegation_baseline._observe_locked", return_value={"digest": "fixture"}) as locked):
                self.assertEqual(observe(operator, "TEST-uk-aq-ops", [], []), {"digest": "fixture"})
                self.assertEqual(locked.call_args.args[1], "uk-aq-ops")
            registration["owner"] = "other-owner"
            with self.assertRaisesRegex(PolicyError, "must be registered"):
                _roots(operator, "uk-aq-ops")
            operator.controller_config.assert_not_called()
        registration["owner"] = "TEST-uk-aq"
        with patch("overnight_installation.profile_for", return_value="full-controller"):
            with self.assertRaisesRegex(PolicyError, "Executor account required"):
                client.canonical_task_request(request)
            with self.assertRaisesRegex(PolicyError, "Executor account required"):
                _roots(operator, "uk-aq-ops")
            operator.controller_config.assert_called()


class DaytimePolicyBoundary(unittest.TestCase):
    def setUp(self):
        self.policy = json.loads(Path(__file__).with_name("daytime-policy.example.json").read_text())
        self.policy.update(mode="automatic_bounded", repositories=["uk-aq-ops"], clients=["air-interactive"],
                           bindings={"air-interactive": {"transport": "ssh", "instance": "fixture-pro"}},
                           local_execution={})
        self.catalogue = {"defaults": {"mode": "overnight", "turns_per_task": 12, "usage": {
            "mode": "required", "bucket": "codex", "poll_seconds": 15, "max_age_seconds": 45,
            "five_hour": {"reserve": 7, "buffer": 5}, "weekly": {"reserve": 10, "buffer": 5}}},
            "usage_profiles": {"daytime": {"weekly": {"reserve": 15}}},
            "repositories": {"uk-aq-ops": {"local_checkout": {"archive_writes": True},
                "daytime_checks": {"fixture-check": {"builtin": "scoped-diff-check"}}}}, "operations": {}}
        self.request = {"profile": "daytime", "objectives": [{"free_form": {"task": {
            "id": "fixture", "repo": "uk-aq-ops", "objective": "Inspect source", "completion": "Report findings"}}}]}
        self.transport = self.policy["bindings"]["air-interactive"]

    def prepare_until_checkout(self, request, policy):
        catalogue = deepcopy(self.catalogue)
        operator = Mock()
        config = {"test_owner": "TEST-uk-aq"}
        operator.controller_config.return_value = config
        operator.catalogue.return_value = catalogue
        with (patch("overnight_preparation.record_invocation", return_value=nullcontext(({}, Path("."), lambda _: None))),
              patch("overnight_preparation.daytime_executor_slot", return_value=nullcontext()),
              patch("overnight_preparation.resolve_catalogue", return_value=(config, catalogue, {})),
              patch("overnight_daytime_policy.current", return_value=({"status": "active"}, policy, {})),
              patch("overnight_preparation.prepare_checkout", side_effect=RuntimeError("checkout boundary")) as checkout,
              patch("overnight_preparation.Codex") as executor):
            try:
                with self.assertRaisesRegex(RuntimeError, "checkout boundary"):
                    prepare_run(SimpleNamespace(root=Path(".")), operator, request,
                                manager_client="air-interactive", manager_transport=self.transport)
            finally:
                executor.assert_not_called()
            return checkout.call_args.args[3], catalogue

    def test_preparation_inherits_and_rejects_incompatible_overrides(self):
        validate(self.policy)
        legacy = deepcopy(self.policy)
        legacy.pop("default_reasoning_effort")
        legacy["efforts"] = ["high", "xhigh"]
        validate(legacy)
        inherited, catalogue = self.prepare_until_checkout(self.request, legacy)
        self.assertEqual(inherited["reasoning_effort"], "high")
        self.assertEqual(inherited["model"], "gpt-6-luna")
        self.assertEqual(inherited["speed"], "standard")
        self.assertEqual(inherited["reserves"], {"five_hour": 7, "weekly": 15})
        self.assertEqual(catalogue["defaults"]["turns_per_task"], 12)
        revised, _ = self.prepare_until_checkout(self.request, self.policy)
        self.assertEqual(revised["reasoning_effort"], "high")
        for effort in self.policy["efforts"]:
            with self.subTest(effort=effort):
                request = deepcopy(self.request)
                request["reasoning_effort"] = effort
                request["objectives"][0]["reasoning_effort"] = effort
                resolved, _ = self.prepare_until_checkout(request, self.policy)
                self.assertEqual(resolved["reasoning_effort"], effort)
                self.assertEqual(resolved["objectives"][0]["reasoning_effort"], effort)
        for field, value, message in (("reasoning_effort", "low", "request.reasoning_effort"),
                                      ("reasoning_effort", "experimental", "request.reasoning_effort"),
                                      ("speed", "fast", "request.speed"),
                                      ("model", "other-model", "request.model"),
                                      ("turns_per_task", 25, "request.turns_per_task"),
                                      ("reserves", {"weekly": 14}, "request.reserves.weekly"),
                                      ("buffers", {"five_hour": 4}, "request.buffers.five_hour"),
                                      ("deadline", (datetime.now(LONDON) + timedelta(seconds=self.policy["max_seconds"] + 60)).isoformat(), "request.deadline")):
            with self.subTest(field=field, value=value):
                with self.assertRaisesRegex(PolicyError, message):
                    self.prepare_until_checkout({**self.request, field: value}, self.policy)
        mixed = deepcopy(self.request)
        mixed["objectives"][0]["reasoning_effort"] = "medium"
        resolved, _ = self.prepare_until_checkout(mixed, self.policy)
        self.assertEqual(resolved["reasoning_effort"], "high")
        self.assertEqual(resolved["objectives"][0]["reasoning_effort"], "medium")
        low = deepcopy(self.request)
        low["objectives"][0]["reasoning_effort"] = "low"
        with self.assertRaisesRegex(PolicyError, r"request.objectives\[0\].reasoning_effort.*low.*high.*omit"):
            self.prepare_until_checkout(low, self.policy)
        with self.assertRaisesRegex(PolicyError, "request.reasoning_effort.*medium"):
            self.prepare_until_checkout({**self.request, "reasoning_effort": "medium"}, legacy)

    def test_independent_admission_revalidates_exact_manifest(self):
        limits = execution_limits(self.policy, self.catalogue)
        resolved = inherit_execution(self.request, deepcopy(self.catalogue), limits)
        checks = self.catalogue["repositories"]["uk-aq-ops"]["daytime_checks"]
        direct = {"root": "/fixture/ops", "identity": ["fixture"], "source_mode": "repository",
                  "archive_required": [], "archive_exempt": [], "checks": checks, "files": {},
                  "docs_root": "/fixture/docs", "docs_identity": ["fixture-docs"]}
        config = {"codex_model": resolved["model"], "codex_speed": resolved["speed"],
                  "test_owner": "TEST-uk-aq", "docs_repo": "uk-aq-system-docs", "action_delivery": "structured_only",
                  "codex_binary": "/fixture/codex", "codex_home": "/fixture/executor", "repositories_root": "/fixture/repos",
                  "codex_account_sha256": "fixture"}
        boundary = {"version": 1, "repositories": {"uk-aq-ops": direct}, "executor": {**config, "isolation": "structured_only"},
                    "test_owner": config["test_owner"], "system_docs": [config["docs_repo"], direct["docs_root"], direct["docs_identity"]],
                    "tool_profiles": {}}
        manifest = {"mode": "local", "development_profile": "daytime", "manager_client": "air-interactive",
                    "daytime_boundary_sha256": fingerprint(boundary), "tasks": [{"repo": "uk-aq-ops"}],
                    "direct_checkout": direct, "operations": {}, "repos": {"uk-aq-ops": {
                        "git": [], "read": ["."], "write": ["."], "source_mode": "repository", "checks": checks}},
                    "deadline": resolved["deadline"], "turns_per_task": limits["default_turns"],
                    "reasoning_effort": resolved["reasoning_effort"], "usage": {"mode": "required", **limits["minimums"]}}
        store = Mock()
        store.one.return_value = {"n": 0}
        operator = Mock()
        operator.catalogue.return_value = self.catalogue
        args = (store, operator, self.policy, boundary, {"config": json.dumps(config)})
        self.assertEqual(eligible(*args, manifest, "air-interactive", self.transport), self.policy["id"])
        denied = deepcopy(manifest)
        denied["reasoning_effort"] = "low"
        with self.assertRaisesRegex(PolicyError, "manifest.reasoning_effort.*low"):
            eligible(*args, denied, "air-interactive", self.transport)
        denied = deepcopy(manifest)
        denied["tasks"][0]["reasoning_effort"] = "low"
        with self.assertRaisesRegex(PolicyError, r"manifest.tasks\[0\].reasoning_effort.*low"):
            eligible(*args, denied, "air-interactive", self.transport)
        denied = deepcopy(manifest)
        denied["usage"]["weekly"]["reserve"] = 14
        with self.assertRaisesRegex(PolicyError, "manifest.usage.weekly.reserve.*14.*15"):
            eligible(*args, denied, "air-interactive", self.transport)
        with self.assertRaisesRegex(PolicyError, "transport or exact proposal"):
            eligible(*args, manifest, "air-interactive", {"transport": "local"})
        store.one.return_value = {"n": 1}
        self.policy["max_jobs"] = 1
        with self.assertRaisesRegex(PolicyError, "aggregate job ceiling"):
            eligible(*args, manifest, "air-interactive", self.transport)

    def test_policy_status_and_mcp_schema_and_overnight_defaults(self):
        from overnight_manager_mcp import TOOLS

        operator = Mock()
        operator.catalogue.return_value = self.catalogue
        with patch("overnight_daytime_policy.current", return_value=({"status": "active", "policy_id": self.policy["id"]}, self.policy, None)):
            visible = status(Mock(), operator)["execution_policy"]
        self.assertEqual(visible["default_reasoning_effort"], "high")
        self.assertEqual(visible["efforts"], ["medium", "high", "xhigh"])
        self.assertEqual(visible["minimums"]["weekly"]["reserve"], 15)
        tool = TOOLS["prepare_daytime"].schema("prepare_daytime")
        request_schema = tool.input_schema["$defs"]["DaytimeRequest"]
        self.assertNotIn("deadline", request_schema["required"])
        self.assertIn("turns_per_task", request_schema["properties"])
        self.assertIn("inherit", request_schema["properties"]["reasoning_effort"]["description"])
        self.assertIn("independently", TOOLS["automatic_admit"].description.casefold())
        overnight_request = {**self.request, "profile": "overnight", "deadline": "2026-12-18T12:00:00+00:00"}
        compiled = compile_request(deepcopy(self.catalogue), overnight_request, "fixture")
        self.assertEqual(compiled["reasoning_effort"], "high")
        self.assertEqual(compiled["repositories"]["uk-aq-ops"]["git"], ["branch", "commit"])


if __name__ == "__main__":
    unittest.main()
