import { describe, expect, it } from "vitest";
import { createOptimisticCommitter } from "./optimisticCommit";

describe("optimistic commit (#22)", () => {
  it("applies immediately before persist resolves", async () => {
    const seen: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const committer = createOptimisticCommitter({
      initial: 0,
      canWrite: () => true,
      persist: () => gate,
      onChange: value => seen.push(value),
    });
    const save = committer.commit(previous => previous + 1);
    expect(committer.current()).toBe(1);
    expect(seen).toEqual([1]);
    release();
    await save;
  });

  it("rolls back when persist fails and nothing superseded it", async () => {
    const seen: number[] = [];
    const committer = createOptimisticCommitter({
      initial: 0,
      canWrite: () => true,
      persist: () => Promise.reject(new Error("disk full")),
      onChange: value => seen.push(value),
    });
    await expect(committer.commit(previous => previous + 1)).rejects.toThrow("disk full");
    expect(committer.current()).toBe(0);
    expect(seen).toEqual([1, 0]);
  });

  it("keeps a newer edit when an older persist fails", async () => {
    const persisted: number[] = [];
    const committer = createOptimisticCommitter({
      initial: 0,
      canWrite: () => true,
      persist: value => {
        persisted.push(value);
        return value === 1 ? Promise.reject(new Error("disk full")) : Promise.resolve();
      },
      onChange: () => {},
    });
    const first = committer.commit(previous => previous + 1);
    const second = committer.commit(previous => previous + 1);
    await expect(first).rejects.toThrow("disk full");
    await second;
    expect(committer.current()).toBe(2);
    expect(persisted).toEqual([1, 2]);
  });

  it("rejects before load and no-ops on identity edit", async () => {
    const committer = createOptimisticCommitter({
      initial: 0,
      canWrite: () => false,
      persist: () => Promise.resolve(),
      onChange: () => {},
    });
    await expect(committer.commit(previous => previous + 1)).rejects.toThrow("尚未加载");

    const ready = createOptimisticCommitter({
      initial: 0,
      canWrite: () => true,
      persist: () => Promise.reject(new Error("should not persist")),
      onChange: () => {},
    });
    await ready.commit(previous => previous);
    expect(ready.current()).toBe(0);
  });
});
