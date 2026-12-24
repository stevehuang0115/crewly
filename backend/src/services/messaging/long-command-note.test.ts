import { LONG_COMMAND_NOTE_CONSTANTS as C } from '../../constants.js';
import { noteLongCommand, resetLongCommandNotes, takeLongCommandNote } from './long-command-note.js';

describe('long command note', () => {
	beforeEach(() => resetLongCommandNotes());

	it('is given once after a long shell command, with its duration', () => {
		noteLongCommand('eve', 'Bash', 601_000);
		const note = takeLongCommandNote('eve', 1_000);
		expect(note).toContain('601 seconds');
		expect(note).toContain('run_in_background');
		expect(takeLongCommandNote('eve', 2_000)).toBeNull();
	});

	it('is not given for a short command, another tool or an unknown duration', () => {
		noteLongCommand('eve', 'Bash', C.MIN_MS - 1);
		noteLongCommand('eve', 'Agent', 601_000);
		noteLongCommand('eve', 'Bash', undefined);
		expect(takeLongCommandNote('eve')).toBeNull();
	});

	it('is not repeated until a while has passed, and is kept per session', () => {
		noteLongCommand('eve', 'Bash', 200_000);
		expect(takeLongCommandNote('eve', 0)).not.toBeNull();
		noteLongCommand('eve', 'Bash', 200_000);
		expect(takeLongCommandNote('eve', C.REPEAT_AFTER_MS - 1)).toBeNull();
		noteLongCommand('eve', 'Bash', 200_000);
		expect(takeLongCommandNote('eve', C.REPEAT_AFTER_MS)).not.toBeNull();
		noteLongCommand('owen', 'Bash', 200_000);
		expect(takeLongCommandNote('owen', 1)).not.toBeNull();
	});
});
