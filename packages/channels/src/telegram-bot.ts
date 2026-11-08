import { Pool } from "pg";
import { createApprovalDecisionHeaders } from "./control-plane-headers.js";

interface TelegramMessage {
  chat: { id: number; type: string };
  from?: { id: number };
  text?: string;
}
interface TelegramUpdate { update_id: number; message?: TelegramMessage; }
interface TelegramResponse<T> { ok: boolean; result: T; description?: string; }
interface TaskSummary { id: string; title: string; department: string; status: string; risk: string; attempt: number; }
interface ApprovalSummary { id: string; task_id: string | null; action: unknown; expires_at: string | Date; }

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(name + " is required");
  return value.trim();
}

export class TelegramControlBot {
  readonly #pool: Pool;
  readonly #token: string;
  readonly #allowedUsers: ReadonlySet<string>;
  readonly #controlPlaneUrl: URL;
  readonly #apiToken: string;
  readonly #approvalToken: string;

  constructor(input: {
    connectionString: string; botToken: string; allowedUserIds: readonly string[];
    controlPlaneUrl: string; apiToken: string; approvalToken: string;
  }) {
    if (!input.connectionString.trim() || !input.botToken.trim() || !input.apiToken.trim() || !input.approvalToken.trim()) throw new Error("Telegram and control-plane credentials are required");
    if (input.allowedUserIds.length === 0 || input.allowedUserIds.some((id) => !/^-?\d+$/.test(id))) throw new Error("At least one numeric Telegram chat ID must be allowlisted");
    this.#pool = new Pool({ connectionString: input.connectionString, max: 2, application_name: "cloudpilot-telegram" });
    this.#token = input.botToken;
    this.#allowedUsers = new Set(input.allowedUserIds);
    this.#controlPlaneUrl = new URL(input.controlPlaneUrl);
    if (this.#controlPlaneUrl.protocol !== "https:" && !(this.#controlPlaneUrl.protocol === "http:" && ["localhost","127.0.0.1","::1"].includes(this.#controlPlaneUrl.hostname))) {
      throw new Error("Telegram control-plane URL must use HTTPS or loopback HTTP");
    }
    this.#apiToken = input.apiToken;
    this.#approvalToken = input.approvalToken;
  }

  async close(): Promise<void> { await this.#pool.end(); }

  async run(signal: AbortSignal): Promise<void> {
    const lockClient = await this.#pool.connect();
    const lock = await lockClient.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(246813580) AS locked");
    if (!lock.rows[0]?.locked) { lockClient.release(); throw new Error("Another Telegram polling process already owns this bot token"); }
    try {
    let offset = await this.#getOffset();
    while (!signal.aborted) {
      try {
        const query = new URLSearchParams({ timeout: "25", allowed_updates: JSON.stringify(["message"]) });
        if (offset !== null) query.set("offset",String(offset));
        const response = await fetch("https://api.telegram.org/bot" + this.#token + "/getUpdates?" + query.toString(), { signal: AbortSignal.any([signal,AbortSignal.timeout(35000)]) });
        if (!response.ok) throw new Error("Telegram polling returned HTTP " + response.status);
        const payload = await response.json() as TelegramResponse<TelegramUpdate[]>;
        if (!payload.ok || !Array.isArray(payload.result)) throw new Error("Telegram polling response was invalid");
        for (const update of payload.result) {
          if (signal.aborted) break;
          if (update.message) await this.#handleMessage(update.message);
          offset = update.update_id + 1;
          await this.#setOffset(offset);
        }
        if (!signal.aborted) await this.#notifyPendingApprovals();
      } catch {
        if (!signal.aborted) await this.#delay(5000,signal);
      }
    }
    } finally {
      try { await lockClient.query("SELECT pg_advisory_unlock(246813580)"); } finally { lockClient.release(); }
    }
  }

  async #getOffset(): Promise<number | null> {
    const result = await this.#pool.query<{ state_value: string }>("SELECT state_value FROM channel_state WHERE channel='telegram' AND state_key='update_offset'");
    if (!result.rows[0]) return null;
    const value = Number(result.rows[0].state_value);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  async #setOffset(offset: number): Promise<void> {
    await this.#pool.query(
      "INSERT INTO channel_state(channel,state_key,state_value) VALUES('telegram','update_offset',$1) ON CONFLICT(channel,state_key) DO UPDATE SET state_value=EXCLUDED.state_value,updated_at=now()",
      [String(offset)]
    );
  }

