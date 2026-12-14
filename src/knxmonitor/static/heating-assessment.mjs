import { isValue, telegramKind } from './investigation.mjs';

const sourceCapable = signal => Boolean(signal.flags?.communication && (signal.flags?.read || signal.flags?.transmit));

const observedByDemand = (reading, demand) =>
  Date.parse(reading.observation.received) <= Date.parse(demand.observation.received);

function uniqueSignal(signals, role, device = '') {
  const matches = signals.filter(signal => signal.role === role && sourceCapable(signal) && (!device || signal.device === device));
  return matches.length === 1 ? matches[0].object_id : '';
}

export function defaultHeatingBindings(signals) {
  const demand = uniqueSignal(signals, 'heating_demand');
  const controller = signals.find(signal => signal.object_id === demand)?.device || '';
  return {
    demand,
    valve: uniqueSignal(signals, 'valve_position'),
    window: uniqueSignal(signals, 'window_status'),
    block: controller ? uniqueSignal(signals, 'heating_block', controller) : '',
    mode: controller ? uniqueSignal(signals, 'operating_mode', controller) : '',
    controlTemperature: '',
    effectiveSetpoint: '',
  };
}

export function sessionReading(signal, sessionStart, now = Date.now(), freshnessMinutes = 30) {
  if (!signal || sessionStart === null || sessionStart === undefined) return null;
  const eligible = (signal.observations || []).filter(observation => {
    const received = Date.parse(observation.received);
    return Number.isFinite(received) && received >= sessionStart && received <= now &&
      (!observation.message.deviceid || observation.message.deviceid === signal.device) && isValue(observation.message);
  });
  if (!eligible.length) return null;
  const observation = eligible.sort((left, right) => Date.parse(right.received) - Date.parse(left.received))[0];
  return {
    signal, observation, value: observation.message.value,
    stale: now - Date.parse(observation.received) > freshnessMinutes * 60000,
  };
}

function demandPercent(value, unit = '') {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 &&
      ['', '%', 'percent', 'percentage'].includes(String(unit).toLowerCase())) return value;
  if (typeof value === 'boolean') return value ? 100 : 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toUpperCase();
    if (['ON', 'TRUE', 'HEATING', 'ACTIVE'].includes(normalized)) return 100;
    if (['OFF', 'FALSE', 'INACTIVE'].includes(normalized)) return 0;
  }
  return null;
}

function windowState(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return normalized === 'OPEN' ? 'open' : normalized === 'CLOSED' ? 'closed' : null;
}

function controllerReceives(connections, controller, address) {
  const connection = connections.find(item => item.address === address);
  return Boolean(connection?.participants?.some(participant => participant.device === controller &&
    participant.flags?.communication && (participant.flags?.write || participant.flags?.update)));
}

function comparableTemperature(temperature, setpoint) {
  if (!temperature || !setpoint || temperature.stale || setpoint.stale) return false;
  const leftUnit = temperature.observation.message.unit;
  const rightUnit = setpoint.observation.message.unit;
  return typeof temperature.value === 'number' && Number.isFinite(temperature.value) &&
    typeof setpoint.value === 'number' && Number.isFinite(setpoint.value) &&
    leftUnit === rightUnit && ['°C', 'C', '℃'].includes(leftUnit);
}

function activeBlock(value) {
  return typeof value === 'string' && ['BLOCKED', 'LOCKED'].includes(value.trim().toUpperCase());
}

