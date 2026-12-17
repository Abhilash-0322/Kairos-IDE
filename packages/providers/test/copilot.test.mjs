import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COPILOT_UNTRUSTED_NOTICE, copilotAdapter, copilotSessionIdFor, isRefusal, loadManifest, storedArgv, launchPromptText, resolveLaunch, statusPolicyFor } from '@kairos/providers';
const manifest = () => loadManifest().find(e => e.provider === 'copilot');
const req = {session_id:'0193a0c0-0000-7000-8000-0000000000aa', runtime_epoch:1, binary:'/opt/homebrew/bin/copilot', cwd:'/work/agent', runtime_version:'1.0.121'};
const probe = stdout => copilotAdapter.probe({os:'macos', binary:req.binary, run:async () => ({code:0, stdout, stderr:'', timedOut:false})});
test('Copilot recognizes only the qualified installed version and unknown versions cannot launch native features', async () => {
  assert.equal((await probe('GitHub Copilot CLI 1.0.121.\nRun copilot update')).matched, true);
  for (const version of ['1.0.122','9.0.0']) {
    const p = await probe(`GitHub Copilot CLI ${version}.`);
    assert.equal(p.matched, false);
    assert.equal(isRefusal(copilotAdapter.launchSpec(req,p.entry)),true);
  }
  assert.equal((await probe('unrecognized output')).matched,false);
});
test('Copilot first prompt is interactive, exact UUID is generation-scoped, resume never repeats it', () => {
  const m = manifest();
  const spec = copilotAdapter.launchSpec({...req,start_args:['-i','-synthetic prompt']},m);
  assert.equal(isRefusal(spec),false);
  const argv = storedArgv(spec);
  assert.equal(argv.at(-1),'--interactive=-synthetic prompt');
  assert.deepEqual(storedArgv(copilotAdapter.launchSpec({...req,start_args:['-i','synthetic prompt']},m)).slice(-2),['-i','synthetic prompt']);
  assert.equal(storedArgv(copilotAdapter.launchSpec({...req,start_args:['--interactive=-edge']},m)).at(-1),'--interactive=-edge');
  assert.equal(argv[argv.indexOf('--session-id')+1],copilotSessionIdFor(req.session_id,1));
  assert.notEqual(copilotSessionIdFor(req.session_id,1),copilotSessionIdFor(req.session_id,2));
  const resume = copilotAdapter.resumeSpec({...req,permissions:'bypass',provider_session_id:copilotSessionIdFor(req.session_id,1),start_args:['-i','MUST NOT REPLAY']},m);
  assert.equal(isRefusal(resume),false);
  assert.equal(storedArgv(resume).includes('MUST NOT REPLAY'),false);
  assert.equal(storedArgv(resume).includes('-i'),false);
});
test('Copilot rejects session stealing, noninteractive mode, context suppression and malformed launch inputs', () => {
  for (const argv of [['-p','hello'],['--prompt=hello'],['--session-id','other'],['--resume=other'],['--continue'],['-C','/elsewhere'],['--no-custom-instructions'],['--plugin-dir','/unowned'],['positional prompt']]) {
    assert.equal(isRefusal(copilotAdapter.launchSpec({...req,argv},manifest())),true,JSON.stringify(argv));
  }
  for (const start_args of [['hello'],['-p','hello'],['-i','a','b'],['-i','a\0b']]) assert.equal(isRefusal(copilotAdapter.launchSpec({...req,start_args},manifest())),true);
});
test('Copilot configured-default resume reports retained elevation honestly and refuses malformed IDs', () => {
  const resumed = copilotAdapter.resumeSpec({...req,provider_session_id:req.session_id},manifest());
  assert.equal(isRefusal(resumed),false);
  assert.ok(resumed.notices.some(n => n.includes('retains saved native permissions')));
  for (const id of ['prefix','latest','../other',null]) assert.equal(isRefusal(copilotAdapter.resumeSpec({...req,permissions:'bypass',provider_session_id:id},manifest())),true);
});
test('Copilot hook identity, malformed payload, subagent isolation and prompt privacy', () => {
  const m = manifest();
  const binding = {session_id:req.session_id,runtime_epoch:1,received_at:1000,provider_session_id:req.session_id};
  const event = {hook_event_name:'Stop',session_id:req.session_id,kairos_observed_at:900};
  const obs = copilotAdapter.normalizeHook(event,m,binding);
  assert.equal(obs.state,'waiting_input'); assert.equal(obs.ends,'turn');
  const child = copilotAdapter.normalizeHook({...event,agent_id:'child',parent_agent_id:'parent'},m,binding);
  assert.equal(child.state,null); assert.equal(child.ends,null); assert.equal(child.detail.subagent,true);
  for (const raw of [null,[],{}, {...event,session_id:'bad'}, {...event,session_id:'0193a0c0-0000-7000-8000-0000000000bb'}, {...event,hook_event_name:'Invented'}, {...event,padding:'x'.repeat(66000)}]) assert.equal(copilotAdapter.normalizeHook(raw,m,binding).rejected,true);
  const prompt = copilotAdapter.normalizeHook({...event,hook_event_name:'UserPromptSubmit',user_prompt:'PRIVATE',prompt:'PRIVATE'},m,binding);
  assert.equal(JSON.stringify(prompt).includes('PRIVATE'),false);
});
test('owned context stays outside checkout, unverified context stays gated, no hook credential enters launch', () => {
  const m = manifest();
  assert.equal(statusPolicyFor(m).sources.hook.enabled,false);
  assert.equal(statusPolicyFor(m).sources.transcript.enabled,true);
  const base = {...req,runtime_dir:'/Users/test/Library/Application Support/Kairos/runtimes/r1',context:{text:'Synthetic engineering contract',path:'/Users/test/Library/Application Support/Kairos/runtimes/r1/kairos-context.md'}};
  const spec = copilotAdapter.launchSpec(base,m);
  assert.equal(spec.runtime.hooks,'none');
  assert.equal(spec.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS.literal,base.runtime_dir);
  assert.deepEqual(spec.files.map(f=>f.name),['kairos.instructions.md']);
  assert.equal(spec.files[0].contents,'Synthetic engineering contract');
  assert.ok(spec.files.every(f=>f.mode===0o600));
  const unqualified=structuredClone(m);unqualified.launch.context_config_key.state='documented';
  assert.equal(copilotAdapter.launchSpec(base,unqualified).env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS,undefined);
  const token='a'.repeat(64);
  const resolved=resolveLaunch(spec,m,{HOME:'/Users/test',KAIROS_HOOK_TOKEN:'stale',KAIROS_SESSION_ID:'stale'},{reportToken:'report',hookToken:token,secret:()=>{throw Error('unexpected secret')}});
  assert.equal(resolved.env.KAIROS_HOOK_TOKEN,undefined);
  assert.equal(resolved.env.KAIROS_SESSION_ID,req.session_id);
  assert.equal(JSON.stringify(resolved).includes(token),false);
  assert.equal(launchPromptText('copilot',['-i','-hello']),'-hello');
  assert.equal(launchPromptText('copilot',['-p','hello']),null);
  assert.equal(launchPromptText('codex',['--','-hello']),'-hello');
});
test('Copilot permission flags retain native semantics and unknown probes never enable features', async () => {
  for (const [mode,flag] of [['ask',null],['bypass','--allow-all']]) {
    const spec = copilotAdapter.launchSpec({...req,permissions:mode},manifest());
    if (flag) assert.ok(storedArgv(spec).includes(flag));
    else assert.equal(storedArgv(spec).some(a=>a==='--allow-all'||a==='--assisted-approval'),false);
  }
  // KAI-148: Allow all also trusts the worktree for this run (exact "true"); the configured default never does.
  assert.deepEqual(copilotAdapter.launchSpec({...req,permissions:'bypass'},manifest()).env.COPILOT_ALLOW_ALL,{literal:'true'});
  assert.equal(copilotAdapter.launchSpec({...req,permissions:'ask',argv:['--allow-all']},manifest()).env.COPILOT_ALLOW_ALL,undefined);
  const resumedBypass=copilotAdapter.resumeSpec({...req,permissions:'bypass',provider_session_id:copilotSessionIdFor(req.session_id,1)},manifest());
  assert.deepEqual(resumedBypass.env.COPILOT_ALLOW_ALL,{literal:'true'});
  assert.equal(copilotAdapter.launchSpec({...req,folder_trusted:false},manifest()).notices.includes(COPILOT_UNTRUSTED_NOTICE),true);
  for (const trusted of [true,null,undefined]) assert.equal(copilotAdapter.launchSpec({...req,folder_trusted:trusted},manifest()).notices.includes(COPILOT_UNTRUSTED_NOTICE),false);
  assert.equal(copilotAdapter.launchSpec({...req,permissions:'auto'},manifest()).code,'E_LAUNCH_UNSUPPORTED');
  assert.equal(copilotAdapter.launchSpec({...req,argv:['--assisted-approval']},manifest()).code,'E_LAUNCH_UNSUPPORTED');
  for (const run of [async()=>{throw Error('not found')},async()=>({code:0,timedOut:true,stdout:'GitHub Copilot CLI 1.0.121.',stderr:''}),async()=>({code:1,timedOut:false,stdout:'GitHub Copilot CLI 1.0.121.',stderr:'bad'})]) {
    const p = await copilotAdapter.probe({os:'macos',binary:req.binary,run});
    assert.equal(p.matched,false);
    assert.equal(isRefusal(copilotAdapter.launchSpec(req,p.entry)),true);
  }
  const p=await copilotAdapter.probe({os:'linux',binary:req.binary,run:async()=>({code:0,timedOut:false,stdout:'GitHub Copilot CLI 1.0.121.',stderr:''})});
  assert.equal(p.matched,false);
});
