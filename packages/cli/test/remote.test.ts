// x-cli with remote accounts: the real command sends to an exposed relay, which sends to the mock page.
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startExposed } from "./support/exposed.ts";

type Exposed = Awaited<ReturnType<typeof startExposed>>;

describe("x-cli with a remote account", () => {
	let h: Exposed;

	const sent = (operationName: string) => h.mock.requests.filter((r) => r.operationName === operationName);

	beforeAll(async () => {
		h = await startExposed({ offset: 21 });
		await h.start();
	});

	afterAll(async () => {
		await h.stop();
		expect(await h.ours()).toEqual([]);
	});

	it("searches through the relay, as the relay's account", async () => {
		const run = await h.run("search", "streaming", "-n", "5", "--account", "agent");

		expect(run.code).toBe(0);
		expect(run.json).toMatchObject({ account: "agent", count: 5 });
		expect(run.json.items[0]).toMatchObject({ id: "61", text: "Top result 1 for streaming" });
		const request = sent("SearchTimeline").at(-1)!;
		expect(request.variables).toMatchObject({ rawQuery: "streaming", product: "Top" });
		// The cookies are the relay's, never the client's
		expect(request.authToken).toBe("tok-agent");
	});

	it("reads a post through the relay", async () => {
		const run = await h.run("tweet", "7002", "--account", "agent");

		expect(run.code).toBe(0);
		expect(run.json.tweet).toMatchObject({ id: "7002", text: "focal 7002" });
		expect(sent("TweetDetail").at(-1)!.variables).toMatchObject({ focalTweetId: "7002" });
	});

	it("names the signed-in account with whoami", async () => {
		const run = await h.run("whoami", "--account", "agent");

		expect(run.code).toBe(0);
		expect(run.json).toMatchObject({ account: "agent", screenName: "mock_agent" });
	});

	it("refuses a write and a read outside ops, and nothing reaches the mock", async () => {
		const before = h.mock.requests.length;

		const write = await h.run("list", "create", "mine", "--account", "agent");
		const outside = await h.run("bookmarks", "--account", "agent");

		for (const run of [write, outside]) {
			expect(run.code).toBe(2);
			expect(run.json.error.type).toBe("unknown_operation");
		}
		expect(h.mock.requests.length).toBe(before);
	});

	it("gives unknown_account for an account the relay does not list", async () => {
		const before = h.mock.requests.length;

		const run = await h.run("whoami", "--account", "ghost");

		expect(run.code).toBe(2);
		expect(run.json.error).toMatchObject({ type: "unknown_account", available: ["agent", "slowpoke"] });
		expect(h.mock.requests.length).toBe(before);
	});

	it("gives unauthorized for a wrong key", async () => {
		const run = await h.runAs({ ...h.clientEnv, XT_CLIENT_KEY: "wrong" }, "whoami", "--account", "agent");

		expect(run.code).toBe(2);
		expect(run.json.error.type).toBe("unauthorized");
		expect(run.stdout).not.toContain("wrong");
	});

	it("gives usage, naming the variable, when the key variable is unset or empty", async () => {
		const before = h.mock.requests.length;
		const { XT_CLIENT_KEY: _key, ...without } = h.clientEnv;

		for (const env of [without, { ...without, XT_CLIENT_KEY: "" }]) {
			const run = await h.runAs(env, "whoami", "--account", "agent");

			expect(run.code).toBe(2);
			expect(run.json.error.type).toBe("usage");
			expect(run.json.error.message).toContain("XT_CLIENT_KEY");
		}
		expect(h.mock.requests.length).toBe(before);
	});

	it("tells health on a remote account to run whoami, and sends nothing", async () => {
		const before = h.mock.requests.length;

		const run = await h.run("health", "--account", "agent");

		expect(run.code).toBe(2);
		expect(run.json.error.type).toBe("usage");
		expect(run.json.error.message).toContain("whoami");
		expect(h.mock.requests.length).toBe(before);
	});

	it("never starts or probes a local relay when the remote one is down", async () => {
		const localPort = h.ports.browser + 1;
		const deadPort = h.ports.browser + 2;
		const file = path.join(h.stateDir, "dead.json");
		fs.writeFileSync(
			file,
			JSON.stringify({
				stateDir: path.join(h.stateDir, "dead-state"),
				relay: { port: localPort },
				accounts: { agent: { relay: { url: `http://127.0.0.1:${deadPort}`, keyEnv: "XT_CLIENT_KEY" } } },
			}),
		);

		const run = await h.runAs({ ...h.clientEnv, X_CLI_CONFIG: file }, "whoami", "--account", "agent");

		expect(run.code).toBe(3);
		expect(run.json.error.type).toBe("relay_unreachable");
		expect(run.json.error.message).toContain(`127.0.0.1:${deadPort}`);
		expect(
			await fetch(`http://127.0.0.1:${localPort}/health`).then(
				() => "answered",
				() => "refused",
			),
		).toBe("refused");
		expect(fs.existsSync(path.join(h.stateDir, "dead-state"))).toBe(false);
	});
});
