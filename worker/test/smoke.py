"""Run from the repository root with python -m worker.test.smoke (POSIX)."""

import json
import os
import signal
import socket
import subprocess
import tempfile
import time
import unittest
from contextlib import closing, contextmanager, nullcontext, suppress
from http.client import HTTPConnection
from pathlib import Path

from pymodbus.client import ModbusTcpClient

from simulator.config import load_addresses, load_config
from simulator.hmi import checked, read_points
from simulator.plc import Points, build_datastore, tick
from simulator.sim import DamState

WORKER = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
HTTP, TCP = 8787, 5020


def request(method, unit=None, body=None, *, revision=None, expected=200, path=None):
    if path is None:
        path = "/api/units" if unit is None else f"/api/units/{unit}"
    headers = {"Content-Type": "application/json"}
    if revision is not None:
        headers["If-Match"] = revision
    with closing(HTTPConnection(HOST, HTTP, timeout=5)) as conn:
        conn.request(method, path, json.dumps(body) if body is not None else None, headers)
        response = conn.getresponse()
        if response.status != expected:
            raise RuntimeError(f"{method} {path} returned {response.status}: {response.read()!r}")
        if expected in (200, 201):
            return json.load(response)


def api(unit, action=None, *, expected=200, debug=False, **fields):
    path = f"/api/units/{unit}?debug=1" if debug else None
    body = {"action": action, **fields} if action else None
    return request("POST" if action else "GET", unit, body, expected=expected, path=path)


@contextmanager
def local_worker(directory=None):
    # Never reset an existing development instance or use its persisted state.
    with socket.create_server((HOST, HTTP)), socket.create_server((HOST, TCP)):
        pass
    with (nullcontext(directory) if directory else tempfile.TemporaryDirectory()) as data:
        proc = subprocess.Popen(
            ["node_modules/.bin/wrangler", "dev", "--local", "--ip", HOST,
             "--port", str(HTTP), "--persist-to", data, "--log-level", "warn"],
            cwd=WORKER, start_new_session=True, stdin=subprocess.DEVNULL,
            env={**os.environ, "WRANGLER_SEND_METRICS": "false"},
        )
        try:
            deadline = time.monotonic() + 30
            while proc.poll() is None and time.monotonic() < deadline:
                try:
                    api(1)
                    with socket.create_connection((HOST, TCP), timeout=1):
                        break
                except OSError:
                    time.sleep(0.2)
            else:
                raise RuntimeError(f"Wrangler failed to start (exit code {proc.poll()})")
            yield
        finally:
            # Wrangler launches child processes including workerd.
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()


