"""Project connections and durable, read-only observation history."""
import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path


def room_tree(project: dict) -> list[dict]:
    """Preserve ETS locations and aggregate each branch's explicit assignments."""
    device_addresses: dict[str, set[str]] = {}
    for obj in project.get("communication_objects", {}).values():
        device_addresses.setdefault(obj.get("device_address", ""), set()).update(
            obj.get("group_address_links", [])
        )

    def visit(spaces: dict, parents: list[str]) -> list[dict]:
        nodes = []
        for key, space in spaces.items():
            label = space.get("name") or key
            path = parents + [label]
            direct_devices = set(space.get("devices", []))
            direct_addresses: set[str] = set()
            for function_id in space.get("functions", []):
                function = project.get("functions", {}).get(function_id, {})
                direct_addresses.update(ref["address"] for ref in function.get("group_addresses", {}).values())
            for device in direct_devices:
                direct_addresses.update(device_addresses.get(device, set()))
            children = visit(space.get("spaces", {}), path)
            devices = direct_devices.union(*(set(child["devices"]) for child in children))
            addresses = direct_addresses.union(*(set(child["destinations"]) for child in children))
            nodes.append({
                "id": space.get("identifier") or "/".join(path),
                "name": " / ".join(path), "label": label, "type": space.get("type", ""),
                "devices": sorted(devices), "destinations": sorted(addresses),
                "direct_devices": sorted(direct_devices),
                "direct_destinations": sorted(direct_addresses), "children": children,
            })
        return nodes

    return visit(project.get("locations", {}), [])


def room_catalog(project: dict) -> list[dict]:
    """Flat lookup including structural parents, with their descendant scope."""
    nodes = []

    def visit(branches: list[dict]) -> None:
        for node in branches:
            nodes.append(node)
            visit(node["children"])

    visit(room_tree(project))
    return nodes


def connections(project: dict, addresses: list[str]) -> list[dict]:
    result = []
    for address in sorted(set(addresses)):
        metadata = project.get("group_addresses", {}).get(address, {})
        participants = []
        for identifier, obj in project.get("communication_objects", {}).items():
            if address not in obj.get("group_address_links", []):
                continue
            device_address = obj.get("device_address")
            device = project.get("devices", {}).get(device_address, {})
            participants.append({"id": identifier, "device": device_address,
                                 "device_name": device.get("name", ""),
                                 "name": obj.get("name", ""), "text": obj.get("text", ""),
                                 "function": obj.get("function_text", ""),
                                 "channel": obj.get("channel"), "flags": obj.get("flags", {}),
                                 "sending_address": next(iter(obj.get("group_address_links", [])), None)})
        readable = any(p["flags"].get("read") and p["flags"].get("communication")
                       and p["sending_address"] == address for p in participants)
        result.append({"address": address, "name": metadata.get("name", ""),
                       "description": metadata.get("description", ""), "dpt": metadata.get("dpt"),
                       "participants": participants,
                       "readability": "readable" if readable else "not_configured" if participants else "unknown"})
    return result


class History:
    """Bounded SQLite history. Receipt time is independent of sender clock."""

    def __init__(self, path: str, limit: int = 100000):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(path)
        self.limit = limit
        self.connection.execute("PRAGMA journal_mode=WAL")
        self.connection.execute("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, address TEXT, received TEXT, payload TEXT)")
        self.connection.execute("CREATE INDEX IF NOT EXISTS events_address ON events(address, id)")
        self.connection.execute("CREATE TABLE IF NOT EXISTS latest (address TEXT PRIMARY KEY, received TEXT, payload TEXT)")
        source_table_exists = self.connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='latest_by_source'"
        ).fetchone()
        self.connection.execute("CREATE TABLE IF NOT EXISTS latest_by_source (address TEXT, source TEXT, received TEXT, payload TEXT, PRIMARY KEY(address, source))")
        if not source_table_exists:
            # Recover source-specific state from retained data; never invent lost history.
            for address, received, payload in self.connection.execute(
                "SELECT address, received, payload FROM latest UNION ALL SELECT address, received, payload FROM events"
            ).fetchall():
                message = json.loads(payload)
                if self.is_value(message):
                    self._store_source(address, received, payload, message["deviceid"])
        self.connection.commit()

    @staticmethod
    def is_value(message: dict) -> bool:
        kind = (message.get("knx_message_type") or "").upper().replace("_", "")
        return kind in {"GROUPVALUEWRITE", "GROUPVALUERESPONSE", "GROUPWRITE", "GROUPRESPONSE"} and message.get("value") is not None

    def _store_source(self, address: str, received: str, payload: str, source: str) -> None:
        self.connection.execute(
            "INSERT INTO latest_by_source VALUES (?, ?, ?, ?) ON CONFLICT(address, source) DO UPDATE SET received=excluded.received, payload=excluded.payload WHERE excluded.received >= latest_by_source.received",
            (address, source, received, payload),
        )

    def record(self, message: dict):
        received = datetime.now(timezone.utc).isoformat()
        payload = json.dumps(message)
        address = message["destination"]
        with self.connection:
            self.connection.execute("INSERT INTO events(address, received, payload) VALUES (?, ?, ?)", (address, received, payload))
            # Requests and undecoded values are evidence, but never current state.
            if self.is_value(message):
                self._store_source(address, received, payload, message["deviceid"])
                self.connection.execute("INSERT OR REPLACE INTO latest VALUES (?, ?, ?)", (address, received, payload))
            self.connection.execute("DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?", (self.limit,))

    def snapshot(self, addresses: list[str], event_addresses: list[str] | None = None) -> dict:
        latest, events, sources = {}, [], {}
        event_scope = set(event_addresses) if event_addresses is not None else set(addresses)
        # Use per-address indexed queries to avoid SQLite parameter limits.
        for address in sorted(set(addresses)):
            row = self.connection.execute("SELECT received, payload FROM latest WHERE address=?", (address,)).fetchone()
            if row:
                latest[address] = {"received": row[0], "message": json.loads(row[1])}
            for source, received, payload in self.connection.execute(
                "SELECT source, received, payload FROM latest_by_source WHERE address=?", (address,)
            ):
                sources.setdefault(address, {})[source] = {"received": received, "message": json.loads(payload)}
            if address not in event_scope:
                continue
            for event_id, received, payload in self.connection.execute(
                "SELECT id, received, payload FROM events WHERE address=? ORDER BY id DESC LIMIT 200", (address,)
            ):
                events.append({"id": event_id, "received": received, "message": json.loads(payload)})
        return {"latest": latest, "latest_by_source": sources, "events": sorted(events, key=lambda event: event["id"], reverse=True)[:200]}

    def close(self):
        self.connection.close()
