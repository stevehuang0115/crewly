import type { PluginDetail, PluginLibraryEntry } from '../../services/crewly-plugin.service';

/** A library entry used by the plugin component tests. */
export const entryFixture: PluginLibraryEntry = {
  id: 'video-studio',
  name: 'Video Studio',
  description: 'Make short videos.',
  author: 'Crewly',
  version: '1.0.0',
  category: 'video',
  license: 'MIT',
  official: true,
  hasUi: true,
  spendsMoney: true,
  includesSkills: ['flow-generate-video', 'clip-edit'],
  installed: false,
  updateAvailable: false,
  adoptableSkills: [],
  publishPending: false,
};

/** A plugin page used by the plugin component tests. */
export const detailFixture: PluginDetail = {
  ...entryFixture,
  manifest: { id: 'video-studio', name: 'Video Studio', version: '1.0.0', ui: { entry: 'ui/index.html', title: 'Clip board' } },
  permissions: { network: ['example.com'], browser: { sites: ['https://flow.google.com/*'] }, spendsMoney: true, ui: { appData: ['clips'], comments: true } },
  permissionsUnknown: false,
  requirementsUnknown: false,
  permissionsAdded: [],
  requiresSkills: [],
  requiresTools: [],
  skills: [
    { id: 'flow-generate-video', name: 'Generate video with Flow', required: true, state: 'not-installed', modified: false },
    { id: 'clip-edit', name: 'Edit clips', required: true, state: 'not-installed', modified: false },
  ],
  owner: { nobodyHandlesChanges: false, ownerPending: false, boardReady: true },
  signedIn: true,
};
