import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readingCandidates, aggregateReadings, linkDirection, linkFlags, followedAddresses, describeEvents} from '../../../src/knxmonitor/static/investigation.mjs';
const now=Date.parse('2026-01-01T12:00:00Z');
const signal=(device,value,received='2026-01-01T11:59:00Z')=>({device,object_id:device,role:'temperature',name:'Room sensor',text:'Temperature sensor',function:'°C',observations:[{address:'1/0/1',received,message:{value,unit:'°C'}}],addresses:['1/0/1']});

test('controller sensor is a labelled candidate, fresh sources precede stale ones',()=>{
 const readings=readingCandidates([signal('panel',20),signal('pir',19),{device:'pir',role:'heating_demand'}],'temperature',now);
 assert.equal(readings[0].signal.device,'pir');
 assert.match(readings[0].reason,/not established/);
 const stale=readingCandidates([signal('panel',20),signal('pir',19,'2026-01-01T10:00:00Z'),{device:'pir',role:'heating_demand'}],'temperature',now);
 assert.equal(stale[0].signal.device,'panel');
});
test('aggregates deduplicate source/address and exclude stale readings, units cannot mix',()=>{
 const readings=readingCandidates([signal('a',20),signal('a',20),signal('b',22),signal('c',30,'2026-01-01T10:00:00Z')],'temperature',now);
 assert.equal(readings.length,3);
 assert.deepEqual(aggregateReadings(readings,'median'),{value:21,unit:'°C',count:2,excluded:1,min:20,max:22});
 readings[1].observation.message.unit='°F';
 assert.equal(aggregateReadings(readings,'mean'),null);
});
test('directions honour communication flags, primary sending address and read-only responses',()=>{
 const connection={address:'1/0/1',participants:[{device:'a',sending_address:'1/0/1',flags:{communication:true,read:true}}, {device:'b',sending_address:'1/0/2',flags:{communication:true,transmit:true,write:true}}, {device:'c',sending_address:'1/0/1',flags:{communication:false,transmit:true}}]};
 assert.deepEqual(linkDirection(connection,'a'),{sends:true,receives:false,responseOnly:true});
 assert.equal(linkDirection(connection,'b').sends,false);
 assert.equal(linkDirection(connection,'b').receives,true);
 assert.equal(linkDirection(connection,'c').sends,false);
 assert.equal(linkFlags(connection,'a'),'R');
 assert.equal(linkFlags(connection,'b'),'W');
 assert.equal(linkFlags(connection,'c'),'—');
 connection.participants[0].flags = {communication:true, read:true, write:true, transmit:true, update:true};
 assert.equal(linkFlags(connection,'a'),'R / W / T / U');
});
test('one-hop follow includes connected input/output context without recursive expansion',()=>{
 const signals=[{object_id:'set',device:'panel',addresses:['1/0/1']},{object_id:'input',device:'pir',addresses:['1/0/1']},{object_id:'demand',device:'pir',addresses:['1/0/2']},{object_id:'target',device:'valve',addresses:['1/0/2','1/0/3']}];
 assert.deepEqual([...followedAddresses(signals,{kind:'signal',id:'set'})],['1/0/1','1/0/2']);
});
test('event changes are source-specific and read requests do not overwrite previous values',()=>{
 const events=[['a',20,'GROUP_WRITE'],['b',30,'GROUP_WRITE'],['a',null,'GROUP_READ'],['a',22,'GROUP_RESPONSE']].map(([deviceid,value,kind],index)=>({id:index,received:`2026-01-01T12:00:0${index}Z`,message:{deviceid,value,knx_message_type:kind,destination:'1/0/1'}}));
 const described=describeEvents(events,[]);
 assert.equal(described[1].before,undefined);
 assert.equal(described[3].before,20);
 assert.equal(described[3].changed,true);
 assert.equal(described[3].elapsedSeconds,1);
});
