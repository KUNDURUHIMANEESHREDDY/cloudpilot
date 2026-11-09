import { isNvidiaNimFreeEntitlementVerified } from "./nvidia-nim.mjs";
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
const AI_PROVIDER = "cloudflare-workers-ai";
const AI_MODEL = "@cf/zai-org/glm-4.7-flash";
const AI_EXECUTION_ENABLED = false;
const REQUIRED_D1_TABLES = ["inbound_events", "runtime_heartbeats", "telegram_reply_outbox", "tasks", "task_events", "task_runs", "task_run_events"];
const REQUIRED_D1_TASK_COLUMNS = ["pipeline_task_id", "approval_id", "pipeline_status", "pipeline_synced_at"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function hasTelegramBindings(env) {
 return typeof env.TELEGRAM_WEBHOOK_SECRET === "string"
  && env.TELEGRAM_WEBHOOK_SECRET.length > 0
  && typeof env.TELEGRAM_BOT_TOKEN === "string"
  && env.TELEGRAM_BOT_TOKEN.length > 0
  && typeof env.TELEGRAM_OWNER_ID === "string"
  && env.TELEGRAM_OWNER_ID.length > 0
  && typeof env.EVENTS?.send === "function"
  && typeof env.DB?.prepare === "function";
}
function hasPipelineBindings(env) {
 const base=typeof env.CLOUDPILOT_PIPELINE_URL==="string"?env.CLOUDPILOT_PIPELINE_URL.trim():"";
 const apiToken=typeof env.CLOUDPILOT_PIPELINE_API_TOKEN==="string"?env.CLOUDPILOT_PIPELINE_API_TOKEN:"";
 const approvalToken=typeof env.CLOUDPILOT_PIPELINE_APPROVAL_TOKEN==="string"?env.CLOUDPILOT_PIPELINE_APPROVAL_TOKEN:"";
 if(!base||!apiToken||!approvalToken)return false;
 try{
  const endpoint=new URL(base);
  return endpoint.protocol==="https:"||(endpoint.protocol==="http:"&&["localhost","127.0.0.1"].includes(endpoint.hostname));
 }catch{return false;}
}
async function hasPipelineSchema(db) {
 try {
  const result=await db.prepare("SELECT COUNT(*) AS total FROM pragma_table_info('tasks') WHERE name IN ('pipeline_task_id','approval_id','pipeline_status','pipeline_synced_at')").first();
  return Number(result?.total)===REQUIRED_D1_TASK_COLUMNS.length;
 } catch { return false; }
}
function taskDisplayState(task) {
 const runState=task.run_state||task.state;
 if(task.pipeline_status==="pending")return "waiting_approval";
 if(task.pipeline_status==="approved")return runState||"queued";
 if(task.pipeline_status==="rejected")return "cancelled";
 return runState||task.status||"unknown";
}

function constantTimeEqual(a,b){if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a.charCodeAt(i)^b.charCodeAt(i);return mismatch===0;}
async function telegram(env,method,payload){const r=await fetch("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/"+method,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(15000)});const data=await r.json().catch(()=>({ok:false,description:"Invalid Telegram response"}));if(!r.ok||!data.ok)throw new Error("Telegram "+method+" failed: "+(data.description||r.status));return data.result;}
async function pipelineHealthRequest(env){
 const base=typeof env.CLOUDPILOT_PIPELINE_URL==="string"?env.CLOUDPILOT_PIPELINE_URL.trim():"";
 let endpoint;try{endpoint=new URL("/health/ready",base.endsWith("/")?base:base+"/");}catch{throw new Error("CloudPilot task pipeline URL is invalid");}
 if(endpoint.protocol!=="https:"&&!(endpoint.protocol==="http:"&&["localhost","127.0.0.1"].includes(endpoint.hostname)))throw new Error("CloudPilot task pipeline requires HTTPS");
 const response=await fetch(endpoint.toString(),{method:"GET",headers:{"accept":"application/json"},redirect:"error",signal:AbortSignal.timeout(10000)});
 const data=await response.json().catch(()=>null);
 if(!response.ok||!data||typeof data!=="object")throw new Error("CloudPilot task pipeline readiness is unavailable");
 return data;
}
async function pipelineRequest(env,path,method="GET",body,approval=false){
 const base=typeof env.CLOUDPILOT_PIPELINE_URL==="string"?env.CLOUDPILOT_PIPELINE_URL.trim():"";
 const apiToken=typeof env.CLOUDPILOT_PIPELINE_API_TOKEN==="string"?env.CLOUDPILOT_PIPELINE_API_TOKEN:"";
 const approvalToken=typeof env.CLOUDPILOT_PIPELINE_APPROVAL_TOKEN==="string"?env.CLOUDPILOT_PIPELINE_APPROVAL_TOKEN:"";
 if(!base||!apiToken||(approval&&!approvalToken))throw new Error("CloudPilot task pipeline is not configured; task remains safely held in D1");
 let endpoint;try{endpoint=new URL(path,base.endsWith("/")?base:base+"/");}catch{throw new Error("CloudPilot task pipeline URL is invalid");}
 if(endpoint.protocol!=="https:"&&!(endpoint.protocol==="http:"&&["localhost","127.0.0.1"].includes(endpoint.hostname)))throw new Error("CloudPilot task pipeline requires HTTPS");
 const headers={"authorization":"Bearer "+apiToken,"accept":"application/json"};
 if(body!==undefined)headers["content-type"]="application/json";
 if(approval)headers["x-cloudpilot-approval-token"]=approvalToken;
 const response=await fetch(endpoint.toString(),{method,headers,...(body!==undefined?{body:JSON.stringify(body)}:{}),redirect:"error",signal:AbortSignal.timeout(10000)});
 const data=await response.json().catch(()=>null);
 if(!response.ok||!data||typeof data!=="object")throw new Error("CloudPilot task pipeline returned HTTP "+response.status);
 return data;
}
async function makeReply(update,env){
 const m=update.message;if(!m||typeof m.text!=="string")return null;
 if(!m.from||String(m.from.id)!==String(env.TELEGRAM_OWNER_ID)||String(m.chat?.id)!==String(env.TELEGRAM_OWNER_ID))return null;
 const text=m.text.trim(), command=(text.split(/\s+/,1)[0]||"").split("@")[0].toLowerCase();
 if(command==="/start"||command==="/help")return "CloudPilot control\n\n/status — service and event-ingestion readiness\n/nvidia_status — NVIDIA connection and safety-gate status\n/provider — inference provider configuration\n/task <description> — submit a task for owner approval\n/tasks — list recent tasks\n/task-status <task-id> — inspect a task\n/approvals — list pending approvals\n/approve <approval-id> <reason> — approve task execution\n/reject <approval-id> <reason> — reject task execution\n/help — show commands\n\nNVIDIA NIM is the intended inference provider. Execution remains locked until its API key and genuine zero-cost eligibility are verified. No paid provider or fallback is configured.";
 if(command==="/nvidia_status"){
  const keyPresent=typeof env.NVIDIA_NIM_API_KEY==="string"&&env.NVIDIA_NIM_API_KEY.trim().length>0;
  const modelPresent=typeof env.NVIDIA_NIM_MODEL==="string"&&env.NVIDIA_NIM_MODEL.trim().length>0;
  const freeVerified=isNvidiaNimFreeEntitlementVerified(env);
  return "NVIDIA NIM connection status\nAPI key secret: "+(keyPresent?"present":"missing")+"\nModel configuration: "+(modelPresent?"present":"missing")+"\nZero-cost eligibility: "+(freeVerified?"verification marker present (evidence must be current)":"not verified")+"\nInference: "+(keyPresent&&modelPresent&&freeVerified?"configuration gate passed; live inference remains separately controlled":"LOCKED")+"\n\nThe API key value is never displayed. No test inference is sent by this command.";
 }
 if(command==="/provider")return "CloudPilot inference provider\nProvider: NVIDIA NIM\nAPI key secret: "+(typeof env.NVIDIA_NIM_API_KEY==="string"&&env.NVIDIA_NIM_API_KEY.trim()?"present":"missing")+"\nModel configured: "+(typeof env.NVIDIA_NIM_MODEL==="string"&&env.NVIDIA_NIM_MODEL.trim()?"yes":"no")+"\nZero-cost verification: "+(isNvidiaNimFreeEntitlementVerified(env)?"marker present":"not verified")+"\nExecution gate: locked\nReason: live inference is not enabled until zero-cost eligibility and dispatch safety are verified. No paid fallback is configured.";
 if(command==="/task"){
  const description=text.replace(/^\/task(?:@\w+)?\s*/i,"").trim();
  if(!description)return "Usage: /task <what you want CloudPilot to do>\n\nTasks are saved durably, but execution remains paused until a verified zero-cost AI provider is configured.";
  if(description.length>4000)return "Task description is too long. Please keep it under 4,000 characters.";
  const taskId="tg-"+String(update.update_id), now=new Date().toISOString();
  await env.DB.prepare("INSERT OR IGNORE INTO tasks (id,source,source_event_id,owner_id,description,status,created_at,updated_at) VALUES (?,?,?,?,?,'awaiting_provider',?,?)").bind(taskId,"telegram",String(update.update_id),String(env.TELEGRAM_OWNER_ID),description,now,now).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_events (task_id,event_type,detail,created_at) VALUES (?,?,?,?)").bind(taskId,"task.accepted","Saved from owner Telegram command; dispatch to the existing CloudPilot planner is pending.",now).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_runs (id,task_id,state,attempt_count,max_attempts,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").bind("run-"+taskId,taskId,"awaiting_provider",0,3,now,now).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_run_events (run_id,event_type,detail,created_at) VALUES (?,?,?,?)").bind("run-"+taskId,"run.created","D1 execution ledger created; waiting for idempotent handoff to the existing planner.",now).run();
  const bindingsReady=hasPipelineBindings(env), schemaReady=await hasPipelineSchema(env.DB);
  if(!bindingsReady||!schemaReady){
   const reason=!bindingsReady?"pipeline HTTPS URL or API/approval credentials are missing":"D1 pipeline bridge migration 0006 is not applied";
   await env.DB.prepare("INSERT OR IGNORE INTO task_events (task_id,event_type,detail,created_at) VALUES (?,?,?,?)").bind(taskId,"task.pipeline_blocked",reason,now).run();
   await env.DB.prepare("INSERT OR IGNORE INTO task_run_events (run_id,event_type,detail,created_at) VALUES (?,?,?,?)").bind("run-"+taskId,"run.pipeline_blocked",reason+"; task remains held and no execution was started.",now).run();
   return "Task saved to D1 but not sent to the existing planner\nD1 ID: "+taskId+"\nReason: "+reason+"\nExecution remains held in awaiting_provider. No task execution was started.";
  }
  const handoff=await pipelineRequest(env,"/v1/telegram/tasks","POST",{sourceEventId:String(update.update_id),title:description.slice(0,200),objective:description});
  const pipelineTaskId=handoff?.task?.id, approvalId=handoff?.approval?.id, approvalStatus=handoff?.approval?.status;
  if(!UUID.test(String(pipelineTaskId||""))||!UUID.test(String(approvalId||""))||!["pending","approved","rejected"].includes(approvalStatus))throw new Error("CloudPilot planner did not return a valid task and approval state");
  const taskStatus=approvalStatus==="rejected"?"cancelled":"awaiting_provider";
  const runState=approvalStatus==="pending"?"awaiting_provider":approvalStatus==="approved"?"queued":"cancelled";
  await env.DB.prepare("UPDATE tasks SET status=?,pipeline_task_id=?,approval_id=?,pipeline_status=?,pipeline_synced_at=?,updated_at=? WHERE id=?").bind(taskStatus,pipelineTaskId,approvalId,approvalStatus,now,now,taskId).run();
  await env.DB.prepare("UPDATE task_runs SET state=?,updated_at=? WHERE task_id=?").bind(runState,now,taskId).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_events (task_id,event_type,detail,created_at) VALUES (?,?,?,?)").bind(taskId,"task.pipeline_linked","Linked to existing CloudPilot task "+pipelineTaskId+" with approval "+approvalId+" ("+approvalStatus+").",now).run();
  const runEvent=approvalStatus==="pending"?"run.waiting_approval":approvalStatus==="approved"?"run.queued":"run.cancelled";
  const runDetail=approvalStatus==="pending"?"Existing planner task "+pipelineTaskId+" is waiting for owner approval "+approvalId+".":approvalStatus==="approved"?"Existing planner task "+pipelineTaskId+" is already approved and queued.":"Existing planner task "+pipelineTaskId+" was rejected; execution is cancelled.";
  await env.DB.prepare("INSERT OR IGNORE INTO task_run_events (run_id,event_type,detail,created_at) VALUES (?,?,?,?)").bind("run-"+taskId,runEvent,runDetail,now).run();
  const statusLabel=approvalStatus==="pending"?"waiting_approval":approvalStatus;
  const nextStep=approvalStatus==="pending"?"\n\nNo task execution will begin until you explicitly approve it with /approve "+approvalId+" <reason>. Use /reject "+approvalId+" <reason> to decline.":approvalStatus==="approved"?"\n\nThe existing planner has already recorded owner approval.":"\n\nThe task is rejected and will not execute.";
  return "Task submitted to CloudPilot planner\nD1 ID: "+taskId+"\nPlanner ID: "+pipelineTaskId+"\nStatus: "+statusLabel+"\nApproval: "+approvalId+nextStep;
 }
 if(command==="/approve"||command==="/reject"){
  const parts=text.split(/\s+/),approvalId=parts[1]||"",reason=parts.slice(2).join(" ").trim();
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(approvalId)||!reason||reason.length>500)return "Usage: "+command+" <approval-id> <reason>";
  const decision=command==="/approve"?"approved":"rejected",now=new Date().toISOString();
  if(!hasPipelineBindings(env)||!(await hasPipelineSchema(env.DB)))return "Approval decision was not sent. The pipeline credentials or additive D1 bridge migration are not ready; the D1 ledger is unchanged.";
  const result=await pipelineRequest(env,"/v1/approvals/"+approvalId+"/decision","POST",{decision,reason},true);
  const approval=result?.approval;
  if(!approval||approval.id!==approvalId||!UUID.test(String(approval.task_id||""))||approval.status!==decision)throw new Error("CloudPilot task pipeline did not confirm the requested decision; the D1 ledger was left unchanged");
  const nextTaskStatus=decision==="approved"?"awaiting_provider":"cancelled";
  const nextRunState=decision==="approved"?"queued":"cancelled";
  await env.DB.prepare("UPDATE tasks SET status=?,pipeline_status=?,pipeline_synced_at=?,updated_at=? WHERE approval_id=?").bind(nextTaskStatus,decision,now,now,approvalId).run();
  await env.DB.prepare("UPDATE task_runs SET state=?,updated_at=? WHERE task_id IN (SELECT id FROM tasks WHERE approval_id=?)").bind(nextRunState,now,approvalId).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_events (task_id,event_type,detail,created_at) SELECT id,?,?,? FROM tasks WHERE approval_id=?").bind("task.approval_"+decision,"Owner "+decision+" task execution: "+reason,now,approvalId).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_run_events (run_id,event_type,detail,created_at) SELECT r.id,?,?,? FROM task_runs r JOIN tasks t ON t.id=r.task_id WHERE t.approval_id=?").bind("run.approval_"+decision,"Owner "+decision+" task execution: "+reason,now,approvalId).run();
  return "Task execution "+decision+"\nApproval: "+approvalId+"\nPlanner task: "+approval.task_id+"\n"+(decision==="approved"?"The existing task planner may now claim the task.":"The task has been stopped.");
 }
 if(command==="/approvals"){
  const result=await pipelineRequest(env,"/v1/approvals?limit=10");
  const rows=result?.approvals||[];
  if(!rows.length)return "No pending approvals.";
  return "Pending approvals\n\n"+rows.map((a,i)=>(i+1)+". "+a.id+"\nTask: "+(a.task_id||"unlinked")+"\nExpires: "+a.expires_at).join("\n\n");
 }
 if(command==="/tasks"){
  const bridgeReady=await hasPipelineSchema(env.DB);
  const sql=bridgeReady
   ?"SELECT t.id,t.description,t.status,t.created_at,t.pipeline_task_id,t.approval_id,t.pipeline_status,r.state AS run_state,r.attempt_count FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id ORDER BY t.created_at DESC LIMIT 10"
   :"SELECT t.id,t.description,t.status,t.created_at,NULL AS pipeline_task_id,NULL AS approval_id,NULL AS pipeline_status,r.state AS run_state,r.attempt_count FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id ORDER BY t.created_at DESC LIMIT 10";
  const result=await env.DB.prepare(sql).all();
  const rows=result?.results||[];
  if(!rows.length)return "No tasks saved yet. Send /task <description> to create one.";
  return "Recent CloudPilot tasks\n\n"+rows.map((t,i)=>(i+1)+". ["+taskDisplayState(t)+"] "+t.description.slice(0,180)+"\nID: "+t.id+"\nPlanner: "+(t.pipeline_task_id||"not linked")+"\nApproval: "+(t.approval_id||"none")+"\nAttempts: "+(t.attempt_count??0)).join("\n\n");
 }
 if(command==="/task-status"){
  const taskId=text.split(/\s+/)[1]||"";
  if(!/^tg-[A-Za-z0-9_-]{1,80}$/.test(taskId))return "Usage: /task-status <task-id>";
  const bridgeReady=await hasPipelineSchema(env.DB);
  const sql=bridgeReady
   ?"SELECT t.id,t.description,t.status,t.pipeline_task_id,t.approval_id,t.pipeline_status,r.state,r.attempt_count,r.max_attempts,r.last_error,r.updated_at FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id WHERE t.id=?"
   :"SELECT t.id,t.description,t.status,NULL AS pipeline_task_id,NULL AS approval_id,NULL AS pipeline_status,r.state,r.attempt_count,r.max_attempts,r.last_error,r.updated_at FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id WHERE t.id=?";
  const run=await env.DB.prepare(sql).bind(taskId).first();
  if(!run)return "Task not found."; 
  return "Task status\nID: "+run.id+"\nTask: "+run.description.slice(0,300)+"\nState: "+taskDisplayState(run)+"\nPlanner task: "+(run.pipeline_task_id||"not linked")+"\nApproval: "+(run.approval_id||"none")+"\nAttempts: "+(run.attempt_count??0)+"/"+(run.max_attempts??3)+"\nUpdated: "+(run.updated_at||"unknown")+(run.last_error?"\nLast error: "+run.last_error.slice(0,300):"");
 }
 if(command==="/status"){
  const [events,heartbeat]=await Promise.all([
   env.DB.prepare("SELECT COUNT(*) AS total, MAX(received_at) AS latest FROM inbound_events WHERE source='telegram'").first(),
   env.DB.prepare("SELECT scheduled_at FROM runtime_heartbeats WHERE id='scheduler'").first()
  ]);
  const pipelineReady=hasPipelineBindings(env)&&await hasPipelineSchema(env.DB);
  return "CloudPilot status\n\nWebhook: connected\nD1 event store: connected\nTelegram updates stored: "+(events?.total??0)+"\nLatest update: "+(events?.latest??"none")+(heartbeat?.scheduled_at?"\nScheduler heartbeat: "+heartbeat.scheduled_at:"\nScheduler heartbeat: not recorded") +"\n\nTask pipeline: "+(pipelineReady?"configured; live readiness not yet verified":"blocked; pipeline credentials or D1 bridge migration missing")+"\nExecution: approval-gated; no task can run before owner approval.";
 }
 if(command.startsWith("/"))return "That command is not connected to the Cloudflare Telegram runtime yet. Use /help for the commands currently available.";
 return "Message received and recorded by CloudPilot. Send /task <description> to submit work to the existing planner. Task execution remains locked until you explicitly approve the generated task.";
}
export default {
 async fetch(request,env){
  const url=new URL(request.url);
  if(request.method==="GET"&&url.pathname==="/health")return json({ok:true,service:"cloudpilot-edge",telegram:"webhook"});
  if(request.method==="GET"&&url.pathname==="/ready"){
   if(!hasTelegramBindings(env)||!hasPipelineBindings(env))return json({ok:false,service:"cloudpilot-edge",ready:false},503);
   try{
    const placeholders=REQUIRED_D1_TABLES.map(()=>"?").join(",");
    const tables=await env.DB.prepare("SELECT COUNT(*) AS total FROM sqlite_master WHERE type='table' AND name IN ("+placeholders+")").bind(...REQUIRED_D1_TABLES).first();
    const columns=await env.DB.prepare("SELECT COUNT(*) AS total FROM pragma_table_info('tasks') WHERE name IN ('pipeline_task_id','approval_id','pipeline_status','pipeline_synced_at')").first();
    if(Number(tables?.total)!==REQUIRED_D1_TABLES.length||Number(columns?.total)!==REQUIRED_D1_TASK_COLUMNS.length)return json({ok:false,service:"cloudpilot-edge",ready:false},503);
    const pipelineHealth=await pipelineHealthRequest(env);
    if(pipelineHealth.service!=="cloudpilot-control-plane"||pipelineHealth.scope!=="database-schema"||pipelineHealth.status!=="ready"||pipelineHealth.database!=="connected")return json({ok:false,service:"cloudpilot-edge",ready:false},503);
   }catch{return json({ok:false,service:"cloudpilot-edge",ready:false},503);}
   return json({ok:true,service:"cloudpilot-edge",ready:true});
  }
  if(request.method==="POST"&&url.pathname==="/telegram/webhook"){
   if(!hasTelegramBindings(env))return json({error:"webhook_not_configured"},503);
   const supplied=request.headers.get("x-telegram-bot-api-secret-token")||"";
   if(!constantTimeEqual(supplied,env.TELEGRAM_WEBHOOK_SECRET))return json({error:"unauthorized"},401);
   let update;try{update=await request.json()}catch{return json({error:"invalid_json"},400)}
   if(!update||!Number.isSafeInteger(update.update_id))return json({error:"invalid_update"},400);
   await env.EVENTS.send({type:"telegram.update",updateId:update.update_id,receivedAt:new Date().toISOString(),payload:update});
   return json({ok:true},202);
  }
  return json({error:"not_found"},404);
 },
 async queue(batch,env){
  if(!env.DB||!env.TELEGRAM_BOT_TOKEN||!env.TELEGRAM_OWNER_ID)throw new Error("Telegram response bindings are not configured");
  for(const message of batch.messages){
   const event=message.body;
   if(!event||event.type!=="telegram.update"||!Number.isSafeInteger(event.updateId)){message.ack();continue;}
   await env.DB.prepare("INSERT OR IGNORE INTO inbound_events (source,source_event_id,event_type,payload_json,received_at) VALUES (?,?,?,?,?)").bind("telegram",String(event.updateId),event.type,JSON.stringify(event.payload),event.receivedAt).run();
   const update=event.payload, reply=await makeReply(update,env), m=update?.message;
   if(!reply||!m?.chat?.id){message.ack();continue;}
   const updateId=String(event.updateId), chatId=String(m.chat.id), threadId=Number.isInteger(m.message_thread_id)?m.message_thread_id:null;
   await env.DB.prepare("INSERT OR IGNORE INTO telegram_reply_outbox (update_id,chat_id,thread_id,reply_text,status,created_at) VALUES (?,?, ?,?,'pending',?)").bind(updateId,chatId,threadId,reply,new Date().toISOString()).run();
   const outbox=await env.DB.prepare("SELECT chat_id,thread_id,reply_text,status FROM telegram_reply_outbox WHERE update_id=?").bind(updateId).first();
   if(outbox?.status!=="sent"){
    const payload={chat_id:outbox.chat_id,text:outbox.reply_text,disable_web_page_preview:true};
    if(outbox.thread_id!==null&&outbox.thread_id!==undefined)payload.message_thread_id=outbox.thread_id;
    await telegram(env,"sendMessage",payload);
    await env.DB.prepare("UPDATE telegram_reply_outbox SET status='sent',sent_at=? WHERE update_id=?").bind(new Date().toISOString(),updateId).run();
   }
   message.ack();
  }
 },
 async scheduled(controller,env,ctx){
  if(env.DB)ctx.waitUntil(env.DB.prepare("INSERT INTO runtime_heartbeats (id,scheduled_at) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET scheduled_at=excluded.scheduled_at").bind("scheduler",new Date(controller.scheduledTime).toISOString()).run());
 }
};