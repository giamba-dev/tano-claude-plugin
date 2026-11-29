// The sender. A hook starts it as a separate process, and it sends the turns that wait in the queue.
import { sendQueue } from './outbox.mjs';

try {
  await sendQueue();
} catch {
  // A turn that was not sent stays in the queue for the next sender.
}
process.exit(0);
