import { createServer, type Server } from "node:http";
import { isIP, Socket } from "node:net";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { USER_AGENT } from "../../src/http/client.js";
import {
	type AllowEntry,
	assertSafeUrl,
	createSafeFetch,
	type Lookup,
	pinnedRequest,
	UnsafeUrl,
} from "../../src/http/ssrf.js";

const PUBLIC_IP = "93.184.215.14";

const ALLOW: AllowEntry[] = [
	{ url: "https://feeds.example.com/rss.xml" },
	{ url: "http://plain.example.org/feed" },
	{ url: "https://private.example.com/" },
	{ url: "https://cgnat.example.com/" },
	{ url: "https://linklocal6.example.com/" },
	{ url: "https://ula.example.com/" },
	{ url: "https://mixed.example.com/" },
	{ url: "https://mapped.example.com/" },
	{ url: "https://multicast.example.com/" },
	{ url: "https://zero.example.com/" },
	// Allow-listing an internal address by mistake must not open it up.
	{ url: "http://169.254.169.254/latest/meta-data/" },
	{ url: "https://127.0.0.1/" },
];

// Fake DNS: IP literals resolve to themselves, names come from this table.
const DNS: Record<string, string[]> = {
	"feeds.example.com": [PUBLIC_IP],
	"plain.example.org": [PUBLIC_IP],
	"private.example.com": ["10.1.2.3"],
	"cgnat.example.com": ["100.64.0.1"],
	"linklocal6.example.com": ["fe80::1"],
	"ula.example.com": ["fd00::1"],
	"mixed.example.com": [PUBLIC_IP, "127.0.0.1"],
	"mapped.example.com": ["::ffff:7f00:1"],
	"multicast.example.com": ["224.0.0.1"],
	"zero.example.com": ["0.0.0.0"],
	"lan.example.com": ["192.168.1.1"],
	"docker.example.com": ["172.16.5.4"],
};

const lookup: Lookup = async (host) => {
	const bare = host.replace(/^\[|\]$/g, "");
	const family = isIP(bare);
	if (family) return [{ address: bare, family }];
	const found = DNS[host];
	if (!found) throw new Error(`ENOTFOUND ${host}`);
	return found.map((address) => ({ address, family: isIP(address) }));
};

