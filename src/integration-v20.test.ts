import { describe, expect, it } from "vitest";
import { deserializeWorkspace, emptyWorkspace, serializeWorkspace } from "./workspace";
import { buildSingleNodeMihomoConfig, needsMihomoCore } from "./mihomoNode";
import { parseSubscription } from "./subscription";

// 2.0 integration guards: the four workstreams (TUN fix, protocol/subscription,
// network safety, client experience) must compose without breaking old data
// or leaking secrets into exports.
describe("2.0 integration", () => {
  it("loads a pre-2.0 workspace shape with safe defaults for every new field", () => {
    const legacy = JSON.parse(serializeWorkspace({ ...emptyWorkspace, entryMode: "tun" }));
    // Simulate a pre-2.0 save: none of the new fields exist.
    delete legacy.killSwitch;
    delete legacy.latencyHistory;
    delete legacy.autoCheckUpdate;
    delete legacy.webdav;
    const ws = deserializeWorkspace(JSON.stringify(legacy));
    expect(ws.killSwitch).toBe(false);
    expect(ws.latencyHistory).toEqual({});
    expect(ws.autoCheckUpdate).toBe(true);
    expect(ws.webdav).toEqual(emptyWorkspace.webdav);
    expect(ws.entryMode).toBe("tun");
  });

  it("round-trips all 2.0 fields and never serializes a WebDAV password", () => {
    const ws = {
      ...emptyWorkspace,
      killSwitch: true,
      autoCheckUpdate: false,
      webdav: { ...emptyWorkspace.webdav, url: "https://dav.example.test/", username: "user" },
    };
    const saved = serializeWorkspace(ws as never);
    expect(saved).not.toContain("password");
    const restored = deserializeWorkspace(saved);
    expect(restored.killSwitch).toBe(true);
    expect(restored.autoCheckUpdate).toBe(false);
    expect(restored.webdav.url).toBe("https://dav.example.test/");
    expect(restored.webdav.username).toBe("user");
  });

  it("routes a VLESS encryption node to a Mihomo single-node config", () => {
    const link =
      "vless://00000000-0000-4000-8000-000000000000@node.example.test:443" +
      "?security=reality&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=abcd" +
      "&encryption=mlkem768x25519plus.native.0rtt.example&flow=xtls-rprx-vision#enc";
    const parsed = parseSubscription(link);
    const node = parsed.nodes[0];
    expect(node).toBeTruthy();
    expect(needsMihomoCore(node)).toBe(true);
    const config = buildSingleNodeMihomoConfig(node);
    expect(config).toBeTruthy();
    expect(JSON.stringify(config)).toContain("mlkem768x25519plus");
    expect(config?.rules).toEqual(["MATCH,PROXY"]);
  });

  it("keeps a plain node on the sing-box path", () => {
    const parsed = parseSubscription(
      "vless://00000000-0000-4000-8000-000000000000@node.example.test:443?security=tls#plain",
    );
    expect(needsMihomoCore(parsed.nodes[0])).toBe(false);
  });
});
