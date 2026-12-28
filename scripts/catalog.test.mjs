import {test} from "node:test";
import assert from "node:assert/strict";
import {apply, routeFor} from "../lib/index.js";
const cfg={displayName:"Tokenplan",apiKeyEnv:"FIXTURE_KEY",baseURL:"http://127.0.0.1:1/v1"};
const base={id:"custom",name:"Customer model",limit:{context:20000,output:2500},modalities:{input:["text","image"]}};
const row=(effort, choice=effort[0])=>({...base,capabilities:{reasoning:{supported:effort.length>0,effort,default_effort:choice??null}}});

test("models and choices are taken from the server and not shared across distinct models",()=>{
  const data=[row(["low","high","max"],"high"),{...row(["medium"]),id:"second"},{...row([]),id:"plain"}];
  const r=routeFor(data,cfg);
  assert.deepEqual(r.models[0],{id:"custom",name:"Customer model",contextWindow:20000,maxTokens:2500,input:["text","image"],reasoningEfforts:{low:"low",high:"high",max:"max"}});
  assert.equal(r.reasoning,undefined);
  assert.deepEqual(r.models[1].reasoningEfforts,{medium:"medium"});
  assert.equal(r.models[2].reasoningEfforts,false);
  assert.equal(routeFor([data[0]],cfg).reasoning,"high");
  assert.equal(routeFor([base],cfg).models[0].reasoningEfforts,false);
  assert.equal(routeFor([row(["none","low"])],cfg).models[0].reasoningEfforts.off,"none");
});

test("skip only incompatible models and calculate the shared default over usable entries",()=>{
  const typed=row(["none","high"],"high");
  const incompatible=[{id:"bare"}, {...base,id:"voice",modalities:{input:["audio"]}},
    {...base,id:"unknown-window",limit:{output:512}}, {...base,id:"unknown-output",limit:{context:16384}}];
  assert.deepEqual(routeFor([...incompatible,typed],cfg),routeFor([typed],cfg));
  assert.equal(routeFor(incompatible,cfg),null);
  assert.equal(routeFor([],cfg),null);
  assert.deepEqual(routeFor([{...base,modalities:{input:["audio","text"]}}],cfg).models[0].input,["text"]);
});

test("invalid settings and duplicate ids are errors, even on otherwise incompatible models",()=>{
  for(const item of [null, {}, {id:" "}, {id:" padded "}, {...base,limit:{context:1,output:2}},
    {...base,limit:{context:0}}, {...base,limit:{output:"1"}}, {...base,modalities:{input:"text"}},
    {...base,modalities:{input:["image",null]}},row(["unrecognized"]),row(["medium","medium"]),
    row(["high"],"low"),row(["low",""]),row(["__proto__"]),{...row(["unrecognized"]),modalities:{input:["audio"]}}]){
    assert.throws(()=>routeFor([{...base,id:"valid"},item],cfg));
  }
  assert.throws(()=>routeFor([base,base],cfg),/duplicate/);
  assert.throws(()=>routeFor([base,{id:base.id}],cfg),/duplicate/);
});

test("no common default retains off only for models whose server default is none",()=>{
  const data=[row(["none","low","high"],"high"),{...row(["none","medium"],"none"),id:"other"}];
  const r=routeFor(data,cfg);
  assert.equal(r.reasoning,undefined);
  assert.deepEqual(r.models[0].reasoningEfforts,{low:"low",high:"high"});
  assert.deepEqual(r.models[1].reasoningEfforts,{off:"none",medium:"medium"});
  assert.equal(routeFor([data[0]],cfg).models[0].reasoningEfforts.off,"none");
  assert.deepEqual(data[0].capabilities.reasoning.effort,["none","low","high"]);
  assert.equal(routeFor([row(["none"])],cfg).models[0].reasoningEfforts,false);
});

test("a rejected key removes only our route and a refresh cannot restore a revoked model",async t=>{
  // РИСК: эмуляция загрузчика и локального ответа HTTP, реальный адаптер проверяется отдельно.
  const real=global.fetch;
  const events={},entry={options:{config:{providers:{other:{api:"retained"}}}}};
  let key="fixture";
  const update=[];
  let next=()=>Response.json({data:[row(["high"])]});
  global.fetch=async()=>next();
  const ctx={credentials:{resolve:async()=>({value:key})},loader:{resolve:()=>entry,update:async(id,options)=>{entry.options=options;update.push(id)}},
     inject:([name],fn)=>{if(name==="loader")fn(ctx)}, on:(n,fn)=>{events[n]=fn}};
  t.after(()=>{events.dispose();global.fetch=real});
  apply(ctx,cfg);
  const tick=()=>new Promise(r=>setImmediate(r));
  await tick();
  assert.equal(entry.options.config.providers.tokenplan.reasoning,"high");
  let resume;
  next=()=>new Promise(r=>{resume=r});
  events["credentials/reference-updated"]("FIXTURE_KEY");
  await tick();
  key="new";
  next=()=>new Response("",{status:401});
  events["credentials/reference-updated"]("FIXTURE_KEY");
  await tick();
  resume(Response.json({data:[row(["low"])]}));
  await tick();await tick();
  assert.deepEqual(entry.options.config.providers,{other:{api:"retained"}});
});
