import { describe, expect, it } from "vitest";
import { analyzeMigration } from "./migration";

// Fixture credentials are placeholders for example.test only.
const clashYaml = `
mixed-port: 7890
proxies:
  - name: Tokyo 01
    type: vless
    server: tokyo.example.test
    port: 443
    uuid: 00000000-0000-4000-8000-000000000000
    tls: true
    network: ws
    ws-opts: { path: /fixture }
  - name: Osaka 01
    type: hysteria2
    server: osaka.example.test
    port: 8443
    password: fixture-password
proxy-groups:
  - name: Proxy
    type: select
    proxies: [Tokyo 01, Osaka 01]
rules:
  - DOMAIN-SUFFIX,example.test,Proxy
  - MATCH,DIRECT
`;

const shareLinks = [
  "vless://00000000-0000-4000-8000-000000000000@a.example.test:443?security=tls&type=ws&path=%2Ffixture#Node%20A",
  "trojan://fixture-password@b.example.test:443?sni=b.example.test#Node%20B",
  "not-a-node-line",
].join("\n");

describe("migration import preview", () => {
  it("recognizes Clash Verge Rev / Mihomo Party YAML with groups and rules", () => {
    const preview = analyzeMigration(clashYaml);
    expect(preview.source).toBe("clash-family");
    expect(preview.nodeCount).toBe(2);
    expect(preview.protocols).toEqual([["hysteria2", 1], ["vless", 1]]);
    expect(preview.hasMihomoProfile).toBe(true);
    expect(preview.policySections).toContain("策略组");
    expect(preview.policySections).toContain("分流");
    expect(preview.error).toBeUndefined();
  });

  it("recognizes v2rayN share links and reports unusable lines", () => {
    const preview = analyzeMigration(shareLinks);
    expect(preview.source).toBe("v2rayn-links");
    expect(preview.nodeCount).toBe(2);
    expect(preview.warnings).toHaveLength(1);
    expect(preview.hasMihomoProfile).toBe(false);
  });

  it("recognizes a v2rayN base64 subscription blob", () => {
    const blob = btoa(shareLinks.split("\n").slice(0, 2).join("\n"));
    const preview = analyzeMigration(blob);
    expect(preview.source).toBe("v2rayn-subscription");
    expect(preview.nodeCount).toBe(2);
  });

  it("recognizes sing-box JSON and subscription URLs", () => {
    const singBox = JSON.stringify({
      outbounds: [{
        type: "vless", tag: "A", server: "a.example.test", server_port: 443,
        uuid: "00000000-0000-4000-8000-000000000000", tls: { enabled: true },
      }],
    });
    expect(analyzeMigration(singBox)).toMatchObject({ source: "sing-box", nodeCount: 1 });
    expect(analyzeMigration("https://sub.example.test/link?token=fixture"))
      .toMatchObject({ source: "subscription-url", nodeCount: 0 });
  });

  it("reports unparseable content instead of throwing", () => {
    const preview = analyzeMigration("hello world, no nodes here");
    expect(preview.nodeCount).toBe(0);
    expect(preview.error).toBeTruthy();
    expect(analyzeMigration("   ").error).toBeTruthy();
  });
});
