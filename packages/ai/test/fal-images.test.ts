import { describe, expect, it } from "bun:test";
import { ProviderHttpError, ProviderResponseError, ValidationError } from "@oh-my-pi/pi-ai/error";
import { buildFalRequestBody, generateFalImage, resolveFalEndpointId } from "@oh-my-pi/pi-ai/images/fal-images";
import { ImageApiError } from "@oh-my-pi/pi-ai/images/shared";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { testModel } from "./helpers/uai7";

const SAMPLE_BYTES = Buffer.from("fal-generated-png-bytes");
const SAMPLE_B64 = SAMPLE_BYTES.toString("base64");
const INPUT_IMAGE = { data: Buffer.from("reference-image").toString("base64"), mimeType: "image/png" };

function falModel(id = "google/nano-banana-3", baseUrl = "https://queue.fal.run") {
	return testModel({
		id,
		name: `fal/${id}`,
		provider: "fal",
		api: "fal-images",
		kind: "image",
		baseUrl,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
	});
}

describe("fal-images transport", () => {
	it("submits to Queue API with Key auth, polls IN_QUEUE -> IN_PROGRESS -> COMPLETED, fetches result, and decodes image + usage", async () => {
		const calls: Array<{ url: string; method: string; auth: string | null; body?: unknown }> = [];
		let statusCount = 0;

		const fetchStub: FetchImpl = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const auth = new Headers(init?.headers).get("authorization");
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, auth, body });

			if (url === "https://queue.fal.run/google/nano-banana-3" && method === "POST") {
				return Response.json({
					request_id: "req-123",
					status_url: "https://queue.fal.run/google/nano-banana-3/requests/req-123/status",
					response_url: "https://queue.fal.run/google/nano-banana-3/requests/req-123",
					cancel_url: "https://queue.fal.run/google/nano-banana-3/requests/req-123/cancel",
				});
			}
			if (url.endsWith("/status")) {
				statusCount += 1;
				if (statusCount === 1) return Response.json({ status: "IN_QUEUE" }, { status: 202 });
				if (statusCount === 2) return Response.json({ status: "IN_PROGRESS" }, { status: 202 });
				return Response.json({ status: "COMPLETED" }, { status: 200 });
			}
			if (url === "https://queue.fal.run/google/nano-banana-3/requests/req-123") {
				return Response.json({
					images: [
						{
							url: "https://v3.fal.media/files/output.png",
							content_type: "image/png",
							width: 1536,
							height: 1024,
						},
					],
					description: "A sunlit lighthouse over rough water.",
					usage: {
						input_tokens: 42,
						output_image_tokens: 1290,
						output_text_tokens: 18,
						cost: 0.04,
					},
				});
			}
			if (url === "https://v3.fal.media/files/output.png") {
				return new Response(SAMPLE_BYTES, { headers: { "content-type": "image/png" } });
			}
			return new Response("not found", { status: 404 });
		};

		const result = await generateFalImage(
			falModel("google/nano-banana-3"),
			{ prompt: "a sunlit lighthouse", imageSize: "1536x1024" },
			{ apiKey: "id:secret", fetch: fetchStub },
			{ pollIntervalMs: 0 },
		);

		expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
			"POST https://queue.fal.run/google/nano-banana-3",
			"GET https://queue.fal.run/google/nano-banana-3/requests/req-123/status",
			"GET https://queue.fal.run/google/nano-banana-3/requests/req-123/status",
			"GET https://queue.fal.run/google/nano-banana-3/requests/req-123/status",
			"GET https://queue.fal.run/google/nano-banana-3/requests/req-123",
			"GET https://v3.fal.media/files/output.png",
		]);
		expect(calls.slice(0, 5).every(c => c.auth === "Key id:secret")).toBe(true);
		expect(calls[0]?.body).toEqual({
			prompt: "a sunlit lighthouse",
			aspect_ratio: "3:2",
			resolution: "2K",
		});
		expect(result).toEqual({
			images: [{ data: SAMPLE_B64, mimeType: "image/png", size: "1536x1024" }],
			text: "A sunlit lighthouse over rough water.",
			usage: {
				input: 42,
				output: 1308,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1350,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.04 },
			},
		});
	});

	it("decodes direct synchronous fal.run responses with inline data URLs without status polling", async () => {
		const calls: string[] = [];
		const result = await generateFalImage(
			falModel("fal-ai/flux-2-pro", "https://fal.run"),
			{ prompt: "minimalist chair", aspectRatio: "16:9" },
			{
				apiKey: "sync-key",
				fetch: async input => {
					calls.push(String(input));
					return Response.json({
						images: [{ url: `data:image/webp;base64,${SAMPLE_B64}`, width: 1344, height: 768 }],
					});
				},
			},
		);

		expect(calls).toEqual(["https://fal.run/fal-ai/flux-2-pro"]);
		expect(result.images).toEqual([{ data: SAMPLE_B64, mimeType: "image/webp", size: "1344x768" }]);
	});

	it("routes text-to-image models to edit sibling endpoints and enforces single-image limits on image-to-image routes", async () => {
		expect(resolveFalEndpointId("google/nano-banana-3", false)).toBe("google/nano-banana-3");
		expect(resolveFalEndpointId("google/nano-banana-3", true)).toBe("google/nano-banana-3/edit");
		expect(resolveFalEndpointId("google/nano-banana-3/edit", true)).toBe("google/nano-banana-3/edit");
		expect(resolveFalEndpointId("blackforestlabs/flux-3.1/text-to-image", true)).toBe(
			"blackforestlabs/flux-3.1/edit-image",
		);
		expect(resolveFalEndpointId("fal-ai/flux/dev", true)).toBe("fal-ai/flux/dev/image-to-image");
		expect(resolveFalEndpointId("fal-ai/flux-pro/kontext", true)).toBe("fal-ai/flux-pro/kontext");
		expect(resolveFalEndpointId("custom/my-app", true)).toBe("custom/my-app");

		const submitted: Array<{ url: string; body: Record<string, unknown> }> = [];
		const directFetch: FetchImpl = async (input, init) => {
			submitted.push({ url: String(input), body: JSON.parse(String(init?.body)) });
			return Response.json({ images: [{ url: `data:image/png;base64,${SAMPLE_B64}` }] });
		};

		await generateFalImage(
			falModel("google/nano-banana-3"),
			{ prompt: "make it snow", inputImages: [INPUT_IMAGE] },
			{ apiKey: "k", fetch: directFetch },
		);
		expect(submitted[0]).toEqual({
			url: "https://queue.fal.run/google/nano-banana-3/edit",
			body: {
				prompt: "make it snow",
				image_urls: [`data:image/png;base64,${INPUT_IMAGE.data}`],
			},
		});

		await generateFalImage(
			falModel("fal-ai/flux/dev"),
			{ prompt: "watercolor style", inputImages: [INPUT_IMAGE] },
			{ apiKey: "k", fetch: directFetch },
		);
		expect(submitted[1]).toEqual({
			url: "https://queue.fal.run/fal-ai/flux/dev/image-to-image",
			body: {
				prompt: "watercolor style",
				image_url: `data:image/png;base64,${INPUT_IMAGE.data}`,
			},
		});

		let fetchCalled = false;
		await expect(
			generateFalImage(
				falModel("fal-ai/flux/dev"),
				{ prompt: "combine", inputImages: [INPUT_IMAGE, INPUT_IMAGE] },
				{
					apiKey: "k",
					fetch: async () => {
						fetchCalled = true;
						return Response.json({ images: [] });
					},
				},
			),
		).rejects.toBeInstanceOf(ValidationError);
		expect(fetchCalled).toBe(false);
	});

	it("shapes aspect_ratio/resolution vs image_size parameters according to endpoint family", () => {
		expect(buildFalRequestBody("google/nano-banana-3", { prompt: "cat", imageSize: "1024x1536", count: 2 })).toEqual({
			prompt: "cat",
			num_images: 2,
			aspect_ratio: "2:3",
			resolution: "2K",
		});

		expect(
			buildFalRequestBody("blackforestlabs/flux-3.1/text-to-image", { prompt: "dog", imageSize: "1536x1024" }),
		).toEqual({
			prompt: "dog",
			aspect_ratio: "3:2",
			resolution: "2k",
		});

		expect(buildFalRequestBody("fal-ai/flux-2-pro", { prompt: "bridge", imageSize: "1536x1024" })).toEqual({
			prompt: "bridge",
			image_size: { width: 1536, height: 1024 },
		});

		expect(buildFalRequestBody("fal-ai/ideogram/v3", { prompt: "poster", aspectRatio: "9:16" })).toEqual({
			prompt: "poster",
			image_size: "portrait_16_9",
		});

		expect(buildFalRequestBody("fal-ai/ideogram/v3", { prompt: "poster", aspectRatio: "3:2" })).toEqual({
			prompt: "poster",
			image_size: { width: 1536, height: 1024 },
		});
	});

	it("surfaces 401/422 Pydantic array detail and 500 errors as ImageApiError (ProviderHttpError)", async () => {
		await expect(
			generateFalImage(
				falModel(),
				{ prompt: "test" },
				{
					apiKey: "bad-key",
					fetch: async () => Response.json({ detail: "Invalid credentials" }, { status: 401 }),
				},
			),
		).rejects.toMatchObject({
			name: "ImageApiError",
			status: 401,
			message: expect.stringContaining("Invalid credentials"),
		});

		let caught: unknown;
		try {
			await generateFalImage(
				falModel(),
				{ prompt: "test" },
				{
					apiKey: "k",
					fetch: async input => {
						const url = String(input);
						if (url === "https://queue.fal.run/google/nano-banana-3") {
							return Response.json({
								status_url: "https://queue.fal.run/google/nano-banana-3/requests/r1/status",
								response_url: "https://queue.fal.run/google/nano-banana-3/requests/r1",
							});
						}
						if (url.endsWith("/status")) return Response.json({ status: "COMPLETED" });
						return Response.json(
							{
								detail: [{ loc: ["body", "aspect_ratio"], msg: "Input should be a valid aspect ratio" }],
							},
							{ status: 422 },
						);
					},
				},
				{ pollIntervalMs: 0 },
			);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ImageApiError);
		expect(caught).toBeInstanceOf(ProviderHttpError);
		expect((caught as ImageApiError).status).toBe(422);
		expect((caught as Error).message).toContain("body.aspect_ratio: Input should be a valid aspect ratio");
	});

	it("rejects queue submit responses with missing or foreign callback URLs", async () => {
		await expect(
			generateFalImage(
				falModel(),
				{ prompt: "test" },
				{
					apiKey: "k",
					fetch: async () =>
						Response.json({
							status_url: "https://evil.example/status",
							response_url: "https://evil.example/result",
						}),
				},
			),
		).rejects.toBeInstanceOf(ProviderResponseError);
	});

	it("fires best-effort PUT cancel_url and rejects when aborted during status polling", async () => {
		const controller = new AbortController();
		const cancelCalls: Array<{ url: string; method: string; auth: string | null }> = [];

		const fetchStub: FetchImpl = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "POST") {
				return Response.json({
					status_url: "https://queue.fal.run/google/nano-banana-3/requests/r-abort/status",
					response_url: "https://queue.fal.run/google/nano-banana-3/requests/r-abort",
					cancel_url: "https://queue.fal.run/google/nano-banana-3/requests/r-abort/cancel",
				});
			}
			if (url.endsWith("/status")) {
				queueMicrotask(() => controller.abort(new Error("user cancelled")));
				return Response.json({ status: "IN_QUEUE" }, { status: 202 });
			}
			if (url.endsWith("/cancel")) {
				cancelCalls.push({ url, method, auth: new Headers(init?.headers).get("authorization") });
				return Response.json({ status: "CANCELLATION_REQUESTED" }, { status: 202 });
			}
			return new Response("not found", { status: 404 });
		};

		await expect(
			generateFalImage(
				falModel(),
				{ prompt: "slow job" },
				{ apiKey: "cancel-key", fetch: fetchStub, signal: controller.signal },
				{ pollIntervalMs: 500 },
			),
		).rejects.toThrow("user cancelled");

		expect(cancelCalls).toEqual([
			{
				url: "https://queue.fal.run/google/nano-banana-3/requests/r-abort/cancel",
				method: "PUT",
				auth: "Key cancel-key",
			},
		]);
	});
});
