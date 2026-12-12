import { describe, expect, it } from "vitest";
import { decryptBackup, encryptBackup } from "./backupCrypto";
import {
  deserializeWorkspace,
  emptyWorkspace,
  receiveSubscription,
  serializeWorkspace,
  type Workspace,
} from "./workspace";

function sampleWorkspace(): Workspace {
  const profile = receiveSubscription(
    "vless://00000000-0000-4000-8000-000000000000@a.example.test:443?security=tls#Node%20A",
    "https://sub.example.test/link",
    null,
  );
  const nodeId = profile.parsed.nodes[0].id;
  return {
    ...emptyWorkspace,
    subscriptions: [profile],
    selected: nodeId,
    favorites: [nodeId],
    allowLan: true,
    autoCheckUpdate: false,
    webdav: {
      url: "https://dav.example.test/dav",
      username: "user",
      remotePath: "relaydesk/backup.enc.json",
      lastSyncAt: 1_700_000_000_000,
    },
    nodeLatencies: {
      [nodeId]: { revision: "r", label: "88 ms", milliseconds: 88, testedAt: 1_700_000_000_000 },
    },
    latencyHistory: {
      [nodeId]: [
        { at: 1_699_999_000_000, ms: 120 },
        { at: 1_700_000_000_000, ms: 88 },
      ],
    },
  };
}

describe("workspace backup serialization", () => {
  it("round-trips through plain JSON without losing subscriptions or settings", () => {
    const workspace = sampleWorkspace();
    const restored = deserializeWorkspace(serializeWorkspace(workspace));
    expect(restored.subscriptions).toHaveLength(1);
    expect(restored.subscriptions[0].parsed.nodes[0].name).toBe("Node A");
    expect(restored.selected).toBe(workspace.selected);
    expect(restored.favorites).toEqual(workspace.favorites);
    expect(restored.allowLan).toBe(true);
    expect(restored.autoCheckUpdate).toBe(false);
    expect(restored.webdav).toEqual(workspace.webdav);
    expect(restored.latencyHistory).toEqual(workspace.latencyHistory);
    expect(restored.rules).toEqual(workspace.rules);
  });

  it("round-trips through the encrypted envelope and hides node credentials", async () => {
    const workspace = sampleWorkspace();
    const encrypted = await encryptBackup(serializeWorkspace(workspace), "backup-pass");
    expect(encrypted).not.toContain("a.example.test");
    expect(encrypted).not.toContain("dav.example.test");
    const restored = deserializeWorkspace(await decryptBackup(encrypted, "backup-pass"));
    expect(restored.subscriptions[0].source).toBe("https://sub.example.test/link");
    expect(restored.webdav.username).toBe("user");
  });

  it("never serializes a WebDAV password even if one sneaks into state", () => {
    const workspace = sampleWorkspace();
    const polluted = {
      ...workspace,
      webdav: { ...workspace.webdav, password: "must-not-export" },
    } as unknown as Workspace;
    const serialized = serializeWorkspace(polluted);
    expect(serialized).not.toContain("must-not-export");
    const restored = deserializeWorkspace(serialized);
    expect("password" in restored.webdav).toBe(false);
  });

  it("loads pre-2.0 saves that lack the new fields", () => {
    const legacy = JSON.parse(serializeWorkspace(sampleWorkspace())) as Record<string, unknown>;
    delete legacy.latencyHistory;
    delete legacy.autoCheckUpdate;
    delete legacy.webdav;
    const restored = deserializeWorkspace(JSON.stringify(legacy));
    expect(restored.latencyHistory).toEqual({});
    expect(restored.autoCheckUpdate).toBe(true);
    expect(restored.webdav.url).toBe("");
    expect(restored.subscriptions).toHaveLength(1);
  });
});
