import assert from 'node:assert/strict';
import {test} from 'node:test';
import {providerCreateBody, USAGE} from '@kairos/cli';
import {launchBody, promptArgs, SCHEDULED_LAUNCH_PROVIDERS, ARGV_PROMPT_PROVIDERS} from '@kairos/domain/schedule';
const input={task:'t',agent:null,provider:'gemini',argv:['--model','gemini-2.5-pro'],cols:160,rows:50,prompt:'-synthetic',role:'orchestrator'};
test('Gemini CLI and scheduler send the same interactive first prompt, role, argv and permission mode',()=>{
  const cli=providerCreateBody({...input,permissions:'acceptEdits'});
  assert.deepEqual(cli.provider_options,{argv:input.argv,start_args:['-i','-synthetic'],role:'orchestrator',permissions:'acceptEdits'});
  assert.equal(providerCreateBody({...input,binary:'/opt/homebrew/bin/gemini'}).provider_options.binary,'/opt/homebrew/bin/gemini');
  assert.throws(()=>providerCreateBody({...input,binary:'gemini'}),/absolute/);
  assert.throws(()=>providerCreateBody({...input,codexHome:'/tmp/codex'}),/codex/);
  assert.throws(()=>providerCreateBody({...input,permissions:'auto'}),/ask, acceptEdits, plan, bypass/);
  const scheduled=launchBody({command_id:'c',task_id:'t',provider:'gemini',provider_options:{argv:input.argv,role:'orchestrator',permissions:'acceptEdits'},prompt:input.prompt,title:'synthetic'});
  assert.deepEqual(scheduled.provider_options,cli.provider_options);
  assert.ok(SCHEDULED_LAUNCH_PROVIDERS.includes('gemini'));
  assert.ok(ARGV_PROMPT_PROVIDERS.includes('gemini'));
  assert.deepEqual(promptArgs('-synthetic','gemini'),['-i','-synthetic']);
  assert.match(USAGE,/claude\|copilot\|gemini/);
});
