#!/usr/bin/env tsx
/**
 * Regenerates config/plugins/registry.json from config/plugins/<id>/plugin.json.
 * Run: npx tsx scripts/generate-plugin-registry.ts
 * Prints how many plugin folders were examined; zero plugins is allowed.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { buildPluginRegistry, type PluginValidator } from '../config/plugins/plugin-registry.js';
import { CREWLY_PLUGIN_CONSTANTS } from '../config/constants.js';
import validatorModule from '../backend/src/services/crewly-plugin/plugin-manifest.validator.js';
import type { PluginRegistry } from '../backend/src/services/crewly-plugin/plugin-manifest.types.js';

const root = path.resolve(import.meta.dirname, '..');
const file = path.join(root, CREWLY_PLUGIN_CONSTANTS.REGISTRY_REL_PATH);
const previous: PluginRegistry | null = existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')) : null;
const { registry, skipped, examined } = buildPluginRegistry(root, previous, new Date().toISOString(), validatorModule as unknown as PluginValidator);
for (const s of skipped) console.log(`SKIP ${s.dir}: ${s.reason}`);
for (const i of registry.items) console.log(`+ ${i.id}@${i.version} ${i.assets.checksum}`);
console.log(`${examined} plugin dir(s) examined, ${registry.items.length} listed, ${skipped.length} skipped`);
if (skipped.length > 0) {
	console.error('Refusing to write: some plugin folders are invalid');
	process.exit(1);
}
writeFileSync(file, JSON.stringify(registry, null, 2) + '\n');
console.log(`wrote ${path.relative(root, file)}`);
