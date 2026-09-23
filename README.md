# knx2mqtt
Small python package to get to learn working with KNX from "outside" using the same library that Home Assistant is using.

TODO
- [x] Listen to the KNX bus via KNX TCP/IP Secure router
- [x] Get the right datatypes
- [x] Publish data to MQTT broker
- [x] Get config and options into a file
- [x] Run the daemon in a docker container - now supports `docker compose up`
- [ ] Write to the KNX bus to make a change in a device, e.g. turn on/off the light
- [ ] Get command from MQTT broker and pass it on to KNX device

# Usage
Developing with uv (https://astral.sh/blog/uv)
- sync packages with uv
- run `uv run knx2mqtt --help` to get info.
- KNX IP Secure is enabled by default; set `Secure = false` in the config to use a non-secure tunnel (still requires `KNX_KEYS_PW` for opening the KNX project).
- In the terminal export env vars `KNX_KEYS_PW` with the KNX project password when connecting to a secure gateway.
- Run
  - Standalone: `uv run knx2mqtt --config=[path to config file]`.
  - With Docker and incl. MQTT broker: `docker compose up`

# KNX monitor UI
- A lightweight FastAPI + WebSocket UI streams KNX messages from MQTT. Run locally with `uv run knxmonitor --mqtt-broker <broker-host> --mqtt-main-topic knx --port 8000` (env vars `KNXMONITOR_MQTT_BROKER`, `KNXMONITOR_MQTT_PORT`, `KNXMONITOR_MQTT_MAIN_TOPIC`, `KNXMONITOR_PORT` supported).
- Docker: `docker compose up knxmonitor` (service listens on port 8000 and depends on the `mqtt` service in the same compose file).
- Features: live table with pause/clear, filter by address/device, reconnect logic, retains a small rolling buffer so late clients get a snapshot.

## Room troubleshooting

The **Room troubleshooting** panel provides a searchable ETS location tree. Select
a building, floor, room, or combination of branches. Selecting a parent includes
all descendants and its own assignments; partially selected branches show a mixed
checkbox. Expand/collapse controls and search leave the selection unchanged. It
uses explicit device/object/group-address links and location functions from the
loaded project, including participants outside the selected room (such as shared
actuators). It does not expand into unrelated channels of those shared devices.
If ETS has no location assignments, enter known project group addresses explicitly.

- Expand **Advanced: project connections** to inspect participants and object
  flags. The investigation timeline shows source devices, changes and timestamps.
- **Read selected room values** sends group reads only where the project identifies
  a communication-enabled, readable object with that sending address. It never
  writes values or changes setpoints. Other addresses remain observable passively.
- A response observed after a request is evidence, not a correlated transaction:
  KNX group responses have no request identifier. No response within 10 seconds
  is inconclusive, and read requests never replace the latest decoded value.
- The view refreshes every three seconds. The timeline shows the newest 200
  telegrams for the selection. SQLite retains the newest 100,000 telegrams overall
  and the last decoded write/response for each observed address independently.
  Old values remain labelled with their age; silence does not establish a fault.

Set `KNXMONITOR_HISTORY_PATH` to change the database path (default:
`data/knxmonitor.sqlite3`). Docker Compose uses a named volume to survive container
replacement. History starts when this version of the monitor runs; it cannot
recover earlier telegrams. Run one monitor process per database.

For heating investigations, follow the configured window input, controller
setpoint/mode/block objects, heating demand and actuator feedback. Compare the
source and event times around the failure. Object labels and links are evidence
of configuration, not proof of boolean polarity, physical wiring, valve movement,
or heat flow. This version does not infer heating faults, read device management
properties, or compare downloaded device programming with the ETS export.
Ensure the daemon's room filters include every required address; omitted telegrams
cannot appear in the monitor.

Broad selections can be observed, but a single read request is limited to 500
readable addresses; choose a smaller branch if needed.

The implementation uses `xknxproject` for ETS parsing and XKNX for existing bus
observation and group reads. Device-management interrogation is deferred. Any
future departure from XKNX should be discussed before implementation.

Offline validation: `uv run pytest` and
`node --test tests/knxmonitor/static/test_location_tree.mjs`. Tests use synthetic project data and fake
MQTT interactions; no KNX credentials or live devices are needed.

### Heating evidence and source-specific values

Select any room, branch, or collection in the location tree. **Heating evidence**
shows the selected devices with suggested roles inferred from exported object
text: temperature, setpoint, controller status, demand, valve target/position,
window status, operating mode, and heating block. Expand a device to see the
original object text, address links, read/transmit flags and observations.
No room names, addresses or device IDs are built into the role rules. Unrecognised
or non-English object text may require inspecting the full connection list.

Values in the diagnostics panel are retained separately for each `(group address,
source device)`. A shared floor address can therefore show individual actuator or
sensor responses. Input-only objects do not claim an observed stored state, and
objects that share a source/address are labelled ambiguous. Objects are not
individually identified in bus telegrams. A basic setpoint must not automatically
be treated as an effective setpoint, nor a reported position as proof of heat flow.

**Read heating signals** requests only the recognised objects' readable sending
addresses, deduplicated across the selection. Shared addresses can return devices
outside the selected rooms; the heating view keeps the selected devices separate,
while the full connections view shows all observed sources. Nothing is written to
KNX. Configuration gaps (such as a controller without linked window-status
objects) are evidence gaps, not fault diagnoses. Unlinked group addresses are not
automatically assigned to rooms from their names; enter them explicitly to inspect
their traffic.

Existing databases are migrated on startup. Source-specific values are recovered
from retained telegrams and the old latest-value table where possible; readings
already discarded by the old version cannot be reconstructed. The source-specific
latest values survive history pruning and restarts.

### Communication-first overview

The monitor now uses the approved communication-first layout: location tree,
Heating / Lighting / Indoor climate tabs, key readings, a communication diagram,
and a source-specific signal table. Missing values remain unknown. Multiple
readings are listed with their source, address and age. Fresh readings from a
sensor on a heating-control device are labelled as controller sensor candidates;
this does not establish which temperature the controller actually uses. Optional
mean/median summaries include only fresh numeric readings with the same known
unit, and show the range and excluded count.

The diagram displays explicit device/group-address associations, with counts of
other connected devices. Arrows use communication, transmit/read and write/update
flags and the primary sending address; read-response-only links are identified
in tooltips. Recent source telegrams highlight links for ten seconds; receipt by
another device is not confirmed. Unknown directions are dashed.
Click a device or address to filter the table;
click a signal for original metadata, timestamps, and a read-only action. Address
filters also expose participants outside the selected locations.

For large selections, choose a focus location to inspect its graph. The table is
paginated at 50 signals. Diagrams show at most 12 devices and 18 addresses with an
explicit truncation notice; the table remains complete. The age highlight defaults
to 30 minutes and is adjustable: this is a display rule, not a fault threshold.
The raw monitor and project connections remain available in expandable panels.

Choose **Follow this path** on a device, address or signal to focus the diagram,
table and timeline on its links plus one-hop context within the selected locations.
History is filtered before the 200-event limit; the timeline displays up to 100
events with source-specific value changes, elapsed times and expandable details.
It can be paused or restricted to a time window. Event order does not prove
causality. Shared addresses may include telegrams from outside the selection.

Read attempts made in this browser session show publication status and observed
source/address responses. After ten seconds, configured responses not observed
are listed as inconclusive evidence, not device faults. These read-attempt notes
are session-only; received telegrams remain in the retained history.

Topic roles are heuristic suggestions from object text and, for generic lighting
objects, linked address names. They are not a substitute for verified device
parameters and may miss vendor-specific or differently named functions.
