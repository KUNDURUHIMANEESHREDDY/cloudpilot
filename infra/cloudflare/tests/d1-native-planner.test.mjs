import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";

const OWNER="123456",BOT="test-bot",SECRET="test-secret";
function nativeDb({codingSessions=0,runtimeEnabled=0}={}){
 const statements=[];
 const db={
  prepare(sql){
   const entry={sql,values:[]};
   const statement={entry,
    bind(...values){entry.values=values;return statement;},
    async run(){statements.push(entry);return {success:true,meta:{changes:1}};},
    async all(){statements.push(entry);if(sql.includes("SELECT id,memory_key,memory_value FROM agent_memory"))return {results:[]};return {results:[]};},
    async first(){
     statements.push(entry);
     if(sql.includes("SELECT id,status,expires_at FROM task_approvals WHERE task_id")){
      const insert=statements.findLast(x=>x.sql.includes("INSERT OR IGNORE INTO task_approvals"));
      return insert?{id:insert.values[0],status:"pending",expires_at:insert.values[4]}:null;
     }
     if(sql.includes("SELECT id,task_id,status,expires_at FROM task_approvals WHERE id"))return {id:entry.values[0],task_id:"tg-42",status:"pending",expires_at:"2099-01-01T00:00:00.000Z"};
     if(sql.includes("SELECT * FROM memory_compaction_state"))return {owner_id:entry.values[0],active_generation:1,mem0_paused_month:null,updated_at:"2026-11-10T00:00:00.000Z"};
     if(sql.includes("name='coding_sessions'"))return {total:codingSessions};
     if(sql.includes("SELECT enabled FROM nvidia_runtime_control"))return {enabled:runtimeEnabled};
     if(sql.includes("inference_usage_events"))return {requests:0,cost:0,tokens:0};
     if(sql.includes("sqlite_master"))return {total:21};
     if(sql.includes("pragma_table_info('telegram_reply_outbox')"))return {total:1};
     if(sql.includes("pragma_table_info"))return {total:4};
     if(sql.includes("SELECT chat_id,thread_id,reply_text,status,business_connection_id")){
      const insert=statements.findLast(x=>x.sql.includes("INSERT OR IGNORE INTO telegram_reply_outbox"));
      return insert?{chat_id:insert.values[1],thread_id:insert.values[2],reply_text:insert.values[3],status:"pending",business_connection_id:insert.values[5]}:null;
     }
     return null;
    }
   };return statement;
  },
  async batch(items){statements.push(...items.map(x=>x.entry||x));return items.map((_,i)=>({success:true,meta:{changes:i===0?1:1}}));}
 };
 return {db,statements};
}
function env(db){return {DB:db,EVENTS:{send:async()=>{}},TELEGRAM_BOT_TOKEN:BOT,TELEGRAM_OWNER_ID:OWNER,TELEGRAM_WEBHOOK_SECRET:SECRET,CLOUDPILOT_PLANNER_MODE:"d1-native"};}
function queued(text,updateId=42){let ack=false;return {message:{body:{type:"telegram.update",updateId,receivedAt:new Date().toISOString(),payload:{update_id:updateId,message:{text,from:{id:OWNER},chat:{id:OWNER,type:"private"}}}},ack(){ack=true;}},acknowledged:()=>ack};}

test("D1-native readiness separates healthy API intake from a locked autonomous runtime",async()=>{
 const {db}=nativeDb();let externalCalls=0;const original=globalThis.fetch;globalThis.fetch=async()=>{externalCalls++;throw new Error("external planner must not be called");};
 try{
  const response=await worker.fetch(new Request("https://edge.test/ready"),env(db));assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.ready,true);
  assert.equal(body.provider_registry.status,"missing");
  assert.equal(body.provider_registry.reason,"provider_registry_entry_missing");
  assert.deepEqual(body.inference,{status:"disabled",configured:false,runtime_enabled:false,developer_access_verified:false,billing_mode:"nvidia_developer_program_preview",models:[],reason:"developer_access_unverified"});
  assert.deepEqual(body.autonomy,{status:"blocked",operational:false,ready_for_acceptance:false,inference_ready:false,planning_enabled:false,execution_enabled:false,runtime_enabled:false,reason:"developer_access_unverified"});
  assert.deepEqual(body.memory,{provider:"d1-fallback",mem0:"stale",checked_at:null});
  assert.equal(body.coding_runtime.enabled,false);
  assert.ok(body.coding_runtime.blockers.includes("containers_entitlement_not_confirmed"));
  assert.equal(body.coding_runtime.operational,false);
  assert.equal(body.coding_runtime.ready_for_acceptance,false);
  assert.equal(body.coding_runtime.acceptance_verified,false);
  assert.equal(body.coding_runtime.repository,"KUNDURUHIMANEESHREDDY/shadow-hunter");
  assert.ok(body.coding_runtime.blockers.includes("coding_runtime_disabled"));
  assert.ok(body.coding_runtime.blockers.includes("coding_sessions_schema_missing"));
  assert.ok(body.coding_runtime.blockers.includes("durable_object_binding_missing"));
  assert.ok(body.coding_runtime.blockers.includes("github_app_credentials_missing"));
  assert.equal(externalCalls,0);
 }finally{globalThis.fetch=original;}
});

