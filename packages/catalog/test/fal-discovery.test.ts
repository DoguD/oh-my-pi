import { afterEach, describe, expect, it } from "bun:test";
import { buildModel } from "../src/build";
import { roleDefaultModels } from "../src/compat/behavior";
import { providerEntry } from "../src/compat/providers";
import { FAL_QUEUE_BASE_URL, fetchFalModels, parseFalModelsPage } from "../src/discovery/fal";
import { falModelManagerOptions } from "../src/provider-models/special";
import type { FetchImpl } from "../src/types";

describe("fal catalog discovery", () => {
	const originalFalBaseUrl = Bun.env.FAL_BASE_URL;

	afterEach(() => {
		if (originalFalBaseUrl === undefined) {
			delete Bun.env.FAL_BASE_URL;
		} else {
			Bun.env.FAL_BASE_URL = originalFalBaseUrl;
		}
	});

	it("parses active image cards and pagination cursor from /v1/models", () => {
		const parsed = parseFalModelsPage({
			models: [
				{
					endpoint_id: "google/nano-banana-3",
					metadata: {
						display_name: "Nano Banana 3",
						category: "text-to-image",
						status: "active",
						group: { key: "nano-banana" },
					},
				},
				{
					endpoint_id: "fal-ai/old-deprecated",
					metadata: { display_name: "Deprecated", category: "text-to-image", status: "deprecated" },
				},
				{
					endpoint_id: "fal-ai/video-only",
					metadata: { display_name: "Video", category: "text-to-video", status: "active" },
				},
				{
					endpoint_id: "fal-ai/fallback-name",
					metadata: { category: "image-to-image" },
				},
			],
			has_more: true,
			next_cursor: "cursor-page-2",
		});

		expect(parsed).toEqual({
			cards: [
				{
					endpointId: "google/nano-banana-3",
					displayName: "Nano Banana 3",
					category: "text-to-image",
					groupKey: "nano-banana",
				},
				{
					endpointId: "fal-ai/fallback-name",
					displayName: "fal-ai/fallback-name",
					category: "image-to-image",
				},
			],
			nextCursor: "cursor-page-2",
		});
		expect(parseFalModelsPage({ data: [] })).toBeNull();
	});

	it("paginates text-to-image, filters utility image-to-image rows, deduplicates, and sends Key auth only when given", async () => {
		const calls: Array<{ url: string; auth: string | null }> = [];
		const mockFetch: FetchImpl = async (input, init) => {
			const url = String(input);
			const auth = new Headers(init?.headers).get("authorization");
			calls.push({ url, auth });
			const parsed = new URL(url);
			const category = parsed.searchParams.get("category");
			const cursor = parsed.searchParams.get("cursor");

			if (category === "text-to-image" && !cursor) {
				return Response.json({
					models: [
						{
							endpoint_id: "google/nano-banana-3",
							metadata: { display_name: "Nano Banana 3", category: "text-to-image", status: "active" },
						},
					],
					has_more: true,
					next_cursor: "p2",
				});
			}
			if (category === "text-to-image" && cursor === "p2") {
				return Response.json({
					models: [
						{
							endpoint_id: "fal-ai/flux-2-pro",
							metadata: { display_name: "FLUX.2 Pro", category: "text-to-image", status: "active" },
						},
					],
					has_more: false,
				});
			}
			if (category === "image-to-image") {
				return Response.json({
					models: [
						{
							endpoint_id: "google/nano-banana-3",
							metadata: { display_name: "Duplicate", category: "image-to-image", status: "active" },
						},
						{
							endpoint_id: "google/nano-banana-3/edit",
							metadata: { display_name: "Nano Banana 3 Edit", category: "image-to-image", status: "active" },
						},
						{
							endpoint_id: "fal-ai/birefnet/v2",
							metadata: { display_name: "BiRefNet", category: "image-to-image", status: "active" },
						},
						{
							endpoint_id: "fal-ai/esrgan",
							metadata: { display_name: "ESRGAN", category: "image-to-image", status: "active" },
						},
						{
							endpoint_id: "fal-ai/sam-3/image",
							metadata: { display_name: "SAM 3", category: "image-to-image", status: "active" },
						},
						{
							endpoint_id: "fal-ai/ffmpeg-api/extract-frame",
							metadata: { display_name: "Extract Frame", category: "image-to-image", status: "active" },
						},
					],
					has_more: false,
				});
			}
			return new Response("not found", { status: 404 });
		};

		const unauthenticated = await fetchFalModels({ fetch: mockFetch, apiBaseUrl: "https://api.fal.test" });
		expect(unauthenticated?.map(m => [m.id, m.name, m.api, m.kind])).toEqual([
			["google/nano-banana-3", "Nano Banana 3", "fal-images", "image"],
			["fal-ai/flux-2-pro", "FLUX.2 Pro", "fal-images", "image"],
			["google/nano-banana-3/edit", "Nano Banana 3 Edit", "fal-images", "image"],
		]);
		expect(calls.every(call => call.auth === null)).toBe(true);

		calls.length = 0;
		await fetchFalModels({ fetch: mockFetch, apiBaseUrl: "https://api.fal.test", apiKey: "fal-id:secret" });
		expect(calls.every(call => call.auth === "Key fal-id:secret")).toBe(true);
	});

	it("returns null on primary page-1 HTTP or envelope failure", async () => {
		const failedHttp = await fetchFalModels({
			fetch: async () => new Response("upstream down", { status: 503 }),
		});
		expect(failedHttp).toBeNull();

		const failedEnvelope = await fetchFalModels({
			fetch: async () => Response.json({ unexpected: true }),
		});
		expect(failedEnvelope).toBeNull();
	});

	it("merges discovered rows with curated seeds, honors FAL_BASE_URL, and builds fal-images models", async () => {
		Bun.env.FAL_BASE_URL = "https://custom.fal.example/";
		const options = falModelManagerOptions({
			apiBaseUrl: "https://api.fal.test",
			fetch: async input => {
				const url = new URL(String(input));
				if (url.searchParams.get("category") === "text-to-image") {
					return Response.json({
						models: [
							{
								endpoint_id: "vendor/brand-new-image",
								metadata: { display_name: "Brand New Image", category: "text-to-image", status: "active" },
							},
						],
						has_more: false,
					});
				}
				return Response.json({ models: [], has_more: false });
			},
		});

		expect(options.dynamicModelsAuthoritative).toBeUndefined();
		expect(options.cacheProviderId).not.toBe("fal");
		expect(options.staticModels?.every(model => model.baseUrl === "https://custom.fal.example")).toBe(true);

		const merged = await options.fetchDynamicModels?.();
		expect(merged).not.toBeNull();
		const ids = new Set(merged?.map(model => model.id));
		expect(ids.has("vendor/brand-new-image")).toBe(true);
		expect(ids.has("google/nano-banana-3")).toBe(true);

		const built = buildModel(merged!.find(model => model.id === "vendor/brand-new-image")!);
		expect(built.api).toBe("fal-images");
		expect(built.kind).toBe("image");
		expect(built.baseUrl).toBe("https://custom.fal.example");

		delete Bun.env.FAL_BASE_URL;
		const defaultOptions = falModelManagerOptions();
		expect(defaultOptions.cacheProviderId).toBe("fal");
		expect(defaultOptions.staticModels?.[0]?.baseUrl).toBe(FAL_QUEUE_BASE_URL);
	});

	it("compiles KDL provider metadata and registers fal in default image role chain", () => {
		const entry = providerEntry("fal");
		expect(entry).toBeDefined();
		expect(entry?.envVars).toEqual(["FAL_KEY"]);
		expect(entry?.kindApis?.image).toBe("fal-images");
		expect(entry?.automaticDefault).toBe(false);
		expect(entry?.allowUnauthenticated).toBe(true);
		expect(roleDefaultModels().image).toContain("fal/google/nano-banana-3");
	});
});
