const PROVIDER = "nvidia-nim";
const MODEL = "stepfun-ai/step-5-preview";
const ENDPOINT = "https://integrate.api.nvidia.com";
const CREDENTIAL_BINDING = "NVIDIA_NIM_API_KEY";

function asBoolean(value) {
  return Number(value) === 1;
}

export async function getNvidiaProviderRegistryStatus(db) {
  const unavailable = {
    status: "unavailable",
    registered: false,
    enabled: false,
    eligible_for_development: false,
    production_eligible: false,
    reason: "provider_registry_unavailable"
  };
  if (!db || typeof db.prepare !== "function") return unavailable;

  let row;
  try {
    row = await db.prepare(
      "SELECT provider,endpoint,model_id,credential_binding,allowed_environment,enabled,production_eligible,entitlement_status,max_requests_per_day,max_tokens_per_day,max_cost_microunits FROM nvidia_provider_registry WHERE provider=? AND model_id=? LIMIT 1"
    ).bind(PROVIDER, MODEL).first();
  } catch {
    return unavailable;
  }

  if (!row) {
    return {
      status: "missing",
      registered: false,
      enabled: false,
      eligible_for_development: false,
      production_eligible: false,
      reason: "provider_registry_entry_missing"
    };
  }

  const invalid = [];
  if (row.provider !== PROVIDER) invalid.push("provider_mismatch");
  if (row.endpoint !== ENDPOINT) invalid.push("endpoint_mismatch");
  if (row.model_id !== MODEL) invalid.push("model_mismatch");
  if (row.credential_binding !== CREDENTIAL_BINDING) invalid.push("credential_binding_mismatch");
  if (row.allowed_environment !== "development") invalid.push("environment_scope_invalid");
  if (asBoolean(row.production_eligible)) invalid.push("production_eligibility_must_remain_false");
  if (Number(row.max_cost_microunits) !== 0) invalid.push("zero_cost_ceiling_invalid");
  if (!Number.isSafeInteger(Number(row.max_requests_per_day))
      || Number(row.max_requests_per_day) < 1
      || Number(row.max_requests_per_day) > 1000) invalid.push("request_limit_invalid");
  if (!Number.isSafeInteger(Number(row.max_tokens_per_day))
      || Number(row.max_tokens_per_day) < 1
      || Number(row.max_tokens_per_day) > 1000000) invalid.push("token_limit_invalid");
  if (!["unverified", "developer_preview_verified"].includes(row.entitlement_status)) {
    invalid.push("entitlement_status_invalid");
  }

  const enabled = asBoolean(row.enabled);
  const entitlementVerified = row.entitlement_status === "developer_preview_verified";
  const eligible = invalid.length === 0 && enabled && entitlementVerified;
  const reason = invalid[0]
    || (!entitlementVerified ? "developer_preview_unverified" : !enabled ? "provider_registry_disabled" : null);

  return {
    status: invalid.length ? "invalid" : eligible ? "enabled" : "disabled",
    registered: true,
    provider: PROVIDER,
    endpoint: ENDPOINT,
    model_id: MODEL,
    credential_binding: CREDENTIAL_BINDING,
    allowed_environment: "development",
    enabled,
    eligible_for_development: eligible,
    production_eligible: false,
    entitlement_status: row.entitlement_status,
    max_requests_per_day: Number(row.max_requests_per_day),
    max_tokens_per_day: Number(row.max_tokens_per_day),
    max_cost_microunits: Number(row.max_cost_microunits),
    reason
  };
}

export async function assertNvidiaProviderRegisteredForDevelopment(db) {
  const status = await getNvidiaProviderRegistryStatus(db);
  if (!status.eligible_for_development) {
    throw new Error(
      "NVIDIA NIM provider registry is not enabled for verified development; inference blocked (" +
      status.reason + ")"
    );
  }
  return status;
}
