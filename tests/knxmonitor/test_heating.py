"""Synthetic metadata and history tests; no credentials or bus access."""
import json
import sqlite3

from knxmonitor.diagnostics import History
from knxmonitor.heating import heating_evidence


def test_shared_address_retains_each_source_and_migrates_old_history(tmp_path):
    path = str(tmp_path / 'legacy.sqlite3')
    connection = sqlite3.connect(path)
    connection.execute('CREATE TABLE events (id INTEGER PRIMARY KEY, address TEXT, received TEXT, payload TEXT)')
    connection.execute('CREATE TABLE latest (address TEXT PRIMARY KEY, received TEXT, payload TEXT)')
    for source, value in [('8.1.1', 20), ('8.1.2', 80)]:
        message = {'destination': '4/0/1', 'deviceid': source, 'value': value, 'knx_message_type': 'GROUP_RESPONSE'}
        payload = json.dumps(message)
        connection.execute('INSERT INTO events(address, received, payload) VALUES (?, ?, ?)', ('4/0/1', '2026-01-01T00:00:00+00:00', payload))
        connection.execute('INSERT OR REPLACE INTO latest VALUES (?, ?, ?)', ('4/0/1', '2026-01-01T00:00:00+00:00', payload))
    connection.commit()
    connection.close()
    history = History(path, limit=1)
    history.record({'destination': '4/0/1', 'deviceid': '8.1.1', 'value': None, 'knx_message_type': 'GROUP_READ'})
    history.close()
    history = History(path, limit=1)
    sources = history.snapshot(['4/0/1'])['latest_by_source']['4/0/1']
    assert sources['8.1.1']['message']['value'] == 20
    assert sources['8.1.2']['message']['value'] == 80
    history.record({'destination': '4/0/1', 'deviceid': '8.1.1', 'value': 0, 'knx_message_type': 'GROUP_WRITE'})
    sources = history.snapshot(['4/0/1'])['latest_by_source']['4/0/1']
    assert sources['8.1.1']['message']['value'] == 0
    assert sources['8.1.2']['message']['value'] == 80
    history.close()


def test_metadata_roles_do_not_substitute_other_device_values():
    project = {
        'locations': {'North': {'identifier': 'north', 'devices': ['8.1.1']},
                      'South': {'identifier': 'south', 'devices': ['8.1.2']}},
        'devices': {'8.1.1': {'name': 'Valve A'}, '8.1.2': {'name': 'Valve B'}},
        'communication_objects': {
            source: {'device_address': source, 'text': 'Actual position', 'flags': {'read': True},
                     'group_address_links': ['4/0/1']} for source in ['8.1.1', '8.1.2']
        },
    }
    observation = {'received': '2026-01-01T00:00:00+00:00', 'message': {'deviceid': '8.1.2', 'value': 80}}
    snapshot = {'latest_by_source': {'4/0/1': {'8.1.2': observation}}}
    evidence = heating_evidence(project, {'8.1.1'}, snapshot)
    signal = evidence['devices'][0]['signals'][0]
    assert signal['role'] == 'valve_position'
    assert signal['observations'] == []
    assert signal['other_sources'] == ['8.1.2']
    assert signal['shared_addresses'] == ['4/0/1']
    both = heating_evidence(project, {'8.1.1', '8.1.2'}, snapshot)
    assert len(both['devices']) == 2
    assert both['devices'][1]['signals'][0]['observations'][0]['message']['value'] == 80


def test_window_gap_is_configuration_evidence_not_live_fault():
    project = {'communication_objects': {'output': {
        'device_address': '8.2.3', 'text': 'Temperature control, heating, control value continuous',
        'group_address_links': ['6/0/1'], 'flags': {'read': True},
    }}}
    evidence = heating_evidence(project, {'8.2.3'}, {})
    assert evidence['devices'][0]['signals'][0]['role'] == 'heating_demand'
    assert 'cannot be verified' in evidence['devices'][0]['notes'][0]
    assert evidence['devices'][0]['signals'][0]['observations'] == []


def test_input_only_objects_do_not_claim_observed_stored_state():
    obj = {'device_address': '8.2.3', 'text': 'Calculator temperature value input',
           'group_address_links': ['6/0/1'], 'flags': {'write': True, 'read': False, 'transmit': False}}
    project = {'communication_objects': {'input': obj}}
    snapshot = {'latest_by_source': {'6/0/1': {'8.2.3': {'received': '2026-01-01', 'message': {'value': 20}}}}}
    signal = heating_evidence(project, {'8.2.3'}, snapshot)['devices'][0]['signals'][0]
    assert signal['observations'] == []
    assert 'does not expose' in signal['observation_note']


def test_topic_classification_is_based_on_metadata_not_addresses():
    from knxmonitor.heating import classify_signal
    assert classify_signal({'text': 'CO2 value sensor'}, 'climate') == 'co2'
    assert classify_signal({'text': 'Humidity value sensor'}, 'climate') == 'humidity'
    assert classify_signal({'text': 'Brightness sensor'}, 'lighting') == 'brightness'
    assert classify_signal({'text': 'Presence detector status'}, 'lighting') == 'presence'
    assert classify_signal({'text': 'Switching status'}, 'lighting', 'Office lights') == 'light_feedback'
    assert classify_signal({'text': 'Switching status'}, 'lighting', 'Radiator') is None
    assert classify_signal({'text': 'Temperature control heating'}, 'lighting', 'Room lights') is None
    assert classify_signal({'text': 'CO2 value sensor'}, 'heating') is None


def test_focused_history_filters_before_event_limit_and_keeps_latest_values(tmp_path):
    history = History(str(tmp_path / 'focused.sqlite3'))
    history.record({'destination':'1/0/1','deviceid':'1.1.1','value':20,'knx_message_type':'GROUP_WRITE'})
    for value in range(210):
        history.record({'destination':'1/0/2','deviceid':'1.1.2','value':value,'knx_message_type':'GROUP_WRITE'})
    snapshot = history.snapshot(['1/0/1','1/0/2'], ['1/0/1'])
    assert len(snapshot['events']) == 1
    assert snapshot['events'][0]['message']['destination'] == '1/0/1'
    assert snapshot['latest_by_source']['1/0/2']['1.1.2']['message']['value'] == 209
    history.close()