  async #api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("authorization","Bearer " + this.#apiToken);
    if (init.body) headers.set("content-type","application/json");
    const response = await fetch(new URL(path,this.#controlPlaneUrl),{ ...init,headers,signal:init.signal ?? AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error("CloudPilot control plane returned HTTP " + response.status);
    return await response.json() as T;
  }

  async #notifyPendingApprovals(): Promise<void> {
    const result = await this.#api<{ approvals: ApprovalSummary[] }>("/v1/approvals?limit=100");
    const state = await this.#pool.query<{ state_value: string }>("SELECT state_value FROM channel_state WHERE channel='telegram' AND state_key='notified_approvals'");
    let notified = new Set<string>();
    try {
      const parsed = JSON.parse(state.rows[0]?.state_value ?? "[]");
      if (Array.isArray(parsed)) notified = new Set(parsed.filter((value): value is string => typeof value === "string"));
    } catch { notified = new Set(); }
    for (const approval of result.approvals) {
      if (notified.has(approval.id)) continue;
      const action = approval.action as { capability?: string; resource?: string };
      const message = "CloudPilot approval required\n" + approval.id + "\n" + String(action.capability ?? "unknown action") + "\n" + String(action.resource ?? "resource unavailable") + "\nReply with /approve " + approval.id + " <reason> or /reject " + approval.id + " <reason>";
      for (const chatId of this.#allowedUsers) await this.#send(chatId,message);
      notified.add(approval.id);
      await this.#pool.query(
        "INSERT INTO channel_state(channel,state_key,state_value) VALUES('telegram','notified_approvals',$1) ON CONFLICT(channel,state_key) DO UPDATE SET state_value=EXCLUDED.state_value,updated_at=now()",
        [JSON.stringify([...notified].slice(-500))]
      );
    }
  }

  async #handleMessage(message: TelegramMessage): Promise<void> {
    const chatId = String(message.chat.id);
    if (message.chat.type !== "private" || !message.from || String(message.from.id) !== chatId || !this.#allowedUsers.has(chatId) || typeof message.text !== "string") return;
    const [rawCommand,...args] = message.text.trim().split(/\s+/);
    const command = (rawCommand ?? "").split("@")[0]?.toLowerCase();
    try {
      if (command === "/start" || command === "/help") {
        await this.#send(chatId,"CloudPilot control\n/status — service readiness\n/tasks — recent tasks\n/approvals — pending approvals\n/approve <id> <reason> — approve a sensitive action\n/reject <id> <reason> — reject a sensitive action");
      } else if (command === "/status") {
        const status = await this.#api<{ status?: string; checks?: Record<string,unknown> }>("/health/ready");
        await this.#send(chatId,"CloudPilot readiness: " + String(status.status ?? "response received"));
      } else if (command === "/tasks") {
        const result = await this.#api<{ tasks: TaskSummary[] }>("/v1/tasks?limit=10");
        const lines = result.tasks.map((task) => "[" + task.status + "] " + task.title + "\n" + task.department + " · " + task.id.slice(0,8) + " · attempt " + task.attempt);
        await this.#send(chatId,lines.length ? "Recent CloudPilot tasks\n\n" + lines.join("\n\n") : "No tasks found.");
      } else if (command === "/approvals") {
        const result = await this.#api<{ approvals: ApprovalSummary[] }>("/v1/approvals?limit=10");
        const lines = result.approvals.map((approval) => {
          const action = approval.action as { capability?: string; resource?: string };
          return approval.id + "\n" + String(action.capability ?? "unknown action") + "\n" + String(action.resource ?? "resource unavailable");
        });
        await this.#send(chatId,lines.length ? "Pending approvals\n\n" + lines.join("\n\n") : "No pending approvals.");
      } else if (command === "/approve" || command === "/reject") {
        const id = args.shift();
        const reason = args.join(" ").trim();
        if (!id || !/^[0-9a-f-]{36}$/i.test(id) || !reason) {
          await this.#send(chatId,"Usage: " + command + " <approval-id> <reason>");
          return;
        }
        const decision = command === "/approve" ? "approved" : "rejected";
        await this.#api("/v1/approvals/" + id + "/decision",{
          method: "POST",
          headers: createApprovalDecisionHeaders(this.#approvalToken),
          body: JSON.stringify({ decision,reason })
        });
        await this.#send(chatId,"Approval " + decision + ": " + id);
      } else if (command) {
        await this.#send(chatId,"Unknown command. Send /help for available commands.");
      }
    } catch {
      await this.#send(chatId,"CloudPilot could not complete that request. Check the control-plane logs and approval status.");
    }
  }

  async #send(chatId: string, text: string): Promise<void> {
    const body = { chat_id: chatId, text: text.slice(0,3900), disable_web_page_preview: true };
    const response = await fetch("https://api.telegram.org/bot" + this.#token + "/sendMessage",{
      method: "POST",headers: { "content-type": "application/json" },body: JSON.stringify(body),signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error("Telegram sendMessage failed with HTTP " + response.status);
    const payload = await response.json() as TelegramResponse<unknown>;
    if (!payload.ok) throw new Error("Telegram sendMessage was rejected");
  }

  async #delay(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done,ms);
      function done(): void { signal.removeEventListener("abort",abort); resolve(); }
      function abort(): void { clearTimeout(timer); done(); }
      signal.addEventListener("abort",abort,{ once: true });
    });
  }
}

export function createTelegramControlBot(): TelegramControlBot {
  return new TelegramControlBot({
    connectionString: required("DATABASE_URL"),
    botToken: required("TELEGRAM_BOT_TOKEN"),
    allowedUserIds: required("TELEGRAM_ALLOWED_USER_IDS").split(",").map((value) => value.trim()).filter(Boolean),
    controlPlaneUrl: required("CONTROL_PLANE_URL"),
    apiToken: required("CONTROL_PLANE_API_TOKEN"),
    approvalToken: required("CONTROL_PLANE_APPROVAL_TOKEN")
  });
}
