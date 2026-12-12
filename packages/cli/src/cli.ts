// x-cli: JSON on stdout. A failure prints {"error":{"type":…,"message":…}} and exits non-zero.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { relayRequest, stopRelay } from "./client.ts";
import { type Config, isRemote, loadConfig } from "./config.ts";
import { exitCodeOf, toXCliError, XCliError } from "./errors.ts";
import { realClock } from "./pacing.ts";
import type { OperationName } from "./registry.ts";

const usage = `x-cli <command> --account <name> [options]

Reads:   whoami [--redact] | health [--redact] | home [-n N] | lists [-n N] | list read <id> [-n N] | list members <id> [-n N]
         search "<query>" [--latest] [-n N] | bookmarks [--folder <id>] [-n N | --all] | bookmark-folders
         following [--user <name>] [-n N] | settings | tweet <id-or-url>
Paging:  home, lists, list read|members, search, bookmarks and following take --cursor <value> to continue a read
         from the "cursor" a result gave. bookmarks --all reads to the end, 100 a page, 2 s apart, 300 pages at most.
         A read that fails after some pages prints what it read, with "cursor" and "error", and exits non-zero.
Lists:   list create <name> [--description <text>] [--public] | list update <id> [--name <name>]
         [--description <text>] [--public|--private] | list delete <id> | list add|remove <id> <user>
Folders: folder create <name> | folder rename <id> <name> | folder delete <id> | folder add|remove <id> <tweet-id>
Settings: settings set <field>=<value> ...
Relay:   serve | stop | --version

There is no default account: every command but serve, stop and --version needs --account. A remote account (see the README)
sends to another machine's relay; serve and stop work only on this machine's.`;

const resolveGitCommit = (startDir: string): string | null => {
	let dir = startDir;
	while (true) {
		const dotGit = path.join(dir, ".git");
		if (fs.existsSync(dotGit)) {
			try {
				let gitDir = dotGit;
				if (fs.statSync(dotGit).isFile()) {
					const match = fs.readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m);
					if (!match?.[1]) {
						return null;
					}
					gitDir = path.resolve(dir, match[1].trim());
				}
				const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
				if (/^[0-9a-f]{40}$/.test(head)) {
					return head;
				}
				if (head.startsWith("ref: ")) {
					const ref = head.slice(5).trim();
					const commonDirFile = path.join(gitDir, "commondir");
					const commonDir = fs.existsSync(commonDirFile)
						? path.resolve(gitDir, fs.readFileSync(commonDirFile, "utf8").trim())
						: gitDir;
					for (const base of [gitDir, commonDir]) {
						const refFile = path.join(base, ref);
						if (fs.existsSync(refFile)) {
							const sha = fs.readFileSync(refFile, "utf8").trim();
							if (/^[0-9a-f]{40}$/.test(sha)) {
								return sha;
							}
						}
					}
					const packed = path.join(commonDir, "packed-refs");
					if (fs.existsSync(packed)) {
						for (const line of fs.readFileSync(packed, "utf8").split("\n")) {
							if (line.endsWith(` ${ref}`)) {
								const sha = line.slice(0, 40);
								if (/^[0-9a-f]{40}$/.test(sha)) {
									return sha;
								}
							}
						}
					}
				}
			} catch {
				return null;
			}
			return null;
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			return null;
		}
		dir = parent;
	}
};

const readVersion = () => {
	const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as { version?: string };
	return { version: pkg.version ?? "0.0.0", commit: resolveGitCommit(pkgDir) };
};

const redactIdentity = (value: unknown) => {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return value;
	}
	const copy = { ...(value as Record<string, unknown>) };
	for (const key of ["screenName", "name", "expected", "actual"]) {
		if (key in copy && copy[key] !== undefined) {
			copy[key] = "<redacted>";
		}
	}
	return copy;
};

type Context = { config: Config; account: string; values: Record<string, any>; positionals: string[] };

const call = (ctx: Context, op: OperationName, args: Record<string, unknown> = {}) =>
	relayRequest(ctx.config, "/v1/call", { account: ctx.account, body: { op, args } });

const limitOf = (ctx: Context) => {
	const n = ctx.values.n === undefined ? 20 : Number(ctx.values.n);
	if (!Number.isInteger(n) || n < 1 || n > 200) {
		throw new XCliError("usage", "-n takes a whole number from 1 to 200");
	}
	return n;
};

const ALL_PAGES = 300;

