"""Focused adapter boundary checks using private scratch state. No Codex turns."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, closing
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Barrier, Event
import time
import unittest
from unittest.mock import patch
from zoneinfo import ZoneInfo

import oscar_mcp as mcp
from oscar_mcp_output import project
from overnight_policy import PolicyError
from overnight_preparation import management_window
from overnight_proposals import save_proposal
from overnight_state import Store


def write_json(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")
    path.chmod(0o600)


class OscarBoundaryTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="uk-aq-oscar-test-")
        self.addCleanup(directory.cleanup)
        self.work = Path(directory.name).resolve()
        self.state = self.work / "state"
        self.config = self.work / "controller.json"
        self.catalogue = self.work / "catalogue.json"
        self.settings = self.work / "oscar.json"
        self.manifest = self.work / "manifest.json"
        self.deadline = (datetime.now(timezone.utc) + timedelta(hours=3)).astimezone(
            ZoneInfo("Europe/London")).isoformat(timespec="seconds")
        write_json(self.config, {"version": 1, "codex_binary": "/usr/bin/true",
                                 "codex_home": str(self.work / "unused-codex"),
                                 "repositories_root": str(self.work / "unused-repos"),
                                 "test_owner": "TEST-example", "docs_repo": "uk-aq-system-docs"})
        self.template = {"id": "template", "repo": "scratch", "priority": 0,
                         "objective": "Compare the recorded stage timings.",
                         "completion": "Explain the measured differences.",
                         "completion_criteria": {"timing": "Report the measured duration."}}
        self.task = {**self.template, "id": "first"}
        repos = {"scratch": {"read": ["candidate.sh"], "write": [], "git": []}}
        defaults = {"mode": "local", "deadline": self.deadline,
                    "usage": {"mode": "disabled", "operator_reason": "Synthetic boundary fixture."},
                    "turns_per_task": 1, "experiments_per_task": 1, "max_tasks": 2, "exclusions": []}
        write_json(self.manifest, {"version": 1, **defaults, "tasks": [self.task],
                                   "repos": repos, "operations": {}, "templates": [self.template]})
        write_json(self.catalogue, {"defaults": defaults, "repositories": {"scratch": {"policy": repos["scratch"]}},
                                    "operations": {}})
        self.run = self.prepare_scratch()
        self.other = self.prepare_scratch()
        self.binding = {"state": str(self.state), "run": self.run, "controller_config": str(self.config),
                        "catalogue": str(self.catalogue)}

    def prepare_scratch(self):
        result = subprocess.check_output(
            [sys.executable, "-E", "-s", "-S", "-B", str(mcp.CONTROLLER), "--root", str(self.state), "prepare",
             "--config", str(self.config), "--manifest", str(self.manifest)], timeout=10,
        )
        return json.loads(result)["run"]

    @asynccontextmanager
    async def session(self, **overrides):
        write_json(self.settings, {**self.binding, **overrides})
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-E", "-s", "-B", str(Path(mcp.__file__)),
            "--settings", str(self.settings), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            limit=262_144,
        )
        request_id = 0

        async def invoke(method, params=None, *, notification=False):
            nonlocal request_id
            request_id += 1
            msg = {"jsonrpc": "2.0", "method": method}
            if params is not None:
                msg["params"] = params
            if not notification:
                msg["id"] = request_id
            proc.stdin.write(json.dumps(msg).encode() + b"\n")
            await proc.stdin.drain()
            if notification:
                return None
            line = await asyncio.wait_for(proc.stdout.readline(), 25)
            response = json.loads(line)
            self.assertEqual(response["id"], request_id)
            return response

        try:
            result = await invoke("initialize", {"protocolVersion": "2025-11-25", "capabilities": {},
                                                 "clientInfo": {"name": "local-test", "version": "1"}})
            self.assertEqual(result["result"]["protocolVersion"], "2025-11-25")
            await invoke("notifications/initialized", notification=True)
            yield invoke
        finally:
            proc.stdin.close()
            await asyncio.wait_for(proc.wait(), 25)

    async def call(self, invoke, name, arguments=None, *, rejected=False):
        result = await invoke("tools/call", {"name": name, "arguments": arguments or {}})
        self.assertIn("result", result, result)
        response = result["result"]
        self.assertEqual(bool(response.get("isError")), rejected, response)
        if not rejected:
            return response["structuredContent"]["result"]
        return response["content"][0]["text"]

    async def test_read_only_binding_and_control_gates(self):
        async with self.session() as invoke:
            tools = (await invoke("tools/list"))["result"]["tools"]
            self.assertEqual({item["name"] for item in tools},
                             {"status", "management", "steering", "tasks", "experiments", "evidence", "report", "proposal"})
            self.assertTrue(all(item["inputSchema"]["additionalProperties"] is False for item in tools))
            self.assertEqual((await self.call(invoke, "status"))["id"], self.run)
            modern = await invoke("tools/call", {"name": "status", "arguments": {}, "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": {"name": "local-test", "version": "1"},
                "io.modelcontextprotocol/clientCapabilities": {},
            }})
            self.assertEqual(modern["result"]["structuredContent"]["result"]["id"], self.run)
            self.assertEqual((await self.call(invoke, "tasks"))["items"][0]["id"], "first")
            self.assertEqual((await self.call(invoke, "experiments"))["total"], 0)
            self.assertIn("broker_diagnostics", await self.call(invoke, "evidence"))
            self.assertEqual((await self.call(invoke, "report"))["id"], self.run)
            for name in ("start", "resume", "pause", "stop", "submit", "steer", "reprioritise",
                         "reconcile", "authorise", "run_sql", "propose"):
                await self.call(invoke, name, rejected=True)
            await self.call(invoke, "status", {"run": self.other}, rejected=True)
            await self.call(invoke, "status", {"root": str(self.work)}, rejected=True)
        expires = (datetime.now(timezone.utc) + timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        async with self.session(management={"run": self.run, "until_utc": expires}) as invoke:
            await self.call(invoke, "reprioritise", {"task": "first", "priority": True}, rejected=True)
            await self.call(invoke, "reprioritise", {"task": "first", "priority": 101}, rejected=True)
            await self.call(invoke, "steer", {"task": "first", "message": "m" * 2001}, rejected=True)
            await self.call(invoke, "reprioritise", {"task": "first", "priority": 17})
            steering = await self.call(invoke, "steer", {"task": "first", "message": "Review recorded timings."})
            receipt = await self.call(invoke, "steering", {"receipt": steering["receipt"]})
            self.assertEqual(receipt["delivery"], "queued")
            self.assertNotIn("message", receipt)
            store = Store(self.state)
            with closing(store.db):
                store.update("UPDATE controls SET state='sending' WHERE id=?", steering["receipt"])
                store.steering_outcome(steering["receipt"], "delivered", "turn_start")
            receipt = await self.call(invoke, "steering", {"receipt": steering["receipt"]})
            self.assertEqual((receipt["delivery"], receipt["delivered_via"]), ("delivered", "turn_start"))
            self.assertTrue(receipt["delivered_at"])
            submitted = {**self.template, "id": "queued", "template": self.template["id"]}
            await self.call(invoke, "submit", {"task": {**submitted, "objective": "Expand the scope."}}, rejected=True)
            await self.call(invoke, "submit", {"task": submitted})
            await self.call(invoke, "submit", {"task": {**submitted, "id": "over-budget"}}, rejected=True)
            self.assertEqual((await self.call(invoke, "tasks"))["items"][0]["priority"], 17)
            await self.call(invoke, "pause")
            self.assertEqual((await self.call(invoke, "status"))["status"], "paused")
            await self.call(invoke, "stop")
            self.assertEqual((await self.call(invoke, "status"))["status"], "stopped")
            await self.call(invoke, "resume", rejected=True)
        expired = (datetime.now(timezone.utc) - timedelta(seconds=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        async with self.session(run=self.other, management={"run": self.other, "until_utc": expired}) as invoke:
            self.assertEqual((await self.call(invoke, "status"))["status"], "ready")
            await self.call(invoke, "stop", rejected=True)
        write_json(self.settings, {**self.binding, "management": {"run": self.other, "until_utc": expires}})
        with self.assertRaises(ValueError):
            mcp.Binding.load(str(self.settings))

    def manager_scratch(self, store):
        config = json.loads(self.config.read_text())
        manifest = json.loads(self.manifest.read_text())
        manifest.update(exhaustion_policy="manager_reviewed", management_minutes=180)
        proposal = save_proposal(store, config, {}, manifest, preflight={"status": "prepared"})
        run = store.prepare(config, manifest, proposal=proposal["proposal"])
        store.event(run, "proposal_initial_launch", json.dumps({
            "manage_from": time.time() - 1, "manage_until": store.run(run)["deadline"]}))
        store.update("UPDATE tasks SET status='completed' WHERE run=?", run)
        self.assertEqual(store.exhaust_if_empty(run), "awaiting_manager")
        return run, store.management(store.run(run))["wait_id"]

    def test_manager_terminal_serialization_and_expiry(self):
        with ThreadPoolExecutor(max_workers=3) as pool:
            # Controllers and bridges open separate SQLite connections.
            store = Store(self.state)
            self.addCleanup(store.db.close)
            run, wait = self.manager_scratch(store)
            gate = Barrier(3)
            grant = time.time() + 3600

            def compete(command, data):
                bridge = Store(self.state)
                with closing(bridge.db):
                    gate.wait(timeout=5)
                    try:
                        return bridge.control(run, command, data, source="oscar", grant=grant)["status"]
                    except PolicyError:
                        return "rejected"

            submit = pool.submit(compete, "submit", {"id": "follow-up", "template": "template", "priority": 0})
            complete = pool.submit(compete, "complete", {"wait_id": wait})
            stop = pool.submit(compete, "stop", {})
            self.assertEqual(stop.result(timeout=8), "stopped")
            submitted, completed = submit.result(timeout=8), complete.result(timeout=8)
            self.assertFalse(submitted == "accepted" and completed == "completed")
            stopped = store.run(run)["stop_reason"]
            self.assertTrue(stopped)
            self.assertIsNone(store.exhaust_if_empty(run))
            for command, args in (("resume", {}), ("complete", {"wait_id": wait}),
                                  ("submit", {"id": "late", "template": "template", "priority": 0})):
                with self.assertRaises(PolicyError):
                    store.control(run, command, args)
            store.control(run, "stop", {})
            self.assertEqual(store.run(run)["stop_reason"], stopped)

            run, wait = self.manager_scratch(store)
            ready, attempt, entering = Event(), Event(), Event()

            def expiring_manager():
                bridge = Store(self.state)
                with closing(bridge.db):
                    ready.set()
                    if not attempt.wait(5):
                        raise TimeoutError()
                    entering.set()
                    return bridge.control(run, "complete", {"wait_id": wait}, source="oscar", grant=grant)

            pending = pool.submit(expiring_manager)
            self.assertTrue(ready.wait(5))
            with patch("overnight_state.time.time", return_value=grant + 1) as clock:
                with store.tx():
                    clock.return_value = grant - 1
                    attempt.set()
                    self.assertTrue(entering.wait(5))
                    clock.return_value = grant + 1
                with self.assertRaisesRegex(PolicyError, "expired"):
                    pending.result(timeout=8)
            self.assertEqual(store.run(run)["status"], "awaiting_manager")
            self.assertEqual(store.management(store.run(run))["wait_id"], wait)
            self.assertEqual(store.control(run, "complete", {"wait_id": wait}), {"status": "completed"})

    def test_scheduled_management_covers_development_window(self):
        start = datetime.now(timezone.utc) + timedelta(days=2)
        until = start + timedelta(hours=3)
        policy = {"exhaustion_policy": "manager_reviewed", "management_minutes": 180,
                  "start_at": start.isoformat(), "deadline": until.astimezone(ZoneInfo("Europe/London")).isoformat()}
        operator = type("OperatorSettings", (), {"oscar": {"management_minutes": 180}})()
        self.assertEqual(management_window(operator, policy, time.time()), (start.timestamp(), until.timestamp()))
        operator.oscar["management_minutes"] = policy["management_minutes"] = 179
        with self.assertRaisesRegex(PolicyError, "cover"):
            management_window(operator, policy, time.time())

    async def test_manager_wait_binding_and_stale_completion(self):
        store = Store(self.state)
        self.addCleanup(store.db.close)
        run, wait = self.manager_scratch(store)
        async with self.session(run=run) as invoke:
            self.assertEqual((await self.call(invoke, "management"))["wait_id"], wait)
            await self.call(invoke, "complete", {"wait_id": wait}, rejected=True)

        expires = (datetime.now(timezone.utc) + timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        async with self.session(run=run, management={"run": run, "until_utc": expires}) as invoke:
            await self.call(invoke, "submit", {"task": {"id": "follow-up", "template": "template", "priority": 1}})
            self.assertEqual(store.run(run)["status"], "ready")
            await self.call(invoke, "complete", {"wait_id": wait}, rejected=True)
            store.update("UPDATE tasks SET status='completed' WHERE run=?", run)
            self.assertEqual(store.exhaust_if_empty(run), "awaiting_manager")
            fresh = (await self.call(invoke, "status"))["management"]["wait_id"]
            self.assertNotEqual(fresh, wait)
            await self.call(invoke, "complete", {"wait_id": wait}, rejected=True)
            await self.call(invoke, "complete", {"wait_id": fresh})
            self.assertEqual((await self.call(invoke, "status"))["status"], "stopped")
            await self.call(invoke, "resume", rejected=True)
            await self.call(invoke, "submit", {"task": {"id": "another", "template": "template", "priority": 1}},
                            rejected=True)

    async def test_proposal_scope_and_restart(self):
        request = {"repositories": {"scratch": {}}, "tasks": [self.task]}
        async with self.session(enable_proposals=True) as invoke:
            await self.call(invoke, "propose", {"request": {**request, "catalogue": "/unexpected"}}, rejected=True)
            await self.call(invoke, "propose", {"request": {**request, "repositories": {"unknown": {}}}}, rejected=True)
            large = [{**self.task, "objective": "a" * 3900}] * 9
            self.assertIn("oversized", await self.call(invoke, "propose", {
                "request": {**request, "tasks": large},
            }, rejected=True))
            await self.call(invoke, "stop", rejected=True)
            proposal = await self.call(invoke, "propose", {"request": request})
            self.assertIsNone(proposal["authorised_run"])
            self.assertIn("scratch", proposal["repositories"]["items"])
        async with self.session() as invoke:
            self.assertEqual(await self.call(invoke, "proposal", {"id": proposal["proposal"]}), proposal)
            await self.call(invoke, "proposal", {"id": "d" * 32}, rejected=True)
        alternate = self.work / "alternate.json"
        alternate.write_bytes(self.catalogue.read_bytes())
        alternate.chmod(0o600)
        async with self.session(catalogue=str(alternate)) as invoke:
            await self.call(invoke, "proposal", {"id": proposal["proposal"]}, rejected=True)

    async def test_fixed_subprocess_and_response_bounds(self):
        write_json(self.settings, self.binding)
        adapter = mcp.Adapter(mcp.Binding.load(str(self.settings)))
        fake = self.work / "controller_stub.py"
        fake.write_text("""import json, os, sys
