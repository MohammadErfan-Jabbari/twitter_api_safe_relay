// An exposed relay: the key on every route, reads only, and a browser that closes when idle.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.ts";
import { createRelay } from "../src/relay.ts";
import { slowishMs } from "./support/mock-x.ts";
import { remoteKey, startExposed } from "./support/exposed.ts";

type Exposed = Awaited<ReturnType<typeof startExposed>>;

describe("an exposed relay", () => {
	let h: Exposed;

	beforeAll(async () => {
		h = await startExposed({ offset: 12 });
		await h.start();
	});

	afterAll(async () => {
		await h.stop();
		expect(await h.ours()).toEqual([]);
	});

	describe("the key", () => {
		it("answers /health with the key", async () => {
			const health = await h.raw("/health");

			expect(health.status).toBe(200);
			expect(health.json).toMatchObject({ ok: true, service: "x-cli-relay", browser: null });
		});

		it("answers unauthorized, with 401, on every route when the key is missing", async () => {
			const answers = await Promise.all([
				h.raw("/health", { key: null }),
				h.call("agent", "account.viewer", {}, null),
				h.raw("/v1/stop", { method: "POST", key: null }),
				h.raw("/nowhere", { key: null }),
			]);

			for (const answer of answers) {
				expect(answer.status).toBe(401);
				expect(answer.json).toMatchObject({ ok: false, error: { type: "unauthorized" } });
			}
		});

		it("answers unauthorized for a wrong key of the same length, a shorter one and a longer one", async () => {
			const wrong = [`${remoteKey.slice(0, -1)}!`, remoteKey.slice(0, 4), `${remoteKey}-and-more`, ""];

			const answers = await Promise.all(wrong.map((key) => h.call("agent", "account.viewer", {}, key)));

			for (const answer of answers) {
				expect(answer.status).toBe(401);
				expect(answer.json.error.type).toBe("unauthorized");
			}
		});

		it("answers unauthorized for a header that is not a bearer key", async () => {
			const answers = await Promise.all([
				h.raw("/health", { key: null, headers: { authorization: remoteKey } }),
				h.raw("/health", { key: null, headers: { authorization: `Basic ${remoteKey}` } }),
			]);

			expect(answers.map((a) => a.status)).toEqual([401, 401]);
		});

		it("never echoes the key", async () => {
			const answer = await h.call("agent", "account.viewer", {}, "wrong");

			expect(answer.text).not.toContain(remoteKey);
		});

		it("takes the key in place of the Host guard", async () => {
			const withKey = await h.raw("/health", { host: "relay.tailnet.example:9362" });
			const withoutKey = await h.raw("/health", { key: null, host: "relay.tailnet.example:9362" });

			expect(withKey.status).toBe(200);
			expect(withoutKey.json.error.type).toBe("unauthorized");
		});
	});

	describe("the routes", () => {
		it("has no /v1/stop and no /v1/health, and still answers after asking for them", async () => {
			const stop = await h.raw("/v1/stop", { method: "POST" });
			const health = await h.raw("/v1/health", { method: "POST", headers: { "x-profile-name": "agent" } });
			const before = h.mock.requests.length;

			expect([stop.status, health.status]).toEqual([404, 404]);
			expect((await h.raw("/health")).status).toBe(200);
			expect(h.mock.requests.length).toBe(before);
		});
	});

	describe("/v1/call", () => {
		it("serves a read in ops", async () => {
			const answer = await h.call("agent", "account.viewer");

			expect(answer.status).toBe(200);
			expect(answer.json).toMatchObject({ ok: true, result: { screenName: "mock_agent" } });
		});

		it("refuses a write, and a read outside ops, before a browser starts or anything is sent", async () => {
			await h.raw("/health");
			const before = h.mock.requests.length;

			const write = await h.call("agent", "list.create", { name: "x", private: true });
			const outside = await h.call("agent", "bookmarks.all", { count: 20 });
			const unknown = await h.call("agent", "tweet.post", { text: "hi" });

			for (const answer of [write, outside, unknown]) {
				expect(answer.status).toBe(400);
				expect(answer.json.error.type).toBe("unknown_operation");
			}
			expect(write.json.error.message).toContain("list.create");
			expect(h.mock.requests.length).toBe(before);
		});

		it("answers unknown_account for an account the config does not list", async () => {
			const before = h.mock.requests.length;

			const answer = await h.call("personal", "account.viewer");

			expect(answer.status).toBe(400);
			expect(answer.json.error).toMatchObject({ type: "unknown_account", available: ["agent", "slowpoke"] });
			expect(h.mock.requests.length).toBe(before);
		});

		it("asks for the account when the config lists two", async () => {
			const answer = await h.raw("/v1/call", { method: "POST", body: { op: "account.viewer" } });

			expect(answer.json.error.type).toBe("missing_account");
		});
	});
});

