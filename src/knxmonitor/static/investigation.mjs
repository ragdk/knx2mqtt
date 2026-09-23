/** Pure evidence helpers shared by cards, graph and focused timeline. */
export const telegramKind = message => (message.knx_message_type || '').replaceAll('_', '').toUpperCase();
export const isValue = message => ['GROUPWRITE', 'GROUPVALUEWRITE', 'GROUPRESPONSE', 'GROUPVALUERESPONSE'].includes(telegramKind(message)) && message.value !== null && message.value !== undefined;

export function readingCandidates(signals, role, now = Date.now(), staleMinutes = 30) {
  const controllers = new Set(signals.filter(signal => signal.role === 'heating_demand').map(signal => signal.device));
  const readings = new Map();
  for (const signal of signals.filter(signal => signal.role === role)) {
    for (const observation of signal.observations.slice(0, 1)) {
      const key = `${signal.device}:${observation.address}`;
      const text = `${signal.name} ${signal.text} ${signal.function}`.toLowerCase();
      const controllerSensor = role === 'temperature' && controllers.has(signal.device) && /sensor/.test(text) && !/external|calculator|result|input/.test(text);
      const candidate = {signal, observation, key, controllerSensor,
        stale: now - Date.parse(observation.received) > staleMinutes * 60000,
        reason: controllerSensor ? 'Sensor on a device with heating-control output; control input not established.' : 'Source-specific observation; no preferred control input established.'};
      const existing = readings.get(key);
      if (!existing || Date.parse(observation.received) > Date.parse(existing.observation.received) ||
          (observation.received === existing.observation.received && controllerSensor)) readings.set(key, candidate);
    }
  }
  return [...readings.values()].sort((left, right) => Number(left.stale) - Number(right.stale) || Number(right.controllerSensor) - Number(left.controllerSensor) || left.key.localeCompare(right.key));
}

export function aggregateReadings(readings, method) {
  const eligible = readings.filter(item => !item.stale && typeof item.observation.message.value === 'number' && Number.isFinite(item.observation.message.value));
  const units = new Set(eligible.map(item => item.observation.message.unit || ''));
  if (!eligible.length || units.size !== 1 || units.has('')) return null;
  const values = eligible.map(item => item.observation.message.value).sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const value = method === 'mean' ? values.reduce((sum, current) => sum + current, 0) / values.length : values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
  return {value, unit: [...units][0], count: values.length, excluded: readings.length - values.length, min: values[0], max: values.at(-1)};
}

export function linkDirection(connection, device) {
  const objects = (connection?.participants || []).filter(participant => participant.device === device && participant.flags.communication);
  return {
    sends: objects.some(obj => obj.sending_address === connection.address && (obj.flags.transmit || obj.flags.read)),
    receives: objects.some(obj => obj.flags.write || obj.flags.update),
    responseOnly: objects.some(obj => obj.sending_address === connection.address && obj.flags.read) && !objects.some(obj => obj.sending_address === connection.address && obj.flags.transmit),
  };
}

export function linkFlags(connection, device) {
  const objects = (connection?.participants || []).filter(obj => obj.device === device && obj.flags.communication);
  return [
    ['R', objects.some(obj => obj.sending_address === connection.address && obj.flags.read)],
    ['W', objects.some(obj => obj.flags.write)],
    ['T', objects.some(obj => obj.sending_address === connection.address && obj.flags.transmit)],
    ['U', objects.some(obj => obj.flags.update)],
  ].filter(([, enabled]) => enabled).map(([label]) => label).join(' / ') || '—';
}

export function followedAddresses(signals, selection) {
  if (!selection) return new Set(signals.flatMap(signal => signal.addresses));
  let seed = signals.filter(signal => selection.kind === 'device' ? signal.device === selection.id : selection.kind === 'signal' ? signal.object_id === selection.id : signal.addresses.includes(selection.id));
  const addresses = new Set(seed.flatMap(signal => signal.addresses));
  // One-hop context within the selected scope: connected devices' relevant inputs
  // and outputs. Never recursively expand through a global address across floors.
  const peers = new Set(signals.filter(signal => signal.addresses.some(address => addresses.has(address))).map(signal => signal.device));
  return new Set(signals.filter(signal => peers.has(signal.device)).flatMap(signal => signal.addresses));
}

export function describeEvents(events, connections) {
  const previous = new Map();
  let previousTime = null;
  return [...events].sort((left, right) => left.id - right.id).map(event => {
    const message = event.message;
    const key = `${message.deviceid}:${message.destination}`;
    const before = previous.get(key);
    const valueEvent = isValue(message);
    if (valueEvent) previous.set(key, message.value);
    const name = connections.find(item => item.address === message.destination)?.name || message.destination;
    const kind = telegramKind(message);
    const elapsedSeconds = previousTime === null ? null : Math.max(0, (Date.parse(event.received) - previousTime) / 1000);
    previousTime = Date.parse(event.received);
    return {...event, name, before, valueEvent, elapsedSeconds,
      action: kind.includes('RESPONSE') ? 'Read response observed' : kind.includes('READ') ? 'Read telegram observed' : valueEvent ? 'Value reported' : 'Telegram observed',
      changed: valueEvent && before !== undefined && JSON.stringify(before) !== JSON.stringify(message.value)};
  });
}
