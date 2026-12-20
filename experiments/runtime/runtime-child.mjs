// Run the existing restart fixture, with only this child opting into M3.
import { installBackgroundRuntime } from '../../src/background-generation.js';
import { createBackgroundRuntime } from '../../src/background-runtime.js';

const runtime = createBackgroundRuntime({ queueLimit: 2 });
const control = installBackgroundRuntime(runtime);
process.on('message', action => {
    if (action === 'pause') control.pause();
    process.send(action === 'rollback' ? control.rollback() : runtime.size());
});
await import('../../tests/fixtures/background-service.mjs');