request = json.loads(sys.stdin.readline())
assert sys.argv[1] == '--root' and sys.argv[2] == os.getcwd()
assert sys.argv[3] == 'oscar'
assert request == {'id': 1, 'method': 'status', 'params': {}}
assert 'CONTROL_PLANE_API_KEY' not in os.environ and 'UNRELATED_CREDENTIAL' not in os.environ
print(json.dumps({'id': 1, 'ok': True, 'result': {
    'id': sys.argv[4], 'mode': 'local', 'status': 'ready', 'deadline': '2026-12-11T22:00:00Z',
    'invocation': '/private/controller/local-details', 'metadata': 'private configuration'}}))
""", encoding="utf-8")
        with patch.object(mcp, "CONTROLLER", fake), patch.dict(os.environ, {
            "CONTROL_PLANE_API_KEY": "synthetic-runtime-marker", "UNRELATED_CREDENTIAL": "synthetic-private-marker",
        }):
            self.assertEqual((await adapter.call("status", {}))["id"], self.run)
            fake.write_text('print("x" * 4096)\n', encoding="utf-8")
            with patch.object(mcp, "CONTROLLER_BYTES", 512), self.assertRaises(mcp.ResponseError):
                await adapter.call("status", {})
            fake.write_text('import time; time.sleep(30)\n', encoding="utf-8")
            with patch.object(mcp, "CONTROLLER_TIMEOUT", 0.4), self.assertRaisesRegex(mcp.AdapterError, "timed out"):
                await adapter.call("status", {})
            fake.write_text('print(\'{"id":1,"id":2,"ok":true,"result":{}}\')\n', encoding="utf-8")
            with self.assertRaises(ValueError):
                await adapter.call("status", {})

    def test_output_projection(self):
        revision = "e" * 40
        result = project("report", {
            "id": self.run, "mode": "local", "status": "stopped", "deadline": self.deadline,
            "invocation": "/private/controller/config",
            "invocation_duration_seconds": 4.25, "usage": None, "evidence": [],
            "tasks": [{**self.task, "status": "completed", "spec": {**self.task, "private": "PRIVATE_MARKER"},
                       "thread": "PRIVATE_MARKER", "note": "password: PRIVATE_MARKER",
                       "completion_dispositions": {"timing": {"status": "addressed", "evidence": "Measured 4.25 seconds."}}}],
            "experiments": [{"task": "first", "number": 1, "started": 1, "finished": 5.25,
                             "candidate": revision, "status": "completed",
                             "detail": {"summary": "The check passed.\n\n```\nPRIVATE_MARKER\n```",
                                        "measurements": "Bearer private_token_1234567890",
                                        "unknown_body": "PRIVATE_MARKER"},
                             "verified_stages": {"operational_acceptance_recorded": True}}],
            "git": [{"repo": "scratch", "head": revision, "branch": "overnight/example",
                     "pr": 7, "pr_url": "https://private.example/PRIVATE_MARKER"}],
        }, self.run)
        payload = json.dumps(result)
        for blocked in ("PRIVATE_MARKER", "/private/controller", "private_token_", "pr_url", "thread"):
            self.assertNotIn(blocked, payload)
        for retained in ("The check passed.", "Measured 4.25 seconds.", revision, "operational_acceptance_recorded"):
            self.assertIn(retained, payload)
        with self.assertRaises(mcp.ResponseError):
            project("status", {"id": self.other, "mode": "local", "status": "ready", "deadline": self.deadline}, self.run)


if __name__ == "__main__":
    unittest.main()
