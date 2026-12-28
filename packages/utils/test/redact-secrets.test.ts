import { describe, expect, it } from "bun:test";
import { redactSecrets } from "@oh-my-pi/pi-utils/redact-secrets";

describe("redactSecrets", () => {
	it("strips bearer tokens from error text", () => {
		const out = redactSecrets("request died: Authorization: Bearer abcdef1234567890abcdef");
		expect(out).not.toContain("abcdef1234567890");
		expect(out).toContain("Bearer <redacted>");
	});

	it("redacts credential-bearing URL query params, keeps benign ones", () => {
		const out = redactSecrets("failed https://api.example.test/mcp?apiKey=SECRET123&limit=10");
		expect(out).not.toContain("SECRET123");
		expect(out).toContain("apiKey=<redacted>");
		expect(out).toContain("limit=10");
	});

	it("redacts URL userinfo", () => {
		const out = redactSecrets("connect https://admin:hunter2@example.test/feed");
		expect(out).not.toContain("hunter2");
		expect(out).toContain("https://<redacted>@example.test/feed");
	});

	it("redacts opaque token assignments without swallowing later query params", () => {
		const out = redactSecrets("failed ?apiKey=SECRET123&limit=10 access_token=opaque-value");
		expect(out).toBe("failed ?apiKey=<redacted>&limit=10 access_token=<redacted>");
	});

	it("redacts sk-/rk- prefixed keys but leaves bare hex", () => {
		const skKey = "sk-" + "q7w9e2r4t6y8u0i1"; // non-hex body, constructed not typed
		const bareHex = "6323c46a8f7693e56a2ad5f8c76403f8"; // probe-verified survives
		const out = redactSecrets(`auth used ${skKey}; backup ${bareHex} kept`);
		expect(out).not.toContain(skKey);
		expect(out).toContain("<redacted>");
		expect(out).toContain(bareHex);
	});

	it("leaves ordinary prose and hex untouched", () => {
		const text = "token estimates done; backup saved 7c9f01d4e2a63b8f5c9014de77a2b6e0";
		expect(redactSecrets(text)).toBe(text);
	});
});
