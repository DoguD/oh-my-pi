import type { FetchImpl, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { isRecord, sleepLong, USER_AGENT } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import {
	emptyUsage,
	errorMessage,
	ImageApiError,
	imageBaseUrl,
	imageFromUrl,
	modelHeaders,
	sniffBase64ImageMimeType,
	toDataUrl,
} from "./shared";
import type { GeneratedImage, ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

const FAL_INITIAL_POLL_MS = 500;
const FAL_POLL_STEP_MS = 250;
const FAL_MAX_POLL_MS = 1_500;
const FAL_RESULT_IN_PROGRESS_MAX_RETRIES = 3;
const FAL_CANCEL_TIMEOUT_MS = 3_000;

/** Curated text-to-image → edit sibling routes verified against fal's catalog. */
const FAL_EDIT_ENDPOINT_MAP: Readonly<Record<string, string>> = {
	"google/nano-banana-3": "google/nano-banana-3/edit",
	"google/nano-banana-2.1": "google/nano-banana-2.1/edit",
	"fal-ai/nano-banana-pro": "fal-ai/nano-banana-pro/edit",
	"fal-ai/nano-banana-2": "fal-ai/nano-banana-2/edit",
	"fal-ai/nano-banana": "fal-ai/nano-banana/edit",
	"blackforestlabs/flux-3.1/text-to-image": "blackforestlabs/flux-3.1/edit-image",
	"blackforestlabs/flux-3/text-to-image": "blackforestlabs/flux-3/edit-image",
	"blackforestlabs/flux-3/klein/text-to-image": "blackforestlabs/flux-3/klein/edit-image",
	"fal-ai/flux-2-pro": "fal-ai/flux-2-pro/edit",
	"fal-ai/flux/dev": "fal-ai/flux/dev/image-to-image",
	"bytedance/seedream/v5.5/text-to-image": "bytedance/seedream/v5.5/edit",
	"bytedance/seedream/v5/pro/text-to-image": "bytedance/seedream/v5/pro/edit",
	"fal-ai/bytedance/seedream/v4.5/text-to-image": "fal-ai/bytedance/seedream/v4.5/edit",
	"fal-ai/bytedance/seedream/v4/text-to-image": "fal-ai/bytedance/seedream/v4/edit",
	"meta/muse-image-2": "meta/muse-image-2/edit",
	"meta/muse-image/text-to-image": "meta/muse-image/edit",
	"openai/gpt-image-2": "openai/gpt-image-2/edit",
	"openai/gpt-image-2.6/sunburst/text-to-image": "openai/gpt-image-2.6/sunburst/edit",
	"openai/gpt-image-2.6/flare/text-to-image": "openai/gpt-image-2.6/flare/edit",
	"openai/gpt-image-2.5/sunburst/text-to-image": "openai/gpt-image-2.5/sunburst/edit",
	"openai/gpt-image-2.5/flare/text-to-image": "openai/gpt-image-2.5/flare/edit",
};

const FAL_EDIT_NATIVE_ENDPOINTS: Readonly<Record<string, true>> = {
	"fal-ai/flux-pro/kontext": true,
	"fal-ai/flux-pro/kontext/max": true,
};

const IMAGE_SIZE_TO_ASPECT_RATIO: Readonly<Record<string, string>> = {
	"1024x1024": "1:1",
	"1536x1024": "3:2",
	"1024x1536": "2:3",
};

const ASPECT_RATIO_TO_FAL_IMAGE_SIZE: Readonly<Record<string, string | { width: number; height: number }>> = {
	"1:1": "square_hd",
	"3:4": "portrait_4_3",
	"4:3": "landscape_4_3",
	"9:16": "portrait_16_9",
	"16:9": "landscape_16_9",
	"2:3": { width: 1024, height: 1536 },
	"3:2": { width: 1536, height: 1024 },
};

const DATA_URL_RE = /^data:([^;,]+);base64,(.+)$/i;

/** Optional tuning hooks for the fal Queue API transport (primarily for deterministic unit tests). */
export interface FalImageTransportConfig {
	pollIntervalMs?: number;
}

/** Resolve the fal endpoint id for a generation or edit request. */
export function resolveFalEndpointId(modelId: string, hasInputImages: boolean): string {
	if (!hasInputImages) return modelId;
	if (
		modelId.endsWith("/edit") ||
		modelId.endsWith("/edit-image") ||
		modelId.endsWith("/image-to-image") ||
		FAL_EDIT_NATIVE_ENDPOINTS[modelId] === true
	) {
		return modelId;
	}
	return FAL_EDIT_ENDPOINT_MAP[modelId] ?? modelId;
}

function parseDimensions(imageSize?: string): { width: number; height: number } | undefined {
	if (!imageSize) return undefined;
	const match = /^(\d+)x(\d+)$/i.exec(imageSize.trim());
	if (!match) return undefined;
	const width = Number(match[1]);
	const height = Number(match[2]);
	if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
		return undefined;
	}
	return { width, height };
}

const NANO_BANANA_RE = /(?:^|\/)nano-banana(?:[-/]|$)/i;
const FLUX_3_RE = /(?:^|\/)flux-3(?:\.\d+)?(?:\/|$)/i;
const GROK_IMAGINE_RE = /(?:^|\/)grok-imagine-image(?:\/|$)/i;

function buildFalRequestBodyWithDataUrls(
	endpointId: string,
	request: ImageGenerationRequest,
	dataUrls: readonly string[],
): Record<string, unknown> {
	const body: Record<string, unknown> = {
		prompt: request.prompt,
	};

	if (request.count !== undefined && request.count !== 1) {
		body.num_images = request.count;
	}

	const isNanoBanana = NANO_BANANA_RE.test(endpointId);
	const isFlux3 = FLUX_3_RE.test(endpointId);
	const isGrokImagine = GROK_IMAGINE_RE.test(endpointId);
	const isKontext = endpointId === "fal-ai/flux-pro/kontext" || endpointId.startsWith("fal-ai/flux-pro/kontext/");

	const normalizedImageSize = request.imageSize?.trim();
	const dimensions = parseDimensions(normalizedImageSize);

	if (isNanoBanana || isFlux3 || isGrokImagine || isKontext) {
		const aspectRatio =
			request.aspectRatio ?? (normalizedImageSize ? IMAGE_SIZE_TO_ASPECT_RATIO[normalizedImageSize] : undefined);
		if (aspectRatio) {
			body.aspect_ratio = aspectRatio;
		}
		if (normalizedImageSize === "1536x1024" || normalizedImageSize === "1024x1536") {
			if (isNanoBanana) {
				body.resolution = "2K";
			} else if (isFlux3 || isGrokImagine) {
				body.resolution = "2k";
			}
		}
	} else if (dimensions) {
		body.image_size = dimensions;
	} else if (request.aspectRatio) {
		const mapped = ASPECT_RATIO_TO_FAL_IMAGE_SIZE[request.aspectRatio];
		if (mapped !== undefined) {
			body.image_size = mapped;
		}
	}

	if (dataUrls.length > 0) {
		if (endpointId.endsWith("/image-to-image") || isKontext) {
			if (dataUrls.length > 1) {
				throw new AIError.ValidationError(
					`fal endpoint ${endpointId} accepts at most 1 reference image; got ${dataUrls.length}`,
				);
			}
			body.image_url = dataUrls[0];
		} else {
			body.image_urls = [...dataUrls];
		}
	}

	return body;
}

/** Build the JSON body sent to a fal image generation or edit endpoint. */
export function buildFalRequestBody(endpointId: string, request: ImageGenerationRequest): Record<string, unknown> {
	const dataUrls = (request.inputImages ?? []).map(toDataUrl);
	return buildFalRequestBodyWithDataUrls(endpointId, request, dataUrls);
}

function isAllowedFalQueueUrl(candidate: string, baseUrl: string): boolean {
	try {
		const parsed = new URL(candidate);
		const base = new URL(baseUrl);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
		if (parsed.origin === base.origin) return true;
		const host = parsed.hostname.toLowerCase();
		return host === "queue.fal.run" || host === "fal.run" || host.endsWith(".fal.run");
	} catch {
		return false;
	}
}

function readFiniteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseFalUsage(value: unknown): Usage {
	if (!isRecord(value)) return emptyUsage();
	const input = readFiniteNumber(value.input_tokens);
	const outputTokens = readFiniteNumber(value.output_tokens);
	const output =
		outputTokens > 0
			? outputTokens
			: readFiniteNumber(value.output_image_tokens) + readFiniteNumber(value.output_text_tokens);
	const cost = readFiniteNumber(value.cost);
	return emptyUsage(input, output, cost);
}

async function decodeFalImageItem(
	item: unknown,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
): Promise<GeneratedImage | null> {
	if (!isRecord(item) || typeof item.url !== "string" || item.url.length === 0) {
		return null;
	}

	let decoded: GeneratedImage;
	if (item.url.startsWith("data:")) {
		const match = DATA_URL_RE.exec(item.url);
		if (!match) {
			throw new AIError.ProviderResponseError("fal image response contained malformed data URL", {
				kind: "envelope",
			});
		}
		const declaredMime = match[1].trim().toLowerCase();
		const data = match[2];
		const mimeType = declaredMime.startsWith("image/")
			? declaredMime
			: (sniffBase64ImageMimeType(data) ?? "image/png");
		decoded = { data, mimeType };
	} else {
		decoded = await imageFromUrl(item.url, fetchImpl, signal);
	}

	const width = typeof item.width === "number" && Number.isSafeInteger(item.width) && item.width > 0 ? item.width : 0;
	const height =
		typeof item.height === "number" && Number.isSafeInteger(item.height) && item.height > 0 ? item.height : 0;
	if (width > 0 && height > 0) {
		decoded.size = `${width}x${height}`;
	}
	return decoded;
}

async function decodeFalOutput(
	payload: unknown,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
): Promise<ImageGenerationResult> {
	if (!isRecord(payload)) {
		throw new AIError.ProviderResponseError("fal image response returned non-object payload", {
			kind: "envelope",
		});
	}
	const rawItems = Array.isArray(payload.images) ? payload.images : isRecord(payload.image) ? [payload.image] : null;
	if (rawItems === null) {
		throw new AIError.ProviderResponseError("fal image response missing images array", {
			kind: "envelope",
		});
	}

	const images: GeneratedImage[] = [];
	for (const rawItem of rawItems) {
		const image = await decodeFalImageItem(rawItem, fetchImpl, signal);
		if (image) images.push(image);
	}

	const text =
		typeof payload.description === "string" && payload.description.trim().length > 0
			? payload.description.trim()
			: undefined;
	const usage = parseFalUsage(payload.usage);
	return { images, ...(text ? { text } : undefined), usage };
}

async function cancelFalQueueRequest(
	cancelUrl: string | undefined,
	headers: Record<string, string>,
	fetchImpl: FetchImpl,
): Promise<void> {
	if (!cancelUrl) return;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FAL_CANCEL_TIMEOUT_MS);
	try {
		await fetchImpl(cancelUrl, {
			method: "PUT",
			headers,
			signal: controller.signal,
		});
	} catch {
		// Best-effort cancellation; swallow network/timeout errors while unwinding abort.
	} finally {
		clearTimeout(timer);
	}
}

