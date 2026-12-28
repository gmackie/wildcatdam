"""Browser regression tests for the local scenario editor and PLC Studio."""

import json
import re
import unittest

from playwright.sync_api import expect, sync_playwright
from pymodbus.client import ModbusTcpClient

from .smoke import HOST, HTTP, TCP, api, local_worker, request


class EditorTests(unittest.TestCase):
    def test_share_a_session_between_compatible_units(self):
        with local_worker(), sync_playwright() as playwright:
            source, target = 45, 46
            program = """PROGRAM Main
VAR n : UINT; q AT %QX0.0 : BOOL; END_VAR
n := n + 1;
q := n > 5;
END_PROGRAM"""
            for unit in (source, target):
                request("POST", body={"unit": unit, "model": "cooler", "name": f"Room {unit}", "program": program},
                        expected=201)
            api(source, "breakpoint", position=4, enabled=True, condition={"name": "n", "op": "=", "value": 1})
            api(source, "watchpoint", name="q", enabled=True)
            api(source, "step")
            api(source, "force", name="n", value=9)
            api(source, "saveSession", name="Start", pins=["q"])
            api(source, "reset")
            before = api(target, "step")

            browser = playwright.chromium.launch()
            sender = browser.new_page()
            sender.goto(f"http://{HOST}:{HTTP}/#unit-{source}")
            sender.locator("#studio-button").click()
            sender.locator("#studio-sessions").click()
            sender.locator("#session-mode").select_option("checkpoint")
            with sender.expect_download() as download:
                sender.locator("#session-export").click()
            data = download.value.path().read_bytes()
            self.assertTrue(json.loads(data)["checkpoint"])
            file = {"name": download.value.suggested_filename, "mimeType": "application/json", "buffer": data}

            page = browser.new_page(viewport={"width": 390, "height": 810})
            page.goto(f"http://{HOST}:{HTTP}/#unit-{target}")
            page.locator("#studio-button").click()
            page.locator("#studio-sessions").click()
            with page.expect_file_chooser() as chooser:
                page.locator("#session-import").click()
            chooser.value.set_files(file)
            expect(page.locator("#session-import-forces")).to_contain_text("n = 9")
            expect(page.locator("#session-import-mode")).to_have_value("checkpoint")
            self.assertEqual(api(target, debug=True)["debug"]["sessions"], [])
            page.locator("#session-import-confirm").click()
            selected = page.locator("#session-list option:checked")
            expect(selected).to_have_text("Start")
            self.assertEqual(api(target), before)

            damaged = json.dumps(dict(json.loads(data), breakpoints=[{"position": 4, "condition": {"conditions": 1}}]))
            for text, reason in [("{", "Choose a Wildcat"), (damaged, "damaged")]:
                page.locator("#session-file").set_input_files(dict(file, buffer=text.encode()))
                expect(page.locator("#session-error")).to_contain_text(reason)
                expect(page.locator("#session-import-form")).to_be_hidden()

            # Import the same file again as settings only, keeping the first save.
            page.locator("#session-file").set_input_files(file)
            expect(page.locator("#session-import-name")).to_have_value("Start (2)")
            page.locator("#session-import-mode").select_option("settings")
            page.locator("#session-import-confirm").click()
            expect(selected).to_have_text("Start (2)")
            expect(page.locator('#session-mode option[value="checkpoint"]')).to_be_disabled()
            self.assertEqual(api(target), before)

            page.locator("#session-list").select_option(label="Start")
            page.locator("#session-mode").select_option("checkpoint")
            page.once("dialog", lambda dialog: dialog.accept())
            page.locator("#session-restore").click()
            expect(page.locator(".st-stopped")).to_contain_text("q := n > 5")
            expect(page.locator(".st-breakpoint.is-conditional")).to_have_attribute("title", re.compile("n = 1"))
            expect(page.locator(".watch-override:visible")).to_have_text("Pending · 9")
            q = page.locator('.watch-row[data-name="q"]')
            expect(q.locator(".watch-pin")).to_have_attribute("aria-pressed", "true")
            page.locator("#studio-step").click()
            expect(q.locator(".watch-change")).to_have_text("FALSE → TRUE")
            browser.close()

    def test_restore_named_debug_session_settings_and_checkpoint(self):
        with local_worker(), sync_playwright() as playwright:
            unit = 43
            program = """PROGRAM Main
VAR n : UINT; q AT %QX0.0 : BOOL; END_VAR
n := 2;
q := n > 5;
END_PROGRAM"""
            request("POST", body={"unit": unit, "model": "cooler", "name": "Sessions", "program": program},
                    expected=201)
            api(unit, "breakpoint", position=4, enabled=True, condition={"name": "n", "op": ">", "value": 5})
            api(unit, "force", name="n", value=9)
            api(unit, "watchpoint", name="q", enabled=True)
            api(unit, "step")
            browser = playwright.chromium.launch()
            page = browser.new_page()
            page.goto(f"http://{HOST}:{HTTP}/#unit-{unit}")
            page.locator("#studio-button").click()
            q = page.locator('.watch-row[data-name="q"]')
            pin = q.locator(".watch-pin")
            pin.click()
            sessions = page.locator("#studio-sessions")
            sessions.click()
            page.locator("#session-name").fill("Before compressor start")
            page.locator("#session-save").click()
            expect(page.locator("#session-list option:checked")).to_have_text("Before compressor start")
            expect(page.locator("#session-forces")).to_contain_text("9")

            # Reset the shared unit and start with an empty browser watch list.
            api(unit, "reset")
            page.reload()
            page.locator("#studio-button").click()
            expect(pin).to_have_attribute("aria-pressed", "false")
            sessions.click()
            page.locator("#session-list").select_option(label="Before compressor start")
            restore = page.locator("#session-restore")
            expect(page.locator("#session-mode")).to_have_value("settings")
            page.once("dialog", lambda dialog: dialog.dismiss())
            restore.click()
            expect(page.locator("#sessions-dialog")).to_be_visible()
            self.assertNotIn("debugging", api(unit))
            page.once("dialog", lambda dialog: dialog.accept())
            restore.click()
            expect(page.locator("#sessions-dialog")).to_be_hidden()
            expect(page.locator("#studio-state")).to_have_text("Paused")
            expect(page.locator(".st-breakpoint.is-conditional")).to_have_attribute("title", re.compile("n > 5"))
            expect(page.locator(".watch-override:visible")).to_have_text("Pending · 9")
            expect(q.locator(".watch-break")).to_have_attribute("aria-pressed", "true")
            expect(pin).to_have_attribute("aria-pressed", "true")
            page.locator("#watch-area").select_option("pinned")
            expect(page.locator(".watch-row:visible")).to_have_attribute("data-name", "q")
            page.locator("#watch-area").select_option("")

            # The checkpoint also restores the interrupted instruction and applied force.
            sessions.click()
            page.locator("#session-mode").select_option("checkpoint")
            page.once("dialog", lambda dialog: dialog.accept())
            restore.click()
            expect(page.locator(".st-stopped")).to_contain_text("q := n > 5")
            expect(page.locator(".watch-override:visible")).to_have_text("Forced · 9")
            self.assertTrue(api(unit)["paused"])
            page.locator("#studio-step").click()
            expect(q.locator(".watch-change")).to_have_text("FALSE → TRUE")
            self.assertEqual(api(unit)["ticks"], 0)
            browser.close()

    def test_shared_session_updates_require_a_fresh_selection_and_preserve_local_pins(self):
        with local_worker(), sync_playwright() as playwright:
            unit = 44
            models = request("GET", path="/api/models")
            ladder = next(m["zplc"]["ladder"] for m in models if m["model"] == "cooler")
            request("POST", body={"unit": unit, "model": "cooler", "name": "Timer", "ladder": ladder}, expected=201)
            saved = api(unit, "saveSession", name="Delay", pins=["demand.ET"], debug=True)
            session_id = saved["debug"]["sessions"][0]["id"]
            browser = playwright.chromium.launch()
            page = browser.new_page(viewport={"width": 390, "height": 810})
            page.goto(f"http://{HOST}:{HTTP}/#unit-{unit}")
            page.locator("#studio-button").click()
            page.locator("#show-watch").click()
            pin = page.get_by_role("button", name="Pin enabled", exact=True)
            pin.click()
            page.locator("#studio-sessions").click()
            page.locator("#session-mode").select_option("checkpoint")
            page.locator("#session-name").fill("Another timer")

            # Another client restores the session, then saves different forces under the same name.
            api(unit, "restoreSession", id=session_id, mode="settings", debug=True)
            api(unit, "force", name="enabled", value=False)
            api(unit, "saveSession", name="Delay", replaceId=session_id, pins=["demand.Q"])
            expect(page.locator("#session-error")).to_contain_text("changed elsewhere")
            expect(page.locator("#session-restore")).to_be_hidden()
            expect(page.locator("#session-name")).to_have_value("Another timer")
            page.locator("#session-list").select_option(label="Delay")
            expect(page.locator("#session-mode")).to_have_value("settings")
            expect(page.locator("#session-forces")).to_contain_text("enabled = FALSE")
            page.on("dialog", lambda dialog: dialog.accept())
            page.locator("#session-update").click()
            expect(page.locator("#session-status")).to_have_text("Session updated.")
            page.locator("#session-delete").click()
            expect(page.locator("#session-empty")).to_be_visible()
            page.locator("#session-close").click()
            expect(pin).to_have_attribute("aria-pressed", "true")
            expect(page.locator(".watch-pin[aria-pressed=true]")).to_have_count(1)
            self.assertEqual(api(unit)["debugging"]["forces"], 1)
            browser.close()

    def test_live_input_watchpoint_without_a_source_position(self):
        with local_worker(), sync_playwright() as playwright:
            unit = 40
            program = """PROGRAM Main
VAR target AT %IW3 : UINT; observed : UINT; END_VAR
observed := target;
END_PROGRAM"""
            request("POST", body={"unit": unit, "model": "cooler", "name": "Setpoint", "program": program},
                    expected=201)
            api(unit, "step")
            browser = playwright.chromium.launch()
            page = browser.new_page(viewport={"width": 390, "height": 810})
            page.goto(f"http://{HOST}:{HTTP}/#unit-{unit}")
            page.locator("#studio-button").click()
            page.locator("#show-watch").click()
            watch = page.get_by_role("button", name="Break on change for target")
            watch.click()
            expect(watch).to_have_attribute("aria-pressed", "true")
            api(unit, "write", table="holding_registers", addr=0, value=7)
            page.locator("#studio-run").click()
            expect(page.locator("#studio-state")).to_have_text("Stopped", timeout=8000)
            expect(page.locator("#debug-summary")).to_contain_text("Changed at scan start")
            expect(page.locator(".watch-change:visible")).to_have_text("4 → 7")
            expect(page.locator(".st-stopped")).to_have_count(0)
            expect(page.locator("#scan-count")).to_have_text("Scan 2")
            expect(page.locator("#studio-run")).to_have_text("Continue")
            page.locator("#studio-close").click()
            expect(page.locator("#mode")).to_have_text("Stopped")
            expect(page.locator("#run span")).to_have_text("Continue")
            expect(page.locator("#debug-banner")).to_contain_text("1 watchpoint")
            self.assertEqual(api(unit)["ticks"], 1)
            page.locator("#step").click()
            expect(page.locator("#mode")).to_have_text("Paused")
            done = api(unit, debug=True)
            self.assertEqual(done["ticks"], 2)
            self.assertEqual(next(v["value"] for v in done["debug"]["variables"] if v["name"] == "observed"), 7)
            browser.close()

    def test_studio_conditional_breakpoint_and_watchpoint(self):
        with local_worker(), sync_playwright() as playwright:
            unit = 39
            program = """PROGRAM Main
VAR n : UINT; goal : UINT; q AT %QX0.0 : BOOL; END_VAR
n := n + 1;
goal := 2;
q := n >= goal;
END_PROGRAM"""
            request("POST", body={"unit": unit, "model": "cooler", "name": "Counter", "program": program},
                    expected=201)
            browser = playwright.chromium.launch()
            page = browser.new_page()
            page.goto(f"http://{HOST}:{HTTP}/#unit-{unit}")
            page.locator("#studio-button").click()
            marker = page.locator('.st-breakpoint[data-line="5"]')
            n = page.locator('.watch-row[data-name="n"]')
            step = page.locator("#studio-step")
            page.locator("#studio-breakpoints").click()
            page.locator("#bp-position").select_option("5")
            page.locator("#bp-name").select_option("n")
            page.locator("#bp-op").select_option(">=")
            page.locator("#bp-value").fill("65536")
            page.locator("#bp-save").click()
            expect(page.locator("#bp-error")).to_contain_text("65535")
            expect(page.locator(".st-breakpoint.is-set")).to_have_count(0)
            page.locator("#bp-value").fill("3")
            page.locator("#bp-save").click()
            expect(page.locator(".st-breakpoint.is-conditional")).to_have_count(1)
            step.click()
            expect(n.locator(".watch-value")).to_have_text("1")
            self.assertEqual(api(unit)["ticks"], 1)

            # Edit the existing condition. Only the new comparison matches on scan 2.
            marker.click(modifiers=["Shift"])
            expect(page.locator("#bp-list")).to_contain_text("n >= 3")
            expect(page.locator("#bp-value")).to_have_value("3")
            page.locator("#bp-kind").select_option("other")
            page.locator("#bp-other").select_option("goal")
            page.locator("#bp-save").click()
            expect(marker).to_have_attribute("title", re.compile("n >= goal"))
            step.click()
            expect(page.locator("#debug-summary")).to_contain_text("Stopped before line 5")
            expect(page.locator(".st-stopped")).to_contain_text("q := n >= goal")
            expect(n.locator(".watch-value")).to_have_text("2")
            self.assertEqual(api(unit)["ticks"], 1)
            page.locator("#studio-breakpoints").click()
            page.locator("#bp-remove").click()
            expect(page.locator(".st-breakpoint.is-set")).to_have_count(0)
            step.click()
            expect(page.locator("#studio-state")).to_have_text("Paused")

            toggle = n.locator(".watch-break")
            toggle.click()
            expect(toggle).to_have_attribute("aria-pressed", "true")
            page.locator("#watch-area").select_option("watchpoints")
            expect(page.locator(".watch-row:visible")).to_have_count(1)
            page.locator("#watch-area").select_option("")
            step.click()
            expect(page.locator("#debug-summary")).to_contain_text("Changed on line 3")
            expect(page.locator(".watch-triggered .watch-change")).to_have_text("2 → 3")
            expect(n.locator(".watch-value")).to_have_text("3")
            self.assertEqual(api(unit)["ticks"], 2)
            page.locator("#clear-watchpoints").click()
            expect(toggle).to_have_attribute("aria-pressed", "false")
            step.click()
            expect(page.locator("#debug-bar")).to_be_hidden()
            expect(n.locator(".watch-change")).to_be_hidden()
            self.assertEqual(api(unit)["ticks"], 3)
            browser.close()

    def test_studio_nested_breakpoint_groups(self):
        with local_worker(), sync_playwright() as playwright:
            unit = 41
            program = """PROGRAM Main
VAR n : UINT; goal : UINT; q AT %QX0.0 : BOOL; END_VAR
n := n + 1;
goal := 2;
q := n >= goal;
END_PROGRAM"""
            request("POST", body={"unit": unit, "model": "cooler", "name": "Groups", "program": program},
                    expected=201)
            browser = playwright.chromium.launch()
            page = browser.new_page()
            page.goto(f"http://{HOST}:{HTTP}/#unit-{unit}")
            page.locator("#studio-button").click()
            marker = page.locator('.st-breakpoint[data-line="5"]')
            marker.click(modifiers=["Shift"])
            rules = page.locator(".bp-rule")
            rules.first.locator(".bp-name").select_option("n")
            rules.first.locator(".bp-op").select_option(">=")
            rules.first.locator(".bp-kind").select_option("other")
            rules.first.locator(".bp-other").select_option("goal")
            page.locator(".bp-add-group").first.click()
            rules.nth(1).locator(".bp-name").select_option("q")
            rules.nth(1).locator(".bp-value").select_option("true")
            rules.nth(2).locator(".bp-name").select_option("n")
            last = rules.nth(2).locator(".bp-value")
            last.fill("1")
            expression = "n >= goal AND (q = TRUE OR n = 1)"
            expect(page.locator("#bp-preview")).to_contain_text(expression)
            page.locator("#bp-save").click()
            expect(marker).to_have_attribute("title", re.compile(re.escape(expression)))

            # The last comparison is true, but the outer AND must still be false.
            step = page.locator("#studio-step")
            step.click()
            expect(page.locator("#scan-count")).to_have_text("Scan 1")
            self.assertEqual(api(unit)["ticks"], 1)
            marker.click(modifiers=["Shift"])
            expect(page.locator("#bp-list")).to_contain_text(expression)
            expect(page.locator(".bp-logic").last).to_have_value("OR")
            expect(last).to_have_value("1")
            last.fill("2")
            page.locator("#bp-save").click()
            step.click()
            expect(page.locator("#debug-summary")).to_contain_text("n >= goal AND (q = TRUE OR n = 2)")
            expect(page.locator(".st-stopped")).to_contain_text("q := n >= goal")
            self.assertEqual(api(unit)["ticks"], 1)
            browser.close()

    def test_ladder_condition_builder_on_mobile(self):
        with local_worker(), sync_playwright() as playwright:
            unit = 42
            models = request("GET", path="/api/models")
            ladder = next(m["zplc"]["ladder"] for m in models if m["model"] == "cooler")
            request("POST", body={"unit": unit, "model": "cooler", "name": "Logic", "ladder": ladder},
                    expected=201)
            browser = playwright.chromium.launch()
            page = browser.new_page(viewport={"width": 390, "height": 810})
            page.goto(f"http://{HOST}:{HTTP}/#unit-{unit}")
            page.locator("#studio-button").click()
            page.locator("#studio-breakpoints").click()
            page.locator(".bp-logic").select_option("OR")
            page.locator("#bp-name").select_option("enabled")
            page.locator("#bp-value").select_option("false")
            page.locator(".bp-add-condition").click()
            page.locator(".bp-name").last.select_option("temperature")
            page.locator(".bp-op").last.select_option(">")
            page.locator(".bp-value").last.fill("11")
            page.locator(".bp-add-group").click()
            expect(page.locator(".bp-logic").last).to_have_value("AND")
            page.locator(".bp-name").last.select_option("setpoint")
            page.locator(".bp-value").last.fill("-1")
            page.locator("#bp-save").click()
            expect(page.locator("#bp-error")).to_contain_text("Comparison 4")
            expect(page.locator(".bp-invalid .bp-name")).to_have_value("setpoint")
            self.assertNotIn("debugging", api(unit))

            page.locator(".bp-remove-group").click()
            expression = "enabled = FALSE OR temperature > 11"
            expect(page.locator("#bp-preview")).to_have_text(expression)
            page.locator("#bp-save").click()
            marker = page.get_by_role("button", name="Breakpoint on rung 1")
            expect(marker).to_have_attribute("title", re.compile(expression))
            page.locator("#studio-step").click()
            expect(page.locator("#debug-summary")).to_contain_text(expression)
            page.locator("#studio-breakpoints").click()
            page.locator(".bp-remove-condition").first.click()
            expect(page.locator("#bp-preview")).to_have_text("temperature > 11")
            page.locator("#bp-save").click()
            expect(page.locator("#bp-dialog")).to_be_hidden()
            self.assertEqual(api(unit, debug=True)["debug"]["conditions"],
                             [{"position": 1, "name": "temperature", "op": ">", "value": 11}])
            browser.close()

    def test_studio_line_breakpoint_and_numeric_force(self):
        with local_worker(), sync_playwright() as playwright:
            unit = 37
            program = """PROGRAM Main
VAR n : UINT; q AT %QX0.0 : BOOL; END_VAR
n := 2;
q := n > 5;
END_PROGRAM"""
            request("POST", body={"unit": unit, "model": "cooler", "name": "Test room", "program": program},
                    expected=201)
            browser = playwright.chromium.launch()
            page = browser.new_page()
            page.goto(f"http://{HOST}:{HTTP}/#unit-{unit}")
            page.locator("#studio-button").click()
            marker = page.locator('.st-breakpoint[data-line="3"]')
            marker.click()
            expect(page.locator("#debug-summary")).to_contain_text("1 breakpoint")
            page.locator("#studio-step").click()
            expect(page.locator(".st-stopped")).to_contain_text("n := 2")
            expect(page.locator("#studio-run")).to_have_text("Continue")
            expect(page.locator("#studio-next")).to_have_text("Next line")
            marker.click()
            expect(page.locator(".st-breakpoint.is-set")).to_have_count(0)

            n = page.locator('.watch-row[data-name="n"]')
            n.locator(".watch-force").click()
            page.locator("#force-value").fill("65536")
            page.locator("#force-apply").click()
            expect(page.locator("#studio-diagnostic")).to_contain_text("65535")
            page.locator("#force-value").fill("9")
            page.locator("#force-apply").click()
            expect(n.locator(".watch-override")).to_have_text("Pending · 9")
            expect(n.locator(".watch-value")).to_have_text("0")
            page.locator("#studio-next").click()
            expect(page.locator(".st-stopped")).to_contain_text("q := n > 5")
            expect(n.locator(".watch-override")).to_have_text("Forced · 9")
            expect(n.locator(".watch-value")).to_have_text("9")
            expect(page.locator(".st-reading.forced")).to_contain_text("9 (forced)")
            self.assertEqual(api(unit)["ticks"], 0)
            page.locator("#studio-step").click()
            expect(page.locator("#studio-state")).to_have_text("Paused")
            self.assertEqual(api(unit)["tables"]["discrete_inputs"][0], 1)
            n.locator(".watch-release").click()
            expect(page.locator("#debug-bar")).to_be_hidden()
            page.locator("#studio-step").click()
            expect(n.locator(".watch-value")).to_have_text("2")
            self.assertEqual(api(unit)["tables"]["discrete_inputs"][0], 0)
            browser.close()

    def test_studio_rung_breakpoint_and_boolean_force(self):
        with local_worker(), sync_playwright() as playwright:
            unit = 38
            models = request("GET", path="/api/models")
            ladder = next(m["zplc"]["ladder"] for m in models if m["model"] == "cooler")
            request("POST", body={"unit": unit, "model": "cooler", "name": "Delay", "ladder": ladder},
                    expected=201)
            browser = playwright.chromium.launch()
            page = browser.new_page()
            page.goto(f"http://{HOST}:{HTTP}/#unit-{unit}")
            page.locator("#studio-button").click()
            marker = page.get_by_role("button", name="Breakpoint on rung 1")
            marker.click()
            expect(marker).to_have_attribute("aria-pressed", "true")
            page.locator("#studio-step").click()
            expect(page.locator(".ld-stopped .ld-marker")).to_have_text("01")
            expect(page.locator("#studio-next")).to_have_text("Next rung")
            page.locator("#studio-next").click()
            expect(page.locator(".ld-stopped .ld-marker")).to_have_text("02")
            coils = page.locator(".ld-coil")
            expect(coils.first).to_have_attribute("data-powered", "false")
            expect(coils.last).not_to_have_attribute("data-powered", re.compile("true|false"))
            timer = page.locator('.watch-row[data-name="demand.Q"]')
            timer.locator(".watch-force").click()
            page.locator("#force-value").select_option("true")
            page.locator("#force-apply").click()
            expect(timer.locator(".watch-override")).to_have_text("Pending · TRUE")
            page.locator("#studio-step").click()
            expect(coils.last).to_have_attribute("data-powered", "true")
            expect(page.locator(".ld-contact .ld-name.forced")).to_have_text("demand.Q")
            self.assertEqual(api(unit)["tables"]["discrete_inputs"][0], 1)
            page.locator("#studio-close").click()
            expect(page.locator("#debug-banner")).to_contain_text("1 breakpoint · 1 force")
            page.locator("#studio-button").click()
            expect(timer.locator(".watch-override")).to_have_text("Forced · TRUE")
            page.once("dialog", lambda dialog: dialog.accept())
            page.locator("#studio-reset").click()
            expect(page.locator("#scan-count")).to_have_text("Scan 0")
            expect(page.locator("#debug-bar")).to_be_hidden()
            expect(marker).to_have_attribute("aria-pressed", "false")
            expect(timer.locator(".watch-override")).to_be_hidden()
            page.locator("#studio-step").click()
            expect(coils.last).to_have_attribute("data-powered", "false")
            self.assertEqual(api(unit)["ticks"], 1)

            second = page.get_by_role("button", name="Breakpoint on rung 2")
            second.click(modifiers=["Shift"])
            expect(page.locator("#bp-position")).to_have_value("2")
            page.locator("#bp-name").select_option("demand.Q")
            expect(page.locator("#bp-op option")).to_have_count(2)
            page.locator("#bp-value").select_option("false")
            page.locator("#bp-save").click()
            expect(page.locator(".ld-breakpoint.is-conditional")).to_have_count(1)
            expect(second).to_have_attribute("title", re.compile("demand.Q = FALSE"))
            page.locator("#studio-step").click()
            expect(page.locator("#debug-summary")).to_contain_text("Stopped before rung 2")
            expect(page.locator(".ld-stopped .ld-marker")).to_have_text("02")
            browser.close()

    def test_studio_protects_drafts_and_reports_runtime_faults(self):
        with local_worker(), sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            page = browser.new_page()
            page.goto(f"http://{HOST}:{HTTP}/#unit-4")
            page.locator("#studio-button").click()
            code = page.locator("#st-source .cm-content")
            program = """PROGRAM Main
VAR
  target AT %IW3 : UINT;
  q AT %QX0.0 : BOOL;
END_VAR
q := (20 / target) > 1;
END_PROGRAM"""
            code.press("ControlOrMeta+a")
            page.keyboard.insert_text(program)
            expect(page.locator(".st-reading")).to_have_count(0)
            page.locator("#ld-mode").click()
            page.locator("#view-generated").click()
            expect(code).to_have_attribute("aria-readonly", "true")
            page.once("dialog", lambda dialog: dialog.dismiss())
            with page.expect_event("dialog") as warning:
                page.locator("#studio-save").click()
            self.assertIn("other language", warning.value.message)
            page.locator("#st-mode").click()
            expect(code).to_contain_text("20 / target")
            page.locator("#st-undo").click()
            expect(code).to_contain_text("run_compressor")
            page.locator("#st-redo").click()
            expect(code).to_contain_text("20 / target")
            page.locator("#studio-save").click()
            expect(page.locator("#editor")).to_be_visible()
            unit = int(page.locator("#scenario-unit").input_value())
            page.locator("#save").click()
            expect(page.locator("h1")).to_have_text("Cold storage (copy)")
            page.locator("#studio-button").click()
            page.locator("#studio-step").click()
            expect(page.locator("#scan-count")).to_have_text("Scan 1")
            api(unit, "write", table="holding_registers", addr=0, value=0)
            page.locator("#studio-step").click()
            expect(page.locator("#studio-message")).to_contain_text("division by zero at 6:1")
            expect(page.locator("#studio-step")).to_be_disabled()
            expect(page.locator('[data-name="target"] .watch-value')).to_have_text("4")
            page.locator("#studio-check").click()
            expect(page.locator("#studio-diagnostic")).to_contain_text("Compiled and verified")
            expect(page.locator(".cm-lint-marker-error")).to_be_visible()
            page.once("dialog", lambda dialog: dialog.accept())
            page.locator("#studio-reset").click()
            expect(page.locator(".cm-lint-marker-error")).to_have_count(0)
            expect(page.locator('[data-name="target"] .watch-value')).to_have_text("—")
            browser.close()

    def test_studio_live_edits_and_conflicts(self):
        with local_worker(), sync_playwright() as playwright:
            unit = 37
            definition = {"unit": unit, "name": "Test room", "model": "cooler"}
            request("POST", body=definition, expected=201)
            browser = playwright.chromium.launch()
            page = browser.new_page()
            page.goto(f"http://{HOST}:{HTTP}/#unit-{unit}")
            page.locator("#studio-button").click()
            page.locator("#ld-mode").click()
            page.locator("#studio-save").click()
            expect(page.locator("#scan-count")).to_have_text("Scan 0")
            page.locator("#studio-step").click()
            expect(page.locator(".ld-contact").first).to_have_attribute("data-powered", "true")
            page.locator('[aria-label="Pin demand.ET"]').click()
            expect(page.locator(".watch-row").first).to_have_attribute("data-name", "demand.ET")
            page.locator("#studio-step").click()
            expect(page.locator(".watch-row").first).to_contain_text("1000 ms")
            with page.expect_download() as download:
                page.locator("#studio-file").select_option("download")
            saved = next(s for s in request("GET") if s["unit"] == unit)
            self.assertEqual(json.loads(download.value.path().read_text()), saved["ladder"])
            page.locator("#studio-file").select_option("new")
            expect(page.locator(".ld-rung")).to_have_count(1)
            page.once("dialog", lambda dialog: dialog.accept())
            page.locator("#studio-import").set_input_files({
                "name": "saved.ld.json", "mimeType": "application/json", "buffer": download.value.path().read_bytes(),
            })
            expect(page.locator(".ld-rung")).to_have_count(2)
            expect(page.locator("#studio-save")).to_be_disabled()
            page.locator("#view-generated").click()
            page.locator("#convert-st").click()
            page.locator("#studio-save").click()
            expect(page.locator("#scan-count")).to_have_text("Scan 0")
            current = next(s for s in request("GET") if s["unit"] == unit)
            self.assertNotIn("ladder", current)
            self.assertEqual(current["program"], saved["program"])
            # A revision change must not let stale controls command the replacement.
            program = "PROGRAM Main VAR q AT %QX0.0 : BOOL; END_VAR q := TRUE; END_PROGRAM"
            request("PUT", unit, dict(definition, program=program), revision=current["revision"])
            expect(page.locator("#studio-state")).to_have_text("Changed")
            expect(page.locator("#studio-step")).to_be_disabled()
            expect(page.locator("#studio-save")).to_have_text("Save a copy")
            self.assertEqual(api(unit)["ticks"], 0)
            browser.close()

    def test_studio_structured_text(self):
        with local_worker(), sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            page = browser.new_page(viewport={"width": 390, "height": 810})
            page.goto(f"http://{HOST}:{HTTP}/#unit-4")
            page.locator("#studio-button").click()
            expect(page.locator("#st-source .st-reading").first).to_be_visible()
            page.locator("#show-watch").click()
            page.locator("#watch-query").fill("temperature")
            expect(page.locator('#watch-list [data-name="temperature"]')).to_be_visible()
            expect(page.locator('#watch-list [data-name="enabled"]')).not_to_be_visible()
            page.locator("#hide-watch").click()
            page.locator("#studio-close").click()

            page.locator("#duplicate").click()
            page.locator("#open-studio").click()
            code = page.locator("#st-source .cm-content")
            program = "PROGRAM Main VAR q AT %QX0.0 : BOOL; END_VAR q := FALSE; END_PROGRAM"
            code.press("ControlOrMeta+a")
            page.keyboard.insert_text(program.replace("FALSE", ""))
            page.locator("#studio-check").click()
            expect(page.locator("#studio-diagnostic")).to_be_visible()
            expect(page.locator("#st-source .cm-lint-marker-error")).to_be_visible()
            code.press("ControlOrMeta+a")
            page.keyboard.insert_text(program)
            page.locator("#studio-save").click()
            expect(page.locator("#studio")).to_be_hidden()
            expect(page.locator("#program")).to_have_value(program)
            browser.close()

    def test_studio_ladder_monitor(self):
        with local_worker(), sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            page = browser.new_page()
            page.goto(f"http://{HOST}:{HTTP}/#unit-4")
            page.locator("#duplicate").click()
            page.locator("#open-studio").click()
            page.locator("#ld-mode").click()
            coils = page.locator("#ladder .ld-coil")
            coils.first.click()
            page.get_by_label("Preset (ms)").fill("1000")
            page.locator("#view-generated").click()
            expect(page.locator("#st-source .cm-content")).to_contain_text("T#1000ms")
            page.locator("#diagram-back").click()
            page.locator("#studio-save").click()
            page.locator("#save").click()
            expect(page.locator("h1")).to_have_text("Cold storage (copy)")

            page.reload()
            page.locator("#studio-button").click()
            expect(coils).to_have_count(2)
            scan = page.locator("#scan-count")
            temperature = page.locator('#watch-list [data-name="temperature"] .watch-value')
            page.locator("#studio-step").click()
            expect(scan).to_have_text("Scan 1")
            expect(temperature).to_have_text("12")
            expect(coils.first).to_have_attribute("data-powered", "false")
            page.locator("#studio-step").click()
            expect(scan).to_have_text("Scan 2")
            expect(temperature).to_have_text("13")
            expect(coils.last).to_have_attribute("data-powered", "true")
            page.locator("#studio-run").click()
            expect(scan).to_have_text(re.compile(r"Scan [3-9]"))
            page.once("dialog", lambda dialog: dialog.accept())
            page.locator("#studio-reset").click()
            expect(scan).to_have_text("Scan 0")
            expect(coils.last).not_to_have_attribute("data-powered", "true")
            browser.close()

    def test_zplc_program(self):
        with local_worker(), sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            page = browser.new_page(viewport={"width": 390, "height": 810})
            page.goto(f"http://{HOST}:{HTTP}/#unit-4")
            expect(page.locator("#controller")).to_contain_text("ZPLC")
            page.locator("#duplicate").click()
            expect(page.locator("#zplc")).to_be_checked()
            page.locator("#pin-map summary").click()
            expect(page.locator("#pin-outputs")).to_contain_text("%QX0.0")
            expect(page.locator("#pin-outputs")).to_contain_text("run_compressor")
            source = page.locator("#program")
            self.assertIn("%QX0.0", source.input_value())
            program = "PROGRAM Main VAR compressor AT %QX0.0 : BOOL; END_VAR compressor := FALSE; END_PROGRAM"
            source.fill(program.replace("FALSE", ""))
            page.locator("#save").click()
            expect(page.locator("#editor-error")).to_be_visible()
            source.fill(program)
            page.locator("#save").click()
            expect(page.locator("h1")).to_have_text("Cold storage (copy)")
            page.locator("#step").click()
            expect(page.locator("#metrics")).to_contain_text("13 °C")

            page.locator("#edit").click()
            expect(source).to_have_value(program)
            source.fill(program.replace("compressor := FALSE;", "WHILE TRUE DO compressor := TRUE; END_WHILE;"))
            page.get_by_role("button", name="Save and reset").click()
            expect(page.locator("time")).to_have_text("00:00:00")
            page.locator("#step").click()
            expect(page.locator("#fault")).to_contain_text("watchdog")
            expect(page.locator("#run")).to_be_disabled()
            expect(page.locator("#step")).to_be_disabled()
            page.locator("#edit").click()
            page.locator("#zplc").uncheck()
            page.get_by_role("button", name="Save and reset").click()
            expect(page.locator("#fault")).to_be_hidden()
            expect(page.locator("time")).to_have_text("00:00:00")
            page.locator("#step").click()
            expect(page.locator("#metrics")).to_contain_text("10 °C")
            browser.close()

    def test_create_edit_and_duplicate(self):
        with local_worker(), sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            page = browser.new_page()
            page.goto(f"http://{HOST}:{HTTP}")
            page.get_by_role("button", name="New scenario").click()
            editor = page.get_by_role("dialog")
            editor.get_by_label("Scenario name").fill("Upper basin")
            unit = int(editor.get_by_label("Modbus unit ID").input_value())
            editor.get_by_label("Water level (%)").fill("60")
            editor.get_by_label("Vary surge rate over time").check()
            editor.get_by_label("Phase 1 seconds").fill("2")
            editor.get_by_label("Phase 1 surge rate").fill("1")
            editor.get_by_label("Phase 2 surge rate").fill("8")
            editor.get_by_text("Setpoints and rates").click()
            editor.get_by_label("Threshold 1").fill("65")
            editor.get_by_role("button", name="Create scenario").click()
            expect(page.locator("h1")).to_have_text("Upper basin")
            expect(page.locator("#mode")).to_have_text("Paused")
            for tick in [1, 2]:
                page.get_by_role("button", name="Step").click()
                expect(page.locator("time")).to_have_text(f"00:00:0{tick}")
            expect(page.locator("#cycle-status")).to_contain_text("Phase 2 of 2")
            with ModbusTcpClient(HOST, port=TCP) as client:
                inputs = client.read_input_registers(0, count=2, device_id=unit)
                self.assertEqual(inputs.registers, [62, 8])

            mobile = browser.new_page(viewport={"width": 390, "height": 810})
            mobile.goto(page.url)
            mobile.locator("#edit").click()
            mobile.get_by_label("Scenario name").fill("Older draft")
            page.locator("#edit").click()
            editor.get_by_label("Scenario name").fill("Basin B")
            editor.get_by_role("button", name="Save changes").click()
            expect(page.locator("h1")).to_have_text("Basin B")
            mobile.get_by_role("button", name="Save changes").click()
            expect(mobile.locator("#editor-error")).to_contain_text("Someone else saved changes")
            mobile.locator("#cancel").click()
            expect(mobile.locator("h1")).to_have_text("Basin B")

            mobile.locator("#duplicate").click()
            expect(mobile.get_by_label("Phase 1 seconds")).to_have_value("2")
            mobile.get_by_role("button", name="Create scenario").click()
            expect(mobile.locator("h1")).to_have_text("Basin B (copy)")
            expect(mobile.locator("time")).to_have_text("00:00:00")
            mobile.locator("#edit").click()
            mobile.get_by_role("radio", name="Bottling line").check()
            mobile.get_by_label("Volume (mL)").fill("75")
            mobile.get_by_role("button", name="Save and reset").click()
            expect(mobile.locator("#metrics")).to_contain_text("75 mL")
            mobile.locator("#edit").click()
            mobile.once("dialog", lambda dialog: dialog.accept())
            mobile.get_by_role("button", name="Delete scenario").click()
            expect(mobile.locator("h1")).to_have_text("Wildcat Dam")
            self.assertEqual(api(unit)["ticks"], 2)
            browser.close()


if __name__ == "__main__":
    unittest.main()