const BLOCKED: [string, string][] = [
	["loopback literal", "https://127.0.0.1/"],
	["IPv6 loopback", "https://[::1]/"],
	["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
	["private literal", "https://10.0.0.1/"],
	["IPv4-mapped private", "https://[::ffff:10.0.0.1]/"],
	["decimal IP", "http://2130706433/"],
	["hex IP", "https://0x7f000001/"],
	["userinfo", "https://user:pass@feeds.example.com/rss.xml"],
	["port 22", "https://feeds.example.com:22/rss.xml"],
	["non-default port", "https://feeds.example.com:8443/rss.xml"],
	["ftp scheme", "ftp://feeds.example.com/rss.xml"],
	["file scheme", "file:///etc/passwd"],
	["http for an https-only host", "http://feeds.example.com/rss.xml"],
	["host not allow-listed", "https://evil.example.net/"],
	["allow-listed name as a suffix", "https://feeds.example.com.evil.net/"],
	["allow-listed name as a prefix", "https://evil-feeds.example.com/"],
	["resolves to 10/8", "https://private.example.com/"],
	["resolves to CGNAT", "https://cgnat.example.com/"],
	["resolves to IPv6 link-local", "https://linklocal6.example.com/"],
	["resolves to IPv6 ULA", "https://ula.example.com/"],
	["one of several answers is loopback", "https://mixed.example.com/"],
	["resolves to IPv4-mapped loopback", "https://mapped.example.com/"],
	["resolves to multicast", "https://multicast.example.com/"],
	["resolves to 0.0.0.0", "https://zero.example.com/"],
	["not a URL", "not a url"],
];

describe("p4 SSRF guard", () => {
	let connects: ReturnType<typeof vi.spyOn>;

	beforeAll(() => {
		connects = vi.spyOn(Socket.prototype, "connect");
	});

	afterEach(() => {
		connects.mockClear();
	});

	afterAll(() => {
		connects.mockRestore();
	});

	describe("refuses unsafe URLs before connecting", () => {
		const safeFetch = createSafeFetch({ allowList: ALLOW, lookup });

		it.each(BLOCKED)("%s: %s", async (_name, url) => {
			await expect(assertSafeUrl(url, ALLOW, lookup)).rejects.toBeInstanceOf(
				UnsafeUrl,
			);
			await expect(safeFetch(url)).rejects.toBeInstanceOf(UnsafeUrl);
			expect(connects).not.toHaveBeenCalled();
		});

		it("also refuses private ranges a fixed table might miss", async () => {
			for (const host of ["lan.example.com", "docker.example.com"]) {
				const allow = [{ url: `https://${host}/` }];
				await expect(
					assertSafeUrl(`https://${host}/`, allow, lookup),
				).rejects.toBeInstanceOf(UnsafeUrl);
			}
		});

		it("doesn't leak the URL's credentials in the error", async () => {
			const err = await assertSafeUrl(
				"https://user:hunter2@feeds.example.com/rss.xml",
				ALLOW,
				lookup,
			).catch((e: unknown) => e);
			expect(String((err as Error).message)).not.toContain("hunter2");
		});
	});

	it("passes an allow-listed host and returns the vetted address", async () => {
		const target = await assertSafeUrl(
			"https://feeds.example.com/other/path?x=1",
			ALLOW,
			lookup,
		);
		expect(target.url.href).toBe("https://feeds.example.com/other/path?x=1");
		expect(target).toMatchObject({ address: PUBLIC_IP, family: 4 });

		const plain = await assertSafeUrl(
			"http://plain.example.org/feed",
			ALLOW,
			lookup,
		);
		expect(plain.url.protocol).toBe("http:");
	});

	describe("redirects", () => {
		type Hop = { status: number; location?: string };

		// Answers each request with the next hop and records where it connected.
		function fakeTransport(hops: Hop[]) {
			const seen: { url: string; address: string }[] = [];
			const transport = vi.fn(
				async (url: URL, target: { address: string; family: number }) => {
					seen.push({ url: url.href, address: target.address });
					const hop = hops[seen.length - 1] ?? { status: 200 };
					const headers = new Headers();
					if (hop.location) headers.set("location", hop.location);
					return {
						status: hop.status,
						headers,
						body: Buffer.from("ok"),
					};
				},
			);
			return { transport, seen };
		}

		it("follows up to 3, re-checking and pinning every hop", async () => {
			const { transport, seen } = fakeTransport([
				{ status: 301, location: "/moved" },
				{ status: 302, location: "http://plain.example.org/feed" },
				{ status: 307, location: "https://feeds.example.com/final" },
				{ status: 200 },
			]);
			const safeFetch = createSafeFetch({
				allowList: ALLOW,
				lookup,
				transport,
			});
			const res = await safeFetch("https://feeds.example.com/rss.xml");
			expect(res.status).toBe(200);
			expect(res.url).toBe("https://feeds.example.com/final");
			expect(seen).toEqual([
				{ url: "https://feeds.example.com/rss.xml", address: PUBLIC_IP },
				{ url: "https://feeds.example.com/moved", address: PUBLIC_IP },
				{ url: "http://plain.example.org/feed", address: PUBLIC_IP },
				{ url: "https://feeds.example.com/final", address: PUBLIC_IP },
			]);
		});

		it("refuses a redirect to a private address without requesting it", async () => {
			const { transport, seen } = fakeTransport([
				{ status: 302, location: "https://private.example.com/admin" },
			]);
			const safeFetch = createSafeFetch({
				allowList: ALLOW,
				lookup,
				transport,
			});
			await expect(
				safeFetch("https://feeds.example.com/rss.xml"),
			).rejects.toBeInstanceOf(UnsafeUrl);
			expect(seen).toHaveLength(1);
		});

		it("refuses a redirect to the metadata address or an unlisted host", async () => {
			for (const location of [
				"http://169.254.169.254/latest/meta-data/",
				"https://evil.example.net/",
			]) {
				const { transport, seen } = fakeTransport([{ status: 301, location }]);
				const safeFetch = createSafeFetch({
					allowList: ALLOW,
					lookup,
					transport,
				});
				await expect(
					safeFetch("https://feeds.example.com/rss.xml"),
				).rejects.toBeInstanceOf(UnsafeUrl);
				expect(seen).toHaveLength(1);
			}
		});

		it("gives up after the third redirect", async () => {
			const loop = { status: 302, location: "https://feeds.example.com/again" };
			const { transport, seen } = fakeTransport([loop, loop, loop, loop, loop]);
			const safeFetch = createSafeFetch({
				allowList: ALLOW,
				lookup,
				transport,
			});
			await expect(
				safeFetch("https://feeds.example.com/rss.xml"),
			).rejects.toThrow(/redirect/);
			expect(seen).toHaveLength(4);
		});

		it("returns a redirect without a Location as it is", async () => {
			const { transport } = fakeTransport([{ status: 304 }]);
			const safeFetch = createSafeFetch({
				allowList: ALLOW,
				lookup,
				transport,
			});
			const res = await safeFetch("https://feeds.example.com/rss.xml");
			expect(res.status).toBe(304);
		});
	});

	describe("pinned connection", () => {
		let server: Server;
		let port: number;
		const requests: { host?: string; ua?: string; ifNoneMatch?: string }[] = [];

		beforeAll(async () => {
			server = createServer((req, res) => {
				requests.push({
					host: req.headers.host,
					ua: req.headers["user-agent"],
					ifNoneMatch: req.headers["if-none-match"],
				});
				if (req.url === "/big") {
					res.end("x".repeat(10_000));
					return;
				}
				if (req.url === "/slow") return; // never answers
				res.setHeader("etag", '"v1"');
				res.end("hello");
			});
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
			port = (server.address() as { port: number }).port;
		});

		afterAll(async () => {
			server.closeAllConnections();
			await new Promise((r) => server.close(r));
		});

		// The name doesn't resolve anywhere: the request can only arrive if it
		// connects to the given address without asking DNS again.
		it("connects to the vetted address, not a fresh DNS answer", async () => {
			const url = new URL(`http://rebind.invalid:${port}/feed`);
			const res = await pinnedRequest(
				url,
				{ address: "127.0.0.1", family: 4 },
				{ headers: { "if-none-match": '"v0"' } },
			);
			expect(res.status).toBe(200);
			// The socket spy does see real connections, so its silence above means something.
			expect(connects).toHaveBeenCalled();
			expect(res.body.toString()).toBe("hello");
			expect(res.headers.get("etag")).toBe('"v1"');
			expect(requests.at(-1)).toEqual({
				host: `rebind.invalid:${port}`,
				ua: USER_AGENT,
				ifNoneMatch: '"v0"',
			});
		});

		it("caps the body and times out", async () => {
			const target = { address: "127.0.0.1", family: 4 };
			await expect(
				pinnedRequest(new URL(`http://rebind.invalid:${port}/big`), target, {
					maxBytes: 1_000,
				}),
			).rejects.toThrow(/exceeds 1000 bytes/);
			await expect(
				pinnedRequest(new URL(`http://rebind.invalid:${port}/slow`), target, {
					timeoutMs: 200,
				}),
			).rejects.toThrow(/timed out/);
		});
	});
});
