import type { FetchImpl, ModelSpec } from "../types";
import { discoveryFetch, isRecord } from "../utils";

/** Default fal Queue API root used by `fal-images` generation requests. */
export const FAL_QUEUE_BASE_URL = "https://queue.fal.run";

/** Public fal Platform API root serving `GET /v1/models`. */
export const FAL_MODELS_API_BASE_URL = "https://api.fal.ai";

const FAL_DISCOVERY_PAGE_LIMIT = 100;
const FAL_DISCOVERY_MAX_PAGES = 2;

/** Utility endpoints under `image-to-image` that are not general image generation/editing models. */
const FAL_UTILITY_ENDPOINT_RE =
	/(?:^|\/)(?:birefnet|rmbg|background\/remove|upscale|esrgan|sam-\d|extract-frame|segment|depth|canny|pose|controlnet-preprocessors)(?:\/|$)/i;

/** Parsed row from fal's `GET /v1/models` catalog response. */
export interface FalModelCard {
	endpointId: string;
	displayName: string;
	category: "text-to-image" | "image-to-image";
	groupKey?: string;
}

/** Credentials and endpoint overrides for fal catalog model discovery. */
export interface FetchFalModelsOptions {
	apiKey?: string;
	baseUrl?: string;
	apiBaseUrl?: string;
	fetch?: FetchImpl;
	signal?: AbortSignal;
}

function normalizeUrl(value: string): string | null {
	try {
		return new URL(value).toString().replace(/\/+$/, "");
	} catch {
		return null;
	}
}

function parseFalModelCard(raw: unknown): FalModelCard | null {
	if (!isRecord(raw) || typeof raw.endpoint_id !== "string") return null;
	const endpointId = raw.endpoint_id.trim();
	if (endpointId.length === 0) return null;

	const metadata = isRecord(raw.metadata) ? raw.metadata : undefined;
	if (!metadata) return null;

	const status = metadata.status;
	if (status !== undefined && status !== "active") return null;

	const category = metadata.category;
	if (category !== "text-to-image" && category !== "image-to-image") return null;

	const rawDisplayName = typeof metadata.display_name === "string" ? metadata.display_name.trim() : "";
	const displayName = rawDisplayName.length > 0 ? rawDisplayName : endpointId;
	const groupKey =
		isRecord(metadata.group) && typeof metadata.group.key === "string" && metadata.group.key.trim().length > 0
			? metadata.group.key.trim()
			: undefined;

	return {
		endpointId,
		displayName,
		category,
		...(groupKey ? { groupKey } : undefined),
	};
}

/** Validate and extract active image-generation model cards from one `/v1/models` page. */
export function parseFalModelsPage(payload: unknown): { cards: FalModelCard[]; nextCursor?: string } | null {
	if (!isRecord(payload) || !Array.isArray(payload.models)) return null;
	const cards: FalModelCard[] = [];
	for (const raw of payload.models) {
		const card = parseFalModelCard(raw);
		if (card !== null) cards.push(card);
	}
	const nextCursor =
		payload.has_more === true && typeof payload.next_cursor === "string" && payload.next_cursor.length > 0
			? payload.next_cursor
			: undefined;
	return {
		cards,
		...(nextCursor ? { nextCursor } : undefined),
	};
}

async function fetchFalPage(
	fetchImpl: FetchImpl,
	apiBaseUrl: string,
	category: "text-to-image" | "image-to-image",
	headers: Record<string, string>,
	cursor?: string,
	signal?: AbortSignal,
): Promise<{ cards: FalModelCard[]; nextCursor?: string } | null> {
	const params = new URLSearchParams({
		category,
		status: "active",
		limit: String(FAL_DISCOVERY_PAGE_LIMIT),
	});
	if (cursor) params.set("cursor", cursor);

	let response: Response;
	try {
		response = await fetchImpl(`${apiBaseUrl}/v1/models?${params.toString()}`, {
			method: "GET",
			headers,
			signal,
		});
	} catch {
		return null;
	}
	if (!response.ok) return null;

	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		return null;
	}
	return parseFalModelsPage(payload);
}

/**
 * Fetch active fal image-generation models (`text-to-image` + non-utility `image-to-image`).
 *
 * Returns `null` if the primary `text-to-image` page 1 request fails so `ModelManager`
 * keeps its cached/seeded roster. Subsequent pages and the `image-to-image` supplement
 * degrade gracefully to the models collected so far.
 */
export async function fetchFalModels(options: FetchFalModelsOptions = {}): Promise<ModelSpec<"fal-images">[] | null> {
	const baseUrl = normalizeUrl(options.baseUrl ?? FAL_QUEUE_BASE_URL);
	const apiBaseUrl = normalizeUrl(options.apiBaseUrl ?? FAL_MODELS_API_BASE_URL);
	if (baseUrl === null || apiBaseUrl === null) return null;

	const fetchImpl = discoveryFetch(options.fetch);
	const headers: Record<string, string> = { Accept: "application/json" };
	const apiKey = options.apiKey?.trim();
	if (apiKey) headers.Authorization = `Key ${apiKey}`;

	const firstPage = await fetchFalPage(fetchImpl, apiBaseUrl, "text-to-image", headers, undefined, options.signal);
	if (firstPage === null) return null;

	const collected: FalModelCard[] = [...firstPage.cards];
	let cursor = firstPage.nextCursor;
	for (let page = 1; page < FAL_DISCOVERY_MAX_PAGES && cursor; page++) {
		const next = await fetchFalPage(fetchImpl, apiBaseUrl, "text-to-image", headers, cursor, options.signal);
		if (next === null) break;
		collected.push(...next.cards);
		cursor = next.nextCursor;
	}

	const editPage = await fetchFalPage(fetchImpl, apiBaseUrl, "image-to-image", headers, undefined, options.signal);
	if (editPage !== null) {
		for (const card of editPage.cards) {
			if (!FAL_UTILITY_ENDPOINT_RE.test(card.endpointId)) {
				collected.push(card);
			}
		}
	}

	const seen = new Set<string>();
	const models: ModelSpec<"fal-images">[] = [];
	for (const card of collected) {
		if (seen.has(card.endpointId)) continue;
		seen.add(card.endpointId);
		models.push({
			id: card.endpointId,
			name: card.displayName,
			api: "fal-images",
			provider: "fal",
			baseUrl,
			kind: "image",
			reasoning: false,
			input: ["text", "image"],
			supportsTools: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: null,
			maxTokens: null,
		});
	}
	return models;
}
