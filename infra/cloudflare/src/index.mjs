import { isNvidiaNimFreeEntitlementVerified } from "./nvidia-nim.mjs";
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
const AI_PROVIDER = "cloudflare-workers-ai";
const AI_MODEL = "@cf/zai-org/glm-4.7-flash";
const AI_EXECUTION_ENABLED = false;
const REQUIRED_D1_TABLES = ["inbound_events", "runtime_heartbeats", "telegram_reply_outbox", "tasks", "task_events", "task_runs", "task_run_events"];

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

function constantTimeEqual(a,b){if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a.charCodeAt(i)^b.charCodeAt(i);return mismatch===0;}
async function telegram(env,method,payload){const r=await fetch("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/"+method,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(15000)});const data=await r.json().catch(()=>({ok:false,description:"Invalid Telegram response"}));if(!r.ok||!data.ok)throw new Error("Telegram "+method+" failed: "+(data.description||r.status));return data.result;}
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
  await env.DB.prepare("INSERT OR IGNORE INTO tasks (id,source,source_event_id,owner_id,description,status,created_at,updated_at) VALUES (?,?,?,?,?,'awaiting_pipeline',?,?)").bind(taskId,"telegram",String(update.update_id),String(env.TELEGRAM_OWNER_ID),description,now,now).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_events (task_id,event_type,detail,created_at) VALUES (?,?,?,?)").bind(taskId,"task.accepted","Saved from owner Telegram command; dispatch to the existing CloudPilot planner is pending.",now).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_runs (id,task_id,state,attempt_count,max_attempts,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").bind("run-"+taskId,taskId,"awaiting_pipeline",0,3,now,now).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_run_events (run_id,event_type,detail,created_at) VALUES (?,?,?,?)").bind("run-"+taskId,"run.created","D1 execution ledger created; waiting for idempotent handoff to the existing planner.",now).run();
  const handoff=await pipelineRequest(env,"/v1/telegram/tasks","POST",{sourceEventId:String(update.update_id),title:description.slice(0,200),objective:description});
  const pipelineTaskId=handoff?.task?.id, approvalId=handoff?.approval?.id;
  if(typeof pipelineTaskId!=="string"||typeof approvalId!=="string")throw new Error("CloudPilot planner did not return a task and approval record");
  await env.DB.prepare("UPDATE tasks SET status='waiting_approval',pipeline_task_id=?,approval_id=?,pipeline_status=?,pipeline_synced_at=?,updated_at=? WHERE id=?").bind(pipelineTaskId,approvalId,handoff.approval.status||"pending",now,now,taskId).run();
  await env.DB.prepare("UPDATE task_runs SET state='waiting_approval',updated_at=? WHERE task_id=?").bind(now,taskId).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_events (task_id,event_type,detail,created_at) VALUES (?,?,?,?)").bind(taskId,"task.pipeline_linked","Linked to existing CloudPilot task "+pipelineTaskId+"; execution is held for explicit owner approval "+approvalId+".",now).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_run_events (run_id,event_type,detail,created_at) VALUES (?,?,?,?)").bind("run-"+taskId,"run.waiting_approval","Existing planner task "+pipelineTaskId+" is waiting for owner approval "+approvalId+".",now).run();
  return "Task submitted to CloudPilot planner\nD1 ID: "+taskId+"\nPlanner ID: "+pipelineTaskId+"\nStatus: waiting_approval\nApproval: "+approvalId+"\n\nNo task execution will begin until you explicitly approve it with /approve "+approvalId+" <reason>. Use /reject "+approvalId+" <reason> to decline.";
 }
 if(command==="/approve"||command==="/reject"){
  const parts=text.split(/\s+/),approvalId=parts[1]||"",reason=parts.slice(2).join(" ").trim();
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(approvalId)||!reason||reason.length>500)return "Usage: "+command+" <approval-id> <reason>";
  const decision=command==="/approve"?"approved":"rejected",now=new Date().toISOString();
  const result=await pipelineRequest(env,"/v1/approvals/"+approvalId+"/decision","POST",{decision,reason},true);
  const nextState=decision==="approved"?"queued":"failed";
  await env.DB.prepare("UPDATE tasks SET status=?,pipeline_status=?,pipeline_synced_at=?,updated_at=? WHERE approval_id=?").bind(nextState,result?.approval?.status||decision,now,now,approvalId).run();
  await env.DB.prepare("UPDATE task_runs SET state=?,updated_at=? WHERE task_id IN (SELECT id FROM tasks WHERE approval_id=?)").bind(nextState,now,approvalId).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_events (task_id,event_type,detail,created_at) SELECT id,?,?,? FROM tasks WHERE approval_id=?").bind("task.approval_"+decision,"Owner "+decision+" task execution: "+reason,now,approvalId).run();
  await env.DB.prepare("INSERT OR IGNORE INTO task_run_events (run_id,event_type,detail,created_at) SELECT r.id,?,?,? FROM task_runs r JOIN tasks t ON t.id=r.task_id WHERE t.approval_id=?").bind("run.approval_"+decision,"Owner "+decision+" task execution: "+reason,now,approvalId).run();
  return "Task execution "+decision+"\nApproval: "+approvalId+"\nPlanner task: "+(result?.approval?.task_id||"recorded")+"\n"+(decision==="approved"?"The existing task planner may now claim the task.":"The task has been stopped.");
 }
 if(command==="/approvals"){
  const result=await pipelineRequest(env,"/v1/approvals?limit=10");
  const rows=result?.approvals||[];
  if(!rows.length)return "No pending approvals.";
  return "Pending approvals\n\n"+rows.map((a,i)=>(i+1)+". "+a.id+"\nTask: "+(a.task_id||"unlinked")+"\nExpires: "+a.expires_at).join("\n\n");
 }
 if(command==="/tasks"){
  const result=await env.DB.prepare("SELECT t.id,t.description,t.status,t.created_at,t.pipeline_task_id,t.approval_id,r.state AS run_state,r.attempt_count FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id ORDER BY t.created_at DESC LIMIT 10").all();
  const rows=result?.results||[];
  if(!rows.length)return "No tasks saved yet. Send /task <description> to create one.";
  return "Recent CloudPilot tasks\n\n"+rows.map((t,i)=>(i+1)+". ["+(t.run_state||t.status)+"] "+t.description.slice(0,180)+"\nID: "+t.id+"\nPlanner: "+(t.pipeline_task_id||"not linked")+"\nApproval: "+(t.approval_id||"none")+"\nAttempts: "+(t.attempt_count??0)).join("\n\n");
 }
 if(command==="/task-status"){
  const taskId=text.split(/\s+/)[1]||"";
  if(!/^tg-[A-Za-z0-9_-]{1,80}$/.test(taskId))return "Usage: /task-status <task-id>";
  const run=await env.DB.prepare("SELECT t.id,t.description,t.status,t.pipeline_task_id,t.approval_id,r.state,r.attempt_count,r.max_attempts,r.last_error,r.updated_at FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id WHERE t.id=?").bind(taskId).first();
  if(!run)return "Task not found."; 
  return "Task status\nID: "+run.id+"\nTask: "+run.description.slice(0,300)+"\nState: "+(run.state||run.status)+"\nPlanner task: "+(run.pipeline_task_id||"not linked")+"\nApproval: "+(run.approval_id||"none")+"\nAttempts: "+(run.attempt_count??0)+"/"+(run.max_attempts??3)+"\nUpdated: "+(run.updated_at||"unknown")+(run.last_error?"\nLast error: "+run.last_error.slice(0,300):"");
 }
 if(command==="/status"){
  const [events,heartbeat]=await Promise.all([
   env.DB.prepare("SELECT COUNT(*) AS total, MAX(received_at) AS latest FROM inbound_events WHERE source='telegram'").first(),
   env.DB.prepare("SELECT scheduled_at FROM runtime_heartbeats WHERE id='scheduler'").first()
  ]);
  return "CloudPilot status\n\nWebhook: connected\nD1 event store: connected\nTelegram updates stored: "+(events?.total??0)+"\nLatest update: "+(events?.latest??"none")+(heartbeat?.scheduled_at?"\nScheduler heartbeat: "+heartbeat.scheduled_at:"\nScheduler heartbeat: not recorded") +"\n\nTask pipeline: "+(env.CLOUDPILOT_PIPELINE_URL&&env.CLOUDPILOT_PIPELINE_API_TOKEN?"configured; live readiness not yet verified":"not configured")+"\nExecution: approval-gated; no task can run before owner approval.";
 }
 if(command.startsWith("/"))return "That command is not connected to the Cloudflare Telegram runtime yet. Use /help for the commands currently available.";
 return "Message received and recorded by CloudPilot. Send /task <description> to submit work to the existing planner. Task execution remains locked until you explicitly approve the generated task.";
}
export default {
 async fetch(request,env){
  const url=new URL(request.url);
  if(request.method==="GET"&&url.pathname==="/health")return json({ok:true,service:"cloudpilot-edge",telegram:"webhook"});
  if(request.method==="GET"&&url.pathname==="/ready"){
   if(!hasTelegramBindings(env))return json({ok:false,service:"cloudpilot-edge",ready:false},503);
   try{
    const placeholders=REQUIRED_D1_TABLES.map(()=>"?").join(",");
    const schema=await env.DB.prepare("SELECT COUNT(*) AS total FROM sqlite_master WHERE type='table' AND name IN ("+placeholders+")").bind(...REQUIRED_D1_TABLES).first();
    if(Number(schema?.total)!==REQUIRED_D1_TABLES.length)return json({ok:false,service:"cloudpilot-edge",ready:false},503);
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