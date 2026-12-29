# Wildcat Modbus simulator on Cloudflare Workers

One Worker serves Modbus/TCP, a browser HMI and a JSON API. Each Modbus unit ID selects a separate simulated PLC. Multiple clients on the same unit share its state. The Worker has no connection to physical equipment.

## Run locally

Use Node.js 24+ and npm. From the repository root, run

```sh
cd worker
npm ci
npm run dev
```

Open [the HMI](http://127.0.0.1:8787). Wrangler runs the TCP listener on `127.0.0.1:5020`, which is also the Python PLC's default port. Run one server at a time or change the Worker's local TCP port in [wrangler.jsonc](wrangler.jsonc). The local Durable Objects persist under `.wrangler/`.

Choose **Bottling line**, click **Reset**, then **Step**. The volume rises by 50 mL. Turn on **Hold conveyor** and click **Run**. The bottle fills to 500 mL and stays in place until you release the conveyor. Select **Register map** to see the point names, addresses and live values.

| Unit | Scenario | Behavior |
| --- | --- | --- |
| 1 | Wildcat Dam | Original three-door dam with steady inflow |
| 2 | Spring runoff | Inflow cycles through 2, 9 and 1 for 20, 40 and 60 seconds |
| 3 | Dry season | Starts at level 92, with 70 dry seconds followed by 20 seconds of rain |
| 4 | Cold storage | A ZPLC program starts the compressor at the setpoint plus deadband and stops it at the setpoint. An open door increases heat gain |
| 5 | Bottling line | A valve meters each fill. The conveyor counts and replaces full bottles |

## Create a scenario in the HMI

1. Select **New scenario** to start from a model, or **Duplicate** to copy a scenario's saved settings. A copy starts with its own clock and history.
2. Choose **Dam**, **Cold storage** or **Bottling line**. Give the scenario a name. The editor suggests the first free unit ID from 1 to 247. You can change that ID before creating the scenario.
3. Set the starting conditions. Expand **Setpoints and rates** to change holding registers, **Control coils** for switches, and **Initial outputs** for readings the model recalculates on the first tick.
4. For a dam or cold room, choose **Vary surge rate over time** or **Vary ambient over time** to build a repeating cycle. Each of the 1–32 phases takes a whole number of seconds from 1 to 86,400. The timeline shows their relative durations.
5. Select **Create scenario**. Inspect the register map at tick zero, then **Step** or **Run**. The HMI shows the active phase and its remaining time. An existing Modbus connection can address the new unit immediately.

For example, duplicate **Spring runoff** and set the first phase to 2 seconds. Step twice. The surge rate switches to the second phase's value of 9 for the next tick. The original stays independent.

**Custom scenarios are shared.** All users admitted to this lab can edit and delete them. Use **Edit** to change the saved definition. Renaming or updating a description preserves the process. **Save and reset** applies changed model settings, clears history and pauses the unit at tick zero. **Delete scenario** removes the unit and frees its ID after confirmation. If another editor saved first, reopen the editor to load the latest settings. Built-in definitions are protected and can be duplicated.

The five built-ins retain their individual SQLite Durable Objects. A shared SQLite Durable Object stores custom definitions and separate per-unit checkpoints, so assigning an ID and initializing its state happen together. Changes made in the editor persist without a redeploy. Controls on the live dashboard and Modbus writes affect the current run only.

## PLC Studio

Open **PLC Studio** on **Cold storage** (unit 4). The saved ZPLC program runs in the Worker. The browser refreshes the latest completed scan about once a second and immediately after a control action. Select **Pause**, then **Step** to inspect one scan at a time. **Run** resumes the shared simulation.

In **Variables**, search by name, type or address. Select a star to keep a variable at the top, or choose **Pinned** in the area filter. Changed values flash and show the previous value on hover. Select a name to jump to its declaration in Structured Text (ST). **I/O map** lists the model's available pins, including ones the program doesn't use. On a phone, tap **Variables** to open the panel.

### Watch a ladder program start the compressor

1. In unit 4's Studio, choose **Ladder logic**. This opens a separate example for the cold room. Rung 1 starts an on-delay timer when the controller is enabled and the temperature exceeds the setpoint. Rung 2 drives the compressor from the timer's output.
2. Select **Check** to compile the diagram, then **Save a copy** and **Create scenario**. Keep the starting conditions. Open **PLC Studio** on the new paused unit.
3. Pin `demand.ET`, `demand.Q` and `run_compressor`. Select **Step** three times. Green wires show the power that reached each contact and coil during execution.

| Scan | Sampled temperature | Elapsed time | Timer output and compressor command | Temperature after process update |
| --- | --- | --- | --- | --- |
| 1 | 12 °C | 0 ms | FALSE | 13 °C |
| 2 | 13 °C | 1,000 ms | FALSE | 14 °C |
| 3 | 14 °C | 2,000 ms | TRUE | 12 °C |

On scan 3 the PLC read 14 °C before cooling the room. The HMI and Modbus input register 0 now show 12 °C. The monitor keeps the sampled inputs until the next successful scan, even if a client writes a new control value. Power flow records each rung as it ran, so a later reset can change a variable without changing the earlier rung's trace.

### Breakpoints and variable forces

**Debugging is shared per unit.** Use a copy if others need the original simulation to keep running. The dashboard shows when a unit is stopped or has active breakpoints, watchpoints or forces. These settings and interrupted scans survive closing Studio and restarting the Worker. Resetting the unit or replacing its program clears the live debugger and keeps named sessions.

Try overriding the compressor delay on the ladder copy above.

1. Reset the copy. Select the circle beside rung 2, then **Step**. Studio stops before rung 2 with `demand.Q` still FALSE. Only the first rung shows power flow.
2. In **Variables**, select **Force** beside `demand.Q`, choose TRUE and select **Apply**. The badge says **Pending** until execution continues.
3. Select **Step** to finish the scan. The second rung now sees TRUE and starts the compressor on the first scan. Discrete input 0 reads 1 over Modbus.
4. Choose **Forced** in the Variables filter to review overrides. Use **Release** on the variable or **Release all forces**. Select **Clear breakpoints**, then **Run**.

On saved ST, select a circle beside an executable line or press **F9** with the cursor on that line. ZPLC stops before the first mapped instruction on the line. For multiple statements on one line, put each on its own line to stop separately. Loops can revisit the same breakpoint. You can set up to 16 breakpoints per unit. Unsaved drafts have no debugger controls for their source.

| Control | What happens |
| --- | --- |
| **Next line** or **Next rung** | Stop before the next executable line or rung, even if its condition is false. A watchpoint or scan end can stop execution sooner. |
| **Step** | Run until a breakpoint matches, a watched value changes or the scan ends, then stay paused. |
| **Continue** | Resume the interrupted scan and the clock. Clearing a breakpoint or watchpoint alone keeps execution stopped. |

At a stop, Studio shows the in-progress scan. The process, history, Modbus outputs and completed tick count only advance when the scan finishes. Inputs and simulated time stay latched through a stop. A Modbus write updates the live control and is sampled on the next scan. Pausing and resuming preserve the remaining watchdog budget. A fault discards the partial scan.

Up to eight forces can hold named scalar inputs, outputs, local or retained variables, array elements and supported block fields. Choose a Boolean, enter a decimal number, use milliseconds for TIME or enter a declared enum label. Constants, strings, system registers, unsupported layouts and generated ladder trace variables are read-only. Overlapping forces are rejected. Separate bits of a byte can be forced independently.

A force applies when the scan starts or resumes and holds through program writes. Input forces override the PLC's sampled value without rewriting the Modbus control. Releasing an input restores the original sample on resume or the next sample on a new scan. Releasing an output or internal variable lets the program write it again. Its last value remains until overwritten. **Reset** restores the initial conditions and clears active forces.

### Conditional breakpoints and watchpoints

Try both kinds of stop on the cold room ladder copy.

1. Reset the copy. Open **Breakpoints**, select **Rung 2** and choose **When condition is true**. Set `demand.Q = TRUE` and select **Set breakpoint**. A purple diamond marks the rung.
2. In **Variables**, select **Break** beside `demand.Q`. Select **Run**. The watchpoint pauses scan 3 on rung 1, immediately after the timer changes from FALSE to TRUE. The compressor command is still FALSE.
3. Select **Step**. Execution reaches the conditional breakpoint before rung 2. Select **Step** again to finish the scan and publish the compressor command.
4. Use the **Break on change** filter to find watched variables. Select **Break** again to remove one watchpoint, or use **Clear watchpoints**. **Clear breakpoints** removes both plain and conditional line or rung breakpoints.

Shift-click or right-click a circle to edit its condition directly. ST also supports **Shift+F9**. Compare a variable against a literal or another compatible variable. Numeric operators are `=`, `<>`, `<`, `<=`, `>` and `>=`. BOOL, enum and text comparisons support `=` and `<>`. Use milliseconds for TIME, a declared label for an enum and exact, case-sensitive text for strings. Conditions are checked before execution on every visit, including in loops. Choose **Always** to restore an unconditional breakpoint.

Each unit supports up to 16 watchpoints in addition to its 16 source breakpoints. Both features use the readable variables in the monitor, including STRING and WSTRING declarations up to 255 character units. The first scan establishes a baseline after input sampling and initialization. Later scans compare the effective inputs and forces at scan start. Changing a force during a stop can trigger another stop on resume. The runtime checks each instruction for changes, so it catches a value that changes back in the same scan. A write of the same value or a write blocked by a force leaves the watchpoint armed. Watchpoints add processing time to each scan.

#### Combine conditions with AND and OR

Use **+ Condition** for another comparison in the same group. **Match all (AND)** requires every comparison in the group to pass. **Match any (OR)** requires at least one. **+ Group** adds a nested expression with its own operator.

For example, on the cold room ladder copy, pause before rung 1 when the controller is enabled and either the temperature exceeds the setpoint or the door is open.

1. Open **Breakpoints**, select **Rung 1** and choose **When condition is true**.
2. Keep **Match all (AND)** and set the first comparison to `enabled = TRUE`.
3. Select **+ Group**. In the new **Match any (OR)** group, set the first row to `temperature > setpoint` using **Compare with → Variable**. Set the second row to `door_open = TRUE`.
4. Check the **Expression** preview for `enabled = TRUE AND (temperature > setpoint OR door_open = TRUE)` and select **Set breakpoint**. With `enabled` false, opening the door alone cannot trigger the breakpoint.

Each breakpoint supports up to 16 comparisons and four levels of groups, counting the outer group. The Worker validates every comparison before replacing a breakpoint. During execution it evaluates left to right and stops reading a group as soon as its result is known. Removing all but one comparison saves it as a single condition.

### Save and restore debug sessions

1. Open **PLC Studio** on a saved Structured Text or ladder program. Set breakpoints, star variables in **Variables**, and add any **Break** watchpoints or **Force** overrides. Pause or stop at a breakpoint to capture a specific point in a scan.
2. Open **Sessions**, enter a unique name such as `Before compressor start` and select **Save new**. The Worker saves the current debugger settings and a simulation checkpoint. Saving while running leaves the clock running.
3. To return later, select the session and review the saved scan, stop location and force values. Choose a restore mode, select **Restore** and confirm. **Both modes pause the unit for everyone** and replace all active breakpoints (including AND/OR conditions), watchpoints and forces. Only your browser's starred variables change.

| Restore mode | What happens |
| --- | --- |
| **Debugger settings only** (default) | Keep the current scan, sampled inputs, process, Modbus tables and history. Saved forces become pending until execution continues. Reset a faulted unit or restore a healthy checkpoint first. |
| **Full checkpoint** | Return to the saved PLC memory, simulation time, Modbus values and history. An interrupted scan resumes from the same instruction. Applied and pending forces keep their saved status. A saved fault returns too. |

Review the overrides before stepping or resuming. Restoring leaves the saved session available for another replay. **Update** replaces the selected save with the current settings and checkpoint. **Delete** removes the save without changing the live unit.

Each unit can store 12 named sessions in its Durable Object. Everyone with access to the unit can use them. Names are case-insensitive and limited to 64 characters. Sessions survive resets and Worker restarts. Restore requires the same saved program, runtime, model, I/O layout, starting values and cycle. After an incompatible edit you can update or delete the old save, or revert the edit to use it again. Duplicating a scenario starts with an empty session list. Deleting a scenario removes its sessions.

### Share debug sessions

1. Open **Sessions** and select a save. Choose **Debugger settings only** or **Full checkpoint**, then **Export** to download a `.debug.json` file.
2. On a unit running the same program, open **Sessions → Import…** and choose the file. Review its breakpoints, watchpoints and force values, edit the name if needed and select **Import session**.
3. The import is added as a new save. It never replaces an existing save or changes the live unit. Select **Restore** when you are ready to use it.

| Export | What it contains | Where it works |
| --- | --- | --- |
| **Debugger settings only** | Breakpoints and conditions, starred variables, watchpoints and force values | Any lab with the same program, runtime, model, I/O layout, starting values and cycle |
| **Full checkpoint** | The same settings plus encrypted PLC memory, any interrupted scan, Modbus values and history | Any matching unit in the lab that exported it. Another lab can import its settings only. |

The unit ID, scenario name and description can differ, so a copy of a scenario accepts files from the original. The file includes the session name, variable names, conditions and force values in plain text. It identifies the program by a hash and leaves out the source, so send the `.st` or `.ld.json` file as well if the recipient needs it.

The Worker checks imported settings against the compiled program with the same rules as live debugger commands. A checkpoint contains raw VM state, so the Worker encrypts and authenticates it with a key held in the lab's Durable Object storage. It rejects a checkpoint that was edited or came from elsewhere, including one whose readable settings no longer match. Deleting that storage, such as the local `.wrangler` directory, makes earlier checkpoint exports unusable. Their settings can still be imported.

### Edit, check and save

- **Structured Text** offers syntax highlighting, indentation, undo and redo, find and replace, and **Ctrl+Space** completions. **Check** shows compiler diagnostics. Values beside declarations stay out of the saved source.
- **Ladder logic** lets you select a contact or coil to edit its properties below the diagram. Use the toolbar to add rungs, contacts, comparisons, parallel branches or local relays. Use the arrows to reorder rungs and contacts. Series contacts use AND, parallel branches use OR, and **an empty branch always conducts**.
- **View generated ST** shows the exact source generated for the diagram. **Edit as Structured Text** copies that source into the ST draft if it fits the ST size limit. Saving it as ST replaces the diagram. The language tabs keep separate drafts while Studio is open. There is no automatic conversion from arbitrary ST to ladder.
- **File** starts a new program, reloads the model example, opens a local file or downloads the active draft. Use `.st` for source and `.ld.json` for a Wildcat diagram. Keep a diagram download if you plan to edit the generated ST.
- **Check** compiles and verifies a draft without running it. Unsaved changes suspend live readings for that draft. Simulation controls still affect the saved program. **Revert** discards changes. Built-ins use **Save a copy**. On a custom unit, **Save and reset** installs the program and pauses the process at tick zero for everyone. If another editor changes the unit, save a copy or reopen Studio to load their changes.
- From **New scenario** or **Edit**, select **Use ZPLC controller** and open **PLC Studio**. **Apply to scenario** returns the active draft to the form. Save the form to install it. Clear the checkbox to use the native model controller.

### Supported ladder operations

Each diagram has 1–24 rungs with one coil per rung, up to 4 branches per rung, 8 contacts per branch, 80 contacts total and 32 local BOOL relays. Rungs execute top to bottom. Pin names use underscores in place of dots. The [diagram format](src/ladder.ts) also supports a single-line comment of up to 96 characters per rung.

| Element | Operations | Operands |
| --- | --- | --- |
| Bit contact | `NO`, `NC`, `RISING`, `FALLING` | Boolean pin, relay or block's `.Q` |
| Comparison | `=`, `<>`, `<`, `>`, `<=`, `>=` | Numeric pin, timer `.ET` or counter `.CV` compared with another numeric value or a nonnegative integer |
| Coil | `OUT`, `NOT`, `SET`, `RESET` | Output pin or relay |
| Timer | `TON`, `TOF`, `TP` | Named instance and preset of 0–86,400,000 ms, evaluated once per simulated second |
| Counter | `CTU`, `CTD` | Named instance, preset of 1–32,767 and a reset or load signal |

## Program a controller with ZPLC

Select **Cold storage** (unit 4) and **Duplicate**. The editor opens with **Use ZPLC controller** selected and a working Structured Text program. Expand **Controller I/O map** to see the pins. On a new scenario, selecting the same checkbox loads an example for the chosen model. Clear the checkbox to use the built-in TypeScript controller.

Try replacing the cold room program with this two-second startup delay. Keep the default starting values.

```iecst
PROGRAM Main
VAR
  enabled AT %IX0.0 : BOOL;
  compressor AT %QX0.0 : BOOL;
  delay : TON;
END_VAR
delay(IN := enabled, PT := T#2s);
compressor := delay.Q;
END_PROGRAM
```

Choose **Create scenario**, then **Step** three times. The timer starts on the first scan at simulated time zero. The room warms from 12 °C to 13 °C and then 14 °C. On the third scan the compressor starts and the room cools to 12 °C. Read discrete input 0 and input register 0 on the new Modbus unit to see the same results. Turning off coil 0 resets the timer on the next scan. This example runs continuously once the delay expires. Use **Restore example** in the editor to return to thermostat control.

### How a scan works

The Worker samples all named points before each process update. A coil or discrete input becomes a `BOOL` starting at `%IX0.0`. Unsigned register values become `UINT` words starting at `%IW1`. Word 0 is reserved for the input bits. The [pin assignments](src/controllers.ts) follow point names even when their Modbus addresses move. Previous discrete inputs provide feedback. The program sets the following commands, then the process model updates the measurements, alarms and history.

| Model | %QX0.0 | %QX0.1 | %QX0.2 | Process behavior |
| --- | --- | --- | --- | --- |
| Dam | Open gate 1 | Open gate 2 | Open gate 3 | Each open gate releases water at its configured rate. |
| Cold storage | Run compressor | | | The door and ambient temperature determine heat gain. |
| Bottling line | Open valve | Advance conveyor | | Filling stops at the target. The conveyor replaces a full bottle. |

Your program decides how to use the controls, including enable and manual override. Only the listed output bits actuate the simulation. Other output addresses remain internal to the PLC. Unassigned input addresses read zero apart from ZPLC system registers. Each scan sees a fixed simulated time. The task ID and cycle execution time are zero. **This is a simulation without real-time scheduling or access to physical devices.**

### Saving, pausing and recovering

- Save one Structured Text `PROGRAM` of up to 8,192 characters or a ladder diagram. The Worker validates diagrams and generates ST, compiles the source with the bundled ZPLC compiler and verifies the resulting bytecode with ZPLC's Wasm loader before replacing a definition. Compiler errors leave the previous version running. Bytecode uploads are unsupported.
- One [Wasm core](src/zplc.ts) per Worker isolate runs synchronous scans. Each unit has its own saved output, working and retained memory. These survive pauses, renames and Worker restarts. **Reset** clears all three regions, including `RETAIN`. Program edits reset the unit and its history. Duplicating a scenario copies its source and starting values.
- A scan has a watchdog budget of 4,096 instruction units. Some string operations cost extra. A runtime fault pauses only that unit. The HMI shows the error, and the last successful measurements and controller memory remain intact. Reset the unit or fix the program to continue.
- The monitor uses ZPLC's debug map and each unit's saved or interrupted scan. It supports scalar values, timers, counters, indexed arrays and direct structure fields. Values appear as a dash before the first scan or when the layout is unavailable. Nested fields may be omitted. The watch list is capped at 512 entries and a combined budget of 32,768 for names, types and string storage.
- The checked-in [ZPLC 2.0.1 build and MIT license](vendor/zplc/README.md) include instructions for rebuilding from the pinned source or a local fork. Changing the compiler or runtime resets ZPLC checkpoints on next load. If an upgrade rejects saved code, the HMI keeps the definition editable and Modbus returns device failure 0x04 for that unit until repaired.

## Run a simulation

Built-in units run one tick on first access. Custom units start paused. A tick represents one second. **Pause** freezes the process and still accepts control changes. **Step** advances a paused unit by one second unless a breakpoint, watchpoint or fault interrupts the scan. **Reset** clears history and active debugging settings and restores the saved starting values at tick zero, including the original controls. These actions affect everyone connected to that unit.

The Worker advances the clock on access and checkpoints changes. It retains the last two minutes of primary measurements and does no background work while idle. After more than five minutes without a request, the next request simulates five minutes and discards excess idle time. A paused unit stays paused across reconnects and restarts.

## Modbus/TCP

The Worker accepts function codes 01–04 (read), 05/06 (single writes) and 15/16 (multiple writes). Addresses are zero-based, bits pack least-significant bit first, and registers are unsigned 16-bit words. Inputs are read-only. Each request selects its unit, even on a shared connection. Unknown units return exception 0x0B. There is no broadcast or device identification support.

The [original dam map](../README.md#modbus-map) applies to units 1–3. The Worker loads the device tables, addresses and defaults from [config.yaml](../config.yaml) when bundled. The Python server settings do not configure Wrangler. With the Python dependencies installed, run `python -m simulator.hmi --web` from the repository root to view unit 1 through the original HMI.

The other models use these consecutive addresses, starting at zero in each cell.

| Table | Cold storage | Bottling line |
| --- | --- | --- |
| Coils | `enabled`, `door_open` | `enabled`, `hold_conveyor` |
| Discrete inputs | `compressor`, `high_temperature` | `filling`, `bottle_full` |
| Holding registers | `setpoint`, `deadband`, `alarm_level` (°C) | `target_ml`, `flow_ml_s` |
| Input registers | `temperature`, `ambient` (°C) | `volume` (mL), `bottles` |

## Add a built-in scenario with YAML

To ship another built-in preset, append an entry with a free unit ID from 1 to 247 to [scenarios.yaml](scenarios.yaml). Check the HMI for occupied IDs first. A YAML preset takes priority over any web scenario at its ID. Removing that preset makes the stored web scenario available again. For example, this cold room alternates between two ambient temperatures every minute.

```yaml
- unit: 100
  model: cooler
  name: Loading dock
  description: The air outside the cold room warms up during deliveries.
  initial: { temperature: 6, setpoint: 3 }
  cycle:
    point: ambient
    phases:
      - { seconds: 60, value: 14 }
      - { seconds: 60, value: 26 }
```

- Pick `dam`, `cooler` or `filler`. Optional `initial` entries refer to point names in the register map. Use 0 or 1 for bits. The model recalculates its outputs on each tick.
- An optional repeating `cycle` controls `surge_rate` for a dam or `ambient` for a cooler. The first phase supplies the starting value. Each phase lasts a positive whole number of simulated seconds. At a boundary the register shows the value for the next tick.
- Add `controller: zplc` to use the model's example, as unit 4 does. For custom logic use a YAML `program: |` block with indented Structured Text or a `ladder` object containing the `locals` and `rungs` from a downloaded diagram. Omit these fields for the built-in TypeScript controller.
- Run `npm test` after editing and restart Wrangler or redeploy. Changing a unit's model, layout, starting values or cycle resets its saved state on first use. To implement a new process, define a model in [models.ts](src/models.ts), register it in [loadModels](src/scenarios.ts) and add it to the [editor's model selector](public/index.html). The HMI builds its controls and register map from the model's points.

## HTTP interface

| Request | Result |
| --- | --- |
| `GET /api/models` | Model IDs, points, defaults, cycle inputs and a `zplc` object with `program`, `ladder`, `inputs` and `outputs` |
| `POST /api/check` | Validates `{model, program}` or `{model, ladder}` and returns `program`, `codeSize`, `warnings` and `debug` declarations without saving or running the draft |
| `GET /api/units` | Saved definitions, point maps and revisions for custom units |
| `POST /api/units` | Creates a custom unit and returns its definition with status 201 |
| `PUT /api/units/{id}` | Replaces a custom definition at its existing unit ID |
| `DELETE /api/units/{id}` | Removes a custom unit and its state, returning 204 |
| `GET /api/units/{id}` | Live tables, elapsed ticks, pause status, history, optional phase and any ZPLC `fault`. A program that cannot load returns `unavailable: true`, its fault, pause status and revision. |
| `POST /api/units/{id}` | Applies a live control and returns an updated snapshot |

Send definitions as JSON with `unit`, `model`, `name` and optional `description`, `initial`, `cycle` and controller logic. The `initial` and `cycle` fields use the YAML structure. Send `program` as a Structured Text string or `ladder` as a diagram object to enable ZPLC. Saved ladder definitions include the generated `program`. A compilation error returns 400 with a diagnostic. Names may contain up to 80 characters and descriptions up to 500. A duplicate unit returns 409. For updates and deletes, send the latest definition's `revision` in the `If-Match` header. Missing or stale revisions return 428 or 412 respectively. The HMI includes this header for custom live controls as well.

Append `?debug=1` to a unit's live GET or POST to request the latest ZPLC scan. The optional `debug` object includes `variables` and `truncated`. Each variable has a name, type, memory area, value and, when available, address and declaration line. Unavailable values are `null` and 64-bit integers use decimal strings. For ladder programs, `debug.power` is `null` before the first scan and then contains one entry per completed rung. Each entry records power after each contact in `branches`, power entering the coil in `energized` and the resulting `output`.

Live actions include `{"action":"pause"}`, `{"action":"step"}`, `{"action":"resume"}`, `{"action":"reset"}` and `{"action":"write","table":"holding_registers","addr":0,"value":500}`. The live HMI can write named coils and holding registers only.

Saved ZPLC units list one-based ST lines or ladder rungs in `debug.breakable` and `debug.breakpoints`. Each entry in `debug.conditions` includes its `position` and the saved condition. A comparison has `name`, `op` and either a typed `value` or an `other` variable name. A group has `op` set to `AND` or `OR` and a `conditions` array of at least two comparisons or groups. The limits are available in `debug.conditionLimits.comparisons` and `debug.conditionLimits.depth`. The `watchable`, `watchpoints` and `forceable` arrays contain variable names. Each entry in `forces` has a `name`, typed `value` and `pending` flag.

At a conditional stop, `debug.condition` records the full matching expression and its position. At a watchpoint stop, `debug.changes` contains each affected `{name, before, after}` and `debug.changedBy` identifies a program write (`write`), scan start including input sampling and forces (`sample`), or a force change on resume (`force`). The optional `stoppedAt` identifies the paused source position, including the writing line or rung after a store. A scan-start stop has no source position. Ordinary snapshots include only a `debugging` summary with active counts and the applicable `stoppedAt` and `changedBy` fields. POST these actions to `/api/units/{id}?debug=1` using the current custom unit's `If-Match` revision.

| JSON body | Effect |
| --- | --- |
| `{"action":"breakpoint","position":2,"enabled":true}` | Set or replace the breakpoint at position 2 with an unconditional one. Use false to remove it. |
| `{"action":"breakpoint","position":2,"enabled":true,"condition":{"name":"demand.Q","op":"=","value":true}}` | Pause before rung 2 when the timer output is TRUE. |
| `{"action":"breakpoint","position":1,"enabled":true,"condition":{"name":"temperature","op":">","other":"setpoint"}}` | Compare two live variables before rung 1. |
| `{"action":"watchpoint","name":"demand.Q","enabled":true}` | Pause on any change to this value. Use false to remove the watchpoint. |
| `{"action":"clearBreakpoints"}` | Remove all line and rung breakpoints and their conditions. |
| `{"action":"clearWatchpoints"}` | Remove all variable watchpoints. |
| `{"action":"next"}` | Advance a paused unit to the next line or rung, or to scan completion. |
| `{"action":"force","name":"demand.Q","value":true}` | Add or replace a force. Use JSON booleans for BOOL and decimal strings for exact 64-bit integers. |
| `{"action":"release","name":"demand.Q"}` | Release one variable. |
| `{"action":"releaseAll"}` | Release all forces. |
| `{"action":"saveSession","name":"Startup","pins":["demand.Q","demand.ET"]}` | Save the current state. Supply an existing session ID in `replaceId` to update it. Omitted `pins` defaults to an empty list. |
| `{"action":"restoreSession","id":"…","mode":"settings"}` | Restore settings and pause. Use `"mode":"checkpoint"` to also restore the simulation. Only this response includes `debug.restoredPins`. |
| `{"action":"deleteSession","id":"…"}` | Delete one saved session. |
| `{"action":"exportSession","id":"…","mode":"settings"}` | Return a session file instead of a snapshot. Use `"mode":"checkpoint"` to include the encrypted checkpoint. |
| `{"action":"importSession","name":"Startup","mode":"settings","file":{…}}` | Add a save from an exported file. Use `"mode":"checkpoint"` for a file with a checkpoint from this lab. Invalid files return 400. A different program, a name in use or a full session list returns 409. |

`debug.sessions` lists saves newest first, with an opaque `id`, `name`, `savedAt` in Unix milliseconds, optional stop information, `fault`, `compatible` and `checkpoint` flags, counts of breakpoints, watchpoints and pins, and the saved forces. `debug.sessionLimit` gives the per-unit limit. `savedAt` is the import time for an imported session. `checkpoint` is false for an import with settings only, which also has no `ticks`. Execution images leave the Worker only inside an encrypted export. Updating a session issues a new ID. If another client changed or deleted the selected session, the Worker returns 409. Fetch the list again and review the new settings before retrying.

The cold room example with nested conditions uses this request body.

```json
{
  "action": "breakpoint",
  "position": 1,
  "enabled": true,
  "condition": {
    "op": "AND",
    "conditions": [
      { "name": "enabled", "op": "=", "value": true },
      {
        "op": "OR",
        "conditions": [
          { "name": "temperature", "op": ">", "other": "setpoint" },
          { "name": "door_open", "op": "=", "value": true }
        ]
      }
    ]
  }
}
```

## Deploy

Local development uses Cloudflare's [inbound TCP handler](https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/) without a Cloudflare account. Public TCP ingress uses a separate [Spectrum application with a Worker origin](https://developers.cloudflare.com/spectrum/how-to/route-traffic-to-a-worker/) in public beta. Check the current plan requirements and pricing. You need an authoritative Cloudflare zone in the same account as the Worker. Pro and Business support one TCP application with a Worker origin per zone. Enterprise needs the Spectrum add-on.

1. Review the Worker name and `CLIENT_IPS` in [wrangler.jsonc](wrangler.jsonc). Both protocols default to loopback access only. For a deployment, specify the lab's exact client egress IPs as a comma-separated list. The Worker compares the TCP peer IP from Spectrum and the HTTP `CF-Connecting-IP` header against that list. Missing or unlisted addresses are denied. All allowed clients can operate all units. Plain Modbus/TCP provides no authentication or encryption. Keep this simulator isolated from operational systems.
2. In this directory, use `npm run deploy -- --dry-run` to check the bundle. Once authenticated with Wrangler, `npm run deploy` installs the Worker, assets and Durable Object migration. The checked-in configuration disables workers.dev and preview URLs.
3. For the HMI and API, configure a separate HTTPS custom domain or route on the Worker. Protect it with Cloudflare Access where appropriate. An HTTP route does not expose the TCP handler.
4. To admit visitors from any address, set a shared password with `wrangler secret put DEMO_PASSWORD`. Browsers then prompt for it and accept any username. Addresses in `CLIENT_IPS` skip the prompt. Everyone with the password can edit, reset and delete the shared custom scenarios. The password protects the HMI and API only. TCP clients must still be listed in `CLIENT_IPS`.
5. For TCP, create a Spectrum TCP application with the deployed Worker as origin. Choose a hostname and one edge port such as 5020. Use pass-through for plain Modbus bytes, with edge TLS termination off. The `connect` entry in Wrangler configures only the local development listener.

Each TCP request uses a Durable Object RPC. Long-lived clients should reconnect when a socket closes, including at [Worker invocation limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests). A continuously viewed unit normally checkpoints once per second, plus control changes. Review [Durable Objects usage and pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) before running many units continuously.

### Demo site

The `demo` environment in [wrangler.jsonc](wrangler.jsonc) serves the HMI and API at [plc.gmac.io](https://plc.gmac.io). It has its own Worker and storage. It uses a Worker route on the zone's proxied wildcard DNS record, so there is no separate DNS record to create. No client IPs are listed, so every visitor needs the password. The site has no Modbus/TCP endpoint because Spectrum needs a paid plan for the zone. Run the Worker locally to connect a Modbus client.

```bash
export CLOUDFLARE_ACCOUNT_ID=… # The account that owns the zone
npx wrangler secret put DEMO_PASSWORD --env demo
npm run deploy:demo
```

## Verify

Run `npm run check` and `npm test` here. For the loopback integration tests, stop the local server and run these commands from the repository root on macOS or Linux with Python 3.12+.

```sh
python -m pip install -r requirements.txt
python -m worker.test.smoke -v
```

The tests use temporary Wrangler storage on ports 8787 and 5020. They compare all named dam points with the Python PLC over 40 ticks, verify unit isolation and shared HTTP/TCP controls, and restart the Worker to check persistence of both process and ZPLC state. Run the editor tests to exercise desktop and phone layouts, ST and ladder editing, live monitoring, file round trips, faults, simultaneous edits and Modbus readback in Chromium.

```sh
python -m pip install playwright==1.65.3
python -m playwright install --only-shell chromium
python -m worker.test.editor -v
```
