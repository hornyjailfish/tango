/**
 * Client for the VPR embedding FastAPI service (MegaLoc search, optional XFeat rerank).
 */
import { EMBEDDING_SERVICE_URL, FASTAPI_PORT, VPR_SERVICE_URL } from '$app/env/private';
import { recordKey } from './surreal-id.js';

const DEFAULT_PORT = FASTAPI_PORT ?? '8030';
const BASE = (
	EMBEDDING_SERVICE_URL ??
	VPR_SERVICE_URL ??
	`http://127.0.0.1:${DEFAULT_PORT}`
).replace(/\/+$/, '');

export type VprXfeatStatus =
	'verified' | 'not_verified' | 'too_few_matches' | 'no_image' | 'decode_error' | 'error';

export type VprXfeatDiagnostics = {
	status: VprXfeatStatus;
	matches: number;
	inliers: number;
	inlierRatio: number;
	/** Local evidence added to MegaLoc, not a calibrated probability. */
	score: number;
};

export type VprSearchViewHit = {
	id: string;
	/** Fused score when reranked; otherwise the MegaLoc cosine score. */
	score: number;
	megalocScore?: number;
	xfeat?: VprXfeatDiagnostics;
};

export type VprSearchHit = {
	/** Bare marker key (no `markers:` prefix). */
	id: string;
	/** Cosine peak among views. */
	peak: number;
	/** Aggregated parent score. */
	score: number;
	floor: number | null;
	zoneId: string | null;
	x: number;
	y: number;
	label: string | null;
	views: VprSearchViewHit[];
};

export type VprRerankInfo = {
	backend: string;
	status: 'applied' | 'degraded';
	candidateK: number;
	candidates: number;
	verified: number;
	/** Preserve either a numeric count or a boolean degraded diagnostic. */
	degraded: number | boolean;
};

export type VprSearchResponse = {
	target: string;
	topK: number;
	minScore: number;
	count: number;
	results: VprSearchHit[];
	scoreType?: 'megaloc+xfeat';
	rerank?: VprRerankInfo;
	warnings?: string[];
};

export class VprServiceError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = 'VprServiceError';
		this.status = status;
	}
}

function asNumber(v: unknown): number | null {
	if (typeof v === 'number' && Number.isFinite(v)) return v;
	if (typeof v === 'string' && v.trim() !== '') {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function asString(v: unknown): string | null {
	if (v == null) return null;
	if (typeof v === 'string') return v;
	// Avoid String(object) → "[object Object]" leaking into UI labels.
	if (typeof v === 'object') return null;
	return String(v);
}

/** Marker label may be a plain string or a small i18n map from upstream. */
function asLabel(v: unknown): string | null {
	if (v == null) return null;
	if (typeof v === 'string') {
		const t = v.trim();
		return t && t !== '[object Object]' ? t : null;
	}
	if (typeof v === 'object') {
		const o = v as Record<string, unknown>;
		for (const k of ['en', 'ru', 'name', 'label', 'text', 'value']) {
			const s = o[k];
			if (typeof s === 'string' && s.trim()) return s.trim();
		}
		return null;
	}
	const s = String(v).trim();
	return s && s !== '[object Object]' ? s : null;
}

/** `basemap_floor:-1` / `basemap_floor:⟨-1⟩` → -1 */
function floorFromLevel(level: unknown): number | null {
	const key = recordKey(level, 'basemap_floor');
	if (!key) return null;
	const n = Number(key);
	return Number.isFinite(n) ? n : null;
}

const XFEAT_STATUSES = new Set<VprXfeatStatus>([
	'verified',
	'not_verified',
	'too_few_matches',
	'no_image',
	'decode_error',
	'error'
]);

function normalizeXfeat(raw: unknown): VprXfeatDiagnostics | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const value = raw as Record<string, unknown>;
	const status = asString(value.status) as VprXfeatStatus | null;
	if (!status || !XFEAT_STATUSES.has(status)) return undefined;
	return {
		status,
		matches: asNumber(value.matches) ?? 0,
		inliers: asNumber(value.inliers) ?? 0,
		inlierRatio: asNumber(value.inlier_ratio) ?? 0,
		score: asNumber(value.score) ?? 0
	};
}

function normalizeRerank(raw: unknown): VprRerankInfo | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const value = raw as Record<string, unknown>;
	const status = asString(value.status);
	if (status !== 'applied' && status !== 'degraded') return undefined;
	return {
		backend: asString(value.backend) ?? 'xfeat',
		status,
		candidateK: asNumber(value.candidate_k) ?? 0,
		candidates: asNumber(value.candidates) ?? 0,
		verified: asNumber(value.verified) ?? 0,
		degraded: typeof value.degraded === 'boolean' ? value.degraded : (asNumber(value.degraded) ?? 0)
	};
}

