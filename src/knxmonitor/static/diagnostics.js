import { LocationSelection } from './location-tree.mjs';
import { Overview } from './overview.mjs';

/* Read-only room diagnostics. Project and bus strings are rendered as text. */
(() => {
  const panel = document.getElementById('room-diagnostics');
  const tree = panel.querySelector('[data-location-tree]');
  const search = panel.querySelector('[data-location-search]');
  const scopeSummary = panel.querySelector('[data-scope-summary]');
  const extra = panel.querySelector('[data-extra-addresses]');
  let locations = new LocationSelection([]);
  const treeControls = new Map();
  const status = panel.querySelector('[data-status]');
  const output = panel.querySelector('[data-output]');
  const readButton = panel.querySelector('[data-read]');
  const heatingOutput = panel.querySelector('[data-heating-output]');
  const heatingReadButton = panel.querySelector('[data-read-heating]');
  const observationSession = panel.querySelector('[data-observation-session]');
  const observationButton = panel.querySelector('[data-observation-toggle]');
  const sessionState = panel.querySelector('[data-session-state]');
  let heatingAddresses = [];
  let topic = 'heating';
  const overview = new Overview(heatingOutput, addresses => sendReads({destinations: addresses}), () => {generation++; refresh();});
  for (const button of panel.querySelectorAll('[data-topic]')) {
    button.addEventListener('click', () => {
      topic = button.dataset.topic;
      for (const item of panel.querySelectorAll('[data-topic]')) item.setAttribute('aria-pressed', item === button ? 'true' : 'false');
      changed(true);
    });
  }
  let pending = new Map();
  const responseSources = new Map();
  let generation = 0;
  let loading = false;
  let reading = false;
  function updateSessionUi() {
    observationSession.hidden = topic !== 'heating';
    const selected = locations.selected.size > 0 || extra.value.trim() !== '';
    observationButton.disabled = !selected;
    observationButton.textContent = overview.isObserving() ? 'End observation' : 'Start observation';
    sessionState.textContent = !selected ? 'Select a room to start observing.' : overview.isObserving() ?
      `Observing since ${new Date(overview.sessionStart).toLocaleTimeString()} · this investigation` :
      overview.sessionEnd !== null ? `Observation ended at ${new Date(overview.sessionEnd).toLocaleTimeString()}` : 'Not observing';
    heatingReadButton.disabled = topic !== 'heating' || !overview.isObserving() || !heatingAddresses.length || reading;
  }
  const selection = () => ({topic, event_destinations: overview.eventAddresses(), rooms: [...locations.selected], include_descendants: false,
    destinations: extra.value.split(',').map(value => value.trim()).filter(Boolean)});
  function element(tag, text, parent) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (parent) parent.append(node);
    return node;
  }
  async function request(path, body) {
    const response = await fetch(path, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : `Request failed (${response.status})`);
    return data;
  }
  async function refresh() {
    if (loading) return;
    loading = true;
    const currentGeneration = generation;
    try {
      const data = await request('/api/diagnostics', selection());
      if (currentGeneration !== generation) return;
      for (const observation of [
        ...data.events,
        ...Object.values(data.latest_by_source).flatMap(sources => Object.values(sources)),
      ]) {
        const message = observation.message;
        const since = pending.get(message.destination);
        if (since && Date.parse(observation.received) >= since &&
            ['GROUPRESPONSE', 'GROUPVALUERESPONSE'].includes((message.knx_message_type || '').replaceAll('_', '').toUpperCase())) {
          if (!responseSources.has(message.destination)) responseSources.set(message.destination, new Set());
          responseSources.get(message.destination).add(message.deviceid);
        }
      }
      overview.update(data);
      heatingAddresses = [...new Set(data.evidence.devices.flatMap(device => device.signals)
        .filter(signal => signal.flags.read && signal.flags.communication && signal.addresses.includes(signal.sending_address))
        .map(signal => signal.sending_address))];
      updateSessionUi();
      if (pending.size) {
        const responded = [...pending.keys()].filter(address => responseSources.get(address)?.size).length;
        panel.querySelector('[data-read-status]').textContent = `${responded}/${pending.size} addresses have a response observed since the request. Shared addresses may have several responders; this does not confirm every device responded.`;
      }
      output.replaceChildren();
      readButton.disabled = reading || !data.connections.some(item => item.readability === 'readable');
      for (const item of data.connections) {
        const section = element('section', '', output);
        element('h3', `${item.address} — ${item.name || 'Unnamed group address'}`, section);
        element('p', item.description, section);
        const observations = Object.values(data.latest_by_source[item.address] || {});
        for (const latest of observations) {
          const age = Math.max(0, Math.floor((Date.now() - Date.parse(latest.received)) / 1000));
          element('p', `Last observed: ${JSON.stringify(latest.message.value)} ${latest.message.unit || ''} · Source ${latest.message.deviceid} · ${age}s ago · ${new Date(latest.received).toLocaleString()}`, section);
        }
        if (!observations.length) element('p', 'No decoded value observed. Current state is unknown.', section);
        let readStatus = item.readability === 'readable' ? 'Read responder configured in project' : item.readability === 'unknown' ? 'Read capability unknown' : 'No read responder configured for this sending address';
        const since = pending.get(item.address);
        if (since) {
          const response = data.events.find(event => event.message.destination === item.address &&
            Date.parse(event.received) >= since && /^(GROUPVALUE|GROUP)_?RESPONSE$/i.test((event.message.knx_message_type || '').replaceAll('_', '')));
          readStatus += response ? ` · Response observed from ${response.message.deviceid}` : Date.now() - since > 10000 ? ' · No response observed within 10s (not proof of a device fault)' : ' · Waiting for response…';
        }
        element('p', readStatus, section);
        const list = element('ul', '', section);
        for (const participant of item.participants) {
          const flags = Object.entries(participant.flags).filter(([, enabled]) => enabled).map(([name]) => name).join(', ');
          element('li', `${participant.device} ${participant.device_name} · ${participant.name} ${participant.text} ${participant.function} · Channel ${participant.channel || 'unspecified'} · Flags: ${flags || 'none'} · Sending address: ${participant.sending_address || 'unknown'}`, list);
        }
        if (!item.participants.length) element('p', 'No linked communication objects found.', section);
      }
      if (!data.connections.length) element('p', 'Select rooms or enter explicit project group addresses.', output);
    } catch (error) { status.textContent = error.message; readButton.disabled = true; heatingReadButton.disabled = true; }
    finally { loading = false; if (currentGeneration !== generation) refresh(); }
  }
  function changed(preserveSession = false) {
    if (!preserveSession) {
      overview.reset();
      if (topic === 'heating' && (locations.selected.size || extra.value.trim())) overview.beginObservation();
    }
    panel.querySelector('[data-read-status]').textContent = '';
    generation++; pending.clear(); responseSources.clear(); heatingAddresses = [];
    heatingReadButton.disabled = true; readButton.disabled = true; status.textContent = '';
    updateSessionUi(); refresh();
  }
  function updateTree() {
    for (const [id, controls] of treeControls) {
      const state = locations.state(id);
      controls.checkbox.checked = state.checked;
      controls.checkbox.indeterminate = state.indeterminate;
    }
    scopeSummary.textContent = `${locations.selected.size} location scopes selected · ${locations.addresses().size} unique group addresses. Search does not change selection.`;
  }
  function renderTree(nodes, parent) {
    const list = element('ul', '', parent);
    for (const node of nodes) {
      const item = element('li', '', list);
      let container = item;
      let disclosure;
      if (node.children.length) {
        disclosure = element('details', '', item);
        container = element('summary', '', disclosure);
      }
      const label = element('label', '', container);
      const checkbox = element('input', '', label);
      checkbox.type = 'checkbox';
      checkbox.setAttribute('aria-label', node.name);
      element('span', `${node.label} (${node.destinations.length} addresses)`, label);
      checkbox.addEventListener('change', () => {
        locations.toggle(node.id, checkbox.checked);
        updateTree();
        changed();
      });
      treeControls.set(node.id, {checkbox, item, disclosure});
      if (disclosure) renderTree(node.children, disclosure);
    }
  }
  search.addEventListener('input', () => {
    const query = search.value.trim().toLocaleLowerCase();
    function filter(node, ancestorMatches = false) {
      const ownMatch = ancestorMatches || node.name.toLocaleLowerCase().includes(query);
      const childMatches = node.children.map(child => filter(child, ownMatch)).some(Boolean);
      const controls = treeControls.get(node.id);
      controls.item.hidden = !ownMatch && !childMatches;
      if (query && controls.disclosure && (ownMatch || childMatches)) controls.disclosure.open = true;
      return ownMatch || childMatches;
    }
    locations.roots.forEach(node => filter(node));
  });
  panel.querySelector('[data-clear-locations]').addEventListener('click', () => {
    locations.selected.clear(); updateTree(); changed();
  });
  for (const action of ['expand', 'collapse']) {
    panel.querySelector(`[data-${action}-locations]`).addEventListener('click', () => {
      for (const controls of treeControls.values()) if (controls.disclosure) controls.disclosure.open = action === 'expand';
    });
  }
  extra.addEventListener('change', changed);
  panel.querySelector('[data-refresh]').addEventListener('click', refresh);
  async function sendReads(body) {
    if (reading) return;
    if (topic === 'heating' && !overview.isObserving()) {overview.beginObservation(); updateSessionUi();}
    reading = true;
    readButton.disabled = true;
    heatingReadButton.disabled = true;
    const since = Date.now();
    const currentGeneration = generation;
    try {
      const result = await request('/api/diagnostics/read', body);
      if (currentGeneration !== generation) return;
      overview.noteRead(result.destinations, since);
      responseSources.clear();
      pending = new Map(result.destinations.map(address => [address, since]));
      status.textContent = `Read request published for ${result.destinations.length} addresses; ${result.skipped} skipped. Publication does not confirm KNX delivery.`;
      await refresh();
    } catch (error) { status.textContent = error.message; overview.noteRead(body.destinations || [], since, error.message); }
    finally { reading = false; await refresh(); updateSessionUi(); }
  }
  readButton.addEventListener('click', () => sendReads(selection()));
  heatingReadButton.addEventListener('click', () => sendReads({destinations: heatingAddresses}));
  observationButton.addEventListener('click', () => {
    if (overview.isObserving()) overview.endObservation();
    else {overview.beginObservation(); refresh();}
    updateSessionUi();
  });
  request('/api/rooms').then(data => {
    locations = new LocationSelection(data.tree || []);
    renderTree(locations.roots, tree);
    updateTree();
    updateSessionUi();
    if (!locations.roots.length) status.textContent = 'No location assignments found in the project. Enter known group addresses below.';
  }).catch(error => { status.textContent = error.message; });
  setInterval(() => { if (!document.hidden) refresh(); }, 3000);
})();
