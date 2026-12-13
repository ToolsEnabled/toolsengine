import test from 'node:test';
import assert from 'node:assert/strict';
import {createToolsEngine} from '../src/server.js';
import {parseConfig} from '../src/config.js';
import {OPENAI_PLUGIN_TOOLS, assertPluginProfile, restrictPluginTools, restrictedPluginPath} from '../src/plugin-policy.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('plugin policy refuses wider configurations before browser startup', async () => {
 for (const patch of [{browser:true},{desktopProfileRoot:'/unused'}, {allowLocalNetwork:true},
   {firefoxDesktop:true},{desktopAllowSignIn:true},{pluginProfile:'unknown'}]) {
   let started=false;
   await assert.rejects(createToolsEngine({browser:false,pluginProfile:'openai',...patch},
     {makeBrowserBridge:()=>{started=true;throw Error('must not start');}}), /plugin profile/);
   assert.equal(started,false);
 }
});
test('plugin command line cannot combine its profile with private-network access',async()=>{
 await assert.rejects(parseConfig(['--plugin-profile','openai','--no-browser','--allow-local-network']), /private-network/);
});
test('future standalone capabilities never become plugin capabilities implicitly',()=>{
 const tools=[{name:'workspace.list'},{name:'future.external.execute'}];
 assert.deepEqual(restrictPluginTools(tools,'openai'),[tools[0]]);
 assert.equal(restrictPluginTools(tools,undefined),tools);
});

test('OpenAI file tools refuse protected paths and omit them from listing and search', async t => {
 const workspace=await fs.mkdtemp(path.join(process.platform==='win32'?os.userInfo().homedir:os.tmpdir(),'plugin-files-'));
 t.after(()=>fs.rm(workspace,{recursive:true,force:true}));
 const hidden=['.env','.codex/auth.json','.claude/projects/sample/history.jsonl','.git/config',
   '.codex/config.toml','AGENTS.md','private.key','nested/secrets.json','nested/.env.local',
   'logins.json','logins-backup.json','logins.json.bak','key4.db','key4.db-wal','cookies.sqlite','Login Data-journal'];
 for(const name of [...hidden,'notes.txt']){
   await fs.mkdir(path.dirname(path.join(workspace,name)),{recursive:true});
   await fs.writeFile(path.join(workspace,name),'synthetic match text');
 }
 const engine=await createToolsEngine({workspace,browser:false,pluginProfile:'openai'});
 t.after(()=>engine.close());
 for(const name of hidden){
   assert.equal((await engine.call('workspace.read_file',{path:name})).isError,true,name);
   assert.equal((await engine.call('workspace.write_file',{path:name,content:'changed'})).isError,true,name);
   assert.equal(await fs.readFile(path.join(workspace,name),'utf8'),'synthetic match text');
 }
 const listed=JSON.stringify(await engine.call('workspace.list',{path:'.'}));
 assert.match(listed,/notes\.txt/);
 assert.doesNotMatch(listed,/\.env|\.codex|\.claude|\.git|AGENTS\.md|private\.key/);
 const listValue=JSON.parse((await engine.call('workspace.list',{path:'.'})).content[0].text);
 assert.equal(listValue.skippedProtectedEntries,13);
 assert.match(listValue.protectedEntryRule,/protected-path policy/);
 const searched=JSON.stringify(await engine.call('workspace.search',{query:'synthetic match'}));
 assert.match(searched,/notes\.txt/);
 assert.doesNotMatch(searched,/secrets\.json|\.env|AGENTS\.md|private\.key/);
 assert.doesNotMatch(searched,/logins|key4\.db|cookies\.sqlite|Login Data-journal/);
 const searchValue=JSON.parse((await engine.call('workspace.search',{query:'synthetic match'})).content[0].text);
 assert.equal(searchValue.skipped.protectedEntries,15);
 const ordinary=await engine.call('workspace.read_file',{path:'notes.txt'});
 assert.notEqual(ordinary.isError,true);
 const standalone=await createToolsEngine({workspace,browser:false});
 t.after(()=>standalone.close());
 assert.notEqual((await standalone.call('workspace.read_file',{path:'.env'})).isError,true);
});

