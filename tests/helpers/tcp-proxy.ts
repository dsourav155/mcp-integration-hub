import { connect, createServer, type Server, type Socket } from "node:net";

// A TCP proxy in front of a real server, so a test can make the database
// disappear (refused, connections cut) or hang (accepted, never answered)
// without touching the shared database other tests use.
export interface TcpProxy {
	port: number;
	/** Refuses new connections and cuts existing ones. */
	down(): Promise<void>;
	/** Accepts connections but forwards nothing. */
	blackhole(): Promise<void>;
	/** Forwards again. */
	up(): Promise<void>;
	close(): Promise<void>;
}

export async function startTcpProxy(target: {
	host: string;
	port: number;
}): Promise<TcpProxy> {
	let mode: "up" | "blackhole" = "up";
	const sockets = new Set<Socket>();
	let server: Server | undefined;
	let port = 0;

	const listen = () =>
		new Promise<void>((resolve) => {
			server = createServer((client) => {
				sockets.add(client);
				client.on("close", () => sockets.delete(client));
				client.on("error", () => {});
				if (mode === "blackhole") return;
				const upstream = connect(target.port, target.host);
				sockets.add(upstream);
				upstream.on("close", () => sockets.delete(upstream));
				upstream.on("error", () => client.destroy());
				client.on("error", () => upstream.destroy());
				client.pipe(upstream).pipe(client);
			});
			server.listen(port, "127.0.0.1", () => {
				const address = server?.address();
				if (address && typeof address !== "string") port = address.port;
				resolve();
			});
		});

	const stop = () =>
		new Promise<void>((resolve) => {
			for (const s of sockets) s.destroy();
			sockets.clear();
			if (!server) return resolve();
			server.close(() => resolve());
			server = undefined;
		});

	await listen();
	return {
		get port() {
			return port;
		},
		down: stop,
		blackhole: async () => {
			await stop();
			mode = "blackhole";
			await listen();
		},
		up: async () => {
			await stop();
			mode = "up";
			await listen();
		},
		close: stop,
	};
}
