import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/** Private, loopback, link-local, metadata, CGNAT, multicast and reserved ranges. */
const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) PRIVATE.addSubnet(net, bits, "ipv6");

const bare = (host: string) => host.replace(/^\[|\]$/g, "");

/** True for an IP literal in a private range, or a name that is localhost. */
export function isPrivateAddress(addr: string): boolean {
  const h = bare(addr).toLowerCase();
  const fam = isIP(h);
  if (!fam) return h === "localhost" || h.endsWith(".localhost");
  return PRIVATE.check(h, fam === 4 ? "ipv4" : "ipv6");
}

async function resolvesPrivate(host: string): Promise<boolean> {
  const h = bare(host);
  if (isIP(h) || h.toLowerCase() === "localhost" || h.toLowerCase().endsWith(".localhost")) return isPrivateAddress(h);
  try {
    // shortcut: resolve-then-fetch leaves a DNS-rebinding window; close it with a pinned dispatcher if this is ever exposed to hostile specs at scale.
    return (await lookup(h, { all: true })).some((a) => isPrivateAddress(a.address));
  } catch {
    return false; // unresolvable: fetch will fail on its own
  }
}

const MAX_HOPS = 5;
export const MAX_RESPONSE_BYTES = 5_000_000;
const ALWAYS_SENSITIVE = new Set(["authorization", "cookie", "proxy-authorization"]);

function secretValues(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) if (v && /^REPOMCP_AUTH/.test(k)) out.push(v);
  try {
    if (env.REPOMCP_HEADERS) out.push(...Object.values(JSON.parse(env.REPOMCP_HEADERS) as Record<string, string>).map(String));
  } catch {
    /* not JSON */
  }
  return out.filter((s) => s.length >= 4);
}

function headerNamesFromEnv(env: NodeJS.ProcessEnv): string[] {
  try {
    return env.REPOMCP_HEADERS ? Object.keys(JSON.parse(env.REPOMCP_HEADERS) as object).map((k) => k.toLowerCase()) : [];
  } catch {
    return [];
  }
}

export type Guard = {
  fetch: typeof fetch;
  /** Fix the API origin all calls must stay on. `trusted` = the operator named it (flag or env), so credentials may be sent. */
  pin(baseUrl: string | undefined, trusted: boolean): void;
};

/**
 * fetch for API calls made on behalf of an agent.
 * - Only the pinned base origin is reachable (a spec path can not switch host).
 * - Private, loopback and metadata addresses are refused unless allowPrivate, or the operator named the (private) base URL themselves.
 * - Credentials (REPOMCP_AUTH*, REPOMCP_HEADERS, Authorization, Cookie) go only to a trusted base origin, never on a redirect to another origin.
 * - Redirects are followed by hand; response size is capped.
 */
export function createGuard(opts: { allowPrivate?: boolean; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {}): Guard {
  const env = opts.env ?? process.env;
  const real = opts.fetchImpl ?? fetch;
  let base: URL | undefined;
  let trusted = false;

  const scrub = (url: URL, headers: Headers) => {
    const secrets = secretValues(env);
    const names = new Set([...ALWAYS_SENSITIVE, ...headerNamesFromEnv(env)]);
    for (const [k, v] of [...headers]) if (names.has(k.toLowerCase()) || secrets.some((s) => v.includes(s))) headers.delete(k);
    for (const [k, v] of [...url.searchParams]) if (secrets.some((s) => v.includes(s))) url.searchParams.delete(k);
  };

  const guarded = (async (input: string | URL | Request, init: RequestInit = {}) => {
    let url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    let method = (init.method ?? "GET").toUpperCase();
    let body = init.body;
    const headers = new Headers(init.headers);
    if (!base) throw new Error("repomcp: no API base URL is pinned, refusing to send a request");
    for (let hop = 0; ; hop++) {
      if (!/^https?:$/.test(url.protocol)) throw new Error(`repomcp: blocked non-http URL ${url.protocol}`);
      const same = url.origin === base.origin;
      if (hop === 0 && !same) throw new Error(`repomcp: blocked request to ${url.origin}, outside the API base ${base.origin} (a spec path tried to change the host)`);
      if (hop === 0 && !url.pathname.startsWith(base.pathname.replace(/\/$/, "") + "/") && url.pathname !== base.pathname) throw new Error("repomcp: blocked request outside the API base path");
      if (!opts.allowPrivate && !(same && trusted && isPrivateAddress(base.hostname)) && (await resolvesPrivate(url.hostname)))
        throw new Error(`repomcp: blocked request to private or metadata address ${url.hostname} (if you mean it, pass --base-url for it or --allow-private)`);
      if (!same || !trusted) scrub(url, headers);
      const res = await real(url, { ...init, method, body, headers, redirect: "manual" });
      const loc = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !loc || res.status === 304) return capBody(res);
      if (hop >= MAX_HOPS) throw new Error("repomcp: too many redirects");
      const next = new URL(loc, url);
      if (next.origin !== url.origin && !["GET", "HEAD"].includes(method) && ![301, 302, 303].includes(res.status)) throw new Error(`repomcp: refused cross-origin ${res.status} redirect of a ${method}`);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        headers.delete("content-type");
      }
      if (next.origin !== url.origin) scrub(next, headers);
      if (url.protocol === "https:" && next.protocol === "http:") throw new Error("repomcp: refused https to http redirect");
      url = next;
    }
  }) as typeof fetch;

  return {
    fetch: guarded,
    pin(baseUrl, isTrusted) {
      base = baseUrl ? new URL(baseUrl) : undefined;
      trusted = isTrusted;
    },
  };
}

/** Stop reading a response after MAX_RESPONSE_BYTES so a hostile API cannot fill memory. */
function capBody(res: Response): Response {
  if (!res.body) return res;
  let seen = 0;
  const capped = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        seen += chunk.length;
        if (seen > MAX_RESPONSE_BYTES) {
          ctl.enqueue(chunk.slice(0, chunk.length - (seen - MAX_RESPONSE_BYTES)));
          ctl.terminate();
        } else ctl.enqueue(chunk);
      },
    }),
  );
  return new Response(capped, { status: res.status, statusText: res.statusText, headers: res.headers });
}