describe("an exposed relay's second check", () => {
	// loadConfig keeps a write out of ops, so this builds a config that skips it: the relay must still refuse
	it("refuses a write that ops lists, before any session call", async () => {
		const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "x-cli-exposed-unit-"));
		const config = {
			...defaultConfig,
			stateDir,
			accounts: { agent: { cookieEnv: "XT_UNIT" } },
			relay: { ...defaultConfig.relay, exposed: { keyEnv: "XT_UNIT_KEY", ops: ["list.create", "account.viewer"] } },
		};
		try {
			const { app, sessions } = createRelay(config, { env: { XT_UNIT_KEY: "unit-key" } });

			const response = await app.request("/v1/call", {
				method: "POST",
				headers: { authorization: "Bearer unit-key", "x-profile-name": "agent", host: "anything" },
				body: JSON.stringify({ op: "list.create", args: { name: "x" } }),
			});

			expect(response.status).toBe(400);
			expect(((await response.json()) as any).error.type).toBe("unknown_operation");
			expect(sessions.status()).toBeUndefined();
		} finally {
			fs.rmSync(stateDir, { recursive: true, force: true });
		}
	});
});

describe("an exposed relay with no key", () => {
	it("fails at once with usage and never listens", async () => {
		const h = await startExposed({ offset: 18 });
		const { XT_REMOTE_KEY: _key, ...withoutKey } = h.serverEnv;

		for (const env of [withoutKey, { ...withoutKey, XT_REMOTE_KEY: "" }]) {
			const run = await h.runAs(env, "serve");

			expect(run.code).toBe(2);
			expect(run.json.error.type).toBe("usage");
			expect(run.json.error.message).toContain("XT_REMOTE_KEY");
			expect(
				await h.raw("/health").then(
					() => "answered",
					() => "refused",
				),
			).toBe("refused");
		}
		await h.stop();
	});
});

describe("an exposed relay when idle", () => {
	let h: Exposed;
	const idleMs = 2_000;

	// Polls until the browser is gone, so the test waits for the idle timer rather than guessing its time
	const gone = async (within: number) => {
		const deadline = Date.now() + within;
		while (Date.now() < deadline) {
			if ((await h.browser()) === null) {
				return true;
			}
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		return false;
	};

	beforeAll(async () => {
		h = await startExposed({ offset: 15, idleMs });
		await h.start();
	});

	afterAll(async () => {
		await h.stop();
		expect(await h.ours()).toEqual([]);
	});

	it("stops the browser, keeps its process and serves the next call", async () => {
		const pid = (await h.raw("/health")).json.pid;
		await h.call("agent", "account.viewer");
		expect(await h.browser()).toMatchObject({ account: "agent", up: true });

		expect(await gone(idleMs + 6_000)).toBe(true);

		const health = await h.raw("/health");
		expect(health.json).toMatchObject({ ok: true, pid, browser: null });
		expect(await h.ours()).toEqual([`relay on ${h.ports.relay}`]);
		expect((await h.call("agent", "account.viewer")).json.ok).toBe(true);
		expect(await h.browser()).toMatchObject({ up: true });
	});

	it("does not cut a call that outlasts idleMs", async () => {
		const started = Date.now();

		const answer = await h.call("slowpoke", "account.viewer");

		expect(Date.now() - started).toBeGreaterThan(idleMs);
		expect(slowishMs).toBeGreaterThan(idleMs);
		expect(answer.json.ok).toBe(true);
		// The idle timer started over when the call ended, so the browser is still up
		expect(await h.browser()).toMatchObject({ account: "slowpoke", up: true });
		expect(await gone(idleMs + 6_000)).toBe(true);
	});

	it("does not count /health as a call, so polling it leaves the idle stop in time", async () => {
		await h.call("agent", "account.viewer");
		const poll = setInterval(() => void h.raw("/health"), 300);

		const stopped = await gone(idleMs + 6_000);
		clearInterval(poll);

		expect(stopped).toBe(true);
	});
});
