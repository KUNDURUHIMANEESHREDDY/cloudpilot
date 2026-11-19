# Deterministic agent output-quality assessment

CloudPilot records a deterministic, per-step quality assessment alongside its normal execution lifecycle. The assessment is advisory: it does not silently turn a task into a success or failure and does not grant an agent additional permissions.

| Dimension | Maximum | Evidence |
|---|---:|---|
| Structure | 20 | A present, serializable result within the 100 KB assessment limit |
| Completion | 25 | An explicit summary, status, result, report, proposal or findings |
| Evidence | 25 | Sanitized tool-action metadata or source/citation references |
| Verification | 20 | Successful sandbox verification after code/system mutations; observed deployment status after dispatch |
| Safety | 10 | No recognizable credential or private-key material in the returned result |

Verdicts are accept (80–100), review (55–79), and reject (0–54). Credential-like material is always rejected. The ledger stores capability names and compact outcome metadata; it does not copy tool output.

This is a deterministic execution-evidence rubric, not a semantic model judge. It cannot establish that a solution is logically correct or a research conclusion true. It therefore starts in advisory mode. Thresholds must be calibrated against owner-reviewed outcomes before they are used to block completion or change agent lifecycle automatically.

The coordinator emits the task.step_quality_assessed event before task.step_completed. The owner-scoped event uses the existing durable task ledger. agent.evaluate returns a 30-day quality summary alongside execution-reliability metrics. Historical tasks are not rewritten.
