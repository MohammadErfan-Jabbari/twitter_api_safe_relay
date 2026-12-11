import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { XCliError } from "./errors.ts";
import { findOperation } from "./registry.ts";

const envName = z.string().regex(/^[A-Z][A-Z0-9_]*$/);

// An account is local, with session cookies this machine's relay uses, or remote, served by another machine's
// exposed relay. Never both: the union's two objects are strict, so each key belongs to one of them.
const localAccount = z
	.object({
		// Prefix of the two environment variables holding the session cookies: <prefix>_AUTH_TOKEN and <prefix>_CT0
		cookieEnv: envName,
		// The screen name this account must be signed in as. Kept out of the repository, in the local config file.
		screenName: z.string().optional(),
		homeUrl: z.url().optional(),
	})
	.strict();

const remoteAccount = z
	.object({
		// Where the exposed relay listens, and the environment variable holding the key it asks for
		relay: z.object({ url: z.url(), keyEnv: envName }).strict(),
		screenName: z.string().optional(),
	})
	.strict();

const account = z.union([localAccount, remoteAccount]);

const schema = z
	.object({
		stateDir: z.string(),
		// The relay refuses any request whose Host is not one of these on its port
		relay: z
			.object({
				host: z.enum(["127.0.0.1", "localhost"]),
				port: z.number().int().min(1).max(65535),
				// Set, the relay asks every request for the key in keyEnv, serves only the read operations in ops,
				// and keeps its process when idle (see relay.ts)
				exposed: z
					.object({ keyEnv: envName, ops: z.array(z.string()) })
					.strict()
					.optional(),
			})
			.strict(),
		browser: z
			.object({
				moliPath: z.string(),
				port: z.number().int().min(1).max(65535),
				homeUrl: z.url(),
				extraArgs: z.array(z.string()),
			})
			.strict(),
		timeouts: z
			.object({
				browserStartMs: z.number().int().positive(),
				navigationMs: z.number().int().positive(),
				startupMs: z.number().int().positive(),
				dispatchMs: z.number().int().positive(),
				relayStartMs: z.number().int().positive(),
			})
			.strict(),
		// The relay stops its browser and exits after this long without a request
		idleMs: z.number().int().positive(),
		pacing: z
			.object({
				requestIntervalMs: z.number().int().nonnegative(),
				searchIntervalMs: z.number().int().nonnegative(),
				writeIntervalMs: z.number().int().nonnegative(),
				cooldownMs: z.number().int().nonnegative(),
				flaggedCooldownMs: z.number().int().nonnegative(),
				maxWaitMs: z.number().int().nonnegative(),
				pageIntervalMs: z.number().int().nonnegative(),
			})
			.strict(),
		accounts: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), account),
	})
	.strict();

export type Config = z.infer<typeof schema>;
export type LocalAccount = z.infer<typeof localAccount>;
export type RemoteAccount = z.infer<typeof remoteAccount>;
export type AccountConfig = LocalAccount | RemoteAccount;

export const isRemote = (value: AccountConfig): value is RemoteAccount => "relay" in value;

const home = os.homedir();

export const defaultConfig: Config = {
	stateDir: path.join(home, ".local", "state", "x-relay"),
	relay: { host: "127.0.0.1", port: 9360 },
	browser: {
		moliPath: path.join(home, ".local", "bin", "moli"),
		port: 9361,
		homeUrl: "https://x.com/i/decks",
		extraArgs: [],
	},
	timeouts: {
		browserStartMs: 15_000,
		navigationMs: 30_000,
		startupMs: 20_000,
		dispatchMs: 30_000,
		relayStartMs: 10_000,
	},
	// X's page runs its own timers while open, so the browser does not linger: a burst of commands shares one
	// page load, and three quiet minutes close it.
	idleMs: 3 * 60_000,
	pacing: {
		// The request limiter of transitive-bullshit/bird 0.7.1: 100 ms between requests, 5 s between searches,
		// 15 minutes after a 429.
		requestIntervalMs: 100,
		searchIntervalMs: 5_000,
		cooldownMs: 15 * 60_000,
		// Writes are where X looks for automation (error 226), and a person managing lists takes seconds per step.
		writeIntervalMs: 10_000,
		// After 226, 326 or 344 the account stays quiet for an hour.
		flaggedCooldownMs: 60 * 60_000,
		// A wait longer than this fails fast with rate_limited instead of holding the command.
		maxWaitMs: 30_000,
		// A long read of one timeline waits this long between pages, slower than one request. Measured on 2026-12-04: 2,332 bookmarks in 94 s, about 40 s per 1,000.
		pageIntervalMs: 2_000,
	},
	accounts: {
		personal: { cookieEnv: "X_PERSONAL" },
		pro: { cookieEnv: "X_PRO" },
	},
};

export const configPath = (env: NodeJS.ProcessEnv = process.env) =>
	env.X_CLI_CONFIG ?? path.join(home, ".config", "x-relay", "config.json");

// A relay that serves other machines must stay read-only, so what its config allows is checked here, once.
const checkExposed = (config: Config, file: string) => {
	const exposed = config.relay.exposed;
	if (!exposed) {
		return;
	}
	const fail = (problem: string) => new XCliError("usage", `Invalid config ${file}: relay.exposed ${problem}`);
	if (exposed.ops.length === 0) {
		throw fail("needs at least one operation in ops");
	}
	for (const name of exposed.ops) {
		const operation = findOperation(name);
		if (!operation) {
			throw fail(`lists ${name}, which is not in the registry`);
		}
		if (operation.access !== "read") {
			throw fail(`lists ${name}, which is not a read`);
		}
	}
	const remote = Object.entries(config.accounts)
		.filter(([, value]) => isRemote(value))
		.map(([name]) => name);
	if (remote.length > 0) {
		throw fail(`cannot sit beside the remote accounts ${remote.join(", ")}`);
	}
};

// The file may set any subset; nested objects merge over the defaults. When it lists accounts, only those exist,
// each merged over its default of the same name.
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
	const file = configPath(env);
	let partial: Record<string, any> = {};
	if (fs.existsSync(file)) {
		try {
			partial = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch (error) {
			throw new XCliError("usage", `Cannot read config ${file}: ${(error as Error).message}`);
		}
	}
	const listed = partial.accounts;
	const merged = {
		...defaultConfig,
		...partial,
		relay: { ...defaultConfig.relay, ...partial.relay },
		browser: { ...defaultConfig.browser, ...partial.browser },
		timeouts: { ...defaultConfig.timeouts, ...partial.timeouts },
		pacing: { ...defaultConfig.pacing, ...partial.pacing },
		accounts:
			listed === undefined
				? defaultConfig.accounts
				: typeof listed === "object" && listed !== null
					? Object.fromEntries(
							Object.entries(listed).map(([name, value]) => [
								name,
								{ ...(defaultConfig.accounts[name] ?? {}), ...(value as object) },
							]),
						)
					: listed,
	};
	const parsed = schema.safeParse(merged);
	if (!parsed.success) {
		throw new XCliError("usage", `Invalid config ${file}: ${parsed.error.message}`);
	}
	checkExposed(parsed.data, file);
	return parsed.data;
};

export const accountDir = (config: Config, name: string) => path.join(config.stateDir, name);
