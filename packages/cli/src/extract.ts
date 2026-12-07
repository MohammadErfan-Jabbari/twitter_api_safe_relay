// Turns X's GraphQL responses into small JSON records. X moves fields between releases (screen_name moved from
// legacy to core in 2025), so each reader tries the known places and the timeline reader finds the
// instructions array wherever the operation nests it.

import { XCliError } from "./errors.ts";

type Json = any;

export type Page<T> = { items: T[]; cursor: string | undefined };

export const findInstructions = (value: Json, depth = 0): Json[] | undefined => {
	if (value === null || typeof value !== "object" || depth > 8) {
		return undefined;
	}
	if (Array.isArray(value.instructions)) {
		return value.instructions;
	}
	for (const child of Object.values(value)) {
		const found = findInstructions(child, depth + 1);
		if (found) {
			return found;
		}
	}
	return undefined;
};

// Every itemContent in the timeline (single items and the items of modules) with its entry's id, plus the
// bottom cursor
const timelineItems = (response: Json) => {
	const instructions = findInstructions(response?.data) ?? [];
	const contents: { itemContent: Json; entryId: string }[] = [];
	let cursor: string | undefined;
	const visitEntry = (entry: Json) => {
		const content = entry?.content ?? entry?.item;
		if (!content) {
			return;
		}
		const entryId = String(entry?.entryId ?? "");
		if (content.cursorType === "Bottom" || content.itemContent?.cursorType === "Bottom") {
			cursor = content.value ?? content.itemContent?.value;
		}
		if (content.itemContent) {
			contents.push({ itemContent: content.itemContent, entryId });
		}
		for (const item of content.items ?? []) {
			if (item?.item?.itemContent) {
				contents.push({ itemContent: item.item.itemContent, entryId });
			}
		}
	};
	for (const instruction of instructions) {
		for (const entry of instruction.entries ?? []) {
			visitEntry(entry);
		}
		if (instruction.entry) {
			visitEntry(instruction.entry);
		}
	}
	return { contents, cursor };
};

export const user = (result: Json) => {
	if (!result || result.__typename === "UserUnavailable") {
		return undefined;
	}
	return {
		id: result.rest_id as string,
		screenName: (result.core?.screen_name ?? result.legacy?.screen_name) as string,
		name: (result.core?.name ?? result.legacy?.name) as string,
		protected: Boolean(result.privacy?.protected ?? result.legacy?.protected),
	};
};

// Photos and posters are on pbs.twimg.com and videos on video.twimg.com, both public, so a reader can fetch
// them without the account. videoUrl is the smallest mp4, enough to sample frames and sound from.
export type Media = {
	type: "photo" | "video" | "gif";
	url: string;
	videoUrl?: string;
	durationMs?: number;
	alt?: string;
};

export type Card = { title?: string; description?: string; url?: string; domain?: string };

export type Tweet = {
	id: string;
	author: { screenName: string; name: string } | undefined;
	text: string;
	createdAt: string | undefined;
	url: string;
	media?: Media[];
	card?: Card;
	links?: string[];
	retweetOf?: Tweet;
	quoted?: Tweet;
};

const mediaTypes: Record<string, Media["type"]> = { photo: "photo", video: "video", animated_gif: "gif" };

const mediaOf = (item: Json): Media | undefined => {
	const type = mediaTypes[item?.type];
	if (!type || !item.media_url_https) {
		return undefined;
	}
	const mp4s = ((item.video_info?.variants ?? []) as Json[])
		.filter((v) => v.content_type === "video/mp4" && v.url)
		.sort((a, b) => (a.bitrate ?? Number.POSITIVE_INFINITY) - (b.bitrate ?? Number.POSITIVE_INFINITY));
	return {
		type,
		url: item.media_url_https,
		...(mp4s[0] ? { videoUrl: mp4s[0].url } : {}),
		...(item.video_info?.duration_millis ? { durationMs: item.video_info.duration_millis } : {}),
		...(item.ext_alt_text ? { alt: item.ext_alt_text } : {}),
	};
};

const bindings = (card: Json) =>
	new Map<string, string>(
		((card?.legacy?.binding_values ?? []) as Json[])
			.filter((b) => typeof b.value?.string_value === "string")
			.map((b) => [b.key, b.value.string_value]),
	);

// A unified card (seen on app, video and website cards) keeps its parts in one JSON string.
const unifiedOf = (card: Json): { card?: Card; media: Media[] } => {
	let parsed: Json;
	try {
		parsed = JSON.parse(bindings(card).get("unified_card") ?? "null");
	} catch {
		return { media: [] };
	}
	if (!parsed) {
		return { media: [] };
	}
	const components = Object.values(parsed.component_objects ?? {}) as Json[];
	const details = components.find((c) => c.type === "details")?.data;
	const destinations = Object.values(parsed.destination_objects ?? {}) as Json[];
	const link = destinations.map((d) => d.data?.url_data).find((u) => u?.url);
	const found: Card = {
		title: details?.title?.content,
		description: details?.subtitle?.content,
		url: link?.url,
		domain: link?.vanity,
	};
	const kept = Object.fromEntries(Object.entries(found).filter(([, v]) => v));
	const media = (Object.values(parsed.media_entities ?? {}) as Json[]).map(mediaOf).filter((m) => m !== undefined);
	return { card: kept.title ? kept : undefined, media };
};

