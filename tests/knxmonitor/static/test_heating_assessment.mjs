import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assessHeating, defaultHeatingBindings, lastSetpointWrite} from '../../../src/knxmonitor/static/heating-assessment.mjs';

const start = Date.parse('2026-01-01T12:00:00Z');
const now = start + 5 * 60000;
const observation = (deviceid, address, value, received = start + 60000, unit = '', kind = 'GROUP_WRITE') =>
  ({address, received: new Date(received).toISOString(), message: {deviceid, destination: address, value, unit, knx_message_type: kind}});
const signal = (object_id, device, role, address, value, options = {}) => ({
  object_id, device, role, addresses: [address], sending_address: address,
  flags: {communication: true, transmit: true, read: true},
  observations: value === undefined ? [] : [observation(device, address, value, options.received, options.unit, options.kind)],
});
const demand = value => signal('demand', '1.1.43', 'heating_demand', '3/2/12', value, {unit: '%'});
const valve = value => signal('valve', '1.1.44', 'valve_position', '3/2/13', value, {unit: '%'});
const window = value => signal('window', '1.1.45', 'window_status', '3/2/14', value);
const windowLink = [{address: '3/2/14', participants: [{device: '1.1.43', flags: {communication: true, write: true}}]}];

test('a new session is undetermined and older history cannot establish current demand', () => {
  const old = demand(0);
  old.observations[0].received = new Date(start - 1000).toISOString();
  assert.equal(assessHeating({signals: [old], sessionStart: start, now}).state, 'undetermined');
  assert.equal(assessHeating({signals: [demand(0)], sessionStart: null, now}).state, 'undetermined');
  const unread = demand();
  unread.observations = [observation('1.1.43', '3/2/12', null, start + 60000, '%', 'GROUP_READ')];
  assert.equal(assessHeating({signals: [unread], sessionStart: start, now}).state, 'undetermined');
});

test('fresh demand establishes requested state, while valve disagreement stays separate', () => {
  const result = assessHeating({signals: [demand(35), valve(0)], sessionStart: start, now});
  assert.equal(result.stateLabel, 'Heat requested');
  assert.match(result.mismatch, /valve reports closed/);
  assert.deepEqual(result.reasons, []);
});

test('an open window is only a possible reason when its address is linked to controller input', () => {
  const signals = [demand(0), valve(0), window('OPEN')];
  const linked = assessHeating({signals, connections: windowLink, sessionStart: start, now});
  assert.equal(linked.stateLabel, 'No heat requested');
  assert.equal(linked.reasons[0].id, 'window_inhibition_possible');
  assert.equal(linked.reasons[0].strength, 'possible');
  const unlinked = assessHeating({signals, sessionStart: start, now});
  assert.deepEqual(unlinked.reasons, []);
});

test('a later window or temperature report cannot explain an earlier zero-demand report', () => {
  const laterWindow = window('OPEN');
  laterWindow.observations[0].received = new Date(start + 2 * 60000).toISOString();
  const windowResult = assessHeating({signals: [demand(0), laterWindow], connections: windowLink, sessionStart: start, now});
  assert.deepEqual(windowResult.reasons, []);
  assert.match(windowResult.missing.join(' '), /window opened after/);

  const laterTemperature = signal('temp', '1.1.42', 'temperature', '3/2/11', 22,
    {unit: '°C', received: start + 2 * 60000});
  const setpoint = signal('setpoint', '1.1.41', 'temperature_setpoint', '3/2/10', 21, {unit: '°C'});
  const signals = [demand(0), laterTemperature, setpoint];
  const bindings = {...defaultHeatingBindings(signals), controlTemperature: 'temp', effectiveSetpoint: 'setpoint'};
  const setpointResult = assessHeating({signals, bindings, sessionStart: start, now});
  assert.deepEqual(setpointResult.reasons, []);
  assert.match(setpointResult.missing.join(' '), /temperature or setpoint was observed after/);
});

