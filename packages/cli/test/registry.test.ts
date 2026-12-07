import { describe, expect, it } from "vitest";
import { findOperation, registry } from "../src/registry.ts";

describe("registry", () => {
	it("holds exactly the allowed writes: lists, bookmark folders and account settings", () => {
		const writes = Object.entries(registry)
			.filter(([, operation]) => operation.access === "write")
			.map(([name, operation]) => [
				name,
				operation.request.kind === "graphql" ? operation.request.operationName : operation.request.path,
			]);

		expect(Object.fromEntries(writes)).toEqual({
			"account.updateSettings": "/1.1/account/settings.json",
			"list.create": "CreateList",
			"list.update": "UpdateList",
			"list.delete": "DeleteList",
			"list.addMember": "ListAddMember",
			"list.removeMember": "ListRemoveMember",
			"folder.create": "createBookmarkFolder",
			"folder.rename": "EditBookmarkFolder",
			"folder.delete": "DeleteBookmarkFolder",
			"folder.addTweet": "bookmarkTweetToFolder",
			"folder.removeTweet": "RemoveTweetFromBookmarkFolder",
		});
	});

	it("finds no operation for names outside the table", () => {
		for (const name of ["CreateTweet", "tweet.create", "toString", "__proto__", "constructor", ""]) {
			expect(findOperation(name)).toBeUndefined();
		}
	});

	it("reads a post's id from a bare id or from an x.com status URL", () => {
		const detail = findOperation("tweet.detail")!;
		const urls = [
			"https://x.com/someone/status/7002",
			"https://www.x.com/some_one/status/7002?s=20",
			"https://twitter.com/someone/status/7002/photo/1",
			"https://mobile.twitter.com/someone/status/7002#top",
			"https://www.twitter.com/someone/status/7002",
		];
		const bad = ["", "abc", "http://x.com/a/status/7002", "https://x.com/a/status/", "https://evil.test/a/status/7002"];

		for (const value of ["7002", ...urls]) {
			expect(detail.args.safeParse({ tweetId: value })).toMatchObject({ success: true, data: { tweetId: "7002" } });
		}
		for (const value of bad) {
			expect(detail.args.safeParse({ tweetId: value }).success).toBe(false);
		}
	});

	it("rejects arguments the operation does not take", () => {
		const create = findOperation("list.create")!;

		expect(create.args.safeParse({ name: "a", tweet_text: "hello" }).success).toBe(false);
		expect(findOperation("account.updateSettings")!.args.safeParse({ screen_name: "other" }).success).toBe(false);
	});
});
