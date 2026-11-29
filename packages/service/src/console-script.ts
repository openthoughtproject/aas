import { CORE } from './console-client-core.js';
import { BOOT, STATE } from './console-client-shell.js';
import { TRUST } from './console-client-trust.js';
import { VIEWS } from './console-client-views.js';
import { WORK } from './console-client-work.js';

/**
 * The console page's one script (aas docs/console-plan.md): plain JavaScript, no dependencies, in five parts. The
 * toolkit, the state, the views, then the frame that starts it all. It builds every element it shows with
 * textContent, so nothing a project holds can become markup; icons are its own constants.
 */
export const SCRIPT = [CORE, STATE, VIEWS, WORK, TRUST, BOOT].join('\n');
