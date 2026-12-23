import { defineEnvVars } from '@sveltejs/kit/env';

export const variables = defineEnvVars({
	EMBEDDING_SERVICE_URL: {
		description: 'Base URL of the MegaLoc/XFeat embedding service',
		schema: (value) => value
	},
	VPR_SERVICE_URL: {
		description: 'Legacy alias for EMBEDDING_SERVICE_URL',
		schema: (value) => value
	},
	FASTAPI_PORT: {
		description: 'Local embedding service port when no base URL is configured',
		schema: (value) => value
	}
});