export function assessHeating({signals, connections = [], bindings = defaultHeatingBindings(signals),
  sessionStart = null, now = Date.now(), freshnessMinutes = 30}) {
  const byId = new Map(signals.map(signal => [signal.object_id, signal]));
  const inputs = Object.fromEntries(Object.entries(bindings).map(([role, id]) =>
    [role, sessionReading(byId.get(id), sessionStart, now, freshnessMinutes)]));
  const demandSignal = byId.get(bindings.demand);
  const controller = demandSignal?.device || '';
  const missing = [];
  const reasons = [];
  const rules = [];
  let state = 'undetermined';
  let stateLabel = 'Heat request undetermined';
  let valveNote = 'Valve position has not been observed in this session.';

  const valve = inputs.valve;
  const valvePercent = valve && !valve.stale ? demandPercent(valve.value, valve.observation.message.unit) : null;
  if (valvePercent !== null) valveNote = `Valve reports ${valve.value} ${valve.observation.message.unit || ''}`.trim() + '.';
  else if (valve?.stale) valveNote = 'The valve observation is older than the freshness limit.';

  if (sessionStart === null || sessionStart === undefined) missing.push('Start an observation session.');
  else if (!demandSignal) missing.push('Select a controller heating demand signal.');
  else if (!inputs.demand) missing.push('No controller demand value observed in this session.');
  else if (inputs.demand.stale) missing.push('The controller demand observation is older than the freshness limit.');
  else {
    const percent = demandPercent(inputs.demand.value, inputs.demand.observation.message.unit);
    if (percent === null) missing.push('The controller demand value could not be interpreted.');
    else if (percent > 0) {
      state = 'requested'; stateLabel = 'Heat requested'; rules.push('demand_positive');
    } else {
      state = 'not_requested'; stateLabel = 'No heat requested'; rules.push('demand_zero');
    }
  }

  let mismatch = '';
  if (state === 'requested' && valvePercent === 0) mismatch = 'Controller requests heat, but the valve reports closed.';
  if (state === 'not_requested' && valvePercent !== null && valvePercent > 0) mismatch = 'Controller requests no heat, but the valve reports open.';
  if (mismatch) rules.push('demand_valve_disagree');

  if (state === 'not_requested') {
    const block = inputs.block;
    if (block && !block.stale && block.signal.device === controller && activeBlock(block.value) &&
        observedByDemand(block, inputs.demand)) {
      reasons.push({id: 'controller_block_reported', label: 'Controller reports heating blocked', strength: 'reported'});
    } else if (block && !block.stale && block.signal.device === controller && activeBlock(block.value)) {
      missing.push('The controller block was reported after the latest zero-demand report.');
    }
    const mode = inputs.mode;
    if (mode && !mode.stale && mode.signal.device === controller &&
        typeof mode.value === 'string' && mode.value.trim().toUpperCase() === 'OFF' &&
        observedByDemand(mode, inputs.demand)) {
      reasons.push({id: 'controller_off_reported', label: 'Controller reports Off mode', strength: 'reported'});
    } else if (mode && !mode.stale && mode.signal.device === controller &&
        typeof mode.value === 'string' && mode.value.trim().toUpperCase() === 'OFF') {
      missing.push('Off mode was reported after the latest zero-demand report.');
    }
    const window = inputs.window;
    if (window && !window.stale && windowState(window.value) === 'open' &&
        controllerReceives(connections, controller, window.observation.address) &&
        observedByDemand(window, inputs.demand)) {
      reasons.push({id: 'window_inhibition_possible', label: 'Open window may inhibit heating', strength: 'possible'});
    } else if (window && !window.stale && windowState(window.value) === 'open' &&
        controllerReceives(connections, controller, window.observation.address)) {
      missing.push('The window opened after the latest zero-demand report; no later demand report has been observed.');
    }
    const temperature = inputs.controlTemperature;
    const setpoint = inputs.effectiveSetpoint;
    if (comparableTemperature(temperature, setpoint) && temperature.value >= setpoint.value &&
        observedByDemand(temperature, inputs.demand) && observedByDemand(setpoint, inputs.demand)) {
      reasons.push({id: 'setpoint_met_possible', label: 'Selected control temperature is at or above the selected effective setpoint', strength: 'possible'});
    } else if (comparableTemperature(temperature, setpoint) && temperature.value >= setpoint.value) {
      missing.push('The temperature or setpoint was observed after the latest zero-demand report; no later demand report has been observed.');
    }
    if (!reasons.length) missing.push('No observed signal establishes why demand is zero.');
    if (!bindings.effectiveSetpoint || !bindings.controlTemperature) {
      missing.push('Control temperature and effective setpoint have not both been selected.');
    }
    if (!inputs.window) missing.push('No window status observed in this session.');
  }
  rules.push(...reasons.map(reason => reason.id));
  if (state === 'undetermined') rules.push('demand_unavailable');
  if (state === 'not_requested' && !reasons.length) rules.push('reason_undetermined');
  return {state, stateLabel, valveNote, mismatch, reasons, rules, missing, inputs, controller};
}

export function lastSetpointWrite(signals, sessionStart, now = Date.now(), events = []) {
  if (sessionStart === null || sessionStart === undefined) return null;
  const setpointSignals = signals.filter(signal => signal.role === 'temperature_setpoint');
  const addresses = new Set(setpointSignals.flatMap(signal => signal.addresses));
  const eventWrites = events.filter(event => addresses.has(event.message.destination) &&
    Date.parse(event.received) >= sessionStart && Date.parse(event.received) <= now &&
    ['GROUPWRITE', 'GROUPVALUEWRITE'].includes(telegramKind(event.message)) && isValue(event.message)).map(event => ({
      signal: setpointSignals.find(signal => signal.device === event.message.deviceid && signal.addresses.includes(event.message.destination)) ||
        {device: event.message.deviceid},
      observation: {address: event.message.destination, received: event.received, message: event.message},
    }));
  const latestWrites = setpointSignals.flatMap(signal =>
    (signal.observations || []).filter(observation => {
      const received = Date.parse(observation.received);
      return received >= sessionStart && received <= now &&
        (!observation.message.deviceid || observation.message.deviceid === signal.device) &&
        ['GROUPWRITE', 'GROUPVALUEWRITE'].includes(telegramKind(observation.message)) && isValue(observation.message);
    }).map(observation => ({signal, observation})));
  return [...eventWrites, ...latestWrites].sort((left, right) => Date.parse(right.observation.received) - Date.parse(left.observation.received))[0] || null;
}
