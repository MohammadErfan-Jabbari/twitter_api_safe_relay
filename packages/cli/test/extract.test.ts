import { describe, expect, it } from "vitest";
import { tweet } from "../src/extract.ts";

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

	it("leaves out media, card and links when a post has none", () => {
		const t = tweet(result({}));
		expect(t).not.toHaveProperty("media");
		expect(t).not.toHaveProperty("card");
		expect(t).not.toHaveProperty("links");
	});
});
