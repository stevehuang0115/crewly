/**
 * Types for Crewly Plugin settings and prompt overrides
 * (specs/2026-12-19-crewly-plugin.md section 3).
 *
 * The plugin.json manifest and marketplace types are owned by T1; only the
 * settings part of the manifest is described here.
 */

/** Value types a plugin setting may have. */
export type PluginSettingType = 'string' | 'number' | 'boolean';

/** A setting value as stored in settings.json. */
export type PluginSettingValue = string | number | boolean;

/** One property of the settings schema (a small JSON-schema subset). */
export interface PluginSettingProperty {
	type: PluginSettingType;
	description?: string;
	/** Allowed values (string or number settings) */
	enum?: PluginSettingValue[];
	/** Lower bound (number settings) */
	minimum?: number;
	/** Upper bound (number settings) */
	maximum?: number;
}

/** The settings schema a plugin ships in plugin.json. */
export interface PluginSettingsSchema {
	properties: Record<string, PluginSettingProperty>;
}

/** The `settings` field of plugin.json: a schema and the default values. */
export interface PluginSettingsManifest {
	schema: PluginSettingsSchema;
	defaults: Record<string, PluginSettingValue>;
}

/** What changed when settings were merged on install or update. */
export interface SettingsMergeReport {
	/** The merged values now in settings.json */
	values: Record<string, PluginSettingValue>;
	/** Keys that are new in the schema and received their default */
	added: string[];
	/** Keys no longer in the schema: kept in the file, ignored, reported once */
	removed: string[];
	/** Keys whose type changed and were reset to the new default */
	reset: string[];
}

/** Where the text of a prompt came from. */
export type PromptSource = 'override' | 'default' | 'none';

/** State of one prompt for the dashboard. */
export interface PromptStatus {
	name: string;
	source: PromptSource;
	/** True when the user has an override file */
	overridden: boolean;
	/** True when the shipped default changed after the user edited */
	defaultChangedSinceEdit: boolean;
	/** The user's text, when overridden */
	override?: string;
	/** The shipped default, when known */
	defaultText?: string;
}
