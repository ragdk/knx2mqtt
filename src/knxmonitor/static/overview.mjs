import { readingCandidates, aggregateReadings, linkDirection, linkFlags, followedAddresses, describeEvents, isValue, telegramKind } from './investigation.mjs';
/** Production communication-first view. All labels/values come from the API. */
export const roleLabels = {
  temperature: 'Temperature', temperature_setpoint: 'Temperature setpoint', heating_demand: 'Heating demand',
  valve_target: 'Valve target', valve_position: 'Valve position', window_status: 'Window status',
  controller_status: 'Controller status', heating_block: 'Heating block / lock', operating_mode: 'Operating mode',
  light_block: 'Lighting block / lock', brightness: 'Brightness', presence: 'Presence', light_command: 'Light command', light_feedback: 'Light feedback',
  co2: 'CO₂', humidity: 'Humidity', ventilation: 'Ventilation',
};
export function signalState(signal, now = Date.now(), staleMinutes = 30) {
  const latest = signal.observations[0];
  if (!latest) return {label: signal.flags.read || signal.flags.transmit ? 'Not observed' : 'Input only', value: 'Unknown', age: '—'};
  const age = Math.max(0, Math.floor((now - Date.parse(latest.received)) / 1000));
  return {label: age > staleMinutes * 60 ? 'Older observation' : 'Observed',
    value: `${typeof latest.message.value === 'object' ? JSON.stringify(latest.message.value) : String(latest.message.value)} ${latest.message.unit || ''}`.trim(),
    age: age < 60 ? `${age}s ago` : age < 3600 ? `${Math.floor(age / 60)}m ago` : `${Math.floor(age / 3600)}h ago`};
}
export function graphLinks(devices) {
  const addresses = new Map();
  for (const device of devices) for (const signal of device.signals) for (const address of signal.addresses) {
    if (!addresses.has(address)) addresses.set(address, new Set());
    addresses.get(address).add(device.device);
  }
  return addresses;
}
function add(tag, text, parent, className) {
  const node = document.createElement(tag); node.textContent = text;
  if (className) node.className = className;
  parent?.append(node); return node;
}
export class Overview {
  constructor(root, onRead, onFollow = () => {}) {
    this.root = root; this.onRead = onRead; this.data = null; this.focus = ''; this.device = ''; this.address = ''; this.signal = ''; this.page = 0;
    this.topic = ''; this.staleMinutes = 30; this.onFollow = onFollow; this.follow = null; this.readAttempts = []; this.aggregate = 'individual'; this.timelinePaused = false; this.timelineEvents = []; this.timelineMinutes = 30;
    const controls = add('div', '', root, 'overview-controls');
    const focusLabel = add('label', 'Focus location ', controls);
    this.focusSelect = add('select', '', focusLabel); this.focusSelect.setAttribute('aria-label', 'Focus location');
    this.focusSelect.onchange = () => {this.follow = null; this.timelineEvents = []; this.focus = this.focusSelect.value; this.device = ''; this.address = ''; this.signal = ''; this.page = 0; this.render(); this.onFollow();};
    const freshness = add('label', 'Highlight observations older than ', controls);
    const input = add('input', '', freshness); input.type = 'number'; input.min = '1'; input.max = '10080'; input.value = '30'; input.setAttribute('aria-label', 'Observation age in minutes');
    add('span', ' minutes (display rule, not a fault threshold)', freshness);
    input.onchange = () => {this.staleMinutes = Math.max(1, Number(input.value) || 30); input.value = this.staleMinutes; this.render();};
    const aggregateLabel = add('label', 'Reading cards ', controls);
    const aggregateSelect = add('select', '', aggregateLabel); aggregateSelect.setAttribute('aria-label', 'Reading card summary');
    for (const [value, label] of [['individual', 'Individual sources'], ['median', 'Median + individual sources'], ['mean', 'Average + individual sources']]) {
      const option = add('option', label, aggregateSelect); option.value = value;
    }
    aggregateSelect.onchange = () => {this.aggregate = aggregateSelect.value; this.render();};
    this.body = add('div', '', root);
  }
  reset() {this.follow = null; this.fingerprint = ''; this.focusSignature = ''; this.timelineEvents = []; this.timelinePaused = false; this.readAttempts = []; this.focus = ''; this.device = ''; this.address = ''; this.signal = ''; this.page = 0; this.data = null; this.body.replaceChildren();}
  update(data) {
    this.data = data;
    for (const attempt of this.readAttempts) {
      for (const observation of [...data.events, ...Object.values(data.latest_by_source).flatMap(sources => Object.values(sources))]) {
        const message = observation.message;
        if (attempt.addresses.includes(message.destination) && Date.parse(observation.received) >= attempt.since && ['GROUPRESPONSE','GROUPVALUERESPONSE'].includes(telegramKind(message))) {
          attempt.responders.add(`${message.destination}:${message.deviceid}`);
        }
      }
    }
    if (this.topic !== data.evidence.topic) {this.device = ''; this.address = ''; this.signal = ''; this.page = 0; this.topic = data.evidence.topic;}
    const names = [...new Set(data.evidence.devices.flatMap(device => device.locations))].sort();
    const signature = JSON.stringify(names);
    if (signature !== this.focusSignature) {
      this.focusSignature = signature; this.focusSelect.replaceChildren();
      const all = add('option', 'All selected locations', this.focusSelect); all.value = '';
      for (const name of names) {const option = add('option', name, this.focusSelect); option.value = name;}
      if (!names.includes(this.focus)) this.focus = '';
      this.focusSelect.value = this.focus;
    }
    // Keep focus/expanded evidence stable when polling unchanged data.
    const fingerprint = JSON.stringify([data.evidence, data.events, this.focus, Math.floor(Date.now() / 3000)]);
    if (fingerprint !== this.fingerprint) {this.fingerprint = fingerprint; this.render();}
  }
  render() {
    if (!this.data) return;
    const evidence = this.data.evidence;
    const devices = evidence.devices.filter(device => !this.focus || device.locations.includes(this.focus));
    const signals = devices.flatMap(device => device.signals);
    this.body.replaceChildren();
    const metrics = add('div', '', this.body, 'overview-metrics');
    const missing = signals.filter(signal => !signal.observations.length).length;
    const old = signals.filter(signal => signalState(signal, Date.now(), this.staleMinutes).label === 'Older observation').length;
    const keyRoles = {heating: ['temperature', 'temperature_setpoint', 'heating_demand', 'valve_position'], lighting: ['presence', 'light_command', 'light_feedback', 'brightness'], climate: ['co2', 'temperature', 'humidity', 'ventilation']}[evidence.topic];
    for (const role of keyRoles) {
      const matching = signals.filter(signal => signal.role === role);
      const readings = readingCandidates(signals, role, Date.now(), this.staleMinutes);
      const card = add('div', '', metrics, 'overview-card'); add('span', roleLabels[role], card);
      if (!readings.length) add('strong', 'Unknown', card);
      const summary = this.aggregate !== 'individual' ? aggregateReadings(readings, this.aggregate) : null;
      if (summary) {
        add('strong', `${Number(summary.value.toFixed(2))} ${summary.unit}`, card);
        add('small', `${this.aggregate === 'mean' ? 'Average' : 'Median'} of ${summary.count} fresh numeric readings · range ${summary.min}–${summary.max} · ${summary.excluded} excluded. Descriptive summary, not a control input.`, card);
      } else if (this.aggregate !== 'individual') add('small', 'No comparable fresh readings with the same known unit.', card);
      for (const reading of readings.slice(0, 4)) {
        const state = signalState({...reading.signal, observations: [reading.observation]}, Date.now(), this.staleMinutes);
        const line = add('div', '', card, 'card-reading');
        const button = add('button', state.value, line, 'signal-link');
        button.onclick = () => {this.signal = reading.signal.object_id; this.render(); this.body.querySelector('[data-inspector]')?.scrollIntoView({block:'nearest'});};
        add('small', `${reading.signal.device_name || reading.signal.device} · ${reading.signal.device} · ${reading.observation.address}`, line);
        add('small', `${state.label} · ${state.age}${reading.controllerSensor ? ' · Controller sensor candidate' : ''}`, line);
        if (reading.controllerSensor) add('small', reading.reason, line);
      }
      if (readings.length > 4) {
        const details = add('details', '', card); add('summary', `${readings.length - 4} more readings`, details);
        for (const reading of readings.slice(4)) {
          const state = signalState({...reading.signal, observations: [reading.observation]}, Date.now(), this.staleMinutes);
          add('p', `${state.value} · ${reading.signal.device} · ${reading.observation.address} · ${state.label} · ${state.age}`, details);
        }
      }
      add('small', `${matching.filter(signal => !signal.observations.length).length} objects without an observed value`, card);
    }
    add('p', `${devices.length} devices · ${signals.length} signals · ${missing} not observed / input only · ${old} older observations`, this.body, 'muted');
    if (!signals.length) {add('p', 'Select a location to begin. If no signals are recognised for this topic, inspect the full connections below; metadata may be incomplete.', this.body, 'overview-card'); return;}
    const graph = add('section', '', this.body, 'overview-card'); add('h3', 'How the selected devices connect', graph);
    add('p', 'Arrows show permitted data direction from object flags (including read responses). Dashed lines have unknown direction. Highlighted lines mark recent telegrams from that device; receipt by another device is not confirmed.', graph, 'muted');
    if (this.device || this.address || this.signal) {
      const followButton = add('button', 'Follow this path', graph);
      followButton.onclick = () => this.setFollow(this.device ? {kind:'device', id:this.device} : this.address ? {kind:'address', id:this.address} : {kind:'signal', id:this.signal});
    }
    if (devices.length > 12 && !this.focus) {
      add('p', 'This selection contains many devices. Choose a location below to inspect its communication; the table still covers the full selection.', graph);
      const locations = [...new Set(devices.flatMap(device => device.locations))];
      for (const location of locations) {
        const button = add('button', `${location.split(' / ').at(-1)} · ${devices.filter(device => device.locations.includes(location)).length} devices`, graph, 'location-chip');
        button.onclick = () => {this.focus = location; this.focusSelect.value = location; this.device = ''; this.address = ''; this.page = 0; this.follow = null; this.render(); this.onFollow();};
      }
    } else {
      if (devices.length > 12) add('p', 'Showing the first 12 devices in this location. All devices remain in the table below.', graph, 'muted');
      this.renderGraph(devices.slice(0, 12), graph);
    }
    const notes = [...new Set(devices.flatMap(device => device.notes))];
    for (const note of notes) add('p', note, graph, 'evidence-note');
    this.renderTimeline(signals);
    const card = add('section', '', this.body, 'overview-card');
    const heading = add('div', '', card, 'overview-controls'); add('h3', 'Signals to investigate', heading);
    if (this.device || this.address) {
      const clear = add('button', 'Show all signals', heading); clear.onclick = () => {this.device = ''; this.address = ''; this.page = 0; this.render();};
    }
    const pathAddresses = followedAddresses(signals, this.follow);
    let visible = signals.filter(signal => (!this.follow || signal.addresses.some(address => pathAddresses.has(address))) && (!this.device || signal.device === this.device) && (!this.address || signal.addresses.includes(this.address)));
    if (this.address) {
      const connection = this.data.connections.find(item => item.address === this.address);
      const context = add('details', '', card);
      add('summary', `All configured participants on ${this.address} (including other locations)`, context);
      for (const participant of connection?.participants || []) add('p', `${participant.device} · ${participant.device_name} · ${participant.text || participant.name} · ${participant.function}`, context);
    }
    add('p', `${visible.length} signals · source-specific values · click a signal for details`, card, 'muted');
    this.page = Math.min(this.page, Math.max(0, Math.ceil(visible.length / 50) - 1));
    const wrap = add('div', '', card, 'overview-table-wrap'); const table = add('table', '', wrap);
    const head = add('tr', '', add('thead', '', table));
    for (const name of ['Signal', 'Value', 'Source / location', 'Last seen', 'Evidence']) add('th', name, head);
    const body = add('tbody', '', table);
    for (const signal of visible.slice(this.page * 50, this.page * 50 + 50)) {
      const state = signalState(signal, Date.now(), this.staleMinutes); const row = add('tr', '', body);
      const label = add('td', '', row); const button = add('button', roleLabels[signal.role] || signal.role, label, 'signal-link');
      button.onclick = () => {this.signal = signal.object_id; this.render(); this.body.querySelector('[data-inspector]')?.scrollIntoView({block: 'nearest'});};
      add('small', signal.text || signal.name, label); add('td', state.value, row);
      const source = add('td', signal.device, row); add('small', signal.locations.map(name => name.split(' / ').at(-1)).join(', ') || 'Location unassigned', source);
      const age = add('td', state.age, row); if (signal.observations[0]) age.title = signal.observations[0].received;
      const status = add('td', '', row); add('span', state.label, status, `evidence-pill ${state.label === 'Observed' ? 'observed' : ''}`);
    }
    if (visible.length > 50) {
      const nav = add('div', '', card, 'overview-controls');
      const prev = add('button', 'Previous', nav); prev.disabled = this.page === 0; prev.onclick = () => {this.page--; this.render();};
      add('span', `Page ${this.page + 1} / ${Math.ceil(visible.length / 50)}`, nav);
      const next = add('button', 'Next', nav); next.disabled = (this.page + 1) * 50 >= visible.length; next.onclick = () => {this.page++; this.render();};
    }
    const selected = signals.find(signal => signal.object_id === this.signal);
    if (selected) this.renderInspector(selected, card);
    add('p', evidence.notice, this.body, 'muted');
  }
  renderGraph(devices, parent) {
    const allLinks = graphLinks(devices);
    const pathAddresses = followedAddresses(this.scopedSignals(), this.follow);
    const entries = [...allLinks].filter(([address, linked]) => (!this.device || linked.has(this.device)) && (!this.follow || pathAddresses.has(address)));
    const shown = entries.slice(0, 18);
    if (entries.length > shown.length) add('p', `Showing ${shown.length} of ${entries.length} addresses. Click a device to narrow the graph; the table includes all signals.`, parent, 'muted');
    add('p', 'Connection flags: R = answers reads · W = accepts writes · T = transmits values · U = accepts read responses. Flags describe the device on the left; — = no enabled operation identified.', parent, 'muted');
    const rowHeights = shown.map(([, linked]) => Math.max(42, devices.filter(device => linked.has(device.device)).length * 18 + 14));
    const height = Math.max(180, devices.length * 72, rowHeights.reduce((sum, value) => sum + value, 0) + 30);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', `0 0 820 ${height}`); svg.setAttribute('aria-label', 'Configured device and group-address connections'); svg.setAttribute('role', 'group'); parent.append(svg);
    function shape(tag, attrs, text = '') {const node = document.createElementNS(svg.namespaceURI, tag); for (const [key,value] of Object.entries(attrs)) node.setAttribute(key, value); node.textContent = text; svg.append(node); return node;}
    const defs = shape('defs', {});
    const marker = document.createElementNS(svg.namespaceURI, 'marker');
    for (const [name, value] of Object.entries({id:'flow-arrow',viewBox:'0 0 10 10',refX:9,refY:5,markerWidth:6,markerHeight:6,orient:'auto-start-reverse'})) marker.setAttribute(name,value);
    const tip = document.createElementNS(svg.namespaceURI, 'path'); tip.setAttribute('d','M 0 0 L 10 5 L 0 10 z'); tip.setAttribute('fill','#367a74'); marker.append(tip); defs.append(marker);
    const yDevice = index => 35 + index * (height - 65) / Math.max(1, devices.length - 1);
    const yAddress = index => 15 + rowHeights.slice(0, index).reduce((sum, value) => sum + value, 0) + rowHeights[index] / 2;
    for (const [index, [address, linked]] of shown.entries()) for (const [deviceIndex, device] of devices.entries()) if (linked.has(device.device)) {
      const connection = this.data.connections.find(item => item.address === address);
      const direction = linkDirection(connection, device.device);
      const recent = this.data.events.some(event => event.message.deviceid === device.device && event.message.destination === address && isValue(event.message) && Date.now() - Date.parse(event.received) < 10000);
      const peers = devices.filter(item => linked.has(item.device));
      const endpointY = yAddress(index) + (peers.findIndex(item => item.device === device.device) - (peers.length - 1) / 2) * 18;
      const attrs = {d: `M 280 ${yDevice(deviceIndex)} C 340 ${yDevice(deviceIndex)}, 350 ${endpointY}, 405 ${endpointY} L 490 ${endpointY}`, fill:'none', stroke: recent ? '#d18416' : '#79a8a5', 'stroke-width': recent ? 3.5 : 1.5};
      if (direction.sends) attrs['marker-end'] = 'url(#flow-arrow)';
      if (direction.receives) attrs['marker-start'] = 'url(#flow-arrow)';
      if (!direction.sends && !direction.receives) attrs['stroke-dasharray'] = '5 4';
      const line = shape('path', attrs);
      shape('text', {x: 442, y: endpointY - 3, 'text-anchor': 'middle', 'font-size': 11, fill: '#173c43', stroke: '#fff', 'stroke-width': 4, 'paint-order': 'stroke', 'aria-label': `${device.device} / ${address}: ${linkFlags(connection, device.device)}`}, linkFlags(connection, device.device));
      const title = document.createElementNS(svg.namespaceURI, 'title'); title.textContent = `${device.device} / ${address}: ${direction.responseOnly ? 'sending on read response; ' : ''}${direction.receives ? 'configured to receive; ' : ''}${recent ? 'source telegram observed in last 10s' : 'no recent source telegram highlighted'}`; line.append(title);
    }
    const action = (node, callback) => {node.setAttribute('tabindex', '0'); node.setAttribute('role', 'button'); node.addEventListener('click', callback); node.addEventListener('keydown', event => {if (event.key === 'Enter' || event.key === ' ') {event.preventDefault(); callback();}});};
    for (const [index, device] of devices.entries()) {
      const group = shape('g', {'aria-label': `Filter device ${device.device}`, class: 'graph-node'});
      const box = shape('rect', {x: 5, y: yDevice(index)-24, width: 275, height: 48, rx: 8, fill: this.device === device.device ? '#d8eee9' : '#f3f8f7', stroke: '#61948f'}); group.append(box);
      const text = shape('text', {x: 16, y: yDevice(index)-4, fill:'#173c43','font-size':13}, `${device.device} · ${device.name}`.slice(0, 38)); group.append(text);
      const sub = shape('text', {x:16,y:yDevice(index)+14,fill:'#526b73','font-size':11}, `${device.signals.length} signals · ${device.signals.filter(signal => signal.observations.length).length} observed`); group.append(sub);
      action(group, () => {this.device = this.device === device.device ? '' : device.device; this.address = ''; this.page = 0; this.render();});
    }
    for (const [index, [address]] of shown.entries()) {
      const info = this.data.connections.find(item => item.address === address);
      const outside = new Set((info?.participants || []).map(participant => participant.device).filter(device => !devices.some(item => item.device === device))).size;
      const group = shape('g', {'aria-label': `Filter address ${address}`, class:'graph-node'});
      group.append(shape('rect',{x:490,y:yAddress(index)-rowHeights[index]/2+5,width:325,height:rowHeights[index]-10,rx:6,fill:this.address===address?'#d8eee9':'#fff',stroke:'#bdcdce'}));
      group.append(shape('text',{x:500,y:yAddress(index)+5,'font-size':12,fill:'#173c43'}, `${address} ${outside ? `(+${outside} other devices) ` : ''}${info?.name || ''}`.slice(0,49)));
      action(group, () => {this.address = this.address === address ? '' : address; this.device = ''; this.page = 0; this.render();});
    }
  }
  scopedSignals() {
    return (this.data?.evidence.devices || []).filter(device => !this.focus || device.locations.includes(this.focus)).flatMap(device => device.signals);
  }
  eventAddresses() {return this.data ? [...followedAddresses(this.scopedSignals(), this.follow)] : null;}
  setFollow(selection) {
    this.follow = selection; this.device = ''; this.address = ''; this.page = 0; this.timelinePaused = false; this.timelineEvents = []; this.render(); this.onFollow();
  }
  noteRead(addresses, since, error = '') {
    const expected = [...new Set(this.scopedSignals().filter(signal => signal.flags.read && signal.flags.communication && addresses.includes(signal.sending_address)).map(signal => `${signal.sending_address}:${signal.device}`))];
    this.readAttempts.push({addresses, since, error, expected, responders: new Set()});
    this.readAttempts = this.readAttempts.slice(-30); this.render();
  }
  renderTimeline(signals) {
    const card = add('section', '', this.body, 'overview-card');
    add('h3', this.follow ? 'Following selected path' : 'Investigation timeline', card);
    add('p', this.follow ? `${this.follow.kind}: ${this.follow.id} · selected topic links plus one-hop context within the chosen locations.` : 'Events for this topic and location. Choose a device, address or signal, then Follow this path.', card, 'muted');
    const controls = add('div', '', card, 'overview-controls');
    const pause = add('button', this.timelinePaused ? 'Resume timeline' : 'Pause timeline', controls);
    pause.onclick = () => {this.timelinePaused = !this.timelinePaused; this.render();};
    const range = add('select', '', controls); range.setAttribute('aria-label','Timeline time range');
    for (const [value,label] of [[5,'Last 5 minutes'],[30,'Last 30 minutes'],[0,'Retained events']]) {const option = add('option',label,range); option.value=value;}
    range.value=this.timelineMinutes; range.onchange=()=>{this.timelineMinutes=Number(range.value);this.timelinePaused=false;this.render();};
    if (this.follow) {const clear=add('button','Stop following path',controls); clear.onclick=()=>this.setFollow(null);}
    const addresses = followedAddresses(signals, this.follow);
    if (!this.timelinePaused) this.timelineEvents = this.data.events.filter(event => addresses.has(event.message.destination));
    const events = describeEvents(this.timelineEvents, this.data.connections).filter(event => !this.timelineMinutes || Date.now()-Date.parse(event.received)<=this.timelineMinutes*60000);
    const attempts = this.readAttempts.filter(attempt=>attempt.addresses.some(address=>addresses.has(address)));
    for (const attempt of attempts.slice(-5).reverse()) {
      const selectedAddresses = attempt.addresses.filter(address=>addresses.has(address));
      const responders = [...attempt.responders].filter(key=>selectedAddresses.some(address=>key.startsWith(address+':')));
      const elapsed = Math.max(0,Math.floor((Date.now()-attempt.since)/1000));
      const missing = attempt.expected.filter(key => selectedAddresses.some(address => key.startsWith(address+':')) && !attempt.responders.has(key));
      if (missing.length && elapsed > 10 && !attempt.error) {
        const gap = add('details', '', card); add('summary', `${missing.length} configured source/address responses not observed after this read (inconclusive)`, gap);
        for (const key of missing) add('p', key, gap);
      }
      add('p', `${new Date(attempt.since).toLocaleTimeString()} · ${attempt.error ? 'Read publication failed: '+attempt.error : 'Read request published'} · ${selectedAddresses.join(', ')} · ${responders.length} source/address responses observed${!responders.length&&!attempt.error ? elapsed>10 ? ' · No response observed within 10s; inconclusive.' : ' · Waiting for response…' : ''}`,card,'evidence-note');
    }
    add('p', `${events.length} events shown from at most 200 retained events for this path. Shared addresses can include other rooms. Read responses are observations, not correlated acknowledgements.`,card,'muted');
    if (!events.length) add('p','No events in this time window. Silence alone does not establish a fault.',card);
    const list=add('ol','',card,'investigation-events');
    for (const event of [...events].reverse().slice(0,100)) {
      const item=add('li','',list); const message=event.message;
      const value=event.valueEvent ? `${event.changed?JSON.stringify(event.before)+' → ':''}${JSON.stringify(message.value)} ${message.unit||''}` : '';
      add('strong',`${event.action}: ${event.name}${value?' · '+value:''}`,item);
      add('small',`${new Date(event.received).toLocaleString()} · Source ${message.deviceid} · Address ${message.destination}${event.elapsedSeconds === null ? '' : ` · ${event.elapsedSeconds.toFixed(1)}s after previous event`}`,item);
      const details=add('details','',item); add('summary','Telegram details',details); add('pre',JSON.stringify(message,null,2),details);
    }
    if(events.length>100)add('p','Showing newest 100 events. Narrow the time window or followed path for more detail.',card);
  }
  renderInspector(signal, parent) {
    const inspector = add('div', '', parent, 'signal-inspector'); inspector.dataset.inspector = '';
    add('h3', `${roleLabels[signal.role]} · ${signal.device_name}`, inspector);
    for (const text of [signal.name, signal.function, signal.observation_note, `Addresses: ${signal.addresses.join(', ')}`, `Sending address: ${signal.sending_address || 'unknown'}`, `Shared across locations: ${signal.shared_addresses.join(', ') || 'none identified'}`]) if (text) add('p', text, inspector);
    add('p', `Flags: ${Object.entries(signal.flags).filter(([,enabled]) => enabled).map(([name]) => name).join(', ') || 'none'}`, inspector);
    for (const observation of signal.observations) add('p', `${observation.address} · ${observation.message.deviceid} · ${JSON.stringify(observation.message.value)} ${observation.message.unit || ''} · ${observation.received}`, inspector);
    if (signal.other_sources.length) add('p', `Other sources seen on linked addresses: ${signal.other_sources.join(', ')}. Their values are kept separate.`, inspector);
    const followButton = add('button', 'Follow this path', inspector); followButton.onclick = () => this.setFollow({kind:'signal', id:signal.object_id});
    const button = add('button', 'Read this signal', inspector); button.disabled = !(signal.flags.read && signal.flags.communication && signal.sending_address);
    button.onclick = () => this.onRead([signal.sending_address]);
  }
}
