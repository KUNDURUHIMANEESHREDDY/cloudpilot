const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ service: "cloudpilot-edge", status: "ok", mode: "edge-ingress" });
    }

    if (request.method === "POST" && url.pathname === "/telegram/webhook") {
      if (!env.TELEGRAM_WEBHOOK_SECRET || !env.EVENTS) {
        return json({ error: "webhook_not_configured" }, 503);
      }

      const supplied = request.headers.get("x-telegram-bot-api-secret-token") || "";
      if (!constantTimeEqual(supplied, env.TELEGRAM_WEBHOOK_SECRET)) {
        return json({ error: "unauthorized" }, 401);
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }

      if (!update || !Number.isSafeInteger(update.update_id)) {
        return json({ error: "invalid_update" }, 400);
      }

      // Queue only validated Telegram updates. Never log or echo message contents.
      await env.EVENTS.send({
        type: "telegram.update",
        updateId: update.update_id,
        receivedAt: new Date().toISOString(),
        payload: update,
      });
      return json({ ok: true }, 202);
    }

    return json({ error: "not_found" }, 404);
  },

  async queue(batch, env) {
    if (!env.DB) throw new Error("D1 binding DB is not configured");
    for (const message of batch.messages) {
      const event = message.body;
      if (!event || event.type !== "telegram.update" || !Number.isSafeInteger(event.updateId)) {
        message.ack();
        continue;
      }

      await env.DB.prepare(
        "INSERT OR IGNORE INTO inbound_events (source, source_event_id, event_type, payload_json, received_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(
        "telegram",
        String(event.updateId),
        event.type,
        JSON.stringify(event.payload),
        event.receivedAt,
      ).run();
      message.ack();
    }
  },

  async scheduled(controller, env, ctx) {
    // Heartbeat only: orchestration must be implemented as bounded, resumable jobs.
    if (env.DB) {
      ctx.waitUntil(
        env.DB.prepare(
          "INSERT INTO runtime_heartbeats (id, scheduled_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET scheduled_at = excluded.scheduled_at"
        ).bind("scheduler", new Date(controller.scheduledTime).toISOString()).run(),
      );
    }
  },
};
