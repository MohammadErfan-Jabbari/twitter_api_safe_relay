import { describe, expect, it } from "vitest";
import { XCliError } from "../src/errors.ts";
import { conversation, tweet } from "../src/extract.ts";

const author = { __typename: "User", core: { screen_name: "someone", name: "Some One" } };

const result = (legacy: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	__typename: "Tweet",
	rest_id: "100",
	core: { user_results: { result: author } },
	legacy: { created_at: "Wed Dec 03 10:00:00 +0000 2026", full_text: "look https://t.co/abc", ...legacy },
	...extra,
});

const photo = {
	type: "photo",
	media_url_https: "https://pbs.twimg.com/media/P1.jpg",
	ext_alt_text: "a dog on a beach",
};
const video = {
	type: "video",
	media_url_https: "https://pbs.twimg.com/ext_tw_video_thumb/V1/pu/img/V1.jpg",
	video_info: {
		duration_millis: 61_000,
		variants: [
			{ content_type: "application/x-mpegURL", url: "https://video.twimg.com/V1.m3u8" },
			{ content_type: "video/mp4", bitrate: 2_176_000, url: "https://video.twimg.com/V1-1280.mp4" },
			{ content_type: "video/mp4", bitrate: 256_000, url: "https://video.twimg.com/V1-320.mp4" },
			{ content_type: "video/mp4", bitrate: 832_000, url: "https://video.twimg.com/V1-640.mp4" },
		],
	},
};
const gif = {
	type: "animated_gif",
	media_url_https: "https://pbs.twimg.com/tweet_video_thumb/G1.jpg",
	video_info: { variants: [{ content_type: "video/mp4", bitrate: 0, url: "https://video.twimg.com/G1.mp4" }] },
};

describe("tweet media, cards and links", () => {
	it("returns each photo, video and GIF, with a video's smallest mp4 and its length", () => {
		const t = tweet(result({ extended_entities: { media: [photo, video, gif] } }));
		expect(t?.media).toEqual([
			{ type: "photo", url: "https://pbs.twimg.com/media/P1.jpg", alt: "a dog on a beach" },
			{
				type: "video",
				url: "https://pbs.twimg.com/ext_tw_video_thumb/V1/pu/img/V1.jpg",
				videoUrl: "https://video.twimg.com/V1-320.mp4",
				durationMs: 61_000,
			},
			{
				type: "gif",
				url: "https://pbs.twimg.com/tweet_video_thumb/G1.jpg",
				videoUrl: "https://video.twimg.com/G1.mp4",
			},
		]);
	});

	it("returns a link card's title, description and link", () => {
		const card = {
			legacy: {
				name: "summary_large_image",
				binding_values: [
					{ key: "title", value: { string_value: "A paper on streaming", type: "STRING" } },
					{ key: "description", value: { string_value: "We cut rebuffering by half.", type: "STRING" } },
					{ key: "card_url", value: { string_value: "https://t.co/abc", type: "STRING" } },
					{ key: "domain", value: { string_value: "arxiv.org", type: "STRING" } },
				],
			},
		};
		const t = tweet(
			result({ entities: { urls: [{ url: "https://t.co/abc", expanded_url: "https://arxiv.org/abs/1" }] } }, { card }),
		);
		expect(t?.card).toEqual({
			title: "A paper on streaming",
			description: "We cut rebuffering by half.",
			url: "https://arxiv.org/abs/1",
			domain: "arxiv.org",
		});
		expect(t?.links).toEqual(["https://arxiv.org/abs/1"]);
	});

	it("takes a long post's links from its note", () => {
		const t = tweet(
			result(
				{},
				{
					note_tweet: {
						note_tweet_results: {
							result: {
								text: "long text https://t.co/n",
								entity_set: { urls: [{ url: "https://t.co/n", expanded_url: "https://example.org/n" }] },
							},
						},
					},
				},
			),
		);
		expect(t?.links).toEqual(["https://example.org/n"]);
	});

	it("expands a long post's links from both its note and the post", () => {
		const card = {
			legacy: {
				name: "summary",
				binding_values: [
					{ key: "title", value: { string_value: "A blog post", type: "STRING" } },
					{ key: "card_url", value: { string_value: "https://t.co/card", type: "STRING" } },
				],
			},
		};
		const t = tweet(
			result(
				{ entities: { urls: [{ url: "https://t.co/card", expanded_url: "https://blog.example/post" }] } },
				{
					card,
					note_tweet: {
						note_tweet_results: {
							result: {
								text: "long text https://t.co/n",
								entity_set: { urls: [{ url: "https://t.co/n", expanded_url: "https://example.org/n" }] },
							},
						},
					},
				},
			),
		);
		expect(t?.card?.url).toBe("https://blog.example/post");
		expect(t?.links).toEqual(["https://example.org/n", "https://blog.example/post"]);
	});

	it("never picks an mp4 whose bitrate X left out", () => {
		const odd = {
			...video,
			video_info: {
				duration_millis: 5_000,
				variants: [
					{ content_type: "video/mp4", url: "https://video.twimg.com/V2-unknown.mp4" },
					{ content_type: "video/mp4", bitrate: 632_000, url: "https://video.twimg.com/V2-480.mp4" },
				],
			},
		};
		const t = tweet(result({ extended_entities: { media: [odd] } }));
		expect(t?.media?.[0]?.videoUrl).toBe("https://video.twimg.com/V2-480.mp4");
	});

	it("gives a repost's media once, on the post it reposts", () => {
		const original = result({ extended_entities: { media: [photo] } }, { rest_id: "200" });
		const t = tweet(
			result({
				full_text: "RT @someone: look",
				extended_entities: { media: [photo] },
				retweeted_status_result: { result: original },
			}),
		);
		expect(t).not.toHaveProperty("media");
		expect(t?.retweetOf?.media).toHaveLength(1);
	});

	it("reads a unified card's title, link and media", () => {
		const unified = {
			type: "image_website",
			component_objects: {
				details_1: { type: "details", data: { title: { content: "Streaming at scale" }, destination: "browser_1" } },
				media_1: { type: "media", data: { id: "13_9", destination: "browser_1" } },
			},
			destination_objects: {
				browser_1: { type: "browser", data: { url_data: { url: "https://cdn.example/talk", vanity: "cdn.example" } } },
			},
			media_entities: { "13_9": { id_str: "9", type: "photo", media_url_https: "https://pbs.twimg.com/media/U9.jpg" } },
		};
		const card = {
			legacy: {
				name: "unified_card",
				binding_values: [{ key: "unified_card", value: { string_value: JSON.stringify(unified), type: "STRING" } }],
			},
		};
		const t = tweet(result({}, { card }));
		expect(t?.card).toEqual({ title: "Streaming at scale", url: "https://cdn.example/talk", domain: "cdn.example" });
		expect(t?.media).toEqual([{ type: "photo", url: "https://pbs.twimg.com/media/U9.jpg" }]);
	});

	it("leaves out media, card and links when a post has none", () => {
		const t = tweet(result({}));
		expect(t).not.toHaveProperty("media");
		expect(t).not.toHaveProperty("card");
		expect(t).not.toHaveProperty("links");
	});
});

