// Synthetic records shaped from Gemini CLI 0.73.0 chat files (ChatRecordingService.recordMessageTokens).
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GeminiUsageReader,parseTranscriptLines,scanGeminiSessions,shapeUsageSessions,reportedTotal} from '@kairos/analytics';

const id='3f1c2a4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b';
const header=(sessionId=id,kind='main')=>JSON.stringify({sessionId,projectHash:'0'.repeat(64),startTime:'2026-12-14T18:34:00.000Z',lastUpdated:'2026-12-14T18:34:00.000Z',kind});
const reply=(mid,tokens,extra={})=>JSON.stringify({id:mid,timestamp:'2026-12-14T18:34:05.000Z',type:'gemini',content:'CANARY reply',thoughts:[{subject:'CANARY',description:'CANARY'}],tokens,model:'gemini-2.5-pro',...extra});
const t1={input:1000,output:40,cached:600,thoughts:10,tool:5,total:1055};
const user=JSON.stringify({id:'u1',timestamp:'2026-12-14T18:34:01.000Z',type:'user',content:[{text:'CANARY prompt'}]});

test('Gemini usage counts each message once by ID: tool prompt is input, thoughts are output, cache is inside input',()=>{
 const r=new GeminiUsageReader();
 assert.equal(r.next(user),null);
 assert.equal(r.next(reply('m1',undefined)),null,'a copy before tokens arrive is not a turn');
 const t=r.next(reply('m1',t1));
 assert.equal(t.key,'m1');assert.equal(t.model,'gemini-2.5-pro');assert.equal(t.ts,Date.parse('2026-12-14T18:34:05.000Z'));
 assert.deepEqual(t.counts,{actual_input_tokens:1005,actual_output_tokens:50,actual_total_tokens:1055,cached_input_tokens:600});
 assert.equal(reportedTotal({provider:'gemini',...t.counts}),1055);
 assert.equal(r.next(reply('m1',t1,{toolCalls:[{id:'c1',name:'read_file',status:'success'}]})),null,'re-appended copies count once');
 assert.equal(r.next(JSON.stringify({$patch:{updates:[{id:'m1',tokens:t1}]}})),null);
 assert.equal(r.next(JSON.stringify({$rewindTo:'m1'})),null);
 for(const raw of ['{}','broken',reply('bad',{input:-1,output:'7'}),reply('x',{input:10,output:1,cached:11}),reply('bad id!',t1)]) assert.equal(new GeminiUsageReader().next(raw),null,raw);
});

test('Gemini transcript lines fold into uncached input, cache reads and context; no text leaves',()=>{
 const parsed=parseTranscriptLines('gemini',[header(),user,reply('m1',t1),reply('m1',t1),reply('m2',{input:1500,output:20,cached:1000,thoughts:0,tool:0,total:1520})],{timeZone:'UTC',keepTurns:true});
 assert.equal(parsed.turns,2);
 assert.deepEqual(parsed.totals,{uncached_input:405+500,cache_read:1600,cache_write:0,output:70});
 assert.equal(parsed.first_context_tokens,1005);assert.equal(parsed.peak_context_tokens,1500);assert.equal(parsed.context_window,null);
 assert.deepEqual(parsed.models,['gemini-2.5-pro']);assert.deepEqual(Object.keys(parsed.days),['2026-12-14']);
 assert.equal(JSON.stringify(parsed).includes('CANARY'),false);
});

test('Gemini scan finds sessions by header ID across projects, adds subagent chats, skips legacy .json and look-alikes',async t=>{
 const root=mkdtempSync(join(tmpdir(),'kai218-gemini-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const chats=join(root,'repo','chats');mkdirSync(join(chats,id),{recursive:true});mkdirSync(join(root,'empty-project'));
 writeFileSync(join(chats,'session-2026-12-14T18-34-3f1c2a4e.jsonl'),[header(),user,reply('m1',t1)].join('\n')+'\n');
 writeFileSync(join(chats,id,'agent-1.jsonl'),[header('agent-1','subagent'),reply('s1',{input:200,output:10,cached:0,thoughts:0,tool:0,total:210})].join('\n')+'\n');
 // Same short ID, another session: only the header names the session.
 const other='3f1c2a4e-0000-4000-8000-000000000002';
 writeFileSync(join(chats,'session-2026-12-14T18-40-3f1c2a4e.jsonl'),[header(other),reply('o1',t1)].join('\n')+'\n');
 writeFileSync(join(chats,'session-2026-12-14T18-34-3f1c2a4e.json'),JSON.stringify({sessionId:id,messages:[JSON.parse(reply('m1',t1))]}));
 writeFileSync(join(chats,'session-2026-12-14T18-50-deadbeef.jsonl'),'no header');

 const scan=await scanGeminiSessions({root,sessionIds:[id.toUpperCase()],timeZone:'UTC'});
 assert.equal(scan.sessions.length,1);
 const s=scan.sessions[0];
 assert.equal(s.provider,'gemini');assert.equal(s.provider_session_id,id);assert.equal(s.files,2);
 assert.equal(s.turns,1);assert.equal(s.subagent_turns,1);assert.equal(s.context_window_source,null);
 assert.deepEqual(s.totals,{uncached_input:405+200,cache_read:600,cache_write:0,output:60});
 assert.equal(JSON.stringify(scan).includes('CANARY'),false);

 const all=await scanGeminiSessions({root,timeZone:'UTC'});
 assert.deepEqual(all.sessions.map((x)=>x.provider_session_id),[other,id]);
 assert.equal(all.files_skipped,0);

 const a={agent_id:'a',task_id:'t',task_key:'KAI-218',title:null,provider:'gemini',provider_session_id:id};
 const rows=shapeUsageSessions([a],[scan],{from:Date.parse('2026-12-14'),to:Date.parse('2026-12-15'),time_zone:'UTC'});
 assert.equal(rows.sessions.length,1);assert.equal(rows.sessions[0].provider,'gemini');assert.equal(rows.sessions[0].context_window,200000);
 assert.ok(rows.data_quality.some((n)=>n.includes('Claude and Gemini subagent')));
 assert.equal((await scanGeminiSessions({root,sessionIds:['3f1c2a4e-0000-4000-8000-000000000009']})).sessions.length,0);
});
