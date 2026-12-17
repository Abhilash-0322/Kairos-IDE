// Run through a managed generic Kairos session. Uses only synthetic data in a disposable daemon.
// No user settings, credentials, or real transcripts are copied or changed.
import assert from 'node:assert/strict';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';import {fileURLToPath} from 'node:url';
import {ksp} from '@kairos/ksp';import {uuidv7} from '@kairos/storage';
import {scanCopilotSessions} from '@kairos/analytics';
import {callModel,runModel} from '../dist/core-agents/model-call.js';
import {updateCoreSettings} from '../dist/core-agents/settings.js';
import {PLACEMENT_SCHEMA,PLACEMENT_SYSTEM_PROMPT,placementMessage,validatedPlacement,EXTRACTION_SCHEMA,EXTRACTION_SYSTEM_PROMPT,extractionMessage,shortlist,validateAtom} from '../dist/core-agents/prompts.js';
import {ACTIVITY_SCHEMA,ACTIVITY_SYSTEM_PROMPT,activityMessage,validatedActivity} from '../dist/core-agents/activity.js';
import {createStewardCall} from '../dist/development/tools/steward.js';
import {runGeneratorTurn} from '../dist/development/tools/contracts.js';
import {parseContractGeneratorReply} from '@kairos/domain/development';
import {createQChatService} from '../dist/qchat/service.js';
import {processRunner} from '../dist/qchat/runner.js';
import {startDaemon} from '../dist/daemon.js';
import {client,socketPath} from './helpers.mjs';import {migrationsWithPending} from './migrations-pending.mjs';