const post = (id: string, extra: Record<string, unknown> = {}) => ({
	__typename: "Tweet",
	rest_id: id,
	core: { user_results: { result: author } },
	legacy: { full_text: `post ${id}`, created_at: "Wed Dec 03 10:00:00 +0000 2026" },
	...extra,
});

const single = (entryId: string, tweetResult: unknown) => ({
	entryId,
	content: { itemContent: { itemType: "TimelineTweet", tweet_results: { result: tweetResult } } },
});

const group = (entryId: string, ...results: unknown[]) => ({
	entryId,
	content: { items: results.map((r) => ({ item: { itemContent: { tweet_results: { result: r } } } })) },
});

const detail = (...entries: unknown[]) => ({
	data: { threaded_conversation_with_injections_v2: { instructions: [{ type: "TimelineAddEntries", entries }] } },
});

describe("conversation", () => {
	it("splits a detail response into the posts above the focal one, the focal post and the replies", () => {
		const response = detail(
			single("tweet-1", post("1")),
			single("tweet-2", post("2")),
			single("tweet-3", post("3")),
			group("conversationthread-9", post("4"), post("5")),
			group("conversationthread-10", post("6")),
			group("tweetdetailrelatedtweets-1", post("7")),
			single("promoted-tweet-8", post("8")),
			single("tweet-9", post("9")),
			{ entryId: "cursor-bottom-1", content: { cursorType: "Bottom", value: "more" } },
		);

		const found = conversation(response, "3");

		// Post 9 comes after the focal post, so it is not part of the thread above it
		expect(found.thread.map((t) => t.id)).toEqual(["1", "2"]);
		expect(found.tweet.id).toBe("3");
		expect(found.replies.map((t) => t.id)).toEqual(["4", "5", "6"]);
	});

	it("finds the focal post wherever X wraps it, and keeps no thread when it opens one", () => {
		const wrapped = { __typename: "TweetWithVisibilityResults", tweet: post("3") };

		const found = conversation(detail(single("tweet-3", wrapped)), "3");

		expect(found.tweet.id).toBe("3");
		expect(found.thread).toEqual([]);
		expect(found.replies).toEqual([]);
	});

	it("throws not_found when the focal post is a tombstone or has no entry", () => {
		const tombstone = detail(single("tweet-1", post("1")), single("tweet-3", { __typename: "TweetTombstone" }));

		for (const response of [tombstone, detail(single("tweet-1", post("1"))), {}]) {
			expect(() => conversation(response, "3")).toThrow(XCliError);
			expect(() => conversation(response, "3")).toThrow("No post 3");
		}
	});
});