test("coding runtime readiness waits for controlled checkout even when all prerequisites are present",async()=>{
 const {db}=nativeDb({codingSessions:1,runtimeEnabled:1});
 let externalCalls=0;
 const original=globalThis.fetch;
 globalThis.fetch=async()=>{externalCalls++;throw new Error("readiness must not call an external provider");};
 const productionEnv={
  ...env(db),
  CLOUDPILOT_ENV:"production",
  CLOUDPILOT_MODEL_PROVIDER:"anthropic",
  CLOUDPILOT_MODEL_ID:"claude-sonnet-5-5",
  ANTHROPIC_MODEL_ID:"claude-sonnet-5-5",
  ANTHROPIC_API_KEY:"test-anthropic-key-not-used-for-inference",
  ANTHROPIC_BILLING_AND_TERMS_ATTESTED:"ANTHROPIC_COMMERCIAL_PRODUCTION_CONFIRMED_V1",
  CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED:"true",
  CLOUDPILOT_MODEL_PLANNING_ENABLED:"true",
  CLOUDPILOT_MODEL_CHAT_ENABLED:"true",
  CLOUDPILOT_AGENT_EXECUTION_ENABLED:"true",
  CLOUDPILOT_MODEL_EXECUTION_ENABLED:"true",
  CLOUDPILOT_CODING_RUNTIME_ENABLED:"true",
  CLOUDPILOT_CONTAINERS_ENTITLEMENT_CONFIRMED:"true",
  CLOUDPILOT_CODING_ALLOWED_REPOSITORIES:"KUNDURUHIMANEESHREDDY/shadow-hunter",
  CODING_WORKSPACES:{getByName:()=>({})},
  GITHUB_APP_ID:"test-app-id",
  GITHUB_APP_INSTALLATION_ID:"test-installation-id",
  GITHUB_APP_PRIVATE_KEY:"test-private-key-not-used",
 };
 try{
  const response=await worker.fetch(new Request("https://edge.test/ready"),productionEnv);
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.autonomy.inference_ready,true);
  assert.equal(body.autonomy.runtime_enabled,true);
  assert.deepEqual(body.coding_runtime.blockers,[]);
  assert.deepEqual(body.coding_runtime.gates,{
   runtime_enabled:true,
   containers_entitlement_confirmed:true,
   repository_allowlisted:true,
   coding_sessions_schema_ready:true,
   durable_object_binding_ready:true,
   queue_binding_ready:true,
   github_app_credentials_present:true,
   production_model_provider_ready:true,
   model_planning_enabled:true,
   agent_execution_enabled:true,
   owner_runtime_enabled:true,
  });
  assert.equal(body.coding_runtime.status,"awaiting_controlled_checkout");
  assert.equal(body.coding_runtime.ready_for_acceptance,true);
  assert.equal(body.coding_runtime.acceptance_verified,false);
  assert.equal(body.coding_runtime.operational,false);
  assert.equal(externalCalls,0);
 }finally{globalThis.fetch=original;}
});

