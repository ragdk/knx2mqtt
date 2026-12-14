import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signalState, graphLinks, deviceMatchesFocus } from '../../../src/knxmonitor/static/overview.mjs';

test('missing and input-only values stay unknown; zero is a real reading', () => {
  assert.equal(signalState({flags: {read:true}, observations:[]}).label, 'Not observed');
  assert.equal(signalState({flags: {write:true}, observations:[]}).label, 'Input only');
  const signal = {flags:{read:true}, observations:[{received:'2026-01-01T00:00:00Z', message:{value:0,unit:'%'}}]};
  assert.equal(signalState(signal, Date.parse('2026-01-01T00:01:00Z')).value, '0 %');
  assert.equal(signalState(signal, Date.parse('2026-01-01T01:00:00Z')).label, 'Older observation');
});

test('graph only connects devices with an explicit shared address', () => {
  const links = graphLinks([
    {device:'1.1.1',signals:[{addresses:['2/0/1','2/0/2']}]},
    {device:'1.1.2',signals:[{addresses:['2/0/1']},{addresses:['2/0/1']}]},
    {device:'1.1.3',signals:[{addresses:['2/0/3']}]},
  ]);
  assert.deepEqual([...links.get('2/0/1')], ['1.1.1','1.1.2']);
  assert.deepEqual([...links.get('2/0/3')], ['1.1.3']);
});

test('a linked device remains visible when focusing its related room', () => {
  const device = {locations: ['Floor / Plant room'], related_locations: ['Floor / Office']};
  assert.equal(deviceMatchesFocus(device, 'Floor / Office'), true);
  assert.equal(deviceMatchesFocus(device, 'Floor / Plant room'), true);
  assert.equal(deviceMatchesFocus(device, 'Floor / Other office'), false);
});
