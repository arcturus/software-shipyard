import dns from "node:dns";
import https from "node:https";
import net, { type LookupFunction } from "node:net";
import type { WorkerFetch } from "../core/types.js";

/** The limits of `fetch_url`. The request count is per job (`WorkerFetch.counter`). */
export const FETCH_LIMITS = {
  maxBytes: 2 * 1024 * 1024,
  timeoutMs: 20_000,
  maxRequests: 30,
  maxUrlLength: 2_000,
  maxRedirects: 5,
};

export type FetchLimits = typeof FETCH_LIMITS;

/** Every header the shipyard sends, and nothing else: no credentials, no cookies. */
export const FETCH_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "User-Agent": "shipyard-fetch/1.0",
  Accept: "text/html, text/markdown, text/plain, application/json;q=0.9, */*;q=0.1",
  "Accept-Encoding": "identity",
});

export interface FetchResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
  /** Stops reading the response. */
  close(): void;
}

/** Makes one request. The real one is `httpsRequest`; tests pass a fake that calls `lookup` as a connection would. */
export type FetchRequest = (
  url: URL,
  options: { method: "GET"; headers: Record<string, string>; lookup: LookupFunction; signal: AbortSignal },
) => Promise<FetchResponse>;

/** Resolves a host name to its addresses. The real one asks the system resolver. */
export type FetchResolve = (hostname: string) => Promise<{ address: string; family: number }[]>;

export const httpsRequest: FetchRequest = (url, options) =>
  new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method: options.method, headers: options.headers, lookup: options.lookup, signal: options.signal, agent: false },
      (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res, close: () => res.destroy() }),
    );
    req.on("error", reject);
    req.end();
  });

const systemResolve: FetchResolve = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

const PRIVATE = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  PRIVATE.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  // An IPv4-mapped address (::ffff:a.b.c.d) is checked against the IPv4 rules above by BlockList itself.
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  PRIVATE.addSubnet(address, prefix, "ipv6");
}

/** True for a loopback, private, link-local, multicast or unspecified address, and for anything that is not an address. */
export function isPrivateAddress(address: string): boolean {
  const type = net.isIP(address);
  if (type === 0) return true;
  return PRIVATE.check(address, type === 4 ? "ipv4" : "ipv6");
}

/** The sandbox's rule: an entry is an exact host name, or `*.` and a name that matches its subdomains but not the name itself. */
export function hostAllowed(host: string, allowedDomains: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return allowedDomains.some((entry) => {
    const domain = entry.trim().toLowerCase();
    if (!domain.startsWith("*.")) return name === domain;
    const suffix = domain.slice(1);
    return name.length > suffix.length && name.endsWith(suffix);
  });
}

/** A `lookup` for the connection that refuses a name resolving to any private address, at connect time. */
export function guardedLookup(resolve: FetchResolve): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) => {
        const refused = addresses.find((entry) => isPrivateAddress(entry.address));
        if (refused) {
          callback(new Error(`${hostname} resolves to ${refused.address}, a loopback, private or link-local address, so it is refused.`), "", 0);
        } else if (addresses.length === 0) {
          callback(new Error(`${hostname} did not resolve to any address.`), "", 0);
        } else if (options.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0]!.address, addresses[0]!.family);
        }
      },
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error)), "", 0),
    );
  };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (whole, code: string) => safeChar(Number(code), whole))
    .replace(/&#x([0-9a-f]+);/gi, (whole, code: string) => safeChar(parseInt(code, 16), whole))
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&(#39|apos);/g, "'")
    .replace(/&amp;/g, "&");
}

function safeChar(code: number, fallback: string): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

/**
 * HTML reduced to text: scripts, styles and the head removed, tags stripped, entities decoded.
 * Links are kept as `text (address)`, made absolute against `base`, so the agent can follow them.
 * shortcut: a regular-expression strip, not a parser; use an HTML parser if pages come back garbled.
 */
export function htmlToText(html: string, base: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(
      /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi,
      (_whole, double?: string, single?: string, bare?: string, inner = "") => {
        const href = (double ?? single ?? bare ?? "").trim();
        const label = String(inner).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
        if (!href || href.startsWith("#") || /^javascript:/i.test(href)) return label;
        let target = href;
        try {
          target = new URL(decodeEntities(href), base).href;
        } catch {
          // Kept as written.
        }
        return label ? `${label} (${target})` : target;
      },
    )
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<(br|hr|p|div|tr|h[1-6]|pre|blockquote|section|article|ul|ol|table)\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|pre|blockquote|section|article|ul|ol|table)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "");
  return decodeEntities(text)
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v\r]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function header(headers: FetchResponse["headers"], name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function isText(type: string): boolean {
  return type.startsWith("text/") || type === "application/json" || type.endsWith("+json") || type === "application/xhtml+xml";
}

function megabytes(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 100) / 100} MB`;
}

export interface FetchResult {
  ok: boolean;
  text: string;
}

/**
 * Checks an address before any request: its length, `https`, no user or password, the standard
 * port, a host on the list, and no private address written as the host.
 */
function checkAddress(address: string, allowedDomains: readonly string[], limits: FetchLimits): URL | string {
  if (address.length > limits.maxUrlLength) {
    return `The address is ${address.length} characters long, over the address length limit of ${limits.maxUrlLength} characters.`;
  }
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return "That is not a valid address.";
  }
  if (url.protocol !== "https:") return `Only https addresses can be read; ${url.protocol} is refused.`;
  if (url.username || url.password) return "An address with a user name or password is refused.";
  if (url.port && url.port !== "443") return "Only the standard https port can be used.";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!hostAllowed(host, allowedDomains)) return `The host ${host} is not on the project's list of allowed hosts.`;
  if (net.isIP(host) && isPrivateAddress(host)) return `${host} is a loopback, private or link-local address, so it is refused.`;
  return url;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * The `fetch_url` tool's work: one `GET` of an `https` address on an allowed host, with redirects
 * followed by hand and each one checked like the first address. Every request and refusal is
 * written to `options.log`. `deps` replaces the network and the resolver in tests.
 */
