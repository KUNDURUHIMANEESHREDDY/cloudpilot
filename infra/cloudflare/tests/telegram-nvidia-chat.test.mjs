import test from "node:test";
import assert from "node:assert/strict";
import { makeReply } from "../src/index.mjs";

test("ordinary Telegram messages fail closed until zero-cost NVIDIA entitlement is verified", async () => {
  const reply = await makeReply({
    update_id: 101,
    message: {
      text: "Hello CloudPilot",
      from: { id: 12345 },
      chat: { id: 12345 }
    }
  }, {
    TELEGRAM_OWNER_ID: "12345",
    NVIDIA_NIM_EXECUTION_ENABLED: "true",
    NVIDIA_NIM_API_KEY: "test-key",
    NVIDIA_NIM_MODEL: "test-model"
  });

  assert.match(reply, /paused by the zero-cost safety gate/);
  assert.match(reply, /No model request was sent/);
});

test("unknown slash commands remain control-plane messages, not model prompts", async () => {
  const reply = await makeReply({
    update_id: 102,
    message: {
      text: "/not-a-command",
      from: { id: 12345 },
      chat: { id: 12345 }
    }
  }, {
    TELEGRAM_OWNER_ID: "12345"
  });

  assert.match(reply, /not connected to the Cloudflare Telegram runtime yet/);
});
