import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VprServiceError, vprSearch } from './embedding.js';

vi.mock('$app/env/private', () => ({
	EMBEDDING_SERVICE_URL: 'http://vpr.test',
	VPR_SERVICE_URL: undefined,
	FASTAPI_PORT: undefined
}));

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

function respondWith(payload: unknown, status = 200): void {
	fetchMock.mockResolvedValue(
		new Response(JSON.stringify(payload), {
			status,
			headers: { 'Content-Type': 'application/json' }
		})
	);
}

function requestBody(): Record<string, unknown> {
	const init = fetchMock.mock.calls[0]?.[1];
	return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe('vprSearch', () => {
	it('keeps legacy requests and responses free of rerank fields', async () => {
		respondWith({
			target: 'markers',
			top_k: 8,
			min_score: 0,
			count: 1,
			results: [
				{
					id: 'markers:abc',
					score: 0.81,
					peak: 0.7827,
					level: 'basemap_floor:1',
					geometry: { longitude: 12.5, latitude: -4 },
					views: [{ id: 'marker_views:xyz', score: 0.7827 }]
				}
			]
		});

		const result = await vprSearch({ imageUrl: 'data:image/jpeg;base64,AA==' });

		expect(fetchMock.mock.calls[0]?.[0]).toBe('http://vpr.test/search');
		expect(requestBody()).toEqual({
			target: 'markers',
			image_url: 'data:image/jpeg;base64,AA==',
			top_k: 8,
			min_score: 0
		});
		expect(result).toEqual({
			target: 'markers',
			topK: 8,
			minScore: 0,
			count: 1,
			results: [
				{
					id: 'abc',
					score: 0.81,
					peak: 0.7827,
					floor: 1,
					zoneId: null,
					x: 12.5,
					y: -4,
					label: null,
					views: [{ id: 'xyz', score: 0.7827 }]
				}
			]
		});
	});

	it('sends explicit rerank options and normalizes additive diagnostics', async () => {
		respondWith({
			target: 'markers',
			top_k: 10,
			min_score: 0,
			score_type: 'megaloc+xfeat',
			rerank: {
				backend: 'xfeat',
				status: 'degraded',
				candidate_k: 40,
				candidates: 2,
				verified: 1,
				degraded: 1
			},
			warnings: ['marker_views:missing: image unavailable'],
			count: 1,
			results: [
				{
					id: 'markers:abc',
					score: 0.85,
					peak: 0.818125,
					views: [
						{
							id: 'marker_views:xyz',
							score: 0.818125,
							megaloc_score: 0.79,
							xfeat: {
								status: 'verified',
								matches: 40,
								inliers: 12,
								inlier_ratio: 0.3,
								score: 0.1125
							}
						}
					]
				}
			]
		});

		const result = await vprSearch({
			imageUrl: 'marker_images:/query.jpg',
			topK: 10,
			rerank: true,
			rerankCandidateK: 40
		});

		expect(requestBody()).toMatchObject({ rerank: true, rerank_candidate_k: 40 });
		expect(result.scoreType).toBe('megaloc+xfeat');
		expect(result.rerank).toEqual({
			backend: 'xfeat',
			status: 'degraded',
			candidateK: 40,
			candidates: 2,
			verified: 1,
			degraded: 1
		});
		expect(result.warnings).toEqual(['marker_views:missing: image unavailable']);
		expect(result.results[0]?.views[0]).toEqual({
			id: 'xyz',
			score: 0.818125,
			megalocScore: 0.79,
			xfeat: {
				status: 'verified',
				matches: 40,
				inliers: 12,
				inlierRatio: 0.3,
				score: 0.1125
			}
		});
	});

	it('omits rerank_candidate_k so the service can apply its default', async () => {
		respondWith({ results: [] });

		await vprSearch({ imageUrl: 'data:image/jpeg;base64,AA==', rerank: true });

		expect(requestBody()).toMatchObject({ rerank: true });
		expect(requestBody()).not.toHaveProperty('rerank_candidate_k');
	});

	it.each([
		{ topK: 8, rerankCandidateK: 40 },
		{ topK: 8, rerank: true, rerankCandidateK: 40.5 },
		{ topK: 20, rerank: true, rerankCandidateK: 10 },
		{ topK: 8, rerank: true, rerankCandidateK: 101 }
	])('rejects invalid rerank candidate options before fetching: %o', async (options) => {
		await expect(
			vprSearch({ imageUrl: 'data:image/jpeg;base64,AA==', ...options })
		).rejects.toThrow('rerank_candidate_k');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('preserves upstream failure status and detail', async () => {
		respondWith({ detail: 'XFeat is not ready' }, 503);

		const promise = vprSearch({ imageUrl: 'data:image/jpeg;base64,AA==', rerank: true });

		await expect(promise).rejects.toMatchObject({
			name: 'VprServiceError',
			message: 'XFeat is not ready',
			status: 503
		});
		await expect(promise).rejects.toBeInstanceOf(VprServiceError);
	});

	it('reports the configured target and cause when the service is unreachable', async () => {
		fetchMock.mockRejectedValue(
			new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') })
		);

		await expect(vprSearch({ imageUrl: 'data:image/jpeg;base64,AA==' })).rejects.toMatchObject({
			name: 'VprServiceError',
			message:
				'Cannot connect to VPR service at http://vpr.test: fetch failed: connect ECONNREFUSED',
			status: 502
		});
	});
});