async function parseJsonOrThrow(model: Model, response: Response): Promise<unknown> {
	const text = await response.text();
	if (!response.ok) {
		throw new ImageApiError(
			`${model.provider}/${model.id} image request failed (${response.status}): ${errorMessage(text)}`,
			response.status,
			{
				headers: response.headers,
			},
		);
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new AIError.ProviderResponseError(`${model.provider}/${model.id} image request returned non-JSON body`, {
			kind: "envelope",
		});
	}
}

function nextPollDelay(attempt: number, config?: FalImageTransportConfig): number {
	if (config?.pollIntervalMs !== undefined) {
		return Math.max(0, config.pollIntervalMs);
	}
	return Math.min(FAL_INITIAL_POLL_MS + attempt * FAL_POLL_STEP_MS, FAL_MAX_POLL_MS);
}

async function pollFalStatus(options: {
	model: Model;
	statusUrl: string;
	cancelUrl?: string;
	headers: Record<string, string>;
	fetchImpl: FetchImpl;
	signal?: AbortSignal;
	config?: FalImageTransportConfig;
}): Promise<void> {
	const { model, statusUrl, cancelUrl, headers, fetchImpl, signal, config } = options;
	let attempt = 0;
	while (true) {
		if (signal?.aborted) {
			await cancelFalQueueRequest(cancelUrl, headers, fetchImpl);
			signal.throwIfAborted();
		}

		let response: Response;
		try {
			response = await fetchImpl(statusUrl, {
				method: "GET",
				headers,
				signal,
			});
		} catch (error) {
			if (signal?.aborted) {
				await cancelFalQueueRequest(cancelUrl, headers, fetchImpl);
			}
			throw error;
		}

		if (response.status !== 200 && response.status !== 202) {
			const text = await response.text();
			throw new ImageApiError(
				`${model.provider}/${model.id} queue status failed (${response.status}): ${errorMessage(text)}`,
				response.status,
				{ headers: response.headers },
			);
		}

		const payload = await parseJsonOrThrow(model, response);
		const status = isRecord(payload) && typeof payload.status === "string" ? payload.status : undefined;
		if (status === "COMPLETED") return;
		if (status !== "IN_QUEUE" && status !== "IN_PROGRESS") {
			throw new AIError.ProviderResponseError(
				`${model.provider}/${model.id} returned unexpected queue status: ${status ?? "missing"}`,
				{ kind: "envelope" },
			);
		}

		const delayMs = nextPollDelay(attempt, config);
		attempt += 1;
		if (delayMs > 0) {
			try {
				await sleepLong(delayMs, signal);
			} catch (error) {
				if (signal?.aborted) {
					await cancelFalQueueRequest(cancelUrl, headers, fetchImpl);
				}
				throw error;
			}
		}
	}
}

