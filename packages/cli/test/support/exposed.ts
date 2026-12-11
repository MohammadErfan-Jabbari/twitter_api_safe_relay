// A second relay, in exposed mode, with its own config, state directory and ports, and a client config whose
// accounts are remote and point at it. The real x-cli command runs against both, and the mock page sits behind.
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Run } from "./harness.ts";
import { startMockX } from "./mock-x.ts";

const base = Number(process.env.X_CLI_TEST_PORT_BASE ?? 9355);
const bin = fileURLToPath(new URL("../../bin/x-cli", import.meta.url));

export const remoteKey = "key-canary-7c3a91e4";

export type Raw = { status: number; json: any; text: string };

export const startExposed = async (options: { offset: number; idleMs?: number; ops?: string[] }) => {
	const at = base + options.offset;
	const ports = { mock: at, relay: at + 1, browser: at + 2 };
	const mock = await startMockX(ports.mock);
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "x-cli-exposed-"));
	const ops = options.ops ?? ["search.timeline", "tweet.detail", "account.viewer"];

	// The relay's side: one throwaway account, and a second that answers slowly
	const serverFile = path.join(stateDir, "server.json");
	fs.writeFileSync(
		serverFile,
		JSON.stringify({
			stateDir: path.join(stateDir, "server"),
			relay: { host: "127.0.0.1", port: ports.relay, exposed: { keyEnv: "XT_REMOTE_KEY", ops } },
			browser: { port: ports.browser, homeUrl: `${mock.url}/i/decks` },
			timeouts: {
				browserStartMs: 15_000,
				navigationMs: 10_000,
				startupMs: 3_000,
				dispatchMs: 10_000,
				relayStartMs: 15_000,
			},
			idleMs: options.idleMs ?? 5 * 60_000,
			pacing: { writeIntervalMs: 400, pageIntervalMs: 300, searchIntervalMs: 1_000 },
			accounts: {
				agent: { cookieEnv: "XT_AGENT", screenName: "mock_agent" },
				slowpoke: { cookieEnv: "XT_SLOWPOKE" },
			},
		}),
	);
	const serverEnv: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		X_CLI_CONFIG: serverFile,
		XT_AGENT_AUTH_TOKEN: "tok-agent",
		XT_AGENT_CT0: "ct0-agent",
		XT_SLOWPOKE_AUTH_TOKEN: "slowish",
		XT_SLOWPOKE_CT0: "ct0",
		XT_REMOTE_KEY: remoteKey,
	};

	// The client's side: every account is remote. ghost is one the relay does not list.
	const clientFile = path.join(stateDir, "client.json");
	const relayUrl = `http://127.0.0.1:${ports.relay}`;
	const remote = { relay: { url: relayUrl, keyEnv: "XT_CLIENT_KEY" } };
	fs.writeFileSync(
		clientFile,
		JSON.stringify({
			stateDir: path.join(stateDir, "client"),
			accounts: { agent: remote, slowpoke: remote, ghost: remote },
		}),
	);
	const clientEnv: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		X_CLI_CONFIG: clientFile,
		XT_CLIENT_KEY: remoteKey,
	};

	const runAs = (env: NodeJS.ProcessEnv, ...args: string[]) =>
		new Promise<Run>((resolve) => {
			const started = Date.now();
			execFile(bin, args, { env, timeout: 120_000 }, (error, stdout) => {
				let json: any;
				try {
					json = JSON.parse(stdout);
				} catch {
					json = undefined;
				}
				const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
				resolve({ code, json, ms: Date.now() - started, stdout });
			});
		});
	const run = (...args: string[]) => runAs(clientEnv, ...args);

	// One request to the relay. The key is the right one unless `key` says otherwise (null sends none), and
	// `host` replaces the Host header, which fetch will not let a caller set.
	const raw = (
		route: string,
		init: {
			method?: string;
			key?: string | null;
			headers?: Record<string, string>;
			body?: unknown;
			host?: string;
		} = {},
	) =>
		new Promise<Raw>((resolve, reject) => {
			const key = init.key === undefined ? remoteKey : init.key;
			const body = init.body === undefined ? "" : JSON.stringify(init.body);
			const request = http.request(
				{
					host: "127.0.0.1",
					port: ports.relay,
					method: init.method ?? "GET",
					path: route,
					headers: {
						...(key === null ? {} : { authorization: `Bearer ${key}` }),
						...(body ? { "content-type": "application/json" } : {}),
						...init.headers,
						...(init.host ? { host: init.host } : {}),
					},
				},
				(response) => {
					let text = "";
					response.on("data", (chunk) => {
						text += chunk;
					});
					response.on("end", () => {
						let json: any;
						try {
							json = JSON.parse(text);
						} catch {
							json = undefined;
						}
						resolve({ status: response.statusCode ?? 0, json, text });
					});
				},
			);
			request.on("error", reject);
			request.end(body);
		});

	const call = (account: string, op: string, args: Record<string, unknown> = {}, key?: string | null) =>
		raw("/v1/call", { method: "POST", key, headers: { "x-profile-name": account }, body: { op, args } });

	let server: ChildProcess | undefined;
	const start = async () => {
		server = spawn(bin, ["serve"], { env: serverEnv, stdio: "ignore" });
		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline) {
			if ((await raw("/health").catch(() => undefined))?.status === 200) {
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		throw new Error("the exposed relay did not start");
	};

	const browser = async () => (await raw("/health")).json.browser as { account: string; up: boolean } | null;

	// What of ours is still alive: the browser on the test port, and the relay if it still answers
	const ours = async () => {
		const browsers = execFileSync("ps", ["-eo", "pid,args"], { encoding: "utf8" })
			.split("\n")
			.filter((line) => line.includes("moli") && line.includes(`--port ${ports.browser}`));
		const up = await raw("/health").then(
			() => true,
			() => false,
		);
		return up ? [...browsers, `relay on ${ports.relay}`] : browsers;
	};

	const stop = async () => {
		if (server && server.exitCode === null) {
			const exited = new Promise((resolve) => server!.once("exit", resolve));
			server.kill("SIGTERM");
			await exited;
		}
		await mock.close();
		fs.rmSync(stateDir, { recursive: true, force: true });
	};

	return {
		mock,
		ports,
		stateDir,
		serverFile,
		serverEnv,
		clientFile,
		clientEnv,
		run,
		runAs,
		raw,
		call,
		start,
		browser,
		ours,
		stop,
	};
};
