/**
 * `npm run boards:harness` (contract A9): the offline Minah board harness on
 * 127.0.0.1:27499. Never touches Discord; refuses to start when DISCORD_TOKEN is set.
 */
import { startHarness } from '../src/agent/boards/harness.fixture.js';

try {
  const harness = await startHarness();
  const stop = () => {
    void harness.close().then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