async function fetchFalResult(options: {
	model: Model;
	statusUrl: string;
	responseUrl: string;
	cancelUrl?: string;
	headers: Record<string, string>;
	fetchImpl: FetchImpl;
	signal?: AbortSignal;
	config?: FalImageTransportConfig;
}): Promise<unknown> {
	const { model, statusUrl, responseUrl, cancelUrl, headers, fetchImpl, signal, config } = options;
	for (let attempt = 0; attempt <= FAL_RESULT_IN_PROGRESS_MAX_RETRIES; attempt++) {
		let response: Response;
		try {
			response = await fetchImpl(responseUrl, {
				method: "GET",
				headers,
				signal,
			});
		} catch (error) {
			if (signal?.aborted) {
				await cancelFalQueueRequest(cancelUrl, headers, fetchImpl);
			}
			throw error;
		}

		const text = await response.text();
		if (response.ok) {
			try {
				return JSON.parse(text);
			} catch {
				throw new AIError.ProviderResponseError(
					`${model.provider}/${model.id} queue result returned non-JSON body`,
					{ kind: "envelope" },
				);
			}
		}

		const detail = errorMessage(text);
		if (
			response.status === 400 &&
			/still in progress/i.test(detail) &&
			attempt < FAL_RESULT_IN_PROGRESS_MAX_RETRIES
		) {
			const delayMs = nextPollDelay(attempt, config);
			if (delayMs > 0) {
				try {
					await sleepLong(delayMs, signal);
				} catch (error) {
					if (signal?.aborted) {
						await cancelFalQueueRequest(cancelUrl, headers, fetchImpl);
					}
					throw error;
				}
			}
			await pollFalStatus({ model, statusUrl, cancelUrl, headers, fetchImpl, signal, config });
			continue;
		}

		throw new ImageApiError(
			`${model.provider}/${model.id} image request failed (${response.status}): ${detail}`,
			response.status,
			{
				headers: response.headers,
			},
		);
	}

	throw new AIError.ProviderResponseError(`${model.provider}/${model.id} queue result remained in progress`, {
		kind: "envelope",
	});
}