test('displayed setpoint alone is not used as effective setpoint', () => {
  const signals = [demand(0), signal('temp', '1.1.42', 'temperature', '3/2/11', 22, {unit: '°C'}),
    signal('setpoint', '1.1.41', 'temperature_setpoint', '3/2/10', 21, {unit: '°C'})];
  const defaults = defaultHeatingBindings(signals);
  assert.equal(defaults.effectiveSetpoint, '');
  assert.equal(assessHeating({signals, sessionStart: start, now}).reasons.length, 0);
  const selected = assessHeating({signals, bindings: {...defaults, controlTemperature: 'temp', effectiveSetpoint: 'setpoint'}, sessionStart: start, now});
  assert.equal(selected.reasons[0].id, 'setpoint_met_possible');
});

test('multiple demand sources require a selection and stale readings do not imply a current state', () => {
  const a = demand(0);
  const b = signal('other-demand', '1.1.46', 'heating_demand', '3/2/20', 30, {unit: '%'});
  assert.equal(defaultHeatingBindings([a, b]).demand, '');
  assert.equal(assessHeating({signals: [a, b], sessionStart: start, now}).state, 'undetermined');
  const stale = assessHeating({signals: [a], sessionStart: start, now: start + 40 * 60000});
  assert.equal(stale.state, 'undetermined');
});

test('the last setpoint writer is a source write, not a response or an input link', () => {
  const panel = signal('setpoint', '1.1.41', 'temperature_setpoint', '3/2/10', 21, {unit: '°C'});
  const response = signal('response', '1.1.43', 'temperature_setpoint', '3/2/10', 22, {kind: 'GROUP_RESPONSE', unit: '°C'});
  assert.equal(lastSetpointWrite([panel, response], start, now).signal.device, '1.1.41');
  panel.observations = [observation('1.1.41', '3/2/10', 21, start + 3 * 60000, '°C', 'GROUP_RESPONSE')];
  const event = {id: 1, ...observation('1.1.41', '3/2/10', 21, start + 60000, '°C')};
  assert.equal(lastSetpointWrite([panel], start, now, [event]).observation.received, event.received);
});

test('uninterpretable window and demand units do not create explanations', () => {
  const numericWindow = window(1);
  const result = assessHeating({signals: [demand(0), numericWindow], connections: windowLink, sessionStart: start, now});
  assert.deepEqual(result.reasons, []);
  const invalidDemand = demand(21);
  invalidDemand.observations[0].message.unit = '°C';
  assert.equal(assessHeating({signals: [invalidDemand], sessionStart: start, now}).state, 'undetermined');
});

test('controller-reported block can coexist with a possible window explanation', () => {
  const block = signal('block', '1.1.43', 'heating_block', '3/2/18', 'BLOCKED');
  const signals = [demand(0), window('OPEN'), block];
  const result = assessHeating({signals, connections: windowLink, sessionStart: start, now});
  assert.deepEqual(result.reasons.map(reason => reason.id), ['controller_block_reported', 'window_inhibition_possible']);
});

test('a later controller status does not explain an earlier demand report', () => {
  const block = signal('block', '1.1.43', 'heating_block', '3/2/18', 'BLOCKED',
    {received: start + 2 * 60000});
  const mode = signal('mode', '1.1.43', 'operating_mode', '3/2/19', 'OFF',
    {received: start + 2 * 60000});
  const result = assessHeating({signals: [demand(0), block, mode], sessionStart: start, now});
  assert.deepEqual(result.reasons, []);
  assert.match(result.missing.join(' '), /controller block was reported after/);
  assert.match(result.missing.join(' '), /Off mode was reported after/);
});

test('an ambiguous active block value does not claim that heating is blocked', () => {
  const block = signal('block', '1.1.43', 'heating_block', '3/2/18', 'ACTIVE');
  const result = assessHeating({signals: [demand(0), block], sessionStart: start, now});
  assert.deepEqual(result.reasons, []);
});
