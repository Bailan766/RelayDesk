import { describe, expect, it } from "vitest";
import { parseSubscription } from "./subscription";
import { buildSingleNodeMihomoConfig, mihomoProxyFromNode, needsMihomoCore } from "./mihomoNode";
import { connectionSupport } from "./config";

const uuid = "00000000-0000-4000-8000-000000000000";
const encryption = "mlkem768x25519plus.native.0rtt.examplekey";

function onlyNode(text: string) {
  const { nodes } = parseSubscription(text);
  expect(nodes).toHaveLength(1);
  return nodes[0];
}

describe("needsMihomoCore", () => {
  it("detects VLESS encryption and XHTTP, leaves plain nodes to sing-box", () => {
    expect(needsMihomoCore(onlyNode(
      `vless://${uuid}@node.example.test:443?security=reality&encryption=${encryption}&pbk=example-public-key&sid=ab12&sni=www.example.test&fp=chrome&flow=xtls-rprx-vision&type=tcp#enc`,
    ))).toBe(true);
    expect(needsMihomoCore(onlyNode(
      `vless://${uuid}@node.example.test:443?security=tls&type=xhttp&path=%2Fx&host=cdn.example.test&mode=stream-up#xhttp`,
    ))).toBe(true);
    expect(needsMihomoCore(onlyNode(
      `vless://${uuid}@node.example.test:443?security=reality&encryption=none&pbk=example-public-key&type=tcp#plain`,
    ))).toBe(false);
    expect(needsMihomoCore(onlyNode("trojan://fixture-password@node.example.test:443?sni=node.example.test#trojan"))).toBe(false);
  });
});

describe("mihomoProxyFromNode", () => {
  it("converts an encryption + Reality share link", () => {
    const node = onlyNode(
      `vless://${uuid}@node.example.test:13805?security=reality&encryption=${encryption}&pbk=example-public-key&sid=ab12&sni=www.example.test&fp=chrome&flow=xtls-rprx-vision&type=tcp#enc-node`,
    );
    expect(mihomoProxyFromNode(node)).toEqual({
      name: "enc-node", type: "vless", server: "node.example.test", port: 13805, uuid, udp: true,
      flow: "xtls-rprx-vision", encryption, tls: true, servername: "www.example.test",
      "client-fingerprint": "chrome",
      "reality-opts": { "public-key": "example-public-key", "short-id": "ab12" },
    });
  });

  it("converts an XHTTP share link", () => {
    const node = onlyNode(
      `vless://${uuid}@node.example.test:443?security=tls&sni=node.example.test&type=xhttp&path=%2Fdownload&host=cdn.example.test&mode=packet-up#xhttp-node`,
    );
    expect(mihomoProxyFromNode(node)).toMatchObject({
      network: "xhttp", tls: true, servername: "node.example.test",
      "xhttp-opts": { path: "/download", host: "cdn.example.test", mode: "packet-up" },
    });
  });

  it("rejects unconvertible parameters instead of guessing", () => {
    const badMode = onlyNode(
      `vless://${uuid}@node.example.test:443?security=tls&type=xhttp&mode=bogus#bad`,
    );
    expect(mihomoProxyFromNode(badMode)).toBeNull();
    const noKey = onlyNode(
      `vless://${uuid}@node.example.test:443?security=reality&encryption=${encryption}#nokey`,
    );
    expect(mihomoProxyFromNode(noKey)).toBeNull();
  });

  it("passes Clash fields through a whitelist", () => {
    const node = onlyNode([
      "proxies:",
      `  - name: clash-enc`,
      "    type: vless",
      "    server: node.example.test",
      "    port: 443",
      `    uuid: ${uuid}`,
      `    encryption: ${encryption}`,
      "    network: xhttp",
      "    tls: true",
      "    servername: node.example.test",
      "    xhttp-opts: { path: /x, mode: stream-one }",
      "    dialer-proxy: should-not-survive",
    ].join("\n"));
    const proxy = mihomoProxyFromNode(node);
    expect(proxy).toMatchObject({ encryption, network: "xhttp", "xhttp-opts": { path: "/x", mode: "stream-one" } });
    expect(proxy).not.toHaveProperty("dialer-proxy");
  });

  it("converts sing-box definitions", () => {
    const node = onlyNode(JSON.stringify({
      outbounds: [{
        type: "vless", tag: "sb-enc", server: "node.example.test", server_port: 443, uuid,
        flow: "xtls-rprx-vision", encryption,
        tls: { enabled: true, server_name: "www.example.test", utls: { enabled: true, fingerprint: "chrome" },
               reality: { enabled: true, public_key: "example-public-key", short_id: "ab12" } },
        transport: { type: "xhttp", path: "/x", host: "cdn.example.test", mode: "auto" },
      }],
    }));
    expect(needsMihomoCore(node)).toBe(true);
    expect(mihomoProxyFromNode(node)).toMatchObject({
      name: "sb-enc", encryption, network: "xhttp",
      "reality-opts": { "public-key": "example-public-key", "short-id": "ab12" },
      "xhttp-opts": { path: "/x", host: "cdn.example.test", mode: "auto" },
    });
  });
});

describe("buildSingleNodeMihomoConfig", () => {
  it("builds a minimal one-node profile", () => {
    const node = onlyNode(`vless://${uuid}@node.example.test:443?security=tls&type=xhttp&path=%2Fx#only`);
    const config = buildSingleNodeMihomoConfig(node);
    expect(config?.["proxy-groups"]).toEqual([{ name: "PROXY", type: "select", proxies: ["only"] }]);
    expect(config?.rules).toEqual(["MATCH,PROXY"]);
    expect(config?.proxies).toHaveLength(1);
  });

  it("renames reserved node names", () => {
    const node = onlyNode(`vless://${uuid}@node.example.test:443?security=tls&type=xhttp#DIRECT`);
    expect(buildSingleNodeMihomoConfig(node)?.proxies).toMatchObject([{ name: "RelayDesk 节点" }]);
  });
});

describe("connectionSupport integration", () => {
  it("marks encryption/XHTTP nodes connectable via Mihomo", () => {
    const enc = onlyNode(`vless://${uuid}@node.example.test:443?security=reality&encryption=${encryption}&pbk=example-public-key#enc`);
    expect(connectionSupport(enc)).toBeNull();
    const xhttp = onlyNode(`vless://${uuid}@node.example.test:443?security=tls&type=xhttp&path=%2Fx#xhttp`);
    expect(connectionSupport(xhttp)).toBeNull();
  });

  it("keeps genuinely unsupported nodes unavailable with a reason", () => {
    const bad = onlyNode(`vless://${uuid}@node.example.test:443?security=tls&type=xhttp&mode=bogus#bad`);
    expect(connectionSupport(bad)).toContain("Mihomo");
  });
});