/** Generate or edit images through fal's Queue API (`https://queue.fal.run`) or synchronous endpoint (`https://fal.run`). */
export async function generateFalImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
	config?: FalImageTransportConfig,
): Promise<ImageGenerationResult> {
	// Validate every input image before resolving auth or touching the network.
	const dataUrls = (request.inputImages ?? []).map(toDataUrl);
	const endpointId = resolveFalEndpointId(model.requestModelId ?? model.id, dataUrls.length > 0);
	const body = buildFalRequestBodyWithDataUrls(endpointId, request, dataUrls);
	const baseUrl = imageBaseUrl(model);
	const fetchImpl = options.fetch ?? fetch;
	const extraHeaders = await modelHeaders(model, options.signal);

	type SubmitOutcome =
		| { direct: true; payload: unknown }
		| {
				direct: false;
				key: string;
				statusUrl: string;
				responseUrl: string;
				cancelUrl?: string;
		  };

	const submitted = await withAuth<SubmitOutcome>(
		options.apiKey,
		async key => {
			const response = await fetchImpl(`${baseUrl}/${endpointId}`, {
				method: "POST",
				headers: {
					...extraHeaders,
					Authorization: `Key ${key}`,
					"Content-Type": "application/json",
					"User-Agent": USER_AGENT,
				},
				body: JSON.stringify(body),
				signal: options.signal,
			});
			const payload = await parseJsonOrThrow(model, response);
			if (isRecord(payload) && (Array.isArray(payload.images) || isRecord(payload.image))) {
				return { direct: true, payload };
			}
			if (
				!isRecord(payload) ||
				typeof payload.status_url !== "string" ||
				payload.status_url.length === 0 ||
				typeof payload.response_url !== "string" ||
				payload.response_url.length === 0
			) {
				throw new AIError.ProviderResponseError(
					`${model.provider}/${model.id} queue submit response missing status_url/response_url`,
					{ kind: "envelope" },
				);
			}
			if (
				!isAllowedFalQueueUrl(payload.status_url, baseUrl) ||
				!isAllowedFalQueueUrl(payload.response_url, baseUrl)
			) {
				throw new AIError.ProviderResponseError(
					`${model.provider}/${model.id} queue submit returned disallowed callback URL`,
					{ kind: "envelope" },
				);
			}
			const cancelUrl =
				typeof payload.cancel_url === "string" &&
				payload.cancel_url.length > 0 &&
				isAllowedFalQueueUrl(payload.cancel_url, baseUrl)
					? payload.cancel_url
					: undefined;
			return {
				direct: false,
				key,
				statusUrl: payload.status_url,
				responseUrl: payload.response_url,
				cancelUrl,
			};
		},
		{ signal: options.signal },
	);

	if (submitted.direct) {
		return decodeFalOutput(submitted.payload, fetchImpl, options.signal);
	}

	const queueHeaders: Record<string, string> = {
		...extraHeaders,
		Authorization: `Key ${submitted.key}`,
		"User-Agent": USER_AGENT,
	};

	await pollFalStatus({
		model,
		statusUrl: submitted.statusUrl,
		cancelUrl: submitted.cancelUrl,
		headers: queueHeaders,
		fetchImpl,
		signal: options.signal,
		config,
	});

	const resultPayload = await fetchFalResult({
		model,
		statusUrl: submitted.statusUrl,
		responseUrl: submitted.responseUrl,
		cancelUrl: submitted.cancelUrl,
		headers: queueHeaders,
		fetchImpl,
		signal: options.signal,
		config,
	});

	return decodeFalOutput(resultPayload, fetchImpl, options.signal);
}