const cardOf = (card: Json, expand: (url: string) => string): Card | undefined => {
	const values = bindings(card);
	const found: Card = {
		title: values.get("title"),
		description: values.get("description"),
		url: values.has("card_url") ? expand(values.get("card_url") as string) : undefined,
		domain: values.get("domain") ?? values.get("vanity_url"),
	};
	const kept = Object.fromEntries(Object.entries(found).filter(([, v]) => v));
	return kept.title || kept.description ? kept : undefined;
};

export const tweet = (result: Json): Tweet | undefined => {
	const t = result?.__typename === "TweetWithVisibilityResults" ? result.tweet : result;
	if (!t?.rest_id) {
		return undefined;
	}
	const author = user(t.core?.user_results?.result);
	const retweeted = t.legacy?.retweeted_status_result?.result;
	const quoted = t.quoted_status_result?.result;
	const note = t.note_tweet?.note_tweet_results?.result;
	// A long post's note may lack a link the post itself carries, such as its card's (seen 2026-12-06).
	const urls = ([...(note?.entity_set?.urls ?? []), ...(t.legacy?.entities?.urls ?? [])] as Json[])
		.filter((u) => u.expanded_url)
		.filter((u, i, all) => all.findIndex((o) => o.url === u.url) === i);
	const expand = (url: string) => urls.find((u) => u.url === url)?.expanded_url ?? url;
	const unified = unifiedOf(t.card);
	// A repost repeats the original's media, which retweetOf already carries.
	const own = retweeted ? [] : ((t.legacy?.extended_entities?.media ?? []) as Json[]);
	const media = [...own.map(mediaOf).filter((m) => m !== undefined), ...unified.media];
	const card = unified.card ?? cardOf(t.card, expand);
	return {
		id: t.rest_id,
		author: author && { screenName: author.screenName, name: author.name },
		text: note?.text ?? t.legacy?.full_text ?? "",
		createdAt: t.legacy?.created_at,
		url: `https://x.com/${author?.screenName ?? "i"}/status/${t.rest_id}`,
		...(media.length ? { media } : {}),
		...(card ? { card } : {}),
		...(urls.length ? { links: urls.map((u) => u.expanded_url as string) } : {}),
		...(retweeted ? { retweetOf: tweet(retweeted) } : {}),
		...(quoted ? { quoted: tweet(quoted) } : {}),
	};
};

export const list = (value: Json) => {
	if (!value?.id_str) {
		return undefined;
	}
	return {
		id: value.id_str as string,
		name: value.name as string,
		description: (value.description ?? "") as string,
		private: value.mode === "Private",
		memberCount: value.member_count as number | undefined,
		subscriberCount: value.subscriber_count as number | undefined,
		owner: user(value.user_results?.result)?.screenName,
	};
};

const compact = <T>(values: (T | undefined)[]) => values.filter((value): value is T => value !== undefined);

export const tweetPage = (response: Json): Page<Tweet> => {
	const { contents, cursor } = timelineItems(response);
	return { items: compact(contents.map((c) => tweet(c.itemContent.tweet_results?.result))), cursor };
};

// A TweetDetail answer: the posts above the focal one (oldest first), the focal post, and its replies. X adds
// related posts, ads and cursors around them; they are not part of the conversation. A focal post that was
// deleted comes as a tombstone, which `tweet` reads as no post.
export const conversation = (response: Json, focalId: string) => {
	const thread: Tweet[] = [];
	const replies: Tweet[] = [];
	let focal: Tweet | undefined;
	for (const { itemContent, entryId } of timelineItems(response).contents) {
		const found = tweet(itemContent.tweet_results?.result);
		if (!found) {
			continue;
		}
		if (entryId.startsWith("conversationthread-")) {
			replies.push(found);
		} else if (entryId.startsWith("tweet-")) {
			if (found.id === focalId) {
				focal = found;
			} else if (!focal) {
				thread.push(found);
			}
		}
	}
	if (!focal) {
		throw new XCliError("not_found", `No post ${focalId}`);
	}
	return { tweet: focal, thread, replies };
};

export const userPage = (response: Json): Page<NonNullable<ReturnType<typeof user>>> => {
	const { contents, cursor } = timelineItems(response);
	return { items: compact(contents.map((c) => user(c.itemContent.user_results?.result))), cursor };
};

export const listPage = (response: Json): Page<NonNullable<ReturnType<typeof list>>> => {
	const { contents, cursor } = timelineItems(response);
	const seen = new Set<string>();
	// X adds suggested lists in a "list-to-follow" module (seen 2026-11-26); they are not his.
	const items = compact(
		contents.filter((c) => !c.entryId.startsWith("list-to-follow")).map((c) => list(c.itemContent.list)),
	).filter((l) => !seen.has(l.id) && seen.add(l.id));
	return { items, cursor };
};

export const folderPage = (response: Json): Page<{ id: string; name: string }> => {
	const slice = response?.data?.viewer?.user_results?.result?.bookmark_collections_slice;
	const items = (slice?.items ?? []).map((item: Json) => ({ id: String(item.id), name: String(item.name) }));
	return { items, cursor: slice?.slice_info?.next_cursor };
};
