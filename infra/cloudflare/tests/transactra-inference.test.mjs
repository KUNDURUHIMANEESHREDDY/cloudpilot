import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";

const secret="test-transactra-inference-secret-32-bytes-minimum";
const env={
  TRANSACTRA_INFERENCE_SECRET:secret,
  NVIDIA_NIM_FREE_TIER_VERIFIED_AT:"2026-11-12T00:00:00.000Z",
  NVIDIA_NIM_ZERO_COST_LIMIT_INR:"0",
  NVIDIA_NIM_FALLBACK_MODELS:"",
  NVIDIA_NIM_API_KEY:"test",
  NVIDIA_NIM_MODEL:"stepfun-ai/step-5-preview",
  NVIDIA_NIM_EXECUTION_ENABLED:"true",
  TELEGRAM_OWNER_ID:"owner",
  DB:{prepare(){const statement={bind(){return statement;},async first(){return {enabled:0};}};return statement;}}
};
function request(body,headers={}) {
  return new Request("https://cloudpilot.example/chat/completions",{
    method:"POST",
    headers:{"content-type":"application/json",...headers},
    body:typeof body==="string"?body:JSON.stringify(body)
  });
}

test("requires the dedicated Transactra bearer secret",async()=>{
  const response=await worker.fetch(request({messages:[{role:"user",content:"hello"}]}),env);
  assert.equal(response.status,401);
  assert.deepEqual(await response.json(),{error:"unauthorized"});
});

test("rejects missing secret configuration without exposing inference",async()=>{
  const response=await worker.fetch(request({messages:[{role:"user",content:"hello"}]},{authorization:"Bearer "+secret}),{...env,TRANSACTRA_INFERENCE_SECRET:""});
  assert.equal(response.status,503);
  assert.deepEqual(await response.json(),{error:"inference_not_configured"});
});

test("rejects non-JSON requests",async()=>{
  const response=await worker.fetch(new Request("https://cloudpilot.example/chat/completions",{method:"POST",headers:{authorization:"Bearer "+secret,"content-type":"text/plain"},body:"hello"}),env);
  assert.equal(response.status,415);
});

test("rejects malformed JSON and unsupported message roles",async()=>{
  const malformed=await worker.fetch(request("{",{authorization:"Bearer "+secret}),env);
  assert.equal(malformed.status,400);
  const role=await worker.fetch(request({messages:[{role:"assistant",content:"hello"}]},{authorization:"Bearer "+secret}),env);
  assert.equal(role.status,400);
});

test("rejects alternate models and oversized output requests",async()=>{
  const headers={authorization:"Bearer "+secret};
  const model=await worker.fetch(request({model:"another-model",messages:[{role:"user",content:"hello"}]},headers),env);
  assert.equal(model.status,400);
  const tokens=await worker.fetch(request({max_tokens:513,messages:[{role:"user",content:"hello"}]},headers),env);
  assert.equal(tokens.status,400);
});

test("authenticated requests still obey CloudPilot owner runtime control",async()=>{
  let fetchCalls=0;
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async()=>{fetchCalls++;throw new Error("provider must not be reached");};
  try{
    const response=await worker.fetch(request({model:env.NVIDIA_NIM_MODEL,messages:[{role:"user",content:"hello"}]}, {authorization:"Bearer "+secret}),env);
    assert.equal(response.status,503);
    assert.deepEqual(await response.json(),{error:"inference_disabled"});
    assert.equal(fetchCalls,0);
  }finally{globalThis.fetch=originalFetch;}
});