test('restrictPluginTools and assertPluginProfile reject unknown profiles and preserve exact OpenAI allowlist',()=>{
 assert.equal(Object.isFrozen(OPENAI_PLUGIN_TOOLS),true);
 assert.equal(OPENAI_PLUGIN_TOOLS.length,8);
 assert.equal(new Set(OPENAI_PLUGIN_TOOLS).size,OPENAI_PLUGIN_TOOLS.length);

 const sampleTools=[
   ...OPENAI_PLUGIN_TOOLS.map(name=>({name})),
   {name:'browser.navigate'},
   {name:'browser.snapshot'},
   {name:'browser.show'},
   {name:'browser.transfer_chrome_session'},
   {name:'desktop.capture'},
 ];
 const filtered=restrictPluginTools(sampleTools,'openai');
 assert.notEqual(filtered,sampleTools);
 assert.deepEqual(filtered.map(t=>t.name),[...OPENAI_PLUGIN_TOOLS]);
 assert.equal(sampleTools.length,13);

 for(const badProfile of ['','unknown','OPENAI','anthropic','default',null,42]){
   assert.throws(()=>restrictPluginTools(sampleTools,badProfile),/Unknown ToolsEngine plugin profile/);
   assert.throws(()=>assertPluginProfile({browser:false,pluginProfile:badProfile}),/Unknown ToolsEngine plugin profile/);
 }
 assert.doesNotThrow(()=>assertPluginProfile({browser:true,allowLocalNetwork:true}));
});

test('createToolsEngine refuses every disallowed OpenAI plugin option and unknown profile without starting bridges',async()=>{
 const disallowedPatches=[
   {profileDir:'/unused/profile'},
   {cdpEndpoint:'http://127.0.0.1:9222'},
   {browserExtension:true},
   {chromeHidden:true},
   {browserExecutable:'/unused/browser'},
   {browserChannel:'chrome'},
   {browserSandbox:false},
   {desktopLeftHalf:true},
   {privateDisplay:true},
   {browserViewRuntime:true},
   {pluginProfile:''},
   {pluginProfile:'OPENAI'},
   {pluginProfile:'custom-plugin'},
 ];
 for(const patch of disallowedPatches){
   let browserBridgeCalls=0, firefoxBridgeCalls=0;
   await assert.rejects(
     createToolsEngine({browser:false,pluginProfile:'openai',...patch},{
       makeBrowserBridge:()=>{browserBridgeCalls++; throw new Error('browser bridge must not start');},
       makeFirefoxBridge:()=>{firefoxBridgeCalls++; throw new Error('firefox bridge must not start');},
     }),
     /plugin profile/,
   );
   assert.equal(browserBridgeCalls,0,JSON.stringify(patch));
   assert.equal(firefoxBridgeCalls,0,JSON.stringify(patch));
 }
});

test('OpenAI plugin engine advertises only allowlisted tools, refuses non-allowlisted calls, and normalizes protected paths',async t=>{
 const workspace=await fs.mkdtemp(path.join(os.tmpdir(),'plugin-boundary-'));
 t.after(()=>fs.rm(workspace,{recursive:true,force:true}));
 let browserBridgeCalls=0, firefoxBridgeCalls=0;
 const engine=await createToolsEngine({workspace,browser:false,pluginProfile:'openai'},{
   makeBrowserBridge:()=>{browserBridgeCalls++; throw new Error('browser bridge must not start');},
   makeFirefoxBridge:()=>{firefoxBridgeCalls++; throw new Error('firefox bridge must not start');},
 });
 t.after(()=>engine.close());
 assert.equal(browserBridgeCalls,0);
 assert.equal(firefoxBridgeCalls,0);
 assert.deepEqual(engine.tools.map(t=>t.name).sort(),[...OPENAI_PLUGIN_TOOLS].sort());

 const status=JSON.parse((await engine.call('system.status',{})).content[0].text);
 assert.equal(status.distributionProfile,'openai');
 assert.equal(status.browserEnabled,false);
 assert.deepEqual(status.tools,[...OPENAI_PLUGIN_TOOLS].sort());

 for(const disallowedTool of ['browser.navigate','browser.snapshot','desktop.capture','future.external.execute']){
   const res=await engine.call(disallowedTool,{});
   assert.equal(res.isError,true,disallowedTool);
   assert.match(res.content[0].text,/Tool is not offered/);
 }
 for(const blocked of ['sub\\AGENTS.md','CLAUDE.md','GEMINI.md','keys/id_ed25519','vault/data.kdbx','AppData/local.txt']){
   assert.equal(restrictedPluginPath(blocked),true,blocked);
 }
 for(const allowed of ['.','..','notes.txt','docs/guide.md','notes/agent-guide.md']){
   assert.equal(restrictedPluginPath(allowed),false,allowed);
 }
});
