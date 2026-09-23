import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocationSelection } from '../../../src/knxmonitor/static/location-tree.mjs';

function node(id, addresses = [], children = []) {
  return {id, direct_devices: [], direct_destinations: addresses, children};
}

test('selecting a branch includes descendants and deduplicates addresses', () => {
  const selection = new LocationSelection([node('building', [], [
    node('floor', [], [node('room1', ['1/0/1']), node('room2', ['1/0/1', '1/0/2'])]),
  ])]);
  selection.toggle('building', true);
  assert.deepEqual([...selection.addresses()].sort(), ['1/0/1', '1/0/2']);
  assert.deepEqual(selection.state('building'), {checked: true, indeterminate: false});
  selection.toggle('room1', false);
  assert.deepEqual(selection.state('building'), {checked: false, indeterminate: true});
  assert.deepEqual(selection.state('floor'), {checked: false, indeterminate: true});
  selection.toggle('room1', true);
  assert.equal(selection.state('building').checked, true);
  selection.toggle('floor', false);
  assert.equal(selection.selected.size, 0);
});

test('partial branches retain their directly assigned devices', () => {
  const selection = new LocationSelection([node('floor', ['1/0/3'], [node('room', ['1/0/1'])])]);
  selection.toggle('floor', true);
  selection.toggle('room', false);
  assert.deepEqual([...selection.selected], ['floor']);
  assert.deepEqual([...selection.addresses()], ['1/0/3']);
  assert.equal(selection.state('floor').indeterminate, true);
});

test('empty locations and distinct IDs remain selectable', () => {
  const selection = new LocationSelection([node('floor1', [], [node('office1')]), node('floor2', [], [node('office2')])]);
  selection.toggle('office1', true);
  assert.equal(selection.state('floor1').checked, true);
  assert.equal(selection.state('floor2').checked, false);
});
