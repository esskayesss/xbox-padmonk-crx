// Read-only post-build verifier for unpacked MV3 artifact.
// Validates manifest roots plus complete local HTML/CSS/JS dependency graph.

import { resolve } from 'node:path';
import { verifyDist } from './verify-dist-lib.mjs';

const root = resolve(import.meta.dirname, '..');
const { errors } = await verifyDist(resolve(root, 'dist'));

if (errors.length > 0) {
	process.stderr.write('dist verification failed:\n');
	for (const error of errors) process.stderr.write(`- ${error}\n`);
	process.exitCode = 1;
} else {
	process.stdout.write('dist verification passed\n');
}
