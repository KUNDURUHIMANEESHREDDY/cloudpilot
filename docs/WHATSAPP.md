# WhatsApp Business Cloud API channel

CloudPilot's Cloudflare Worker exposes the Meta webhook at:

`https://cloudpilot-edge.himaneeshreddyk.workers.dev/whatsapp/webhook`

The source implementation validates Meta's `X-Hub-Signature-256` against the exact raw request body before parsing, requires a dedicated `WHATSAPP_VERIFY_TOKEN`, applies a numeric sender allowlist, and enqueues bounded message events through the existing Cloudflare Queue.

The Queue consumer reuses CloudPilot's D1-native owner command handler. It supports slash commands only; ordinary text receives a command-help reply and does not invoke a model. Existing task approvals and exact step-approval hashes remain required for sensitive actions. Replies are recorded in `whatsapp_reply_outbox` before sending. Duplicate webhook deliveries do not send a second reply. A timeout, provider rejection, missing sending credential, or worker restart after send begins moves the message to `needs_review`; CloudPilot never retries an ambiguous outbound message automatically.

## Configuration

Set non-secret Worker variables for:

- `WHATSAPP_ALLOWED_USERS`: comma-separated E.164 sender numbers without the leading plus sign. Keep this allowlist limited to the owner's own number(s).
- `WHATSAPP_PHONE_NUMBER_ID`: the Meta WhatsApp Business phone-number ID.
- `WHATSAPP_GRAPH_API_VERSION`: an explicitly reviewed Graph API version in the form `vNN.0`.

Set Worker Secrets through the Cloudflare secret manager (never commit them):

- `WHATSAPP_APP_SECRET`: the Meta app secret used to validate webhook signatures.
- `WHATSAPP_VERIFY_TOKEN`: a dedicated random webhook-verification token. It is not shared with Telegram.
- `WHATSAPP_ACCESS_TOKEN`: the Meta access token permitted to send messages for this phone-number ID.

The D1 database must have migration `0027_whatsapp_reply_outbox.sql` applied. `/ready` checks for this table. The Cloudflare Queue binding must be configured as in `wrangler.toml`.

## Verification and activation

Local regression tests cover valid/invalid HMAC signatures, dedicated-token separation, sender allowlisting, sanitized queue events, command processing, durable reply records, duplicate delivery, and ambiguous-send non-replay.

This repository change does not install secrets, configure Meta's callback, change Worker bindings in the account, apply production migrations, deploy the Worker, or send a WhatsApp message. The channel remains inactive until the owner configures the Meta app and phone number, stores the secrets and variables, applies migration 0027, deploys the reviewed Worker, and completes a real inbound/outbound acceptance test.

## Operational recovery

Inspect `whatsapp_reply_outbox` for delivery status. Rows in `needs_review` require checking the Meta message status and owner review; do not reset them to `pending` merely because no response was observed. A `sending` row older than two minutes is converted to `needs_review` on the next 15-minute Worker scheduled pass and is never automatically replayed.

The inbound message ID is claimed in `inbound_events` before its command runs. Duplicate deliveries are acknowledged without rerunning the command. If processing fails after that claim but before a reply is written to the outbox, CloudPilot deliberately does not replay the command; inspect its D1 effects, then submit a new WhatsApp message if a retry is needed.
