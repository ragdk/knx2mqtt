"""Offline diagnostics tests; no broker, KNX gateway, or credentials required."""
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from knxmonitor.diagnostics import History, connections, room_catalog, room_tree
from knxmonitor.main import Settings, create_app


@pytest.fixture
def project():
    return {
        "locations": {"Floor": {"spaces": {
            "Office": {"identifier": "room-1", "devices": ["1.1.1"], "functions": ["heat"]},
        }}},
        "functions": {"heat": {"group_addresses": {"valve": {"address": "1/0/2"}}}},
        "devices": {"1.1.1": {"name": "Room PIR"}, "1.1.9": {"name": "Shared actuator"}},
        "group_addresses": {"1/0/1": {"name": "Window"}, "1/0/2": {"name": "Demand"}},
        "communication_objects": {
            "pir": {"device_address": "1.1.1", "group_address_links": ["1/0/1"], "flags": {"read": True, "communication": True}},
            "actuator": {"device_address": "1.1.9", "group_address_links": ["1/0/2", "1/0/1"], "flags": {"read": True, "communication": True}},
        },
    }


def test_explicit_rooms_include_function_addresses_and_external_participants(project):
    rooms = room_catalog(project)
    assert rooms[0]["id"] == "Floor"
    assert rooms[1]["id"] == "room-1"
    assert rooms[0]["destinations"] == ["1/0/1", "1/0/2"]
    linked = connections(project, rooms[0]["destinations"])
    assert {participant["device"] for participant in linked[0]["participants"]} == {"1.1.1", "1.1.9"}
    assert linked[0]["readability"] == "readable"
    project["communication_objects"]["pir"]["flags"]["read"] = False
    assert connections(project, ["1/0/1"])[0]["readability"] == "not_configured"


def test_duplicate_room_names_have_distinct_ids(project):
    project["locations"]["Other floor"] = {"spaces": {"Office": {"identifier": "room-2", "devices": ["1.1.9"]}}}
    assert {room["id"] for room in room_catalog(project)} == {"Floor", "Other floor", "room-1", "room-2"}


def test_history_survives_restart_and_reads_do_not_replace_values(tmp_path):
    path = str(tmp_path / "history.sqlite3")
    history = History(path, limit=2)
    message = {"destination": "1/0/1", "deviceid": "1.1.1", "knx_message_type": "GROUP_RESPONSE", "value": False}
    history.record(message)
    history.record({**message, "knx_message_type": "GROUP_READ", "value": None})
    history.record({**message, "knx_message_type": "GROUP_WRITE", "value": None})
    history.close()
    history = History(path, limit=2)
    result = history.snapshot(["1/0/1"])
    assert result["latest"]["1/0/1"]["message"]["value"] is False
    assert len(result["events"]) == 2
    assert history.snapshot(["1/0/2"]) == {"latest": {}, "latest_by_source": {}, "events": []}
    history.close()


def test_diagnostic_api_restricts_reads_to_project_responders(project, tmp_path, monkeypatch):
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.start", lambda self: None)
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.stop", lambda self: None)
    app = create_app(Settings(history_path=str(tmp_path / "history.sqlite3")))
    runtime = app.state.runtime
    runtime.project_index = SimpleNamespace(project=project)
    calls = []
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.request_group_reads", lambda self, addresses: calls.append(addresses))
    project["communication_objects"]["pir"]["flags"]["read"] = False
    with TestClient(app) as client:
        response = client.post('/api/diagnostics/read', json={"rooms": ["room-1"]})
        assert response.status_code == 200
        assert calls == [["1/0/2"]]
        assert response.json()["skipped"] == 1
        assert client.post('/api/diagnostics', json={"rooms": ["missing"]}).status_code == 400
        assert client.post('/api/diagnostics', json={"destinations": ["31/7/255"]}).status_code == 400
        assert len(client.post('/api/diagnostics', json={"rooms": ["room-1"]}).json()["connections"]) == 2
        runtime.project_index = None
        assert client.get('/api/rooms').status_code == 503


def test_room_evidence_includes_external_device_on_shared_address(project, tmp_path, monkeypatch):
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.start", lambda self: None)
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.stop", lambda self: None)
    project["locations"]["Other floor"] = {"spaces": {
        "Plant room": {"identifier": "plant", "devices": ["1.1.9"]},
    }}
    project["communication_objects"]["actuator"]["name"] = "Motor group target position"
    project["communication_objects"]["actuator"]["text"] = "Sets the target position"
    project["communication_objects"]["unrelated"] = {
        "device_address": "1.1.9", "group_address_links": ["2/0/1"],
        "text": "Unrelated temperature value", "flags": {"read": True, "communication": True},
    }
    project["group_addresses"]["2/0/1"] = {"name": "Other room temperature"}
    app = create_app(Settings(history_path=str(tmp_path / "external.sqlite3")))
    app.state.runtime.project_index = SimpleNamespace(project=project)
    with TestClient(app) as client:
        client.portal.call(app.state.runtime.history.record, {
            "destination": "1/0/1", "deviceid": "1.1.9", "value": 25,
            "unit": "%", "knx_message_type": "GROUP_RESPONSE",
        })
        response = client.post('/api/diagnostics', json={"rooms": ["room-1"], "include_descendants": False})
        assert response.status_code == 200
        evidence = response.json()["evidence"]
        external = next(device for device in evidence["devices"] if device["device"] == "1.1.9")
        assert external["external"] is True
        assert external["locations"] == ["Other floor / Plant room"]
        assert external["related_locations"] == ["Floor / Office"]
        assert {address for signal in external["signals"] for address in signal["addresses"]} == {"1/0/1", "1/0/2"}
        assert next(signal for signal in external["signals"] if "1/0/1" in signal["addresses"])["observations"][0]["message"]["value"] == 25