// Follows the bottom cursor until n items, the end of the timeline, or (with --all) the page ceiling.
// A failure after the first items returns them with the failed page's cursor and the error, so the caller resumes there.
const collect = async (ctx: Context, op: OperationName, args: Record<string, unknown>) => {
	const all = Boolean(ctx.values.all);
	const n = all ? Number.POSITIVE_INFINITY : limitOf(ctx);
	const items: unknown[] = [];
	let cursor: string | undefined = ctx.values.cursor;
	for (let page = 0; page < (all ? ALL_PAGES : 12) && items.length < n; page++) {
		if (all && page > 0) {
			await realClock.sleep(ctx.config.pacing.pageIntervalMs);
		}
		const count = all ? 100 : Math.min(100, Math.max(n - items.length, 1));
		let result: Awaited<ReturnType<typeof call>>;
		try {
			result = await call(ctx, op, { ...args, count, ...(cursor ? { cursor } : {}) });
		} catch (error) {
			if (!(error instanceof XCliError) || items.length === 0) {
				throw error;
			}
			process.exitCode = exitCodeOf(error.type);
			return { account: ctx.account, count: items.length, items, cursor, error: error.toJSON() };
		}
		items.push(...result.items);
		if (!result.cursor || result.cursor === cursor || result.items.length === 0) {
			cursor = undefined;
			break;
		}
		cursor = result.cursor;
	}
	return { account: ctx.account, count: Math.min(items.length, n), items: items.slice(0, n), cursor };
};

const arg = (ctx: Context, index: number, what: string) => {
	const value = ctx.positionals[index];
	if (value === undefined) {
		throw new XCliError("usage", `Missing ${what}`);
	}
	return value;
};

// The one argument of search and tweet. An unquoted query would lose every word after the first.
const only = (ctx: Context, what: string) => {
	if (ctx.positionals.length > 2) {
		throw new XCliError("usage", `${ctx.positionals[0]} takes one ${what}; quote it if it has spaces`);
	}
	return arg(ctx, 1, what);
};

const userIdOf = async (ctx: Context, screenName: string) =>
	(await call(ctx, "user.lookup", { screenName: screenName.replace(/^@/, "") })).id as string;

const parseSetting = (pair: string) => {
	const at = pair.indexOf("=");
	if (at < 1) {
		throw new XCliError("usage", `Settings take field=value, got ${pair}`);
	}
	const value = pair.slice(at + 1);
	return [pair.slice(0, at), value === "true" ? true : value === "false" ? false : value] as const;
};

const privacyOf = (ctx: Context) => {
	if (ctx.values.public && ctx.values.private) {
		throw new XCliError("usage", "Choose --public or --private, not both");
	}
	return ctx.values.public ? false : ctx.values.private ? true : undefined;
};

const commands: Record<string, (ctx: Context) => Promise<unknown>> = {
	whoami: async (ctx) => ({ account: ctx.account, ...(await call(ctx, "account.viewer")) }),
	health: (ctx) => {
		if (isRemote(ctx.config.accounts[ctx.account]!)) {
			throw new XCliError(
				"usage",
				`${ctx.account} is a remote account: its relay has no health check, so run whoami to prove it works`,
			);
		}
		return relayRequest(ctx.config, "/v1/health", { account: ctx.account });
	},
	home: (ctx) => collect(ctx, "home.following", {}),
	lists: (ctx) => collect(ctx, "lists.mine", {}),
	search: (ctx) =>
		collect(ctx, "search.timeline", { query: only(ctx, "query"), product: ctx.values.latest ? "Latest" : "Top" }),
	tweet: async (ctx) => ({
		account: ctx.account,
		...(await call(ctx, "tweet.detail", { tweetId: only(ctx, "post id or URL") })),
	}),
	bookmarks: (ctx) =>
		ctx.values.folder
			? collect(ctx, "bookmarks.folder", { folderId: ctx.values.folder })
			: collect(ctx, "bookmarks.all", {}),
	"bookmark-folders": async (ctx) => {
		const items: unknown[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 10; page++) {
			const result = await call(ctx, "folders.list", cursor ? { cursor } : {});
			items.push(...result.items);
			if (!result.cursor || result.cursor === cursor || result.items.length === 0) {
				break;
			}
			cursor = result.cursor;
		}
		return { account: ctx.account, count: items.length, items };
	},
	following: async (ctx) => {
		const userId = ctx.values.user
			? await userIdOf(ctx, ctx.values.user)
			: ((await call(ctx, "account.viewer")).id as string);
		return collect(ctx, "user.following", { userId });
	},
	settings: async (ctx) => {
		if (ctx.positionals[1] === "set") {
			const pairs = ctx.positionals.slice(2);
			if (pairs.length === 0) {
				throw new XCliError("usage", "settings set needs at least one field=value");
			}
			return call(ctx, "account.updateSettings", Object.fromEntries(pairs.map(parseSetting)));
		}
		if (ctx.positionals.length > 1) {
			throw new XCliError("usage", `Unknown settings command: ${ctx.positionals[1]}`);
		}
		return call(ctx, "account.settings");
	},
	list: async (ctx) => {
		const sub = arg(ctx, 1, "list command (read, members, create, update, delete, add, remove)");
		switch (sub) {
			case "read":
				return collect(ctx, "list.tweets", { listId: arg(ctx, 2, "list id") });
			case "members":
				return collect(ctx, "list.members", { listId: arg(ctx, 2, "list id") });
			case "create":
				return call(ctx, "list.create", {
					name: arg(ctx, 2, "list name"),
					...(ctx.values.description === undefined ? {} : { description: ctx.values.description }),
					private: !ctx.values.public,
				});
			case "update": {
				const privacy = privacyOf(ctx);
				return call(ctx, "list.update", {
					listId: arg(ctx, 2, "list id"),
					...(ctx.values.name === undefined ? {} : { name: ctx.values.name }),
					...(ctx.values.description === undefined ? {} : { description: ctx.values.description }),
					...(privacy === undefined ? {} : { private: privacy }),
				});
			}
			case "delete":
				return call(ctx, "list.delete", { listId: arg(ctx, 2, "list id") });
			case "add":
			case "remove": {
				const listId = arg(ctx, 2, "list id");
				const userId = await userIdOf(ctx, arg(ctx, 3, "user"));
				return call(ctx, sub === "add" ? "list.addMember" : "list.removeMember", { listId, userId });
			}
			default:
				throw new XCliError("usage", `Unknown list command: ${sub}`);
		}
	},
	folder: async (ctx) => {
		const sub = arg(ctx, 1, "folder command (create, rename, delete, add, remove)");
		switch (sub) {
			case "create":
				return call(ctx, "folder.create", { name: arg(ctx, 2, "folder name") });
			case "rename":
				return call(ctx, "folder.rename", { folderId: arg(ctx, 2, "folder id"), name: arg(ctx, 3, "new name") });
			case "delete":
				return call(ctx, "folder.delete", { folderId: arg(ctx, 2, "folder id") });
			case "add":
			case "remove":
				return call(ctx, sub === "add" ? "folder.addTweet" : "folder.removeTweet", {
					folderId: arg(ctx, 2, "folder id"),
					tweetId: arg(ctx, 3, "tweet id"),
				});
			default:
				throw new XCliError("usage", `Unknown folder command: ${sub}`);
		}
	},
};

