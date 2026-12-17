import assert from 'node:assert/strict';
import {test} from 'node:test';
import {capturePromptsEnabled} from './sanity-copilot-installed.mjs';
test('installed Copilot acceptance reads the capture boolean, never truthiness of its settings envelope',()=>{
  assert.equal(capturePromptsEnabled({settings:{'capture.store_user_prompts':true}}),true);
  assert.equal(capturePromptsEnabled({settings:{'capture.store_user_prompts':false}}),false);
  for(const input of [true,false,{},null,{settings:{'capture.store_user_prompts':'false'}}])assert.throws(()=>capturePromptsEnabled(input),/actual capture boolean/);
});
