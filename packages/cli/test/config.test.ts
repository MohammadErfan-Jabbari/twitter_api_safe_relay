// What loadConfig accepts: local and remote accounts, the accounts a file lists, and an exposed relay's checks.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defaultConfig, isRemote, loadConfig } from "../src/config.ts";
import { XCliError } from "../src/errors.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "x-cli-config-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

let n = 0;
const load = (config: unknown) => {
	const file = path.join(dir, `config-${n++}.json`);
	fs.writeFileSync(file, JSON.stringify(config));
	return loadConfig({ X_CLI_CONFIG: file });
};

const failure = (config: unknown) => {
	try {
		load(config);
	} catch (error) {
		return error as XCliError;
	}
	throw new Error("the config loaded");
};

const remote = { relay: { url: "http://100.64.0.1:9362", keyEnv: "X_CLI_REMOTE_KEY" } };
const exposed = { keyEnv: "X_CLI_REMOTE_KEY", ops: ["search.timeline", "tweet.detail", "account.viewer"] };

describe("accounts", () => {
	it("keeps personal and pro when the file lists no accounts", () => {
		expect(load({}).accounts).toEqual(defaultConfig.accounts);
	});

	it("keeps only the accounts the file lists, each merged over its default", () => {
		const config = load({ accounts: { personal: { screenName: "me" }, agent: { cookieEnv: "X_AGENT" } } });

		expect(config.accounts).toEqual({
			personal: { cookieEnv: "X_PERSONAL", screenName: "me" },
			agent: { cookieEnv: "X_AGENT" },
		});
	});

	it("reads a remote account", () => {
		const config = load({ accounts: { agent: { ...remote, screenName: "bot" } } });

		expect(config.accounts.agent).toEqual({ ...remote, screenName: "bot" });
		expect(isRemote(config.accounts.agent!)).toBe(true);
		expect(isRemote(defaultConfig.accounts.personal!)).toBe(false);
	});

	it("takes an account that is both local and remote, or neither, as a usage error", () => {
		const both = failure({ accounts: { agent: { cookieEnv: "X_AGENT", ...remote } } });
		const neither = failure({ accounts: { agent: { screenName: "bot" } } });
		// A remote account named like a default merges over it and so holds a cookieEnv too
		const overDefault = failure({ accounts: { personal: remote } });

		for (const error of [both, neither, overDefault]) {
			expect(error).toBeInstanceOf(XCliError);
			expect(error.type).toBe("usage");
		}
	});

	it("refuses a remote account with a bad url or key variable", () => {
		const url = failure({ accounts: { agent: { relay: { url: "not a url", keyEnv: "X_KEY" } } } });
		const key = failure({ accounts: { agent: { relay: { url: "http://h:1", keyEnv: "lower" } } } });

		expect([url.type, key.type]).toEqual(["usage", "usage"]);
	});
});

describe("relay.exposed", () => {
	it("loads with reads from the registry", () => {
		const config = load({ accounts: { agent: { cookieEnv: "X_AGENT" } }, relay: { exposed } });

		expect(config.relay.exposed).toEqual(exposed);
	});

	it("leaves a relay unexposed by default", () => {
		expect(load({}).relay.exposed).toBeUndefined();
	});

	it("refuses a write in ops, naming it", () => {
		const error = failure({ relay: { exposed: { ...exposed, ops: ["search.timeline", "list.create"] } } });

		expect(error.type).toBe("usage");
		expect(error.message).toContain("list.create");
	});

	it("refuses an operation that is not in the registry, naming it", () => {
		const error = failure({ relay: { exposed: { ...exposed, ops: ["search.timeline", "tweet.post"] } } });

		expect(error.type).toBe("usage");
		expect(error.message).toContain("tweet.post");
	});

	it("refuses an empty ops", () => {
		const error = failure({ relay: { exposed: { ...exposed, ops: [] } } });

		expect(error.type).toBe("usage");
		expect(error.message).toContain("ops");
	});

	it("refuses a remote account beside it", () => {
		const error = failure({
			accounts: { agent: { cookieEnv: "X_AGENT" }, far: remote },
			relay: { exposed },
		});

		expect(error.type).toBe("usage");
		expect(error.message).toContain("far");
	});

	it("refuses a key variable that is not an environment variable name", () => {
		expect(failure({ relay: { exposed: { ...exposed, keyEnv: "not a name" } } }).type).toBe("usage");
	});
});

describe("browser", () => {
	it("defaults homeUrl to https://x.com/i/decks", () => {
		expect(load({}).browser.homeUrl).toBe("https://x.com/i/decks");
	});
});