const support=mkdtempSync('/tmp/kai148-copilot-sanity-');
const env={...process.env,PATH:'/usr/bin:/bin'}; // Reproduce the installed daemon's minimal PATH.
const binary=process.env.KAIROS_COPILOT_SANITY_BINARY??'/opt/homebrew/bin/copilot';
const report={checks:[],native:[],usage:[]};
const events=text=>text.split('\n').flatMap(line=>{try{return[JSON.parse(line)]}catch{return[]}});
function observe(name,stdout){
 const ev=events(stdout);
 report.native.push({name,session_id:ev.findLast(e=>e.type==='result')?.sessionId,tool_starts:ev.filter(e=>e.type==='tool.execution_start').map(e=>e.data.toolName),
  model_tools:ev.filter(e=>e.type==='session.usage_checkpoint').flatMap(e=>(e.data.promptCacheBreakState??[]).flatMap(c=>Object.values(c.models??{}).map(m=>({model:m.model,tool_count:m.tool_count,tools:m.tools?.map(t=>t.name)})))),
  result:ev.findLast(e=>e.type==='result')?.exitCode});
}
const modelOptions=name=>({env,resolve:()=>binary,recordCopilotUsage:rows=>report.usage.push(...rows.map(r=>({name,...r}))),run:async(...args)=>{const stdout=await runModel(...args);observe(name,stdout);return stdout;}});
const settings={provider:'copilot',model:'auto',effort:null};
const check=(name,detail={})=>{report.checks.push({name,ok:true,...detail});console.log(`${name}: PASS`);};
let daemon,desk,chat;const migrations=migrationsWithPending();
try{
 const named=validatedPlacement(await callModel({settings,message:placementMessage('Build a synthetic login test',{projectName:'Synthetic',joining:null}),schema:PLACEMENT_SCHEMA,systemPrompt:PLACEMENT_SYSTEM_PROMPT},modelOptions('placement')));
 assert.match(named.title,/login|test/i);check('placement');
 const prompt='In this project always run the linter before committing.';
 const catalog=shortlist(prompt,[{id:'synthetic-project',name:'Synthetic'}],[],{projectId:'synthetic-project',taskId:null});
 const extracted=await callModel({settings,message:extractionMessage(catalog,null,prompt),schema:EXTRACTION_SCHEMA,systemPrompt:EXTRACTION_SYSTEM_PROMPT},modelOptions('extraction'));
 assert.ok(Array.isArray(extracted.atoms));assert.ok(extracted.atoms.some(a=>validateAtom(a,catalog,prompt)!==null));check('extraction');
 const activity=validatedActivity(await callModel({settings,message:activityMessage({task:{key:'SYN-1',title:'Synthetic login test',summary:null},agent:{title:'Test builder',description:'Builds the login regression',activity:null},siblings:[],prompt:'Write the synthetic login regression test.'}),schema:ACTIVITY_SCHEMA,systemPrompt:ACTIVITY_SYSTEM_PROMPT},modelOptions('activity')));
 assert.equal(activity.ok,true);assert.match(activity.text,/login|regression|test/i);check('activity');
 updateCoreSettings(support,{'placement.provider':'copilot'});
 const steward=createStewardCall({...modelOptions('steward'),support,newId:()=>uuidv7(),recordUsage:e=>report.usage.push({name:'steward',...e})});
 const proposal=await steward('Synthetic project, planning phase. No tasks, no files, and no evidence. Propose no links and no step changes.');assert.deepEqual(proposal.links,[]);assert.deepEqual(proposal.steps,[]);check('steward');
 const generated=await runGeneratorTurn('Synthetic qualification. Return exactly these blocks with one rule in each: === agent-contract.md === then # Synthetic engineering and a rule requiring test evidence; === orchestration.md === then # Synthetic orchestration and a rule requiring disjoint file ownership.',{workspace:support,directories:[support],documents:[]},{provider:'copilot',env,resolve:()=>binary,runId:uuidv7(),run:modelOptions('contracts').run,recordUsage:e=>report.usage.push({name:'contracts',...e})});
 assert.match(parseContractGeneratorReply(generated.text).engineering,/synthetic/i);check('contracts');
 // Internal calls must expose ZERO tools. The installed native receipts establish this directly.
 for(const row of report.native){assert.equal(row.result,0);assert.equal(row.tool_starts.length,0);for(const model of row.model_tools)assert.equal(model.tool_count,0);}
 check('internal-tool-isolation');
 // Restore defaults in this scratch daemon: its own incidental naming never starts another real model.
 updateCoreSettings(support,{'placement.provider':'claude','placement.enabled':false,'capture.enabled':false,'activity.enabled':false});
 daemon=await startDaemon({support,supportOverridden:true,version:'copilot-sanity',strictKsp:true,testNoContextWatch:true,testNoDialogs:true,migrationsDir:migrations.dir,echo:()=>{},testReports:{timers:false,resultsRoot:null},testSchedules:{timers:false}});
 const token=client.readToken(support);(await client.waitForReady(socketPath(support),token,{deadlineMs:20000})).client.close();
 desk=await ksp.KspClient.connect(socketPath(support),{strict:true});assert.equal((await desk.hello({token,role:'desktop',capabilities:[]})).ok,true);
 const call=async(type,body)=>{const r=await desk.request(type,body);assert.equal(r.ok,true,JSON.stringify(r.error));return r.body;};
 const project=(await call('project.create',{command_id:uuidv7(),name:'Copilot synthetic qualification'})).project_id;
 const task=(await call('task.create',{command_id:uuidv7(),project_id:project,title:'Synthetic task'})).task_id;
 mkdirSync(join(support,'tasks'),{recursive:true});
 const cli=join(support,'kairos');const cliMain=fileURLToPath(new URL('../../../apps/cli/dist/main.js',import.meta.url));const quote=s=>`'${s.replaceAll("'","'\\''")}'`;
 writeFileSync(cli,`#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cliMain)} "$@"\n`);chmodSync(cli,0o700);
 const runner={...processRunner,start:async spec=>{const p=await processRunner.start(spec);return{pid:p.pid,exited:p.exited.then(result=>{observe('qchat',readFileSync(spec.stdoutFile,'utf8'));return result;})};}};
 chat=createQChatService({support,storage:{query:async()=>null},identity:{projectsAfter:async()=>[{project_id:project,name:'Synthetic'}],tasksAfter:async()=>[(await call('task.get',{task_id:task})).task],task:async()=>({...((await call('task.get',{task_id:task})).task),agents:[]}),agent:async()=>null,trace:async()=>({})},
  contract:async()=>null,settings:()=>({provider:'copilot',model:null,effort:null,permission:'ask',auto_clear_minutes:null,orchestrator:{provider:'copilot',model:null,effort:null,permission:'bypass',watch:false,quiet:true,color:'#123456'}}),docs:()=>[],values:()=>({}),runner,resolve:name=>name==='kairos'?cli:name==='copilot'?binary:null,env,timers:false,recordUsage:e=>report.usage.push({name:'qchat',...e})});
 const request={role:'desktop',readonly:false};
 let row=(await call('task.get',{task_id:task})).task;
 await chat.send(request,{command_id:uuidv7(),conversation:'tab:main',project_id:project,text:`Synthetic authorized action: use kairos task update ${task} --revision ${row.revision} --title KAI148_ASSISTANT_OK. Do this now, then report the result.`});await chat.idle();
 let state=await chat.get(request,{conversation:'tab:main'});assert.equal(state.conversation.messages.at(-1).failed,undefined);assert.equal((await call('task.get',{task_id:task})).task.title,'KAI148_ASSISTANT_OK');check('qchat-assistant-action');
 await chat.send(request,{command_id:uuidv7(),conversation:'tab:orchestrator',project_id:project,text:`Synthetic authorized action: use kairos task status ${task} qa. Do this now, then report the result.`});await chat.idle();
 state=await chat.get(request,{conversation:'tab:orchestrator'});assert.equal(state.conversation.messages.at(-1).failed,undefined);assert.equal((await call('task.get',{task_id:task})).task.status,'qa');check('qchat-orchestrator-action');
 for(const row of report.native.filter(r=>r.name==='qchat')){assert.equal(row.result,0);assert.ok(row.tool_starts.includes('kairos_qchat-kairos_command'));for(const m of row.model_tools)assert.ok(m.tools.every(t=>t.startsWith('kairos_qchat-')));}
 assert.ok(report.usage.some(r=>(r.counts?.actual_input_tokens??r.actual_input_tokens??0)>0));
 check('qchat-tool-isolation-and-usage');
 const scan=await scanCopilotSessions({sessionIds:report.native.map(r=>r.session_id),timeZone:'UTC'});
 assert.equal(scan.sessions.length,report.native.length);
 const reportedInput=report.usage.reduce((sum,r)=>sum+(r.counts?.actual_input_tokens??r.actual_input_tokens??0),0);
 const scannedInput=scan.sessions.reduce((sum,s)=>sum+s.totals.uncached_input+s.totals.cache_read+s.totals.cache_write,0);
 assert.equal(scannedInput,reportedInput);
 report.transcripts={sessions:scan.sessions.length,input_tokens:scannedInput,models:[...new Set(scan.sessions.flatMap(s=>s.models))]};
 check('durable-transcript-reconciliation');report.ok=true;
}catch(error){report.ok=false;report.error=error.message;process.exitCode=1;console.error(`SANITY FAIL: ${error.message}`);}
finally{chat?.close();desk?.close();if(daemon){daemon.stop();await daemon.stopped;}migrations.cleanup();rmSync(support,{recursive:true,force:true});
 const output=process.argv[2];if(output)writeFileSync(output,JSON.stringify(report,null,2)+'\n');}
