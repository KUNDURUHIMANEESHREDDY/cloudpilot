/**
 * WhatsApp Business Cloud API ingress.
 *
 * Authenticate Meta's exact raw request body before parsing it, restrict senders
 * to an explicit owner allowlist, and enqueue only a bounded sanitized message.
 * The queue consumer owns idempotent command execution and reply delivery.
 */

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return mismatch === 0;
}

function configuredSenders(env) {
  const raw = typeof env.WHATSAPP_ALLOWED_USERS === "string" ? env.WHATSAPP_ALLOWED_USERS : "";
  const values = raw.split(",").map((value) => value.trim()).filter(Boolean);
  if (values.length === 0 || values.some((value) => !/^\d{8,15}$/.test(value))) return null;
  return new Set(values);
}

async function verifyMetaSignature(rawBody, header, appSecret) {
  if (typeof appSecret !== "string" || appSecret.length === 0) return false;
  if (typeof header !== "string" || !/^sha256=[a-f0-9]{64}$/i.test(header)) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  const expected = "sha256=" + Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
  return constantTimeEqual(header.toLowerCase(), expected);
}

export function handleWhatsAppVerification(url, env) {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  const expectedToken = typeof env.WHATSAPP_VERIFY_TOKEN === "string" ? env.WHATSAPP_VERIFY_TOKEN : "";

  if (mode === "subscribe" && token && expectedToken && challenge !== null &&
      constantTimeEqual(token, expectedToken)) {
    return new Response(challenge, {
      status: 200,
      headers: { "content-type": "text/plain", "cache-control": "no-store" }
    });
  }

  return new Response("Forbidden", { status: 403 });
}

export async function handleWhatsAppWebhook(request, env) {
  if (typeof env.WHATSAPP_APP_SECRET !== "string" || !env.WHATSAPP_APP_SECRET.trim()) {
    return json({ error: "webhook_not_configured" }, 503);
  }
  if (!configuredSenders(env)) return json({ error: "sender_allowlist_not_configured" }, 503);
  if (typeof env.EVENTS?.send !== "function") return json({ error: "queue_not_configured" }, 503);
  if (!(request.headers.get("content-type") || "").toLowerCase().includes("application/json")) {
    return json({ error: "content_type_must_be_application_json" }, 415);
  }

  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > 1024 * 1024) return json({ error: "payload_too_large" }, 413);

  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return json({ error: "invalid_request_body" }, 400);
  }
  if (new TextEncoder().encode(rawBody).byteLength > 1024 * 1024) return json({ error: "payload_too_large" }, 413);

  let verified = false;
  try {
    verified = await verifyMetaSignature(
      rawBody,
      request.headers.get("x-hub-signature-256"),
      env.WHATSAPP_APP_SECRET
    );
  } catch {
    verified = false;
  }
  if (!verified) return json({ error: "invalid_signature" }, 401);

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (!body || body.object !== "whatsapp_business_account" || !Array.isArray(body.entry)) {
    return json({ error: "invalid_webhook_payload" }, 400);
  }

  const allowlist = configuredSenders(env);
  const receivedAt = new Date().toISOString();
  let queued = 0;

  for (const entry of body.entry.slice(0, 50)) {
    for (const change of (Array.isArray(entry?.changes) ? entry.changes : []).slice(0, 50)) {
      if (change?.field !== "messages") continue;
      const messages = Array.isArray(change?.value?.messages) ? change.value.messages : [];
      for (const message of messages.slice(0, 100)) {
        const messageId = typeof message?.id === "string" ? message.id.trim() : "";
        const sender = typeof message?.from === "string" ? message.from : "";
        if (!messageId || messageId.length > 256 || !/^\d{8,15}$/.test(sender) || !allowlist.has(sender)) continue;

        const type = typeof message.type === "string" ? message.type.slice(0, 40) : "unknown";
        const text = type === "text" && typeof message.text?.body === "string"
          ? message.text.body.slice(0, 4000)
          : "";

        await env.EVENTS.send({
          type: "whatsapp.message",
          messageId,
          receivedAt,
          payload: {
            messageId,
            from: sender,
            type,
            text,
            timestamp: typeof message.timestamp === "string" ? message.timestamp.slice(0, 32) : null
          }
        });
        queued += 1;
      }
    }
  }

  return json({ ok: true, queued });
}
