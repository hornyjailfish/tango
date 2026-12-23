/**
 * Scratch verification: prove SurrealDB accepts `graph: null` floors after the
 * schema fix (database/schema/schema.surql), using the REAL schema file and the
 * REAL upsert query from src/lib/server/cache.ts upsertFloors().
 *
 * Runs against a throwaway in-memory SurrealDB on port 18008 — never touches
 * the dev DB on 8008. Run: node scripts/verify-graph-null.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Surreal, createRemoteEngines } from 'surrealdb';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18008;
const HOST = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const srv = spawn(
	'surreal',
	['start', '--bind', `127.0.0.1:${PORT}`, '--user', 'root', '--pass', 'root', 'memory'],
	{ stdio: 'ignore' }
);
srv.on('error', (e) => {
	console.error('failed to spawn `surreal` — is it on PATH?', e.message);
	process.exit(1);
});

let db = null;
let failed = false;

try {
	// wait for health
	let up = false;
	for (let i = 0; i < 40; i++) {
		try {
			const r = await fetch(`${HOST}/health`);
			if (r.ok) {
				up = true;
				break;
			}
		} catch {
			/* not up yet */
		}
		await sleep(250);
	}
	if (!up) throw new Error(`surreal never became healthy at ${HOST}`);

	const auth = { username: 'root', password: 'root' };

	// SurrealDB 3.x does not auto-create databases; bootstrap ns/db first.
	const admin = new Surreal({ engines: createRemoteEngines() });
	await admin.connect(HOST, { namespace: 'main', authentication: auth });
	await admin.query('DEFINE DATABASE IF NOT EXISTS vision;');
	await admin.close();

	db = new Surreal({ engines: createRemoteEngines() });
	await db.connect(HOST, {
		namespace: 'main',
		database: 'vision',
		authentication: auth
	});

	// Apply the REAL schema file (it has no template placeholders).
	const schema = fs.readFileSync(path.join(ROOT, 'database/schema/schema.surql'), 'utf8');
	await db.query(schema);
	console.log('schema applied from database/schema/schema.surql');

	// Build floors exactly like normalizeMap does: graph is null when absent.
	const map = JSON.parse(fs.readFileSync(path.join(ROOT, '.cache/tango/map.json'), 'utf8'));
	const floors = map.floors.map((f) => ({
		number: f.number,
		svg: decodeURIComponent(f.snap),
		graph: f.graph ? { nodes: f.graph.nodes, edges: f.graph.edges } : null,
		graphTranslation: f.graphTranslation ?? { x: 0, y: 0 },
		portals: (f.portals ?? []).map((p) => ({
			id: p.id,
			type: p.type,
			fromFloor: p.fromFloor,
			toFloors: p.toFloors ?? [],
			accessible: p.accessible ?? null
		})),
		elements: Object.fromEntries(
			Object.entries(f.elements ?? {}).map(([id, el]) => [id, { cls: el?.attr?.class ?? null }])
		),
		idToPoints: f.idToPoints ?? {},
		disabled: f.disabled ?? []
	}));
	console.log(
		`floors: ${floors.map((f) => `${f.number} (graph=${JSON.stringify(f.graph)})`).join(', ')}`
	);

	// EXACT upsertFloors() query from src/lib/server/cache.ts
	const result = await db
		.query(
			'FOR $f IN encoding::json::decode($json) { UPSERT type::record("basemap_floor", $f.number) CONTENT $f; };',
			{
				json: JSON.stringify(floors)
			}
		)
		.collect();
	console.log('upsertFloors result rows:', result[0]?.length ?? result.length);

	// Read back and assert graph is stored as null and svg survived.
	const rows = await db
		.query('SELECT number, graph, string::len(svg) AS svgLen FROM basemap_floor ORDER BY number;')
		.collect();
	const back = rows[0];
	console.log('read back:', JSON.stringify(back));
	if (back.length !== 5) throw new Error(`expected 5 floors, got ${back.length}`);
	for (const row of back) {
		if (row.graph !== null)
			throw new Error(`floor ${row.number}: expected graph null, got ${JSON.stringify(row.graph)}`);
		if (!(row.svgLen > 100)) throw new Error(`floor ${row.number}: svg lost (len=${row.svgLen})`);
	}

	// Regression: revision with lastError null must also round-trip.
	await db
		.query('UPSERT basemap_revision:current MERGE $patch;', {
			patch: {
				adapterVersion: 'tango-map-v1',
				contentHash: 'x',
				mallVersion: 7,
				etag: null,
				fetchedAt: new Date().toISOString(),
				syncStatus: 'ok',
				lastError: null
			}
		})
		.collect();
	const rev = await db
		.query('SELECT syncStatus, lastError FROM basemap_revision:current;')
		.collect();
	console.log('revision read back:', JSON.stringify(rev[0]));
	if (rev[0][0]?.syncStatus !== 'ok' || rev[0][0]?.lastError !== null)
		throw new Error('revision round-trip failed');

	console.log('PASS: schema accepts graph:null floors + revision lastError:null');
} catch (e) {
	failed = true;
	console.error('FAIL:', e instanceof Error ? e.message : e);
} finally {
	if (db) await db.close().catch(() => {});
	srv.kill();
	process.exit(failed ? 1 : 0);
}