test("production Developer Program preview cannot be reported as autonomous even with every feature flag enabled",async()=>{
 const {db}=nativeDb();
 const productionEnv={...env(db),CLOUDPILOT_ENV:"production",CLOUDPILOT_MODEL_ORCHESTRATOR_ENABLED:"true",CLOUDPILOT_MODEL_PLANNING_ENABLED:"true",CLOUDPILOT_MODEL_CHAT_ENABLED:"true",CLOUDPILOT_AGENT_EXECUTION_ENABLED:"true",CLOUDPILOT_MODEL_EXECUTION_ENABLED:"true",NVIDIA_NIM_ACCESS_VERIFIED_AT:new Date().toISOString(),NVIDIA_NIM_API_KEY:"test-key",NVIDIA_NIM_MODEL:"stepfun-ai/step-5-preview"};
 const response=await worker.fetch(new Request("https://edge.test/ready"),productionEnv);
 assert.equal(response.status,200);
 const body=await response.json();
 assert.equal(body.ready,true,"edge API can be ready while autonomous execution is unavailable");
 assert.equal(body.inference.status,"disabled");
 assert.equal(body.inference.production_eligible,false);
 assert.equal(body.inference.provider,"unconfigured");
 assert.equal(body.inference.reason,"no_configured_production_external_provider");
 assert.equal(body.inference.runtime_enabled,false);
 assert.equal(body.inference.planning_enabled,true);
 assert.equal(body.inference.execution_enabled,true);
 assert.equal(body.autonomy.operational,false);
 assert.equal(body.autonomy.ready_for_acceptance,false);
 assert.equal(body.autonomy.reason,"no_configured_production_external_provider");
 assert.equal(body.autonomy.planning_enabled,true);
 assert.equal(body.autonomy.execution_enabled,true);
 assert.equal(body.autonomy.runtime_enabled,false);
});

test("D1-native task creation persists a draft, owner approval and blocked job without external planner or inference",async()=>{
 const {db,statements}=nativeDb(),item=queued("/task Prepare a deployment checklist");const sent=[];const original=globalThis.fetch;
 globalThis.fetch=async(url,init)=>{assert.equal(String(url),"https://api.telegram.org/bot"+BOT+"/sendMessage");sent.push(JSON.parse(init.body));return new Response(JSON.stringify({ok:true,result:{message_id:1}}),{status:200,headers:{"content-type":"application/json"}});};
 try{await worker.queue({messages:[item.message]},env(db));}finally{globalThis.fetch=original;}
 assert.equal(item.acknowledged(),true);assert.match(sent[0].text,/D1-native planner/);assert.match(sent[0].text,/Approval ID:/);
 assert.ok(statements.some(x=>x.sql.includes("INSERT OR IGNORE INTO task_approvals")));
 assert.ok(statements.some(x=>x.sql.includes("INSERT OR IGNORE INTO execution_plans")&&x.values[2]==="disabled"&&x.values[3]==="none"));
 assert.ok(statements.some(x=>x.sql.includes("INSERT OR IGNORE INTO orchestrator_jobs")&&x.sql.includes("'blocked'")));
 assert.ok(statements.some(x=>x.sql.includes("INSERT INTO task_run_events")&&x.sql.includes("NOT EXISTS")),"duplicate webhook delivery must not duplicate run events");
 assert.ok(statements.some(x=>x.sql.includes("INSERT INTO orchestrator_events")&&x.sql.includes("NOT EXISTS")),"duplicate webhook delivery must not duplicate orchestrator events");
 assert.equal(statements.some(x=>x.sql.includes("CLOUDPILOT_PIPELINE")),false);
});

test("D1-native approval uses an atomic local D1 batch and never dispatches execution",async()=>{
 const {db,statements}=nativeDb(),item=queued("/approve 11111111-1111-4111-8111-111111111111 reviewed-and-approved");const sent=[];const original=globalThis.fetch;
 globalThis.fetch=async(url,init)=>{assert.equal(String(url),"https://api.telegram.org/bot"+BOT+"/sendMessage");sent.push(JSON.parse(init.body));return new Response(JSON.stringify({ok:true,result:{message_id:2}}),{status:200,headers:{"content-type":"application/json"}});};
 try{await worker.queue({messages:[item.message]},env(db));}finally{globalThis.fetch=original;}
 assert.equal(item.acknowledged(),true);assert.match(sent[0].text,/worker will still hold execution/);assert.ok(statements.some(x=>x.sql.includes("UPDATE task_approvals SET status=?")));
 assert.ok(statements.some(x=>x.sql.includes("UPDATE tasks SET status=?")&&x.values[0]==="awaiting_provider"));
 assert.ok(statements.some(x=>x.sql.includes("UPDATE task_runs SET state=?")&&x.values[0]==="awaiting_provider"));
 assert.ok(statements.some(x=>x.sql.includes("INSERT INTO task_run_events")&&x.sql.includes("NOT EXISTS")));
 assert.ok(statements.some(x=>x.sql.includes("INSERT INTO orchestrator_events")&&x.sql.includes("NOT EXISTS")));
 assert.equal(statements.some(x=>x.sql.includes("INSERT INTO EVENTS")||x.sql.includes("queue.send")),false);
});