function normalizeHit(raw: Record<string, unknown>): VprSearchHit | null {
	const id = recordKey(raw.id, 'markers');
	if (!id) return null;

	const geom = raw.geometry;
	let x = 0;
	let y = 0;
	if (geom && typeof geom === 'object') {
		const g = geom as Record<string, unknown>;
		// Service returns GeoJSON-ish { longitude: x, latitude: y } in plan space.
		x = asNumber(g.longitude) ?? asNumber(g.x) ?? 0;
		y = asNumber(g.latitude) ?? asNumber(g.y) ?? 0;
	}

	const viewsRaw = Array.isArray(raw.views) ? raw.views : [];
	const views: VprSearchViewHit[] = [];
	for (const v of viewsRaw) {
		if (!v || typeof v !== 'object') continue;
		const vr = v as Record<string, unknown>;
		const vid = recordKey(vr.id, 'marker_views');
		const score = asNumber(vr.score);
		if (!vid || score == null) continue;
		const megalocScore = asNumber(vr.megaloc_score);
		const xfeat = normalizeXfeat(vr.xfeat);
		views.push({
			id: vid,
			score,
			...(megalocScore === null ? {} : { megalocScore }),
			...(xfeat ? { xfeat } : {})
		});
	}

	const zoneRaw = asString(raw.zone);
	const zoneId = zoneRaw && zoneRaw.length > 0 ? recordKey(zoneRaw, 'zones') || zoneRaw : null;

	return {
		id,
		peak: asNumber(raw.peak) ?? 0,
		score: asNumber(raw.score) ?? 0,
		floor: floorFromLevel(raw.level),
		zoneId,
		x,
		y,
		label: asLabel(raw.label),
		views
	};
}

export async function vprSearch(input: {
	/** data: / http(s) / base64 image reference accepted by the service. */
	imageUrl: string;
	target?: string;
	topK?: number;
	minScore?: number;
	/** Optional floor filter (service filter key `level`). */
	floor?: number | null;
	/** Opt in to XFeat local-feature verification and score fusion. */
	rerank?: boolean;
	/** Stage-1 view cap; omit to use the service's XFEAT_CANDIDATE_K setting. */
	rerankCandidateK?: number;
}): Promise<VprSearchResponse> {
	const target = input.target ?? 'markers';
	const topK = input.topK ?? 8;
	// Prefer 0 so the service returns a diverse top-k; UI applies score cutoff client-side.
	const minScore = input.minScore ?? 0;
	if (!Number.isInteger(topK) || topK < 1 || topK > 100) {
		throw new Error('top_k must be an integer from 1 through 100');
	}
	if (input.rerankCandidateK !== undefined) {
		if (!input.rerank) {
			throw new Error('rerank_candidate_k requires rerank=true');
		}
		if (
			!Number.isInteger(input.rerankCandidateK) ||
			input.rerankCandidateK < topK ||
			input.rerankCandidateK > 100
		) {
			throw new Error('rerank_candidate_k must be an integer satisfying top_k <= k <= 100');
		}
	}
	const body: Record<string, unknown> = {
		target,
		image_url: input.imageUrl,
		top_k: topK,
		min_score: minScore
	};
	if (input.floor !== null && input.floor !== undefined) {
		body.filters = { level: `basemap_floor:${input.floor}` };
	}
	// Omitting both fields keeps legacy requests byte-for-byte compatible.
	if (input.rerank) body.rerank = true;
	if (input.rerankCandidateK !== undefined) body.rerank_candidate_k = input.rerankCandidateK;

	let res: Response;
	try {
		res = await fetch(`${BASE}/search`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
			body: JSON.stringify(body)
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		const cause =
			error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
		throw new VprServiceError(`Cannot connect to VPR service at ${BASE}: ${detail}${cause}`, 502);
	}

	const text = await res.text();
	if (!res.ok) {
		let detail = text.slice(0, 300);
		try {
			const j = JSON.parse(text) as { detail?: unknown };
			if (typeof j.detail === 'string') detail = j.detail;
			else if (j.detail != null) detail = JSON.stringify(j.detail).slice(0, 300);
		} catch {
			// keep raw
		}
		throw new VprServiceError(detail || `VPR search failed (${res.status})`, res.status);
	}

	const raw = JSON.parse(text) as Record<string, unknown>;
	const list = Array.isArray(raw.results) ? raw.results : [];
	const results: VprSearchHit[] = [];
	for (const item of list) {
		if (!item || typeof item !== 'object') continue;
		const hit = normalizeHit(item as Record<string, unknown>);
		if (hit) results.push(hit);
	}

	const rerank = normalizeRerank(raw.rerank);
	const warnings = Array.isArray(raw.warnings)
		? raw.warnings.filter((warning): warning is string => typeof warning === 'string')
		: undefined;
	return {
		target: asString(raw.target) ?? target,
		topK: asNumber(raw.top_k) ?? topK,
		minScore: asNumber(raw.min_score) ?? minScore,
		count: asNumber(raw.count) ?? results.length,
		results,
		...(raw.score_type === 'megaloc+xfeat' ? { scoreType: 'megaloc+xfeat' as const } : {}),
		...(rerank ? { rerank } : {}),
		...(warnings?.length ? { warnings } : {})
	};
}

/** Turn uploaded bytes into a data URL the embedding service accepts. */
export function bytesToDataUrl(bytes: Uint8Array, contentType: string): string {
	const mime = contentType && contentType.includes('/') ? contentType : 'image/jpeg';
	const b64 = Buffer.from(bytes).toString('base64');
	return `data:${mime};base64,${b64}`;
}
