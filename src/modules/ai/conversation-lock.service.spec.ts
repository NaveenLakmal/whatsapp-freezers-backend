import { ConversationLockService } from './conversation-lock.service';

describe('ConversationLockService', () => {
  it('serializes concurrent tasks for the same conversationId while allowing parallel execution across conversations', async () => {
    const lock = new ConversationLockService();
    const events: string[] = [];

    const delay = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));

    const convATask1 = lock.runSerialized('conv-A', async () => {
      events.push('A1:start');
      await delay(40);
      events.push('A1:end');
      return 'A1';
    });

    const convATask2 = lock.runSerialized('conv-A', async () => {
      events.push('A2:start');
      await delay(5);
      events.push('A2:end');
      return 'A2';
    });

    const convBTask1 = lock.runSerialized('conv-B', async () => {
      events.push('B1:start');
      await delay(10);
      events.push('B1:end');
      return 'B1';
    });

    const results = await Promise.all([convATask1, convATask2, convBTask1]);
    expect(results).toEqual(['A1', 'A2', 'B1']);

    // A2 must strictly start after A1 finishes, while B1 finishes before A1 ends.
    expect(events.indexOf('A1:end')).toBeLessThan(events.indexOf('A2:start'));
    expect(events.indexOf('B1:end')).toBeLessThan(events.indexOf('A1:end'));
  });

  it('continues processing queued tasks even if an earlier task rejects', async () => {
    const lock = new ConversationLockService();

    const failing = lock.runSerialized('conv-err', async () => {
      throw new Error('boom');
    });

    const succeeding = lock.runSerialized('conv-err', async () => 'ok');

    await expect(failing).rejects.toThrow('boom');
    await expect(succeeding).resolves.toBe('ok');
  });
});
