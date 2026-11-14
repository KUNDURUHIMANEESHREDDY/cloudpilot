import dns from "node:dns";
import { isIP } from "node:net";
import { connect as tcpConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { Buffer } from "node:buffer";

export const MAX_EVIDENCE_RESPONSE_BYTES = 128 * 1024;
const MAX_RESPONSE_HEADER_BYTES = 16 * 1024;
const DNS_TIMEOUT_MS = 2500;
const SOCKET_TIMEOUT_MS = 4000;
const DNS_RESOLVER = Object.freeze({
  resolve4: dns.promises.resolve4.bind(dns.promises),
  resolve6: dns.promises.resolve6.bind(dns.promises)
});

function ipv4ToNumber(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return null;
  return (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) >>> 0;
}

function inIPv4Cidr(ip, network, prefix) {
  const value = ipv4ToNumber(ip);
  const base = ipv4ToNumber(network);
  if (value === null || base === null) return true;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) === (base & mask);
}

function parseIPv6(ip) {
  let value = String(ip).toLowerCase().replace(/^\[|\]$/g, "");
  if (value.includes("%")) return null;
  if (value.includes(".")) {
    const split = value.lastIndexOf(":");
    const v4 = ipv4ToNumber(value.slice(split + 1));
    if (v4 === null) return null;
    value = value.slice(0, split) + ":" + ((v4 >>> 16) & 0xffff).toString(16) + ":" + (v4 & 0xffff).toString(16);
  }
  if ((value.match(/::/g) || []).length > 1) return null;
  const halves = value.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  if ([...left, ...right].some(part => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const zeros = 8 - left.length - right.length;
  if ((halves.length === 1 && zeros !== 0) || (halves.length === 2 && zeros < 1)) return null;
  const groups = [...left.map(x => parseInt(x, 16)), ...Array(zeros).fill(0), ...right.map(x => parseInt(x, 16))];
  return groups.length === 8 ? groups : null;
}

function ipv6ToBigInt(groups) {
  return groups.reduce((acc, group) => (acc << 16n) | BigInt(group), 0n);
}

function inIPv6Cidr(groups, networkGroups, prefix) {
  const value = ipv6ToBigInt(groups);
  const network = ipv6ToBigInt(networkGroups);
  const shift = 128n - BigInt(prefix);
  return (value >> shift) === (network >> shift);
}

const IPV4_DENY = [
  ["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],
  ["169.254.0.0",16],["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],
  ["192.88.99.0",24],["192.168.0.0",16],["198.18.0.0",15],["198.51.100.0",24],
  ["203.0.113.0",24],["224.0.0.0",4],["240.0.0.0",4]
];

const IPV6_DENY = [
  ["2001:db8::",32],["2001::",23],["2002::",16],["3fff::",20]
].map(([network,prefix]) => [parseIPv6(network),prefix]);

export function isPublicEvidenceIp(address) {
  const family = isIP(address);
  if (family === 4) return !IPV4_DENY.some(([network,prefix]) => inIPv4Cidr(address,network,prefix));
  if (family !== 6) return false;
  const groups = parseIPv6(address);
  if (!groups) return false;
  // Only global-unicast 2000::/3 is eligible for evidence egress.
  if (groups[0] < 0x2000 || groups[0] > 0x3fff) return false;
  // IPv4-mapped IPv6 inherits the embedded IPv4 policy.
  if (groups.slice(0,5).every(x => x === 0) && groups[5] === 0xffff) {
    const a = (groups[6] >> 8) & 255, b = groups[6] & 255;
    const c = (groups[7] >> 8) & 255, d = groups[7] & 255;
    return isPublicEvidenceIp([a,b,c,d].join("."));
  }
  return !IPV6_DENY.some(([network,prefix]) => network && inIPv6Cidr(groups,network,prefix));
}

function unwrapAnswers(records) {
  return (records || []).map(record => typeof record === "string" ? record : record?.address).filter(Boolean);
}

async function resolvePublicAddress(hostname, resolver = DNS_RESOLVER, signal = null) {
  const normalizedHost = String(hostname).replace(/^\[|\]$/g, "");
  if (isIP(normalizedHost)) {
    if (!isPublicEvidenceIp(normalizedHost)) throw new Error("DNS pin rejected a non-public IP literal");
    return normalizedHost;
  }
  if (normalizedHost.endsWith(".") || normalizedHost.length > 253 ||
      normalizedHost.split(".").some(label => !/^(?!-)[a-z0-9-]{1,63}(?<!-)$/i.test(label))) {
    throw new Error("Evidence host is not a valid DNS hostname");
  }
  if (signal?.aborted) throw signal.reason || new Error("Evidence source request aborted");

  const settled = await new Promise((resolve, reject) => {
    let finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => finish(signal.reason || new Error("Evidence source request aborted"));
    const timer = setTimeout(() => finish(new Error("DNS resolution timed out")), DNS_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    Promise.allSettled([
      resolver.resolve4(normalizedHost),
      resolver.resolve6(normalizedHost)
    ]).then(value => finish(null, value), error => finish(error));
  });
  const records = settled.flatMap(item => item.status === "fulfilled" ? unwrapAnswers(item.value) : []);
  if (records.length === 0) {
    const errors = settled.filter(item => item.status === "rejected").map(item => String(item.reason?.code || item.reason?.message || "DNS error"));
    throw new Error("No A/AAAA records returned for evidence host: " + errors.join(", "));
  }

  // Fail closed if ANY returned address is private, reserved, or otherwise non-global.
  // Do not choose a public answer while silently ignoring a private sibling answer.
  const invalid = records.filter(address => !isPublicEvidenceIp(address));
  if (invalid.length) throw new Error("DNS answer set contains a non-public address");
  return records[0];
}

function parseChunkedBody(body) {
  const chunks = [];
  let offset = 0;
  let total = 0;
  while (true) {
    const lineEnd = body.indexOf(Buffer.from("\r\n"), offset);
    if (lineEnd < 0) throw new Error("Malformed chunked response");
    const sizeText = body.subarray(offset, lineEnd).toString("ascii").split(";")[0].trim();
    if (!/^[0-9a-f]+$/i.test(sizeText)) throw new Error("Malformed chunk size");
    const size = Number.parseInt(sizeText, 16);
    offset = lineEnd + 2;
    if (size === 0) return Buffer.concat(chunks, total);
    if (size > MAX_EVIDENCE_RESPONSE_BYTES || total + size > MAX_EVIDENCE_RESPONSE_BYTES) {
      throw new Error("Source response exceeds the 128KB verification limit");
    }
    if (offset + size + 2 > body.length || body[offset + size] !== 13 || body[offset + size + 1] !== 10) {
      throw new Error("Truncated chunked response");
    }
    chunks.push(body.subarray(offset, offset + size));
    total += size;
    offset += size + 2;
  }
}

function parseHttpResponse(raw) {
  const boundary = raw.indexOf(Buffer.from("\r\n\r\n"));
  if (boundary < 0 || boundary > MAX_RESPONSE_HEADER_BYTES) throw new Error("Invalid or oversized HTTP response headers");
  const headerText = raw.subarray(0, boundary).toString("latin1");
  const lines = headerText.split("\r\n");
  const statusMatch = /^HTTP\/1\.[01] (\d{3})(?:\s|$)/.exec(lines.shift() || "");
  if (!statusMatch) throw new Error("Invalid HTTP status line");
  const status = Number(statusMatch[1]);
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (["connection","keep-alive","proxy-connection","transfer-encoding","content-length","trailer","upgrade"].includes(name)) continue;
    try { headers.append(name, value); } catch { /* Ignore malformed response header. */ }
  }

  const body = raw.subarray(boundary + 4);
  const transferEncoding = lines.find(line => /^transfer-encoding\s*:/i.test(line))?.split(":").slice(1).join(":").trim().toLowerCase() || "";
  const contentEncoding = headers.get("content-encoding");
  if (contentEncoding && contentEncoding.toLowerCase() !== "identity") {
    throw new Error("Compressed evidence responses are not supported by the pinned egress adapter");
  }

  let output = body;
  if (transferEncoding.split(",").map(x => x.trim()).includes("chunked")) {
    output = parseChunkedBody(body);
  } else {
    const lengthLine = lines.find(line => /^content-length\s*:/i.test(line));
    if (lengthLine) {
      const length = Number(lengthLine.split(":").slice(1).join(":").trim());
      if (!Number.isSafeInteger(length) || length < 0 || length > MAX_EVIDENCE_RESPONSE_BYTES) {
        throw new Error("Source response exceeds the 128KB verification limit");
      }
      if (body.length < length) throw new Error("Truncated HTTP response body");
      output = body.subarray(0, length);
    }
  }
  if (output.length > MAX_EVIDENCE_RESPONSE_BYTES) throw new Error("Source response exceeds the 128KB verification limit");
  return new Response([204, 304].includes(status) ? null : output, { status, headers });
}

function requestPinned(url, address, { tcpConnectFn = tcpConnect, tlsConnectFn = tlsConnect, timeoutMs = SOCKET_TIMEOUT_MS, signal = null } = {}) {
  if (signal?.aborted) throw signal.reason || new Error("Evidence source request aborted");
  const secure = url.protocol === "https:";
  const tlsHostname = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || (secure ? 443 : 80));
  if (![80,443].includes(port) || (secure && port !== 443) || (!secure && port !== 80)) {
    throw new Error("Evidence egress only permits HTTP port 80 and HTTPS port 443");
  }

  return new Promise((resolve, reject) => {
    const socket = secure
      ? tlsConnectFn({ host: address, port, ...(isIP(tlsHostname) ? {} : { servername: tlsHostname }), rejectUnauthorized: true, ALPNProtocols: ["http/1.1"] })
      : tcpConnectFn({ host: address, port });
    let settled = false;
    const chunks = [];
    let total = 0;
    const onAbort = () => finish(signal.reason || new Error("Evidence source request aborted"));
    const finish = (error, response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) {
        socket.destroy?.();
        reject(error);
      } else {
        resolve(response);
      }
    };
    const timer = setTimeout(() => finish(new Error("Evidence source request timed out")), timeoutMs);
    if (signal?.aborted) {
      finish(signal.reason || new Error("Evidence source request aborted"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once(secure ? "secureConnect" : "connect", () => {
      const path = (url.pathname || "/") + url.search;
      const request = [
        "GET " + path + " HTTP/1.1",
        "Host: " + url.host,
        "User-Agent: CloudPilot-Evidence-Verifier/1.0 (read-only verification; zero-cost)",
        "Accept: text/html,application/xhtml+xml,application/json,text/plain",
        "Accept-Encoding: identity",
        "Connection: close",
        "",
        ""
      ].join("\r\n");
      socket.write(request);
    });
    socket.on("data", chunk => {
      const bytes = Buffer.from(chunk);
      total += bytes.length;
      if (total > MAX_RESPONSE_HEADER_BYTES + MAX_EVIDENCE_RESPONSE_BYTES + 8192) {
        finish(new Error("Source response exceeds the 128KB verification limit"));
        return;
      }
      chunks.push(bytes);
    });
    socket.once("error", error => finish(error));
    socket.once("end", () => {
      try { finish(null, parseHttpResponse(Buffer.concat(chunks, total))); }
      catch (error) { finish(error); }
    });
    socket.once("close", () => {
      if (!settled) {
        try { finish(null, parseHttpResponse(Buffer.concat(chunks, total))); }
        catch (error) { finish(error); }
      }
    });
  });
}

export function createDnsPinnedEvidenceFetcher({
  resolver = DNS_RESOLVER,
  tcpConnectFn = tcpConnect,
  tlsConnectFn = tlsConnect,
  timeoutMs = SOCKET_TIMEOUT_MS
} = {}) {
  return async function fetchEvidence(input, init = {}) {
    const url = new URL(input);
    if (!["http:","https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Only credential-free HTTP(S) evidence URLs are permitted");
    }
    if (init.method && init.method !== "GET") throw new Error("Evidence egress is read-only");
    const address = await resolvePublicAddress(url.hostname, resolver, init.signal || null);
    return requestPinned(url, address, { tcpConnectFn, tlsConnectFn, timeoutMs, signal: init.signal || null });
  };
}

export { resolvePublicAddress };
