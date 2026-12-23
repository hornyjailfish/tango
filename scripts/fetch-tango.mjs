/** Fetch live Tango payloads into .cache/tango for inspection + live-parse tests. */
import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://api.tango.vision';
const MALL_ID = '6804d32a394e07fd48a1447c';
const outDir = path.resolve('.cache/tango');
fs.mkdirSync(outDir, { recursive: true });

const jobs = [
	['mall.json', `/mall/${MALL_ID}`],
	['map.json', `/mall/${MALL_ID}/map`],
	['shops.json', `/shop?mall=${MALL_ID}`],
	['cats.json', `/category?mall=${MALL_ID}`]
];

for (const [file, p] of jobs) {
	const res = await fetch(`${BASE}${p}`, {
		headers: { accept: 'application/json' },
		signal: AbortSignal.timeout(60_000)
	});
	const text = await res.text();
	console.log(`${p} -> HTTP ${res.status} (${text.length} bytes)`);
	if (!res.ok) continue;
	fs.writeFileSync(path.join(outDir, file), text);
}
