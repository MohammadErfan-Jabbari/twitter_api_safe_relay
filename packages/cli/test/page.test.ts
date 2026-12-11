import { describe, expect, it } from "vitest";
import { pageStateOf } from "../src/page.ts";

describe("pageStateOf", () => {
	it("treats signed-in /i/decks as the app", () => {
		expect(pageStateOf("https://x.com/i/decks")).toBe("app");
	});

	it("treats the signed-out onboarding redirect from /i/decks and root redirects as logged_out", () => {
		expect(pageStateOf("https://x.com/i/jf/onboarding/web?redirect_after_login=%2Fi%2Fdecks&mode=login")).toBe(
			"logged_out",
		);
		expect(pageStateOf("https://pro.x.com/")).toBe("logged_out");
		expect(pageStateOf("https://x.com/i/flow/login")).toBe("logged_out");
	});

	it("treats account lock, suspension, and challenge pages as challenge", () => {
		for (const url of [
			"https://x.com/account/access",
			"https://x.com/account/locked",
			"https://x.com/account/suspended",
			"https://x.com/i/flow/login_challenge",
			"https://x.com/i/flow/consent_flow",
		]) {
			expect(pageStateOf(url)).toBe("challenge");
		}
	});
});