class WorkerSmokeTest(unittest.TestCase):
    def test_share_interrupted_checkpoint_from_preset_to_copy_after_restart(self):
        target = 235
        with tempfile.TemporaryDirectory() as storage:
            with local_worker(storage):
                program = next(s["program"] for s in request("GET") if s["unit"] == 4)
                request("POST", body={"unit": target, "name": "Copy", "model": "cooler", "program": program},
                        expected=201)
                position = api(4, "reset", debug=True)["debug"]["breakable"][0]
                condition = {"name": "temperature", "op": ">", "other": "setpoint"}
                api(4, "breakpoint", position=position, enabled=True, condition=condition)
                api(4, "watchpoint", name="run_compressor", enabled=True)
                api(4, "force", name="setpoint", value=1)
                api(4, "step")
                # Keep the sampled TRUE in the stopped scan while changing the live coil.
                api(4, "write", table="coils", addr=0, value=0)
                saved = api(4, "saveSession", name="Cold start", pins=["temperature"], debug=True)
                original, = saved["debug"]["sessions"]
                api(4, "reset")
                file = api(4, "exportSession", id=original["id"], mode="checkpoint", debug=True)
                self.assertIsInstance(file["checkpoint"], str)
                self.assertEqual(file["forces"], [{"name": "setpoint", "value": 1}])
                self.assertNotIn(program, file["scenario"])
                api(4, "deleteSession", id=original["id"])

            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                before = api(target, debug=True)
                for bad in [dict(file, checkpoint=file["checkpoint"][:-4]), dict(file, forces=[])]:
                    api(target, "importSession", file=bad, name="Invalid", mode="checkpoint", expected=400)
                self.assertEqual(api(target, debug=True), before)
                imported = api(target, "importSession", file=file, name="Replay", mode="checkpoint", debug=True)
                session, = imported["debug"]["sessions"]
                self.assertTrue(session["checkpoint"])
                self.assertNotEqual(session["id"], original["id"])
                self.assertEqual(session["name"], "Replay")
                imported["debug"]["sessions"] = []
                self.assertEqual(imported, before)
                self.assertTrue(checked(client.read_coils(0, device_id=target)).bits[0])

                restored = api(target, "restoreSession", id=session["id"], mode="checkpoint", debug=True)
                self.assertEqual(restored["debug"].pop("restoredPins"), ["temperature"])
                self.assertEqual(restored["debug"], dict(saved["debug"], sessions=[session]))
                self.assertFalse(checked(client.read_coils(0, device_id=target)).bits[0])
                hit = api(target, "step", debug=True)
                self.assertEqual(hit["debug"]["changes"], [{"name": "run_compressor", "before": False, "after": True}])
                self.assertEqual(api(target, "step")["ticks"], 1)
                self.assertTrue(checked(client.read_discrete_inputs(0, device_id=target)).bits[0])

    def test_portable_session_settings_are_validated_across_labs(self):
        unit = 234
        definition = {"unit": unit, "name": "Meter", "model": "cooler",
                      "program": "PROGRAM Main\nVAR total : ULINT; n : UINT; END_VAR\nn := n + 1;\nEND_PROGRAM"}
        limit = "18446744073709551615"
        condition = {"op": "OR", "conditions": [
            {"name": "total", "op": "=", "value": limit}, {"name": "n", "op": ">", "value": 0},
        ]}
        with local_worker():
            request("POST", body=definition, expected=201)
            api(unit, "breakpoint", position=3, enabled=True, condition=condition)
            api(unit, "watchpoint", name="n", enabled=True)
            api(unit, "force", name="total", value=limit)
            saved, = api(unit, "saveSession", name="Meter", pins=["n"], debug=True)["debug"]["sessions"]
            file = api(unit, "exportSession", id=saved["id"], mode="settings", debug=True)
            full = api(unit, "exportSession", id=saved["id"], mode="checkpoint", debug=True)
            self.assertEqual(file, {"format": "wildcat-debug-session", "version": 1, "name": "Meter",
                                    "scenario": full["scenario"], "pins": ["n"], "watchpoints": ["n"],
                                    "breakpoints": [{"position": 3, "condition": condition}],
                                    "forces": [{"name": "total", "value": limit}]})

        with local_worker():
            request("POST", body=definition, expected=201)
            before = api(unit, "step", debug=True)
            api(4, "importSession", name="Wrong program", file=file, mode="settings", expected=409)
            request("POST", unit, {"action": "importSession", "file": file, "name": "Stale", "mode": "settings"},
                    revision="obsolete", expected=412)
            for bad in [full, file]:
                api(unit, "importSession", name="Checkpoint", file=bad, mode="checkpoint", expected=400)
            for invalid in [
                {"version": 99}, {"state": {}}, {"pins": ["unknown"]}, {"watchpoints": ["missing"]},
                {"forces": [{"name": "n", "value": 65536}]}, {"forces": [dict(file["forces"][0], address=0)]},
                {"breakpoints": [{"position": 3, "condition": {"name": "n", "op": "=", "value": -1}}]},
            ]:
                api(unit, "importSession", name="Bad", file=dict(file, **invalid), mode="settings", expected=400)
            self.assertEqual(api(unit, debug=True), before)
            imported = api(unit, "importSession", name="Meter", file=file, mode="settings", debug=True)
            session, = imported["debug"]["sessions"]
            self.assertFalse(session["checkpoint"])
            api(unit, "importSession", name="meter", file=file, mode="settings", expected=409)
            for action in ["restoreSession", "exportSession"]:
                api(unit, action, id=session["id"], mode="checkpoint", debug=True, expected=409)
            self.assertEqual(api(unit, "exportSession", id=session["id"], mode="settings", debug=True), file)
            api(unit, "importSession", name="Portable part", file=full, mode="settings")
            restored = api(unit, "restoreSession", id=session["id"], mode="settings", debug=True)
            self.assertEqual(restored["ticks"], 1)
            self.assertEqual(restored["debug"]["restoredPins"], ["n"])
            self.assertEqual(restored["debug"]["watchpoints"], ["n"])
            self.assertEqual(restored["debug"]["forces"], [{"name": "total", "value": limit, "pending": True}])
            self.assertEqual(api(unit, "step", debug=True)["debug"]["condition"], dict(condition, position=3))

    def test_restore_debug_settings_or_interrupted_scan_after_restart(self):
        unit = 240
        program = """PROGRAM Main
VAR enabled AT %IX0.0 : BOOL; command AT %QX0.0 : BOOL; scans : UINT; limit : UINT; END_VAR
scans := scans + 1;
command := enabled AND (scans >= limit);
END_PROGRAM"""
        condition = {"op": "AND", "conditions": [
            {"name": "enabled", "op": "=", "value": True},
            {"name": "scans", "op": ">=", "other": "limit"},
        ]}
        pins = ["command", "scans"]
        with tempfile.TemporaryDirectory() as storage:
            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                request("POST", body={"unit": unit, "model": "cooler", "name": "Delay", "program": program},
                        expected=201)
                api(unit, "breakpoint", position=4, enabled=True, condition=condition)
                api(unit, "watchpoint", name="command", enabled=True)
                api(unit, "force", name="limit", value=2)
                api(unit, "step")
                api(unit, "step")
                # The interrupted scan has already sampled TRUE. The live control is now FALSE.
                checked(client.write_coil(0, False, device_id=unit))
                saved = api(unit, "saveSession", name="Before start", pins=pins, debug=True)
                session, = saved["debug"]["sessions"]
                self.assertEqual((session["ticks"], session["stoppedAt"], session["pins"]), (1, 4, 2))
                self.assertEqual((session["breakpoints"], session["watchpoints"]), (1, 1))
                self.assertEqual(session["forces"], [{"name": "limit", "value": 2, "pending": False}])
                self.assertNotIn("context", json.dumps(saved))
                self.assertNotIn("Before start", json.dumps(api(unit)))
                api(unit, "reset")

            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                api(unit, "breakpoint", position=3, enabled=True)
                api(unit, "watchpoint", name="scans", enabled=True)
                api(unit, "force", name="enabled", value=False)
                settings = api(unit, "restoreSession", id=session["id"], mode="settings", debug=True)
                self.assertTrue(settings["paused"])
                self.assertEqual(settings["ticks"], 0)
                self.assertEqual(settings["history"], [12])
                self.assertTrue(checked(client.read_coils(0, device_id=unit)).bits[0])
                debug = settings["debug"]
                self.assertNotIn("stoppedAt", debug)
                self.assertEqual(debug["restoredPins"], pins)
                self.assertNotIn("restoredPins", api(unit, debug=True)["debug"])
                self.assertEqual(debug["breakpoints"], [4])
                self.assertEqual(debug["conditions"], [dict(condition, position=4)])
                self.assertEqual(debug["watchpoints"], ["command"])
                self.assertEqual(debug["forces"], [{"name": "limit", "value": 2, "pending": True}])

                # Restoring pauses the live unit. Replaying must never mutate the stored checkpoint.
                for _ in range(2):
                    self.assertFalse(api(unit, "resume")["paused"])
                    restored = api(unit, "restoreSession", id=session["id"], mode="checkpoint", debug=True)
                    self.assertEqual(restored["debug"].pop("restoredPins"), pins)
                    self.assertEqual(restored, saved)
                    self.assertFalse(checked(client.read_coils(0, device_id=unit)).bits[0])
                    changed = api(unit, "step", debug=True)
                    self.assertEqual(changed["debug"]["changes"], [{"name": "command", "before": False, "after": True}])
                    self.assertFalse(checked(client.read_discrete_inputs(0, device_id=unit)).bits[0])
                    self.assertEqual(api(unit, "step")["ticks"], 2)
                    self.assertTrue(checked(client.read_discrete_inputs(0, device_id=unit)).bits[0])

    def test_debug_sessions_are_scoped_to_the_unit_and_compatible_program(self):
        unit = 239
        definition = {"unit": unit, "model": "cooler", "name": "Counter",
                      "program": "PROGRAM Main\nVAR n : UINT; END_VAR\nn := n + 1;\nEND_PROGRAM"}
        with local_worker():
            created = request("POST", body=definition, expected=201)
            request("POST", body=dict(definition, unit=238), expected=201)
            api(1, "saveSession", name="Native", pins=[], expected=400)
            api(unit, "saveSession", name="  ", pins=[], expected=400)
            api(unit, "saveSession", name="Counter", pins=["missing"], expected=400)
            first = api(unit, "saveSession", name="Counter", pins=["n"], debug=True)["debug"]["sessions"][0]
            api(unit, "saveSession", name="counter", pins=[], expected=409)
            api(238, "restoreSession", id=first["id"], mode="checkpoint", expected=409)
            api(unit, "step")
            replaced = api(unit, "saveSession", replaceId=first["id"], name="Counter", pins=[], debug=True)
            current, = replaced["debug"]["sessions"]
            self.assertNotEqual(current["id"], first["id"])
            api(unit, "deleteSession", id=first["id"], expected=409)
            request("POST", unit, {"action": "deleteSession", "id": current["id"]}, revision="stale", expected=412)
            self.assertEqual(api(unit, debug=True), replaced)

            modified = dict(definition, program=definition["program"].replace("n + 1", "n + 2"))
            updated = request("PUT", unit, modified, revision=created["revision"])
            before = api(unit, debug=True)
            self.assertFalse(before["debug"]["sessions"][0]["compatible"])
            for mode in ("settings", "checkpoint"):
                api(unit, "restoreSession", id=current["id"], mode=mode, expected=409)
            self.assertEqual(api(unit, debug=True), before)
            cleared = api(unit, "deleteSession", id=current["id"], debug=True)
            self.assertEqual(cleared["debug"]["sessions"], [])
            api(unit, "saveSession", name="New counter", pins=[])
            request("DELETE", unit, revision=updated["revision"], expected=204)
            request("POST", body=modified, expected=201)
            self.assertEqual(api(unit, debug=True)["debug"]["sessions"], [])

    def test_ladder_sessions_keep_the_current_stop_or_replay_a_watched_write(self):
        unit = 237
        with local_worker():
            models = request("GET", path="/api/models")
            ladder = next(m["zplc"]["ladder"] for m in models if m["model"] == "cooler")
            request("POST", body={"unit": unit, "name": "Delay", "model": "cooler", "ladder": ladder}, expected=201)
            for pins in [["_ld0_in"], ["enabled", "enabled"], "enabled"]:
                api(unit, "saveSession", name="Invalid", pins=pins, expected=400)
            api(unit, "watchpoint", name="demand.Q", enabled=True)
            api(unit, "breakpoint", position=2, enabled=True, condition={"name": "demand.Q", "op": "=", "value": True})
            for _ in range(3):
                api(unit, "step")
            api(unit, "force", name="enabled", value=False)
            saved = api(unit, "saveSession", name="Timer", pins=["demand.ET"], debug=True)["debug"]
            session, = saved["sessions"]
            self.assertEqual((session["changedBy"], session["stoppedAt"]), ("write", 1))
            self.assertTrue(session["forces"][0]["pending"])

            api(unit, "reset")
            api(unit, "breakpoint", position=2, enabled=True)
            stopped = api(unit, "step", debug=True)
            restored = api(unit, "restoreSession", id=session["id"], mode="settings", debug=True)
            self.assertEqual(restored["ticks"], 0)
            self.assertEqual(restored["debug"]["stoppedAt"], 2)
            self.assertEqual(restored["debug"]["power"], stopped["debug"]["power"])
            self.assertEqual(restored["debug"]["variables"], stopped["debug"]["variables"])
            self.assertEqual(api(unit, "step")["ticks"], 1)

            replay = api(unit, "restoreSession", id=session["id"], mode="checkpoint", debug=True)
            self.assertEqual(replay["debug"], dict(saved, restoredPins=["demand.ET"]))
            rung = api(unit, "step", debug=True)["debug"]
            self.assertEqual(rung["condition"]["position"], 2)
            self.assertTrue(rung["power"][0]["output"])
            self.assertFalse(rung["forces"][0]["pending"])
            self.assertEqual(api(unit, "step")["tables"]["discrete_inputs"][0], 1)

    def test_session_capacity_and_fault_recovery(self):
        unit = 236
        program = """PROGRAM Main
VAR enabled AT %IX0.0 : BOOL; total : ULINT; n : INT; END_VAR
WHILE enabled DO n := 2; END_WHILE;
END_PROGRAM"""
        with local_worker():
            request("POST", body={"unit": unit, "name": "Watchdog", "model": "cooler", "program": program},
                    expected=201)
            api(unit, "force", name="total", value="18446744073709551615")
            api(unit, "force", name="enabled", value=False)
            saved = api(unit, "saveSession", name="Startup", debug=True)["debug"]
            healthy = saved["sessions"][0]["id"]
            api(unit, "releaseAll")
            self.assertIn("fault", api(unit, "step"))
            fault = api(unit, "saveSession", name="Fault", debug=True)["debug"]["sessions"][0]
            self.assertTrue(fault["fault"])
            api(unit, "restoreSession", id=healthy, mode="settings", expected=409)
            api(unit, "restoreSession", id=healthy, mode="checkpoint")
            done = api(unit, "step", debug=True)
            self.assertEqual(done["ticks"], 1)
            values = {v["name"]: v["value"] for v in done["debug"]["variables"]}
            self.assertEqual(values["total"], "18446744073709551615")
            for i in range(2, saved["sessionLimit"]):
                api(unit, "saveSession", name=f"Save {i}")
            api(unit, "saveSession", name="Overflow", expected=409)
            api(unit, "saveSession", name="Startup", replaceId=healthy)
            api(unit, "restoreSession", id=healthy, mode="checkpoint", expected=409)
            api(unit, "restoreSession", id=fault["id"], mode="other", expected=400)
            restored = api(unit, "restoreSession", id=fault["id"], mode="checkpoint", debug=True)
            self.assertIn("fault", restored)
            self.assertTrue(restored["paused"])
            self.assertEqual(len(restored["debug"]["sessions"]), saved["sessionLimit"])

    def test_debugger_survives_restart_without_publishing_partial_outputs(self):
        program = """PROGRAM Main
VAR
    enabled AT %IX0.0 : BOOL;
    command AT %QX0.0 : BOOL;
    scans : UINT;
    observed : UINT;
END_VAR
scans := scans + 1;
command := enabled AND (scans >= 10);
observed := scans;
END_PROGRAM"""
        unit = 241
        definition = {"unit": unit, "model": "cooler", "name": "Test room", "program": program}

        def values(state):
            return {v["name"]: v["value"] for v in state["debug"]["variables"]}

        with tempfile.TemporaryDirectory() as storage:
            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                saved = request("POST", body=definition, expected=201)
                api(1, "force", name="enabled", value=True, expected=400)
                api(unit, "force", name="scans", value=65536, expected=400)
                api(unit, "breakpoint", position=5, enabled=True, expected=400)
                command = {"action": "breakpoint", "position": 9, "enabled": True}
                request("POST", unit, command, revision="obsolete", expected=412)
                self.assertNotIn("debugging", api(unit))
                request("POST", unit, command, revision=saved["revision"])
                stopped = api(unit, "step", debug=True)
                self.assertEqual(stopped["debug"]["stoppedAt"], 9)
                self.assertEqual(stopped["ticks"], 0)
                self.assertEqual(values(stopped)["scans"], 1)
                self.assertFalse(checked(client.read_discrete_inputs(0, device_id=unit)).bits[0])
                checked(client.write_coil(0, False, device_id=unit))
                api(unit, "force", name="scans", value="42")
                paused = api(unit, "next", debug=True)
                self.assertEqual(paused["debug"]["stoppedAt"], 10)
                self.assertTrue(values(paused)["command"])
                self.assertEqual(values(paused)["observed"], 0)
                self.assertFalse(checked(client.read_discrete_inputs(0, device_id=unit)).bits[0])
                self.assertEqual(api(unit)["debugging"], {"breakpoints": 1, "forces": 1, "stoppedAt": 10})
                self.assertNotIn("debug", api(unit))
                self.assertNotIn("context", json.dumps(paused))

            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                self.assertEqual(api(unit, debug=True), paused)
                resumed = api(unit, "resume", debug=True)
                self.assertFalse(resumed["paused"])
                self.assertEqual(resumed["ticks"], 1)
                self.assertEqual(values(resumed)["observed"], 42)
                self.assertTrue(checked(client.read_discrete_inputs(0, device_id=unit)).bits[0])
                api(unit, "pause")
                api(unit, "clearBreakpoints")
                released = api(unit, "releaseAll", debug=True)
                self.assertEqual(released["debug"]["forces"], [])
                self.assertNotIn("debugging", released)
                again = api(unit, "step", debug=True)
                self.assertFalse(values(again)["enabled"])
                self.assertFalse(values(again)["command"])
                self.assertEqual(values(again)["observed"], 43)
                api(unit, "force", name="command", value=True)
                api(unit, "next")
                request("PUT", unit, dict(definition, program=program + "\n"), revision=saved["revision"])
                self.assertNotIn("debugging", api(unit))
                self.assertEqual(api(unit)["ticks"], 0)

    def test_conditional_break_and_watchpoints_preserve_sampled_modbus_inputs(self):
        unit = 242
        program = """PROGRAM Main
VAR
    enabled AT %IX0.0 : BOOL;
    command AT %QX0.0 : BOOL;
    scans : UINT;
    observed : UINT;
END_VAR
scans := scans + 1;
command := enabled AND (scans >= 2);
observed := scans;
END_PROGRAM"""
        second_scan = {"name": "scans", "op": "=", "value": 2}
        condition = {"op": "AND", "conditions": [
            {"name": "enabled", "op": "=", "value": True},
            {"op": "OR", "conditions": [{"name": "scans", "op": "=", "other": "observed"}, second_scan]},
        ]}

        def values(state):
            return {v["name"]: v["value"] for v in state["debug"]["variables"]}

        with tempfile.TemporaryDirectory() as storage:
            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                request("POST", body={"unit": unit, "model": "cooler", "name": "Fan", "program": program},
                        expected=201)
                api(unit, "breakpoint", position=9, enabled=True, condition=second_scan)
                api(unit, "breakpoint", position=9, enabled=True, condition=dict(second_scan, value=-1), expected=400)
                self.assertEqual(api(unit, debug=True)["debug"]["conditions"], [dict(second_scan, position=9)])
                api(unit, "breakpoint", position=9, enabled=True, condition=condition)
                invalid = {"op": "OR", "conditions": [condition, dict(second_scan, value=-1)]}
                api(unit, "breakpoint", position=9, enabled=True, condition=invalid, expected=400)
                api(unit, "watchpoint", name="unknown", enabled=True, expected=400)
                self.assertEqual(api(unit, "step")["ticks"], 1)
                api(unit, "watchpoint", name="command", enabled=True)
                api(unit, "watchpoint", name="enabled", enabled=True)
                stopped = api(unit, "step", debug=True)
                self.assertEqual(stopped["debug"]["conditions"], [dict(condition, position=9)])
                self.assertEqual(stopped["debug"]["condition"], dict(condition, position=9))
                self.assertEqual(stopped["debug"]["stoppedAt"], 9)
                self.assertNotIn('"scans"', json.dumps(api(unit)))
                self.assertEqual(stopped["ticks"], 1)
                self.assertEqual(values(stopped)["scans"], 2)
                self.assertFalse(values(stopped)["command"])

                # Change the external coil while line 9 still sees the frozen input.
                checked(client.write_coil(0, False, device_id=unit))
                changed = api(unit, "step", debug=True)
                self.assertEqual(changed["debug"]["changedBy"], "write")
                self.assertEqual(changed["debug"]["stoppedAt"], 9)
                self.assertEqual(changed["debug"]["changes"], [{"name": "command", "before": False, "after": True}])
                self.assertTrue(values(changed)["enabled"])
                self.assertEqual(values(changed)["observed"], 1)
                self.assertFalse(checked(client.read_discrete_inputs(0, device_id=unit)).bits[0])
                public = api(unit)
                self.assertEqual(public["debugging"]["watchpoints"], 2)
                self.assertEqual(public["debugging"]["changedBy"], "write")
                self.assertNotIn("debug", public)
                summary = json.dumps(public)
                for key in ("changes", "conditions", "scans", "command"):
                    self.assertNotIn(f'"{key}"', summary)

            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                self.assertEqual(api(unit, debug=True), changed)
                api(unit, "watchpoint", name="command", enabled=False)
                cleared = api(unit, "clearBreakpoints", debug=True)
                self.assertEqual(cleared["debug"]["conditions"], [])
                self.assertEqual(cleared["debug"]["watchpoints"], ["enabled"])
                self.assertEqual(api(unit, "step")["ticks"], 2)
                self.assertTrue(checked(client.read_discrete_inputs(0, device_id=unit)).bits[0])

                # The coil write first becomes visible at the next input sample.
                sampled = api(unit, "step", debug=True)
                self.assertEqual(sampled["ticks"], 2)
                self.assertEqual(sampled["debug"]["changedBy"], "sample")
                self.assertNotIn("stoppedAt", sampled["debug"])
                self.assertEqual(sampled["debug"]["changes"], [{"name": "enabled", "before": True, "after": False}])
                self.assertEqual(values(sampled)["scans"], 2)
                api(unit, "clearWatchpoints")
                done = api(unit, "step", debug=True)
                self.assertEqual(done["ticks"], 3)
                self.assertEqual(done["debug"]["watchpoints"], [])
                self.assertNotIn("debugging", done)
                self.assertFalse(checked(client.read_discrete_inputs(0, device_id=unit)).bits[0])

    def test_live_ladder_monitor(self):
        unit, other = 243, 244

        def values(state):
            return {v["name"]: v["value"] for v in state["debug"]["variables"]}

        with tempfile.TemporaryDirectory() as storage:
            with local_worker(storage):
                models = request("GET", path="/api/models")
                ladder = next(m["zplc"]["ladder"] for m in models if m["model"] == "cooler")
                draft = {"model": "cooler", "ladder": ladder}
                preview = request("POST", path="/api/check", body=draft)
                self.assertTrue(preview["debug"]["variables"])
                self.assertTrue(all(v is None for v in values(preview).values()))
                api(unit, expected=404)
                definition = dict(draft, unit=unit, name="Delay")
                saved = request("POST", body=definition, expected=201)
                self.assertEqual(saved["ladder"], ladder)
                self.assertEqual(saved["program"], preview["program"])
                self.assertNotIn("debug", api(unit))
                self.assertIsNone(api(unit, debug=True)["debug"]["power"])
                api(unit, "step")
                second = api(unit, "step", debug=True)
                self.assertEqual(values(second)["demand.ET"], 1000)
                self.assertEqual(second["debug"]["power"][0],
                                 {"branches": [[True, True]], "energized": True, "output": False})
                broken = dict(definition, ladder={"rungs": [], "locals": []})
                request("PUT", unit, broken, revision=saved["revision"], expected=400)
                request("POST", body=dict(definition, unit=other), expected=201)
                self.assertEqual(values(api(other, "step", debug=True))["demand.ET"], 0)
                self.assertEqual(api(unit, debug=True), second)

            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                self.assertIn(saved, request("GET"))
                self.assertEqual(api(unit, debug=True), second)
                third = api(unit, "step", debug=True)
                self.assertTrue(third["debug"]["power"][1]["output"])
                self.assertEqual(values(third)["demand.ET"], 2000)
                temp = next(v for v in third["debug"]["variables"] if v["name"] == "temperature")
                self.assertEqual((temp["area"], temp["type"], temp["value"]), ("input", "UINT", 14))
                # The PLC sampled 14 before cooling. A later coil write also waits for the next scan.
                self.assertEqual(checked(client.read_input_registers(0, device_id=unit)).registers, [12])
                checked(client.write_coil(0, False, device_id=unit))
                self.assertEqual(api(unit, debug=True)["debug"], third["debug"])
                fourth = api(unit, "step", debug=True)
                self.assertFalse(values(fourth)["enabled"])
                self.assertFalse(fourth["debug"]["power"][1]["output"])
                self.assertIsNone(api(unit, "reset", debug=True)["debug"]["power"])

    def test_zplc_scans_survive_restart(self):
        unit = 245
        program = """PROGRAM Main
VAR
    enabled AT %IX0.0 : BOOL;
    compressor AT %QX0.0 : BOOL;
    scans : DINT;
END_VAR
scans := scans + 1;
compressor := enabled AND (scans >= 3);
END_PROGRAM"""
        definition = {"unit": unit, "model": "cooler", "name": "Delayed start", "program": program}
        with tempfile.TemporaryDirectory() as storage:
            with local_worker(storage):
                saved = request("POST", body=definition, expected=201)
                self.assertEqual(saved["program"], program)
                self.assertTrue(api(unit)["paused"])
                api(unit, "step")
                state = api(unit, "step")
                self.assertEqual(state["history"], [12, 13, 14])
                renamed = dict(definition, name="Delayed compressor")
                saved = request("PUT", unit, renamed, revision=saved["revision"])
                state = api(unit)
                self.assertEqual(state["ticks"], 2)
                self.assertNotIn("plc", state)
                broken = dict(definition, program=program.replace("scans + 1", ""))
                request("PUT", unit, broken, revision=saved["revision"], expected=400)
                self.assertEqual(api(unit), state)
                self.assertIn(saved, request("GET"))

            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                # The third scan requires the previous two scans' local variable.
                self.assertEqual(api(unit, "step")["history"], [12, 13, 14, 12])
                self.assertTrue(checked(client.read_discrete_inputs(0, device_id=unit)).bits[0])
                checked(client.write_coil(0, False, device_id=unit))
                api(unit, "step")
                self.assertFalse(checked(client.read_discrete_inputs(0, device_id=unit)).bits[0])
                self.assertEqual(checked(client.read_input_registers(0, device_id=unit)).registers, [13])

                # A partial, faulted scan cannot replace the last successful watch image.
                limited = program.replace("compressor :=", "WHILE scans > 1 DO scans := 2; END_WHILE;\ncompressor :=")
                preview = request("POST", path="/api/check", body={"model": "cooler", "program": limited})
                self.assertEqual(preview["program"], limited)
                self.assertEqual(api(unit)["ticks"], 4)
                saved = request("PUT", unit, dict(definition, program=limited), revision=saved["revision"])
                first = api(unit, "step", debug=True)
                fault = api(unit, "step", debug=True)
                self.assertTrue(fault["fault"])
                self.assertEqual(fault["ticks"], 1)
                self.assertEqual(fault["debug"], first["debug"])
                self.assertEqual(next(v["value"] for v in fault["debug"]["variables"] if v["name"] == "scans"), 1)

                loop = program.replace("scans := scans + 1;", "WHILE enabled DO scans := scans + 1; END_WHILE;")
                request("PUT", unit, dict(definition, program=loop), revision=saved["revision"])
                reset = api(unit)
                self.assertTrue(reset["paused"])
                self.assertEqual(reset["history"], [12])
                fault = api(unit, "step")
                self.assertTrue(fault["fault"])
                self.assertTrue(fault["paused"])
                self.assertEqual(fault["ticks"], 0)
                self.assertEqual(fault["tables"], reset["tables"])
                api(unit, "resume", expected=409)
                api(unit, "step", expected=409)
                self.assertEqual(api(unit, "reset"), reset)

    def test_custom_scenario(self):
        unit = 246
        definition = {
            "unit": unit, "model": "cooler", "name": "Loading dock", "description": "Two phases",
            "initial": {"temperature": 8, "setpoint": 4},
            "cycle": {"point": "ambient", "phases": [{"seconds": 2, "value": 20}, {"seconds": 3, "value": 25}]},
        }
        with tempfile.TemporaryDirectory() as storage:
            with local_worker(storage):
                preset = dict(definition, unit=4)
                request("POST", body=preset, expected=409)
                request("PUT", 4, preset, revision="reserved", expected=409)
                request("DELETE", 4, revision="reserved", expected=409)
                for change in ({"unit": 248}, {"name": " "}, {"initial": {"enabled": 2}},
                               {"cycle": {"point": "ambient", "phases": [{"seconds": 0, "value": 10}]}}):
                    request("POST", body=definition | change, expected=400)
                created = request("POST", body=definition, expected=201)
                self.assertTrue(created["custom"])
                self.assertIsInstance(created["revision"], str)
                request("PUT", unit, definition, expected=428)
                request("DELETE", unit, expected=428)
                request("PUT", unit, dict(definition, unit=244), revision=created["revision"], expected=400)
                request("POST", body=definition, expected=409)
                state = api(unit)
                self.assertTrue(state["paused"])
                self.assertEqual(state["ticks"], 0)
                api(unit, "step")
                state = api(unit, "step")
                self.assertEqual(state["tables"]["input_registers"], [4, 25])
                self.assertEqual(state["phase"], {"index": 1, "value": 25, "remaining": 3})

            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                def inputs():
                    return checked(client.read_input_registers(0, count=2, device_id=unit)).registers

                self.assertIn(created, request("GET"))
                self.assertEqual(api(unit), state)
                self.assertEqual(inputs(), [4, 25])
                other = api(4, "reset")
                renamed = dict(definition, name="Dock B")
                rev = created["revision"]
                edited = request("PUT", unit, renamed, revision=rev)
                self.assertNotEqual(edited["revision"], rev)
                self.assertEqual(edited["name"], renamed["name"])
                request("PUT", unit, definition, revision=rev, expected=412)
                request("DELETE", unit, revision=rev, expected=412)
                request("POST", unit, {"action": "reset"}, revision=rev, expected=412)
                self.assertEqual(api(unit)["ticks"], 2)
                self.assertEqual(inputs(), [4, 25])

                # Keep the TCP session open through reconfiguration, removal and reuse.
                changed = dict(renamed, initial={"temperature": 12, "setpoint": 3})
                saved = request("PUT", unit, changed, revision=edited["revision"])
                self.assertEqual(inputs(), [12, 20])
                reset = api(unit)
                self.assertTrue(reset["paused"])
                self.assertEqual(reset["history"], [12])
                self.assertEqual(reset["ticks"], 0)
                api(unit, "step")
                request("DELETE", unit, revision=saved["revision"], expected=204)
                api(unit, expected=404)
                self.assertNotIn(unit, [item["unit"] for item in request("GET")])
                missing = client.read_input_registers(0, device_id=unit)
                self.assertEqual(missing.exception_code, 0x0B)
                request("POST", body=changed, expected=201)
                self.assertEqual(inputs(), [12, 20])
                self.assertEqual(api(unit)["ticks"], 0)
                self.assertEqual(api(4), other)

    def test_dam(self):
        config = load_config()
        addresses = load_addresses(config)
        points = Points(build_datastore(config), addresses)
        sim = DamState()

        with local_worker(), ModbusTcpClient(HOST, port=TCP) as reader:
            other = api(2, "reset")
            state = api(1, "reset")
            self.assertNotEqual(state["tables"], other["tables"])
            for step in range(41):
                if step:
                    tick(points, sim)
                    state = api(1, "step")
                self.assertTrue(state["paused"])
                self.assertEqual(state["ticks"], step)
                expected = {name: points.get(name) for name in points.where}
                self.assertEqual(read_points(reader, addresses), expected, f"tick {step}")

            # Use a spare register so neither dam's process settings change.
            spare = next(i for i in range(len(state["tables"]["holding_registers"]))
                         if i not in addresses["holding_registers"].values())
            original = other["tables"]["holding_registers"][spare]
            marker = (original + 1) % 65536
            with ModbusTcpClient(HOST, port=TCP) as writer:
                checked(writer.write_register(spare, marker))
            self.assertEqual(checked(reader.read_holding_registers(spare)).registers, [marker])
            self.assertEqual(api(1)["tables"]["holding_registers"][spare], marker)
            unit2 = checked(reader.read_holding_registers(spare, device_id=2))
            self.assertEqual(unit2.registers, [original])
            unchanged = api(2)
            self.assertEqual(unchanged["ticks"], 0)
            self.assertEqual(unchanged["tables"], other["tables"])

    def test_shared_controls_survive_restart(self):
        with tempfile.TemporaryDirectory() as storage:
            with local_worker(storage), ModbusTcpClient(HOST, port=TCP) as client:
                api(5, "step", expected=409)
                api(5, "reset")
                api(5, "write", table="input_registers", addr=0, value=1, expected=400)
                api(5, "write", table="holding_registers", addr=0, value=65536, expected=400)
                api(5, "write", table="coils", addr=2, value=1, expected=400)
                api(5, "write", table="coils", addr=1, value=1)
                coils = checked(client.read_coils(0, count=2, device_id=5))
                self.assertEqual(coils.bits[:2], [True, True])
                checked(client.write_registers(0, [420, 35], device_id=5))
                state = api(5, "step")
                self.assertEqual(state["tables"]["input_registers"], [35, 0])
                self.assertEqual(state["history"], [0, 35])
                missing = client.read_input_registers(0, device_id=248)
                self.assertEqual(missing.exception_code, 0x0B)
            with local_worker(storage):
                self.assertEqual(api(5), state)


if __name__ == "__main__":
    unittest.main()
