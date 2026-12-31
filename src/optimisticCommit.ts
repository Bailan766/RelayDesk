/**
 * Optimistic commit queue (#22): apply the edit to UI state immediately,
 * persist snapshots in order, and roll back only if the failed snapshot is
 * still the latest one (a newer edit supersedes it and its own persist
 * carries the full state).
 */
export type OptimisticCommitter<T> = {
  commit: (edit: (previous: T) => T) => Promise<void>;
  current: () => T;
  setCurrent: (value: T) => void;
};

export function createOptimisticCommitter<T>(options: {
  initial: T;
  canWrite: () => boolean;
  persist: (value: T) => Promise<void>;
  onChange: (value: T) => void;
}): OptimisticCommitter<T> {
  let current = options.initial;
  let queue: Promise<void> = Promise.resolve();

  function commit(edit: (previous: T) => T): Promise<void> {
    if (!options.canWrite()) return Promise.reject(new Error("本地工作区尚未加载"));
    const previous = current;
    const next = edit(previous);
    if (next === previous) return queue.catch(() => {});
    current = next;
    options.onChange(next);
    const save = queue.catch(() => {}).then(async () => {
      try {
        await options.persist(next);
      } catch (error) {
        if (current === next) {
          current = previous;
          options.onChange(previous);
        }
        throw error;
      }
    });
    queue = save;
    return save;
  }

  return {
    commit,
    current: () => current,
    setCurrent: value => { current = value; },
  };
}
