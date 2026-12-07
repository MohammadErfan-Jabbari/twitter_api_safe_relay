// The relay x-cli talks to: an HTTP server on this machine that owns the browser. It mounts only these routes,
// so the only requests that reach X are the registry's operations. It holds no timer against X; its one timer
// stops the browser after a quiet spell, and exits too unless the relay is exposed.
//
// An exposed relay serves other machines through a tunnel to 127.0.0.1. It asks every request for a key, serves
// only the read operations its config lists, and mounts neither /v1/stop nor /v1/health.
import crypto from "node:crypto";
import { serve } from "@hono/node-server";
import { type Context, Hono } from "hono";
import { type Config, isRemote } from "./config.ts";
import { httpStatusOf, toXCliError, XCliError } from "./errors.ts";
import type { Clock } from "./pacing.ts";
import { findOperation } from "./registry.ts";
import { createSessions } from "./session.ts";

const fail = (c: Context, error: unknown) => {
	const typed = toXCliError(error);
	return c.json({ ok: false, error: typed.toJSON() }, httpStatusOf(typed.type) as 400);
};

// With one account a missing x-profile-name is unambiguous. With several, the relay never guesses. A remote
// account is another machine's, so it never reaches this relay's sessions.
const accountOf = (c: Context, config: Config) => {
	const names = Object.entries(config.accounts)
		.filter(([, account]) => !isRemote(account))
		.map(([name]) => name);
	const header = c.req.header("x-profile-name");
	if (header === undefined) {
		if (names.length === 1) {
			return names[0]!;
		}
		throw new XCliError("missing_account", "Name the account in the x-profile-name header", { available: names });
	}
	if (!names.includes(header)) {
		throw new XCliError("unknown_account", `Unknown account: ${header}`, { available: names });
	}
	return header;
};

// Compares in constant time. Hashing both sides first gives timingSafeEqual two buffers of one length, so a key of
// another length is refused without throwing and without telling how long the right one is.
const sameKey = (given: string, key: string) => {
	const digest = (value: string) => crypto.createHash("sha256").update(value).digest();
	return crypto.timingSafeEqual(digest(given), digest(key));
};

const bearerOf = (header: string | undefined) => /^Bearer (.*)$/i.exec(header ?? "")?.[1];

export const createRelay = (config: Config, options: { clock?: Clock; env?: NodeJS.ProcessEnv } = {}) => {
	const exposed = config.relay.exposed;
	// An exposed relay with no key would serve anyone, so it does not exist
	const key = exposed ? (options.env ?? process.env)[exposed.keyEnv] : undefined;
	if (exposed && !key) {
		throw new XCliError("usage", `An exposed relay needs its key in ${exposed.keyEnv}, and that variable is empty`);
	}
	const sessions = createSessions(config, options);
	const app = new Hono();

	if (exposed && key) {
		// The key replaces the Host guard: the relay is reached by a tailnet address, not its own.
		app.use(async (c, next) => {
			const given = bearerOf(c.req.header("authorization"));
			if (given === undefined || !sameKey(given, key)) {
				return fail(c, new XCliError("unauthorized", "Send the relay's key as Authorization: Bearer <key>"));
			}
			await next();
		});
	} else {
		// A web page can rebind its own domain to 127.0.0.1 and then call the relay; its requests still carry that
		// domain as Host, so the relay answers only requests addressed to itself.
		const ownHosts = new Set([`127.0.0.1:${config.relay.port}`, `localhost:${config.relay.port}`]);
		app.use(async (c, next) => {
			const host = c.req.header("host")?.toLowerCase() ?? "";
			if (!ownHosts.has(host)) {
				return fail(
					c,
					new XCliError("forbidden_host", "The relay answers only requests to 127.0.0.1 or localhost", { host }),
				);
			}
			await next();
		});
	}

	app.get("/health", (c) =>
		c.json({ ok: true, service: "x-cli-relay", pid: process.pid, browser: sessions.status() ?? null }),
	);

	if (!exposed) {
		app.post("/v1/health", async (c) => {
			try {
				return c.json({ ok: true, result: await sessions.health(accountOf(c, config)) });
			} catch (error) {
				return fail(c, error);
			}
		});
	}

	app.post("/v1/call", async (c) => {
		try {
			const account = accountOf(c, config);
			const body = (await c.req.json().catch(() => undefined)) as { op?: unknown; args?: unknown } | undefined;
			const name = typeof body?.op === "string" ? body.op : "";
			// Refused before any browser starts or any request leaves
			const operation = findOperation(name);
			if (!operation) {
				throw new XCliError("unknown_operation", `Not in the registry: ${name || "(none)"}`);
			}
			// The config check already keeps a write out of ops; this one holds if that ever changes
			if (exposed && (!exposed.ops.includes(name) || operation.access !== "read")) {
				throw new XCliError("unknown_operation", `This relay does not serve ${name}`);
			}
			return c.json({ ok: true, result: await sessions.call(account, name, body?.args ?? {}) });
		} catch (error) {
			return fail(c, error);
		}
	});

	return { app, sessions };
};

export const runRelay = async (config: Config) => {
	const { app, sessions } = createRelay(config);
	const exposed = config.relay.exposed !== undefined;
	let idle: NodeJS.Timeout | undefined;
	let closing = false;
	let inFlight = 0;

	const shutdown = async (code: number) => {
		if (closing) {
			return;
		}
		closing = true;
		clearTimeout(idle);
		await sessions.stop().catch(() => {});
		server.close();
		process.exit(code);
	};

	// The timer runs only while nothing is in flight, so a call longer than idleMs is never cut. A private relay
	// then exits. An exposed one stays up, because nothing on this machine starts it again, and closes its browser.
	const arm = () => {
		clearTimeout(idle);
		if (inFlight > 0) {
			return;
		}
		idle = setTimeout(() => {
			if (exposed) {
				void sessions.stop().catch(() => {});
			} else {
				void shutdown(0);
			}
		}, config.idleMs);
	};

	// On an exposed relay only a call keeps the browser open, so polling /health cannot hold it up.
	const keepsOpen = (request: Request) =>
		!exposed || (request.method === "POST" && new URL(request.url).pathname === "/v1/call");

	if (!exposed) {
		app.post("/v1/stop", (c) => {
			setTimeout(() => void shutdown(0), 50);
			return c.json({ ok: true, result: { stopping: true } });
		});
	}

	const server = serve({
		fetch: async (request, env) => {
			if (!keepsOpen(request)) {
				return app.fetch(request, env);
			}
			inFlight++;
			arm();
			try {
				return await app.fetch(request, env);
			} finally {
				inFlight--;
				arm();
			}
		},
		hostname: config.relay.host,
		port: config.relay.port,
	});
	await new Promise<void>((resolve, reject) => {
		server.once("listening", () => resolve());
		server.once("error", reject);
	});
	arm();
	process.once("SIGTERM", () => void shutdown(0));
	process.once("SIGINT", () => void shutdown(0));
	return server;
};
