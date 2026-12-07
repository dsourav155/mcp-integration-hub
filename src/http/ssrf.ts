import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { addKnownHosts, countRequest } from "../obs/metrics.js";
import { type HttpResponse, PayloadTooLarge, USER_AGENT } from "./client.js";

// Every outbound crawler request goes through here: the URL must be on the
// allow-list, every address its host resolves to must be public, the socket
// connects to the address that was checked (so a second DNS answer can't
// swap in an internal one), and each redirect hop is checked again.

const MAX_REDIRECTS = 3;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

const blocked = new BlockList();
for (const [net, prefix] of [
	["0.0.0.0", 8], // "this network", includes 0.0.0.0
	["10.0.0.0", 8],
	["100.64.0.0", 10], // carrier-grade NAT
	["127.0.0.0", 8],
	["169.254.0.0", 16], // link-local, includes cloud metadata
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15], // benchmarking
	["224.0.0.0", 4], // multicast
	["240.0.0.0", 4], // reserved, includes broadcast
] as const) {
	blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
	// IPv4-mapped addresses (::ffff:a.b.c.d) need no rule of their own:
	// BlockList checks them against the IPv4 ranges above.
	["::", 96], // unspecified, loopback and IPv4-compatible
	["64:ff9b::", 96], // NAT64, can reach any IPv4 address
	["fc00::", 7], // unique local
	["fe80::", 10], // link-local
	["fec0::", 10], // site-local (deprecated)
	["ff00::", 8], // multicast
] as const) {
	blocked.addSubnet(net, prefix, "ipv6");
}

export class UnsafeUrl extends Error {
	override name = "UnsafeUrl";
}

export interface AllowEntry {
	url: string;
}

export interface Target {
	address: string;
	family: number;
}

export type Lookup = (host: string) => Promise<Target[]>;

export interface FetchOptions {
	headers?: Record<string, string>;
	timeoutMs?: number;
	maxBytes?: number;
}

export type Transport = (
	url: URL,
	target: Target,
	options?: FetchOptions,
) => Promise<HttpResponse>;

const systemLookup: Lookup = (host) =>
	dnsLookup(host, { all: true, verbatim: true });

export function isBlockedAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 0) return true;
	return blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

export async function assertSafeUrl(
	raw: string,
	allowList: readonly AllowEntry[],
	lookup: Lookup = systemLookup,
): Promise<Target & { url: URL }> {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new UnsafeUrl("refused: not a valid URL");
	}
	// The host only: the full URL could carry credentials or tokens.
	const refuse = (reason: string) =>
		new UnsafeUrl(`refused ${url.host || url.protocol}: ${reason}`);

	if (url.username || url.password) throw refuse("credentials in the URL");
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw refuse("scheme not allowed");
	}
	if (url.port !== "") throw refuse("port not allowed");

	const entries = allowList.filter(
		(e) => new URL(e.url).hostname === url.hostname,
	);
	if (entries.length === 0) throw refuse("host not on the allow-list");
	if (
		url.protocol === "http:" &&
		!entries.some((e) => new URL(e.url).protocol === "http:")
	) {
		throw refuse("plain http not allowed for this host");
	}

	const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""));
	const first = addresses[0];
	if (!first) throw refuse("host has no addresses");
	if (addresses.some((a) => isBlockedAddress(a.address))) {
		throw refuse("host resolves to a non-public address");
	}
	return { url, address: first.address, family: first.family };
}

// A GET that connects to `target` whatever the URL's host resolves to now.
// TLS still verifies the certificate against the URL's host name.
export function pinnedRequest(
	url: URL,
	target: Target,
	options: FetchOptions = {},
): Promise<HttpResponse> {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const pinned = ((_host, opts, callback) => {
		if (opts.all) callback(null, [target]);
		else callback(null, target.address, target.family);
	}) as LookupFunction;

	return new Promise((resolve, reject) => {
		const client = url.protocol === "https:" ? https : http;
		const req = client.request(url, {
			method: "GET",
			headers: { ...options.headers, "user-agent": USER_AGENT },
			lookup: pinned,
		});
		const timer = setTimeout(
			() => req.destroy(new Error(`request timed out after ${timeoutMs} ms`)),
			timeoutMs,
		);
		const fail = (err: Error) => {
			clearTimeout(timer);
			reject(err);
		};
		req.on("error", fail);
		req.on("response", (res) => {
			const chunks: Buffer[] = [];
			let total = 0;
			res.on("data", (chunk: Buffer) => {
				total += chunk.byteLength;
				if (total <= maxBytes) chunks.push(chunk);
				else {
					res.destroy();
					fail(new PayloadTooLarge(maxBytes));
				}
			});
			res.on("error", fail);
			res.on("end", () => {
				clearTimeout(timer);
				const headers = new Headers();
				for (const [name, value] of Object.entries(res.headers)) {
					for (const v of [value ?? []].flat()) headers.append(name, v);
				}
				resolve({
					status: res.statusCode ?? 0,
					headers,
					body: Buffer.concat(chunks),
				});
			});
		});
		req.end();
	});
}

export function createSafeFetch(deps: {
	allowList: readonly AllowEntry[];
	lookup?: Lookup;
	transport?: Transport;
}) {
	const transport = deps.transport ?? pinnedRequest;
	// Allow-listed hosts are a fixed set, so they can be metric labels.
	addKnownHosts(
		deps.allowList.flatMap((e) => {
			try {
				return [new URL(e.url).hostname];
			} catch {
				return [];
			}
		}),
	);
	return async function safeFetch(
		raw: string,
		options: FetchOptions = {},
	): Promise<HttpResponse & { url: string }> {
		let next = raw;
		for (let hop = 0; ; hop++) {
			const target = await assertSafeUrl(next, deps.allowList, deps.lookup);
			let res: Awaited<ReturnType<typeof transport>>;
			try {
				res = await transport(target.url, target, options);
			} catch (err) {
				countRequest(target.url, "error");
				throw err;
			}
			countRequest(target.url, res.status);
			const location = REDIRECTS.has(res.status)
				? res.headers.get("location")
				: null;
			if (!location) return { ...res, url: target.url.href };
			if (hop === MAX_REDIRECTS) {
				throw new UnsafeUrl(`refused: more than ${MAX_REDIRECTS} redirects`);
			}
			next = new URL(location, target.url).href;
		}
	};
}