const isPaged = (command: string, sub: string | undefined) =>
	["home", "lists", "search", "bookmarks", "following"].includes(command) ||
	(command === "list" && (sub === "read" || sub === "members"));

const main = async (argv: string[]) => {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		strict: true,
		options: {
			account: { type: "string" },
			n: { type: "string", short: "n" },
			folder: { type: "string" },
			cursor: { type: "string" },
			all: { type: "boolean" },
			latest: { type: "boolean" },
			user: { type: "string" },
			name: { type: "string" },
			description: { type: "string" },
			public: { type: "boolean" },
			private: { type: "boolean" },
			redact: { type: "boolean" },
			version: { type: "boolean", short: "v" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.version) {
		return readVersion();
	}
	const command = positionals[0];
	if (values.help || command === undefined) {
		throw new XCliError("usage", usage);
	}
	const config = loadConfig();
	if (command === "serve") {
		const { runRelay } = await import("./relay.ts");
		await runRelay(config);
		return undefined;
	}
	if (command === "stop") {
		return stopRelay(config);
	}
	const run = Object.hasOwn(commands, command) ? commands[command] : undefined;
	if (!run) {
		throw new XCliError("usage", `Unknown command: ${command}\n\n${usage}`);
	}
	if (values.all && command !== "bookmarks") {
		throw new XCliError("usage", "--all works only with bookmarks");
	}
	if (values.latest && command !== "search") {
		throw new XCliError("usage", "--latest works only with search");
	}
	if (values.redact && command !== "health" && command !== "whoami") {
		throw new XCliError("usage", "--redact works only with health or whoami");
	}
	if (values.all && values.n !== undefined) {
		throw new XCliError("usage", "Choose -n or --all");
	}
	if (values.cursor !== undefined && !isPaged(command, positionals[1])) {
		throw new XCliError(
			"usage",
			"--cursor continues a read: home, lists, list read|members, search, bookmarks or following",
		);
	}
	const account = values.account;
	if (!account) {
		throw new XCliError("usage", `Missing --account (one of: ${Object.keys(config.accounts).join(", ")})`);
	}
	if (!Object.hasOwn(config.accounts, account)) {
		throw new XCliError("unknown_account", `Unknown account: ${account}`, { available: Object.keys(config.accounts) });
	}
	const output = await run({ config, account, values, positionals });
	return values.redact ? redactIdentity(output) : output;
};

const argv = process.argv.slice(2);
const redactRequested = argv.includes("--redact");
try {
	const result = await main(argv);
	if (result !== undefined) {
		process.stdout.write(`${JSON.stringify(result, null, 1)}\n`);
	}
} catch (error) {
	const typed =
		error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS")
			? new XCliError("usage", error.message)
			: toXCliError(error);
	const payload = redactRequested ? redactIdentity(typed.toJSON()) : typed.toJSON();
	process.stdout.write(`${JSON.stringify({ error: payload }, null, 1)}\n`);
	process.exitCode = exitCodeOf(typed.type);
}