export function createUrlFetcher(
  options: WorkerFetch,
  deps: { request?: FetchRequest; resolve?: FetchResolve; limits?: Partial<FetchLimits> } = {},
): (address: unknown) => Promise<FetchResult> {
  const request = deps.request ?? httpsRequest;
  const lookup = guardedLookup(deps.resolve ?? systemResolve);
  const limits = { ...FETCH_LIMITS, ...deps.limits };

  return async (input) => {
    let address = typeof input === "string" ? input.trim() : "";
    const refuse = (reason: string): FetchResult => {
      options.log(`Did not fetch ${address || "(no address)"}: ${reason}`);
      return { ok: false, text: reason };
    };
    if (!address) return refuse("fetch_url needs one https address.");
    let from: string | undefined;

    for (let redirects = 0; ; redirects++) {
      const checked = checkAddress(address, options.allowedDomains, limits);
      if (typeof checked === "string") return refuse(from ? `${from} redirects here, and it is refused. ${checked}` : checked);
      if (options.counter.requests >= limits.maxRequests) {
        return refuse(`The limit of ${limits.maxRequests} requests per job has been reached.`);
      }
      options.counter.requests++;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
      try {
        const response = await request(checked, { method: "GET", headers: { ...FETCH_HEADERS }, lookup, signal: controller.signal });
        const location = header(response.headers, "location");
        if (REDIRECTS.has(response.status) && location) {
          response.close();
          options.log(`Fetched ${address}: status ${response.status}, a redirect to ${location}`);
          if (redirects >= limits.maxRedirects) return refuse(`More than ${limits.maxRedirects} redirects; the redirect limit is reached.`);
          from = address;
          try {
            address = new URL(location, checked).href;
          } catch {
            return refuse(`The redirect goes to an address that is not valid: ${location}`);
          }
          continue;
        }

        const declared = Number(header(response.headers, "content-length"));
        if (Number.isFinite(declared) && declared > limits.maxBytes) {
          response.close();
          return refuse(`The response is ${megabytes(declared)}, over the size limit of ${megabytes(limits.maxBytes)} per response.`);
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > limits.maxBytes) {
            response.close();
            return refuse(`The response is over the size limit of ${megabytes(limits.maxBytes)} per response.`);
          }
          chunks.push(chunk);
        }
        options.log(`Fetched ${address}: status ${response.status}, ${size} bytes`);

        const type = (header(response.headers, "content-type") ?? "").split(";")[0]!.trim().toLowerCase();
        const head = [`Address: ${address}`, `Status: ${response.status}`, `Type: ${type || "not given"}`, `Size: ${size} bytes`, ""];
        if (!isText(type)) return { ok: true, text: [...head, "This is not text, HTML, JSON or Markdown, so only its type and size are given."].join("\n") };
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = type === "text/html" || type === "application/xhtml+xml" ? htmlToText(raw, address) : raw;
        return { ok: true, text: [...head, body].join("\n") };
      } catch (error) {
        if (controller.signal.aborted) {
          return refuse(`The request passed the time limit of ${limits.timeoutMs / 1000} seconds per request.`);
        }
        return refuse(`The request failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
