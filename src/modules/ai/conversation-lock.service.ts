import { Injectable } from '@nestjs/common';

/**
 * ConversationLockService provides per-conversation async mutual exclusion.
 *
 * Tasks targeting the SAME conversationId execute strictly in FIFO order so
 * concurrent requests never interleave history reads and message writes.
 * Tasks targeting DIFFERENT conversationIds run fully in parallel.
 */
@Injectable()
export class ConversationLockService {
  private readonly queues = new Map<string, Promise<void>>();

  async runSerialized<T>(
    conversationId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.queues.get(conversationId) ?? Promise.resolve();

    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });

    // Store the chained tail so subsequent callers wait behind this task.
    const tail = previous.catch(() => undefined).then(() => current);
    this.queues.set(conversationId, tail);

    await previous.catch(() => undefined);

    try {
      return await task();
    } finally {
      releaseCurrent();
      // Only remove the entry if no newer task replaced our tail promise.
      if (this.queues.get(conversationId) === tail) {
        this.queues.delete(conversationId);
      }
    }
  }
}
