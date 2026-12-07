// x-cli search, run for real against the mock x.com page.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHarness } from "./support/harness.ts";

type Harness = Awaited<ReturnType<typeof startHarness>>;

describe("x-cli search", () => {
	let h: Harness;

	const sent = () => h.mock.requests.filter((r) => r.operationName === "SearchTimeline");

	beforeAll(async () => {
		h = await startHarness({ offset: 6 });
	});

	afterAll(async () => {
		await h.stop();
		expect(await h.ours()).toEqual([]);
	});

	it("returns a page of results and the cursor of the next, sending the Top tab as typed", async () => {
		const run = await h.run("search", "streaming", "--account", "personal");

		expect(run.code).toBe(0);
		expect(run.json).toMatchObject({ account: "personal", count: 20, cursor: "search-page-1" });
		expect(run.json.items[0]).toMatchObject({ id: "61", text: "Top result 1 for streaming" });
		expect(run.json.items[0].author).toEqual({ screenName: "mock_author", name: "mock_author" });
		expect(sent().at(-1)!.variables).toEqual({
			rawQuery: "streaming",
			count: 20,
			querySource: "typed_query",
			product: "Top",
		});
		expect(sent().at(-1)!.queryId).toBe(h.mock.queryIds.SearchTimeline);
	});

	it("sends the Latest tab with --latest", async () => {
		const run = await h.run("search", "streaming", "--latest", "--account", "personal");

		expect(run.code).toBe(0);
		expect(run.json.items[0].text).toBe("Latest result 1 for streaming");
		expect(sent().at(-1)!.variables).toMatchObject({ product: "Latest" });
	});

	it("sends the query exactly as typed, operators and quotes included", async () => {
		const query = 'from:a "exact phrase" min_faves:5 lang:en -filter:replies';

		await h.run("search", query, "--account", "personal");

		expect(sent().at(-1)!.variables).toMatchObject({ rawQuery: query });
	});

	it("follows the cursor when -n asks for more than a page, and --cursor resumes from one", async () => {
		const before = sent().length;

		const more = await h.run("search", "papers", "-n", "30", "--account", "personal");
		const resumed = await h.run("search", "papers", "--cursor", "search-page-1", "-n", "20", "--account", "personal");

		expect(more.code).toBe(0);
		expect(more.json).toMatchObject({ count: 30, cursor: "search-page-2" });
		expect(more.json.items[29].text).toBe("Top result 30 for papers");
		expect(resumed.json.items[0].text).toBe("Top result 21 for papers");
		expect(resumed.json.cursor).toBe("search-page-2");
		expect(
			sent()
				.slice(before)
				.map((r) => [r.variables?.count, r.variables?.cursor]),
		).toEqual([
			[30, undefined],
			[10, "search-page-1"],
			[20, "search-page-1"],
		]);
	});

	it("ends the result when X sends no next cursor", async () => {
		const run = await h.run("search", "papers", "--cursor", "search-page-2", "--account", "personal");

		expect(run.json.count).toBe(20);
		expect("cursor" in run.json).toBe(false);
	});

	it("waits the search interval between two searches", async () => {
		const before = sent().length;

		await h.run("search", "one", "--account", "personal");
		await h.run("search", "two", "--account", "personal");

		const [first, second] = sent().slice(before);
		expect(second!.at - first!.at).toBeGreaterThanOrEqual(h.pacing.searchIntervalMs - 10);
	});

	it("refuses a query it cannot send before it sends anything", async () => {
		const before = h.mock.requests.length;

		const empty = await h.run("search", "", "--account", "personal");
		const long = await h.run("search", "x".repeat(501), "--account", "personal");
		const missing = await h.run("search", "--account", "personal");
		const unquoted = await h.run("search", "exact", "phrase", "--account", "personal");
		const latestElsewhere = await h.run("home", "--latest", "--account", "personal");

		expect(empty.json.error.type).toBe("invalid_arguments");
		expect(long.json.error.type).toBe("invalid_arguments");
		expect(missing.json.error.type).toBe("usage");
		expect(unquoted.json.error.type).toBe("usage");
		expect(latestElsewhere.json.error.type).toBe("usage");
		expect([empty.code, long.code, missing.code, unquoted.code, latestElsewhere.code]).toEqual([2, 2, 2, 2, 2]);
		expect(h.mock.requests.length).toBe(before);
	});
});
