import type { BodyInit } from "bun";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { fetchExaTools } from "@oh-my-pi/pi-coding-agent/exa/mcp-client";
import { callMCP } from "@oh-my-pi/pi-coding-agent/mcp/json-rpc";
import { asGlobalFetch } from "./helpers/fetch-mock";

interface PostedJsonRpcRequest {
	id: string | number;
	method: string;
}
const parseRequest = (body: BodyInit | null | undefined): PostedJsonRpcRequest => JSON.parse(String(body));
const url = "https://mcp.example.test";
const notification = '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}';
const reply = (id: string | number, result: object) => ({ jsonrpc: "2.0" as const, id, result });

function mockMcpFetch(createResponse: (request: PostedJsonRpcRequest) => Response): void {
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((_input, init) => createResponse(parseRequest(init?.body))),
	);
}

function sseResponse(data: BodyInit | null): Response {
	return new Response(data, { headers: { "Content-Type": "text/event-stream" } });
}

const sseFrames = (...blocks: string[]) => sseResponse(`${blocks.map(block => `data:${block}`).join("\n\n")}\n\n`);

describe("callMCP", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(["single SSE", "multiline SSE", "JSON"] as const)("reads the matching result over %s", async format => {
		const result = { tools: ["matched"] };
		mockMcpFetch(({ id }) => {
			const payload = reply(id, result);
			if (format === "JSON") return Response.json(payload);
			if (format === "multiline SSE") {
				return sseResponse(
					JSON.stringify(payload, null, 2)
						.split("\n")
						.map(line => `data: ${line}`)
						.join("\n") + "\n\n",
				);
			}
			const request = '{"jsonrpc":"2.0","id":"server-request","method":"sampling/createMessage","params":{}}';
			return sseFrames(notification, request, JSON.stringify(payload));
		});
		await expect(callMCP(url, "tools/list")).resolves.toEqual(reply(expect.any(String), result));
	});

	it.each([
		[
			"unmatched response ID",
			() => JSON.stringify(reply("different-request", {})),
			"MCP response ID did not match request ID",
		],
		["missing result or error", () => notification, "MCP response did not include a result or error"],
		[
			"malformed message",
			({ id }: PostedJsonRpcRequest) => JSON.stringify({ jsonrpc: "2.0", id }),
			"Malformed JSON-RPC response",
		],
	] as const)("rejects %s", async (_name, data, error) => {
		mockMcpFetch(request => sseFrames(data(request)));
		await expect(callMCP(url, "tools/list")).rejects.toThrow(error);
	});

	it("does not silently skip non-JSON data", async () => {
		mockMcpFetch(() => sseFrames("ping"));
		await expect(callMCP(url, "tools/list")).rejects.toBeInstanceOf(SyntaxError);
	});

	it("preserves caller cancellation while reading a live SSE response", async () => {
		const reading = Promise.withResolvers<void>();
		const blocked = Promise.withResolvers<void>();
		const stream = new ReadableStream<Uint8Array>(
			{
				pull() {
					reading.resolve();
					return blocked.promise;
				},
				cancel() {
					blocked.resolve();
				},
			},
			{ highWaterMark: 0 },
		);
		mockMcpFetch(() => sseResponse(stream));
		const controller = new AbortController();

		const pending = callMCP("https://mcp.example.test", "tools/list", undefined, {
			signal: controller.signal,
		});
		await reading.promise;
		controller.abort();

		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	});

	it("uses injected fetch, merges custom headers, and forwards the caller signal", async () => {
		const signal = AbortSignal.timeout(1_000);
		let capturedUrl: string | undefined;
		let capturedRequest: RequestInit | undefined;
		const fetchMock: FetchImpl = async (url, init) => {
			capturedUrl = url.toString();
			capturedRequest = init;
			return new Response(JSON.stringify({ jsonrpc: "2.0", id: parseRequest(init?.body).id, result: { ok: true } }));
		};

		const response = await callMCP(
			"http://127.0.0.1:1/mcp",
			"tools/call",
			{ name: "web_search" },
			{ fetch: fetchMock, headers: { "User-Agent": "omp/test" }, signal },
		);

		expect(capturedUrl).toBe("http://127.0.0.1:1/mcp");
		expect(capturedRequest?.headers).toEqual({
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"User-Agent": "omp/test",
		});
		expect(capturedRequest?.signal).toBe(signal);
		expect(response.result).toEqual({ ok: true });
	});

	it("redacts credential-shaped HTTP error text while preserving connection diagnostics", async () => {
		const requestUrl = "https://alice:secret-password@mcp.example.test/mcp?apiKey=query-secret&keep=1";
		const original = new Error(
			`fetch failed: ECONNREFUSED ${requestUrl} Authorization: Bearer opaque-bearer-secret access_token=opaque-token-secret`,
		);
		const fetchMock: FetchImpl = async () => {
			throw original;
		};

		const thrown = await callMCP(requestUrl, "tools/list", undefined, { fetch: fetchMock }).catch(
			(error: unknown) => error,
		);
		expect(thrown).toBe(original);
		const message = (thrown as Error).message;
		expect(message).toContain("ECONNREFUSED");
		expect(message).toContain("mcp.example.test/mcp");
		expect(message).toContain("keep=1");
		expect(message).toContain("Bearer <redacted>");
		expect(message).toContain("access_token=<redacted>");
		for (const secret of ["secret-password", "query-secret", "opaque-bearer-secret", "opaque-token-secret"]) {
			expect(message).not.toContain(secret);
		}
	});

	it("redacts credentials in generic response-body and parse diagnostics", async () => {
		const log = vi.spyOn(logger, "error").mockImplementation(() => {});
		const requestUrl = "https://alice:secret-password@mcp.example.test/mcp?apiKey=query-secret&keep=1";
		const body = `upstream failed ${requestUrl} Authorization: Bearer opaque-bearer-secret access_token=opaque-token-secret`;
		const fetchMock: FetchImpl = async () => new Response(body);

		await expect(callMCP(requestUrl, "tools/list", undefined, { fetch: fetchMock })).rejects.toBeInstanceOf(
			SyntaxError,
		);

		const diagnostic = log.mock.calls.find(([message]) => message === "Failed to parse MCP response");
		expect(diagnostic).toBeDefined();
		const rendered = JSON.stringify(diagnostic);
		expect(rendered).toContain("upstream failed");
		expect(rendered).toContain("keep=1");
		expect(rendered).toContain("Bearer <redacted>");
		expect(rendered).toContain("access_token=<redacted>");
		for (const secret of ["secret-password", "query-secret", "opaque-bearer-secret", "opaque-token-secret"]) {
			expect(rendered).not.toContain(secret);
		}
	});

	it("preserves AbortError identity and text", async () => {
		const abort = new DOMException("caller cancelled Bearer opaque-bearer-secret", "AbortError");
		const fetchMock: FetchImpl = async () => {
			throw abort;
		};

		const thrown = await callMCP(url, "tools/list", undefined, { fetch: fetchMock }).catch((error: unknown) => error);
		expect(thrown).toBe(abort);
		expect(thrown).toMatchObject({ name: "AbortError", message: "caller cancelled Bearer opaque-bearer-secret" });
	});

	it("lets callers classify HTTP errors using the response body", async () => {
		const fetchMock: FetchImpl = async () => new Response("rate limited", { status: 429 });

		await expect(
			callMCP(
				"http://127.0.0.1:1/mcp",
				"tools/call",
				{},
				{
					fetch: fetchMock,
					onHttpError: (response, body) => new Error(`classified ${response.status}: ${body}`),
				},
			),
		).rejects.toThrow("classified 429: rate limited");
	});

	it("lets callers classify malformed MCP responses", async () => {
		const fetchMock: FetchImpl = async () => new Response("not a JSON-RPC response");

		await expect(
			callMCP(
				"http://127.0.0.1:1/mcp",
				"tools/call",
				{},
				{
					fetch: fetchMock,
					onParseError: error =>
						new Error(`invalid MCP payload: ${error instanceof Error ? error.name : "unknown"}`),
				},
			),
		).rejects.toThrow("invalid MCP payload: SyntaxError");
	});

	it("discovers Exa tools without descriptions after a notification", async () => {
		const tool = { name: "web_search_exa", inputSchema: { type: "object" } };
		mockMcpFetch(({ id }) => sseFrames(notification, JSON.stringify(reply(id, { tools: [tool] }))));
		await expect(fetchExaTools(null, ["web_search_exa"])).resolves.toEqual([tool]);
	});
});
