/**
 * Runs asynchronous sections one at a time, in arrival order. Used for git
 * operations that touch the shared clone (fetch, worktree add and remove,
 * push), which fail with lock errors when run concurrently.
 */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(section: () => Promise<T>): Promise<T> {
    const result = this.tail.then(section, section);
    // Keep the chain alive whether or not this section fails.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
