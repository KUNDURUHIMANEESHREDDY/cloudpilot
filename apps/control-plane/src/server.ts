import { createServer } from "node:http";
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer between 1 and 65535");
const server = createServer((request, response) => {
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  if (request.method === "GET" && request.url === "/health/live") {
    response.writeHead(200).end(JSON.stringify({ status: "ok", service: "cloudpilot-control-plane" })); return;
  }
  if (request.method === "GET" && request.url === "/health/ready") {
    response.writeHead(503).end(JSON.stringify({ status: "not_ready", reason: "Persistence and provider checks are not wired yet." })); return;
  }
  response.writeHead(404).end(JSON.stringify({ error: "not_found" }));
});
server.listen(port, host, () => process.stdout.write(JSON.stringify({ event: "server_started", host, port }) + "\n"));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close(() => process.exit(0)));
