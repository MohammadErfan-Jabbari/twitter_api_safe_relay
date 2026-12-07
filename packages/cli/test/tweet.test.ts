// x-cli tweet, run for real against the mock x.com page.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHarness } from "./support/harness.ts";

type Harness = Awaited<ReturnType<typeof startHarness>>;

const ids = (tweets: { id: string }[]) => tweets.map((t) => t.id);

describe("x-cli tweet", () => {
	let h: Harness;

	const sent = () => h.mock.requests.filter((r) => r.operationName === "TweetDetail");

	beforeAll(async () => {
		h = await startHarness({ offset: 9 });
	});

	afterAll(async () => {
		await h.stop();
		expect(await h.ours()).toEqual([]);
	});

	it("reads a post by id into the post, its thread above and its replies, and drops what X adds around them", async () => {
		const run = await h.run("tweet", "7002", "--account", "personal");

		expect(run.code).toBe(0);
		expect(run.json.account).toBe("personal");
		expect(run.json.tweet).toMatchObject({
			id: "7002",
			text: "focal 7002",
			url: "https://x.com/mock_author/status/7002",
		});
		expect(ids(run.json.thread)).toEqual(["7000", "7001"]);
		expect(ids(run.json.replies)).toEqual(["7003", "7004", "7005"]);
		expect(run.json.replies[0]).toMatchObject({ text: "first reply", author: { screenName: "mock_replier" } });
		expect(Object.keys(run.json).sort()).toEqual(["account", "replies", "thread", "tweet"]);
		expect(sent().at(-1)!.variables).toEqual({
			focalTweetId: "7002",
			with_rux_injections: false,
			rankingMode: "Relevance",
			includePromotedContent: false,
			withCommunity: true,
			withQuickPromoteEligibilityTweetFields: true,
			withBirdwatchNotes: true,
			withVoice: true,
		});
		expect(sent().at(-1)!.queryId).toBe(h.mock.queryIds.TweetDetail);
	});

	it("sends the same focal id for an x.com URL as for the bare id", async () => {
		const bare = await h.run("tweet", "7002", "--account", "personal");
		const url = await h.run("tweet", "https://x.com/mock_author/status/7002?s=20", "--account", "personal");

		expect(url.code).toBe(0);
		expect(url.json).toEqual(bare.json);
		expect(
			sent()
				.slice(-2)
				.map((r) => r.variables?.focalTweetId),
		).toEqual(["7002", "7002"]);
	});

	it("refuses a malformed id or URL as invalid_arguments and sends nothing", async () => {
		const before = h.mock.requests.length;
		const bad = [
			"abc",
			"70x2",
			"",
			"https://example.com/mock_author/status/7002",
			"https://x.com/mock_author/likes/7002",
			"https://x.com/mock_author/status/",
			"https://x.com.evil.test/mock_author/status/7002",
		];

		const runs = [];
		for (const value of bad) {
			runs.push(await h.run("tweet", value, "--account", "personal"));
		}

		expect(runs.map((run) => run.json.error.type)).toEqual(bad.map(() => "invalid_arguments"));
		expect(runs.map((run) => run.code)).toEqual(bad.map(() => 2));
		expect(h.mock.requests.length).toBe(before);
	});

	it("needs a post, and takes only one", async () => {
		const before = h.mock.requests.length;

		const none = await h.run("tweet", "--account", "personal");
		const two = await h.run("tweet", "7002", "7003", "--account", "personal");

		expect([none.json.error.type, two.json.error.type]).toEqual(["usage", "usage"]);
		expect(h.mock.requests.length).toBe(before);
	});

	it("answers not_found for a deleted post, a post that never existed, and one X sends no entry for", async () => {
		const deleted = await h.run("tweet", "7100", "--account", "personal");
		const never = await h.run("tweet", "7200", "--account", "personal");
		const absent = await h.run("tweet", "7300", "--account", "personal");

		expect([deleted.code, never.code, absent.code]).toEqual([9, 9, 9]);
		expect(deleted.json.error).toMatchObject({ type: "not_found", message: "No post 7100" });
		expect(never.json.error).toMatchObject({ type: "not_found", codes: [144] });
		expect(absent.json.error).toMatchObject({ type: "not_found", message: "No post 7300" });
	});
});
