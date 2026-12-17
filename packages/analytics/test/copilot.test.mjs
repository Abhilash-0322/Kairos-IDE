// Synthetic records shaped from installed 1.0.121 copilot-sdk/generated/session-events.d.ts.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CopilotUsageReader,parseTranscriptLines,scanCopilotSessions,shapeUsageSessions,reportedTotal} from '@kairos/analytics';
const id='00000000-0000-4000-8000-000000000001';
const usage=(key='event1',extra={})=>JSON.stringify({type:'assistant.usage',id:key,timestamp:'2026-12-07T20:00:00Z',data:{apiCallId:'call1',model:'claude-sonnet-4.6',inputTokens:100,cacheReadTokens:20,cacheWriteTokens:10,outputTokens:7,...extra}});
test('Copilot usage counts concrete serving model once per API call, including cache inside input',()=>{
 const r=new CopilotUsageReader();const t=r.next(usage());
 assert.equal(t.model,'claude-sonnet-4.6');assert.equal(t.counts.actual_input_tokens,100);assert.equal(t.counts.cached_input_tokens,30);
 assert.equal(reportedTotal({provider:'copilot',...t.counts}),107);
 assert.equal(r.next(usage('event2')),null);assert.equal(r.next(usage()),null);
 for(const raw of ['{}','broken',usage('bad',{inputTokens:-1,outputTokens:'7',cacheReadTokens:-1,cacheWriteTokens:-1})]) assert.equal(new CopilotUsageReader().next(raw),null);
 const parsed=parseTranscriptLines('copilot',[usage(),usage('event2'),JSON.stringify({type:'session.usage_info',data:{inputTokens:1000}})]);
 assert.deepEqual(parsed.totals,{uncached_input:0,cache_read:0,cache_write:0,output:0});assert.equal(parsed.turns,0);
 assert.equal(JSON.stringify(parsed).includes('CANARY'),false);
});
test('Copilot scan exact session dirs, excludes checkpoints, forwarded copies and aggregate snapshots',async t=>{
 const root=mkdtempSync(join(tmpdir(),'kai148-transcript-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 mkdirSync(join(root,id));writeFileSync(join(root,id,'events.jsonl'),[JSON.stringify({type:'session.shutdown',data:{modelMetrics:{'claude-sonnet-4.6':{usage:{inputTokens:100,cacheReadTokens:20,cacheWriteTokens:10,outputTokens:7}}}}}),JSON.stringify({type:'user.message',data:{content:'CANARY'}})].join('\n'));
 const scan=await scanCopilotSessions({root,sessionIds:[id],timeZone:'UTC',keepTurns:true});assert.equal(scan.sessions.length,1);assert.equal(scan.sessions[0].model,'claude-sonnet-4.6');assert.equal(scan.sessions[0].turns,0);assert.equal(JSON.stringify(scan).includes('CANARY'),false);
 const a={agent_id:'a',task_id:'t',task_key:'KAI-1',title:null,provider:'copilot',provider_session_id:id};
 const rows=shapeUsageSessions([a,{...a,agent_id:'duplicate'}],[scan],{from:Date.parse('2026-12-07'),to:Date.parse('2026-12-08'),time_zone:'UTC'});
 assert.equal(rows.sessions.length,1);assert.equal(rows.sessions[0].provider,'copilot');assert.deepEqual(rows.sessions[0].totals,{uncached_input:70,cache_read:20,cache_write:10,output:7});
 assert.equal((await scanCopilotSessions({root,sessionIds:['00000000-0000-4000-8000-000000000002']})).sessions.length,0);
});

test('durable Copilot shutdown replaces cumulative checkpoint, never adds transient calls or subagent summaries',()=>{
 const metric=n=>({requests:{count:2},usage:{inputTokens:n,cacheReadTokens:20,cacheWriteTokens:10,outputTokens:7}});
 const rows=[JSON.stringify({type:'session.usage_checkpoint',data:{providerModelMetrics:[{provider:null,modelId:'model-a',metrics:metric(50)}]}}),usage(),JSON.stringify({type:'session.shutdown',data:{modelMetrics:{'model-a':metric(100)},agentMetrics:{main:{modelMetrics:{'model-a':metric(100)}}}}}),JSON.stringify({type:'session.shutdown',data:{modelMetrics:{'model-a':metric(100)}}})];
 const parsed=parseTranscriptLines('copilot',rows);
 assert.deepEqual(parsed.totals,{uncached_input:70,cache_read:20,cache_write:10,output:7});
 assert.equal(parsed.turns,0,'aggregate counts cannot establish conversation turns');
 assert.equal(parsed.peak_context_tokens,0,'aggregate input cannot establish peak context');
 assert.deepEqual(parsed.models,['model-a']);assert.deepEqual(Object.keys(parsed.days),['unknown']);
});

test('Copilot malformed or absent snapshots stay unavailable; currentModel never becomes usage identity',async t=>{
 const root=mkdtempSync(join(tmpdir(),'kai148-unknown-'));t.after(()=>rmSync(root,{recursive:true,force:true}));mkdirSync(join(root,id));
 writeFileSync(join(root,id,'events.jsonl'),JSON.stringify({type:'session.shutdown',data:{currentModel:'auto',modelMetrics:{bad:{usage:{inputTokens:-1,outputTokens:7,cacheReadTokens:0,cacheWriteTokens:0}}}}}));
 assert.equal((await scanCopilotSessions({root,sessionIds:[id]})).sessions.length,0);
 const noModel=parseTranscriptLines('copilot',[JSON.stringify({type:'session.usage_checkpoint',data:{providerModelMetrics:[{provider:null,modelId:null,metrics:{usage:{inputTokens:10,outputTokens:2,cacheReadTokens:0,cacheWriteTokens:0}}}]}})]);
 assert.deepEqual(noModel.models,[]);assert.equal(noModel.totals.uncached_input,10);
});
