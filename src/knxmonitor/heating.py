"""Explain heating-related project objects without assuming room-specific wiring."""
import re

from .diagnostics import room_catalog


def classify_signal(obj: dict, topic: str = "heating", context: str = "") -> str | None:
    """Suggest a role from exported object text; never infer from room/address IDs."""
    text = " ".join(str(obj.get(key, "")) for key in ("text", "function_text", "name")).lower()
    text = re.sub(r"[._-]+", " ", text)
    if topic == "climate":
        if "co2" in text or "co₂" in text:
            return "co2"
        if "humidity" in text:
            return "humidity"
        if "temperature" in text and "setpoint" not in text and "control" not in text:
            return "temperature"
        if any(term in text for term in ("ventilation", "air quality", "fan speed")):
            return "ventilation"
        return None
    if topic == "lighting":
        if any(term in text for term in ("brightness", "illumination", "lux")):
            return "brightness"
        if "presence" in text and "temperature" not in text:
            if any(term in text for term in ("lock", "block")):
                return "light_block"
            if "switching" in text:
                return "light_command"
            return "presence"
        lighting_context = any(term in (text + " " + context.lower()) for term in ("light", "dimming", "dali", "lys"))
        if lighting_context and not any(term in text for term in ("temperature", "hvac", "heating")):
            if any(term in text for term in ("status", "feedback", "actual")):
                return "light_feedback"
            if any(term in text for term in ("switch", "dimming", "setpoint", "control")):
                return "light_command"
        return None
    if "window" in text and any(word in text for word in ("temperature control", "status", "contact")):
        return "window_status"
    if "actual position" in text or "valve position" in text:
        return "valve_position"
    if "setpoint position" in text:
        return "valve_target"
    if "heating" in text and "control value" in text:
        return "heating_demand"
    if "setpoint" in text and any(word in text for word in ("temperature", "hvac", "°c", "heating")):
        return "temperature_setpoint"
    if "temperature" in text and any(word in text for word in ("value", "sensor")) and "control" not in text:
        return "temperature"
    if any(word in text for word in ("temperature control", "hvac", "heating")):
        if any(word in text for word in ("lock", "block", "disable")):
            return "heating_block"
        if any(word in text for word in ("status control", "power on/off", "control onoff")):
            return "controller_status"
        if any(word in text for word in ("operating mode", "operation mode", "hvac mode")):
            return "operating_mode"
    return None


def heating_evidence(
    project: dict, devices: set[str], snapshot: dict, topic: str = "heating",
    external_links: dict[str, set[str]] | None = None,
    related_locations: dict[str, set[str]] | None = None,
    linked_addresses: set[str] | None = None,
) -> dict:
    """Return suggested roles and source-specific observations for selected devices."""
    external_links = external_links or {}
    related_locations = related_locations or {}
    linked_addresses = linked_addresses or set()
    objects = project.get("communication_objects", {})
    locations: dict[str, list[str]] = {}
    for room in room_catalog(project):
        for device in room["direct_devices"]:
            locations.setdefault(device, []).append(room["name"])
    linked_devices: dict[str, set[str]] = {}
    for obj in objects.values():
        for address in obj.get("group_address_links", []):
            linked_devices.setdefault(address, set()).add(obj.get("device_address", ""))
    observable_objects: dict[tuple[str, str], int] = {}
    for obj in objects.values():
        flags = obj.get("flags", {})
        if flags.get("read") or flags.get("transmit"):
            for address in obj.get("group_address_links", []):
                key = (obj.get("device_address", ""), address)
                observable_objects[key] = observable_objects.get(key, 0) + 1
    signals = []
    for identifier, obj in objects.items():
        device = obj.get("device_address")
        if device not in devices:
            continue
        addresses = obj.get("group_address_links", [])
        if device in external_links:
            addresses = [address for address in addresses if address in external_links[device]]
            if not addresses:
                continue
        context = " ".join(project.get("group_addresses", {}).get(address, {}).get("name", "")
                           for address in addresses)
        role = classify_signal(obj, topic, context)
        if role is None and any(address in linked_addresses for address in addresses):
            role = "linked_signal"
        if role is None:
            continue
        sending = next(iter(obj.get("group_address_links", [])), None)
        observations = [
            {"address": address, **observation}
            for address in addresses
            if (obj.get("flags", {}).get("read") or obj.get("flags", {}).get("transmit"))
            and (observation := snapshot.get("latest_by_source", {}).get(address, {}).get(device))
        ]
        observations.sort(key=lambda observation: observation["received"], reverse=True)
        other_sources = sorted({
            source for address in addresses
            for source in snapshot.get("latest_by_source", {}).get(address, {}) if source != device
        })
        shared = [address for address in addresses if any(
            locations.get(peer, []) != locations.get(device, [])
            for peer in linked_devices.get(address, set()) if peer != device
        )]
        peers = sorted(set().union(*(linked_devices.get(address, set()) for address in addresses)) - {device})
        device_metadata = project.get("devices", {}).get(device, {})
        signals.append({
            "object_id": identifier, "device": device, "device_name": device_metadata.get("name", ""),
            "model": device_metadata.get("hardware_name", ""), "locations": locations.get(device, []),
            "role": role, "role_basis": (
                "Included from a selected group-address link; no functional role inferred"
                if role == "linked_signal" else "Suggested from exported object and group-address text"
            ),
            "name": obj.get("name", ""), "text": obj.get("text", ""),
            "function": obj.get("function_text", ""), "dpts": obj.get("dpts", []),
            "addresses": addresses, "sending_address": sending, "shared_addresses": shared,
            "flags": obj.get("flags", {}), "observations": observations, "other_sources": other_sources,
            "peer_devices": peers,
            "observation_note": (
                "Multiple objects on this device share an address; telegrams identify the device, not the individual object."
                if any(observable_objects.get((device, address), 0) > 1 for address in addresses)
                else "This project link identifies a communication path, not the device's physical state or delivery of a command."
                if role == "linked_signal"
                else "This input-only object does not expose its stored state. Traffic on the linked address does not prove receipt."
                if not (obj.get("flags", {}).get("read") or obj.get("flags", {}).get("transmit"))
                else ""
            ),
        })
    grouped = []
    for device in sorted({signal["device"] for signal in signals}):
        device_signals = [signal for signal in signals if signal["device"] == device]
        roles = {signal["role"] for signal in device_signals}
        notes = []
        if "heating_demand" in roles and "window_status" not in roles:
            notes.append("No linked window-status object found on this controller in the export. Window inhibition cannot be verified from these links.")
        for signal in device_signals:
            if signal["role"] == "window_status" and signal["flags"].get("write") and not signal["peer_devices"]:
                notes.append(f"Window input {signal['name']} has no linked object on another device. Its upstream source is unverified.")
        grouped.append({"device": device, "name": device_signals[0]["device_name"],
                        "model": device_signals[0]["model"], "locations": locations.get(device, []),
                        "external": device in external_links,
                        "related_locations": sorted(related_locations.get(device, set())),
                        "signals": device_signals, "notes": notes})
    return {"topic": topic, "devices": grouped,
            "notice": "Signal roles are suggested from project metadata. Open a signal to inspect the source and original object description."}
