#!/usr/bin/env node
import process from 'node:process';
import { isMainModule } from '../core/is-main-module.js';
import { runHostEntry } from './entry.js';
import { startConversationChannel } from './conversation-channel.js';
async function main() {
    await startConversationChannel({
        onError() {
            process.stderr.write('memesh-host-claude: conversation Channel failed; messages remain pending.\n');
            process.exitCode = 1;
        },
    });
}
if (isMainModule(import.meta.url)) {
    process.exitCode = await runHostEntry('memesh-host-claude', main);
}
//# sourceMappingURL=claude.js.map