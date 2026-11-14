import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Buffer } from "node:buffer";
import { createDnsPinnedEvidenceFetcher, isPublicEvidenceIp, resolvePublicAddress } from "../src/innovation-egress.mjs";
import { safeFetchSource } from "../src/innovation-pipeline.mjs";

class FakeSocket extends EventEmitter {
  constructor(response, readyEvent) {
    super();
    this.response = response;
    queueMicrotask(() => this.emit(readyEvent));
  }
  write() {
    queueMicrotask(() => {
      this.emit("data", Buffer.from(this.response, "latin1"));
      this.emit("end");
    });
    return true;
  }
  destroy() {}
}

function resolverFor(hostname, addresses = ["93.184.216.34"], ipv6 = []) {
  return {
    async resolve4(host) {
      assert.equal(host, hostname);
      return addresses;
    },
    async resolve6(host) {
      assert.equal(host, hostname);
      if (!ipv6.length) throw Object.assign(new Error("no AAAA records"), { code: "ENODATA" });
      return ipv6;
    }
  };
}

test("evidence egress: only global unicast IPs are eligible", () => {
  for (const address of [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1",
    "172.20.0.1", "192.0.2.1", "192.168.1.1", "198.18.0.1",
    "203.0.113.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fe80::1", "2001:db8::1",
    "::ffff:127.0.0.1"
  ]) assert.equal(isPublicEvidenceIp(address), false, address);
  assert.equal(isPublicEvidenceIp("93.184.216.34"), true);
  assert.equal(isPublicEvidenceIp("2606:4700:4700::1111"), true);
});

test("DNS resolver: rejects malformed hostnames before resolver access", async () => {
  let calls = 0;
  const resolver = {
    async resolve4() { calls++; return ["93.184.216.34"]; },
    async resolve6() { calls++; throw Object.assign(new Error("no AAAA"), { code: "ENODATA" }); }
  };
  for (const hostname of ["bad..example", "-invalid.example", "invalid-.example", "host_name.example", "trailing.example."]) {
    await assert.rejects(() => resolvePublicAddress(hostname, resolver), /valid DNS hostname/);
  }
  assert.equal(calls, 0);
});

test("DNS pinning: rejects the entire answer set if any A/AAAA answer is non-public", async () => {
  await assert.rejects(
    () => resolvePublicAddress("mixed.example", resolverFor("mixed.example", ["93.184.216.34"], ["fd00::1"])),
    /non-public address/
  );
});

test("DNS pinning: connects to the resolved IP while retaining the original TLS SNI hostname", async () => {
  let tlsOptions;
  const fetcher = createDnsPinnedEvidenceFetcher({
    resolver: resolverFor("evidence.example"),
    tlsConnectFn(options) {
      tlsOptions = options;
      return new FakeSocket(
        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\ntest",
        "secureConnect"
      );
    }
  });

  const response = await fetcher("https://evidence.example/article");
  assert.equal(await response.text(), "test");
  assert.equal(response.status, 200);
  assert.equal(tlsOptions.host, "93.184.216.34");
  assert.equal(tlsOptions.servername, "evidence.example");
  assert.equal(tlsOptions.rejectUnauthorized, true);
  assert.deepEqual(tlsOptions.ALPNProtocols, ["http/1.1"]);
});

test("DNS-pinned fetch: supports bounded chunked response bodies", async () => {
  const fetcher = createDnsPinnedEvidenceFetcher({
    resolver: resolverFor("chunked.example"),
    tlsConnectFn() {
      return new FakeSocket(
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n4\r\nWiki\r\n5\r\npedia\r\n0\r\n\r\n",
        "secureConnect"
      );
    }
  });
  const response = await fetcher("https://chunked.example/");
  assert.equal(await response.text(), "Wikipedia");
});

test("DNS-pinned fetch: enforces body limit from Content-Length before returning", async () => {
  const fetcher = createDnsPinnedEvidenceFetcher({
    resolver: resolverFor("large.example"),
    tlsConnectFn() {
      return new FakeSocket(
        "HTTP/1.1 200 OK\r\nContent-Length: 131073\r\n\r\n",
        "secureConnect"
      );
    }
  });
  await assert.rejects(() => fetcher("https://large.example/"), /128KB verification limit/);
});

test("DNS-pinned redirects: each hostname is independently resolved and pinned", async () => {
  const resolved = [];
  const hosts = ["first.example", "second.example"];
  const resolver = {
    async resolve4(host) { resolved.push(host); return ["93.184.216.34"]; },
    async resolve6() { throw Object.assign(new Error("no AAAA"), { code: "ENODATA" }); }
  };
  let count = 0;
  const fetcher = createDnsPinnedEvidenceFetcher({
    resolver,
    tlsConnectFn() {
      count++;
      return new FakeSocket(
        count === 1
          ? "HTTP/1.1 302 Found\r\nLocation: https://second.example/final\r\nContent-Length: 0\r\n\r\n"
          : "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
        "secureConnect"
      );
    }
  });
  const response = await safeFetchSource("https://first.example/start", fetcher);
  assert.equal(await response, "ok");
  assert.deepEqual(resolved, hosts);
  assert.equal(count, 2);
});

test("DNS-pinned fetch: rejects nonstandard ports", async () => {
  const fetcher = createDnsPinnedEvidenceFetcher({ resolver: resolverFor("evidence.example") });
  await assert.rejects(() => fetcher("https://evidence.example:8443/"), /only permits HTTP port 80 and HTTPS port 443/);
});

test("DNS-pinned fetch: propagates abort signals during DNS resolution", async () => {
  const controller = new AbortController();
  const fetcher = createDnsPinnedEvidenceFetcher({
    resolver: {
      resolve4: () => new Promise(() => {}),
      resolve6: () => new Promise(() => {})
    }
  });
  const pending = fetcher("https://slow-dns.example/", { signal: controller.signal });
  setTimeout(() => controller.abort(new Error("caller cancelled")), 10);
  await assert.rejects(() => pending, /caller cancelled/);
});