def test_floor_wide_address_does_not_promote_all_devices_into_room(project, tmp_path, monkeypatch):
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.start", lambda self: None)
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.stop", lambda self: None)
    for index in range(4):
        device = f"1.1.{20 + index}"
        project["devices"][device] = {"name": f"Other room {index}"}
        project["communication_objects"][f"other-{index}"] = {
            "device_address": device, "group_address_links": ["1/0/1"],
            "text": "Floor-wide window control", "flags": {"communication": True},
        }
    app = create_app(Settings(history_path=str(tmp_path / "floor-wide.sqlite3")))
    app.state.runtime.project_index = SimpleNamespace(project=project)
    with TestClient(app) as client:
        result = client.post('/api/diagnostics', json={"rooms": ["room-1"]}).json()
        assert {device["device"] for device in result["evidence"]["devices"]} == {"1.1.9"}
        external = next(device for device in result["evidence"]["devices"] if device["device"] == "1.1.9")
        assert {address for signal in external["signals"] for address in signal["addresses"]} == {"1/0/2"}
        assert len(next(item for item in result["connections"] if item["address"] == "1/0/1")["participants"]) == 6


def test_mqtt_publish_failure_is_reported():
    from knxmonitor.mqtt_client import MonitorMQTTClient
    import paho.mqtt.client as mqtt

    client = object.__new__(MonitorMQTTClient)
    client.cmd_topic = "knx/cmd"
    client.client = SimpleNamespace(publish=lambda *args: SimpleNamespace(rc=mqtt.MQTT_ERR_NO_CONN))
    with pytest.raises(ConnectionError, match="broker connectivity"):
        client.request_group_reads(["1/0/1"])


def test_tree_preserves_empty_parents_direct_assignments_and_shared_addresses(project):
    project["locations"]["Floor"]["devices"] = ["1.1.9"]
    project["locations"]["Floor"]["spaces"]["Empty"] = {"identifier": "empty"}
    branch = room_tree(project)[0]
    assert branch["label"] == "Floor"
    assert branch["direct_devices"] == ["1.1.9"]
    assert branch["devices"] == ["1.1.1", "1.1.9"]
    assert branch["destinations"] == ["1/0/1", "1/0/2"]
    assert [child["id"] for child in branch["children"]] == ["room-1", "empty"]
    assert branch["children"][1]["destinations"] == []


def test_parent_selection_and_explicit_direct_scope(project, tmp_path, monkeypatch):
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.start", lambda self: None)
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.stop", lambda self: None)
    app = create_app(Settings(history_path=str(tmp_path / "tree.sqlite3")))
    app.state.runtime.project_index = SimpleNamespace(project=project)
    with TestClient(app) as client:
        tree = client.get('/api/rooms').json()["tree"]
        assert tree[0]["children"][0]["id"] == "room-1"
        parent = client.post('/api/diagnostics', json={"rooms": ["Floor", "room-1"]})
        assert len(parent.json()["connections"]) == 2
        direct = client.post('/api/diagnostics', json={"rooms": ["Floor"], "include_descendants": False})
        assert direct.json()["connections"] == []
        child = client.post('/api/diagnostics', json={"rooms": ["room-1"], "include_descendants": False})
        assert len(child.json()["connections"]) == 2


def test_large_parent_can_be_observed_but_read_batch_is_limited(project, tmp_path, monkeypatch):
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.start", lambda self: None)
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.stop", lambda self: None)
    for index in range(501):
        address = f"2/{index // 256}/{index % 256}"
        project["group_addresses"][address] = {"name": "Test value"}
        project["communication_objects"][f"test-{index}"] = {
            "device_address": "1.1.1", "group_address_links": [address],
            "flags": {"read": True, "communication": True},
        }
    calls = []
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.request_group_reads", lambda self, addresses: calls.append(addresses))
    app = create_app(Settings(history_path=str(tmp_path / "large.sqlite3")))
    app.state.runtime.project_index = SimpleNamespace(project=project)
    with TestClient(app) as client:
        response = client.post('/api/diagnostics', json={"rooms": ["Floor"]})
        assert response.status_code == 200
        assert len(response.json()["connections"]) == 503
        assert client.post('/api/diagnostics/read', json={"rooms": ["Floor"]}).status_code == 400
        assert calls == []


def test_topic_api_uses_source_specific_history_and_validates_topic(project, tmp_path, monkeypatch):
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.start", lambda self: None)
    monkeypatch.setattr("knxmonitor.main.MonitorMQTTClient.stop", lambda self: None)
    project['communication_objects']['pir']['text'] = 'CO2 value sensor'
    project['communication_objects']['actuator']['text'] = 'Actual position'
    app = create_app(Settings(history_path=str(tmp_path / 'topics.sqlite3')))
    app.state.runtime.project_index = SimpleNamespace(project=project)
    with TestClient(app) as client:
        client.portal.call(app.state.runtime.history.record, {
            'destination':'1/0/1', 'deviceid':'1.1.1', 'value':900,
            'unit':'ppm', 'knx_message_type':'GROUP_RESPONSE',
        })
        response = client.post('/api/diagnostics', json={'rooms':['Floor'], 'topic':'climate'})
        assert response.status_code == 200
        evidence = response.json()['evidence']
        assert evidence['topic'] == 'climate'
        assert {device['device'] for device in evidence['devices']} == {'1.1.1', '1.1.9'}
        assert next(device for device in evidence['devices'] if device['device'] == '1.1.9')['external'] is True
        assert evidence['devices'][0]['signals'][0]['observations'][0]['message']['value'] == 900
        assert client.post('/api/diagnostics', json={'rooms':['Floor'], 'topic':'invalid'}).status_code == 422
