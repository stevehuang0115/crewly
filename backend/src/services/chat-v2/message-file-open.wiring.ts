/**
 * Wiring of {@link MessageFileOpener} to the running backend: the chat-v2
 * service, the Cloud file handoff, and the folders a file may come from.
 *
 * @module services/chat-v2/message-file-open.wiring
 */

import * as os from 'os';
import * as path from 'path';
import { PORTAL_FILE_OPEN_CONSTANTS, SLACK_FILE_DOWNLOAD_CONSTANTS, SLACK_FILE_FETCH_CONSTANTS, SLACK_IMAGE_CONSTANTS } from '../../constants.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { StorageService } from '../core/storage.service.js';
import { getFileHandoffService } from '../file-handoff/file-handoff.wiring.js';
import type { ChatV2Service } from './chat-v2.service.js';
import { MessageFileOpener, fetchSlackFileOfMessage } from './message-file-open.js';

const openers = new WeakMap<ChatV2Service, MessageFileOpener>();

/**
 * The opener for a chat service, built on first use.
 *
 * @param chat - The chat-v2 service
 * @returns The opener
 */
export function getMessageFileOpener(chat: ChatV2Service): MessageFileOpener {
  let opener = openers.get(chat);
  if (!opener) {
    opener = new MessageFileOpener({
      getSources: (id) => chat.getMessageFileSources(id),
      upload: (file, size, opts) => getFileHandoffService().uploadFile(file, size, undefined, opts),
      slackFilesDir: () => path.join(os.homedir(), '.crewly', SLACK_FILE_DOWNLOAD_CONSTANTS.TEMP_DIR),
      slackImagesDir: () => path.join(os.homedir(), '.crewly', SLACK_IMAGE_CONSTANTS.TEMP_DIR),
      attachmentsDir: () => chat.config.storage.attachmentsDir,
      crewlyHomes: () => [path.join(os.homedir(), '.crewly'), getCrewlyHomePath()],
      fetchSlackFile: async (req) => {
        const { getSlackFileFetchService } = await import('../slack/slack-file-fetch.service.js');
        const service = await getSlackFileFetchService();
        return fetchSlackFileOfMessage(
          (fileRef, opts) => service.get(fileRef, opts),
          req,
          Math.min(SLACK_FILE_FETCH_CONSTANTS.MAX_BYTES, PORTAL_FILE_OPEN_CONSTANTS.MAX_FILE_BYTES),
        );
      },
      projectDirs: async () => {
        try {
          return (await StorageService.getInstance().getProjects()).map((p) => p.path).filter((p): p is string => typeof p === 'string' && p.length > 0);
        } catch {
          return [];
        }
      },
    });
    openers.set(chat, opener);
  }
  return opener;
}
