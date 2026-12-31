import { describe, expect, it } from "vitest";
import { compileOutbound } from "./outbound";
import { parseSubscription } from "./subscription";

describe("socks/http outbounds (#3)", () => {
  it("parses socks5 URI and compiles sing-box socks outbound", () => {
    const { nodes } = parseSubscription("socks5://user:pass@127.0.0.1:1080#local-socks");
    expect(nodes).toHaveLength(1);
    expect(nodes[0].protocol).toBe("socks");
    expect(compileOutbound(nodes[0], "proxy")).toMatchObject({
      type: "socks", version: "5", server: "127.0.0.1", server_port: 1080,
      username: "user", password: "pass",
    });
  });

  it("parses https URI as http outbound with TLS", () => {
    const { nodes } = parseSubscription("https://user:pass@proxy.example.com:8443#secure-http");
    expect(nodes[0].protocol).toBe("http");
    const outbound = compileOutbound(nodes[0], "proxy");
    expect(outbound).toMatchObject({ type: "http", username: "user", password: "pass" });
    expect((outbound.tls as { enabled: boolean }).enabled).toBe(true);
  });

  it("compiles Clash socks/http proxies", () => {
    const { nodes } = parseSubscription([
      "proxies:",
      "  - {name: s1, type: socks5, server: 10.0.0.1, port: 1080, username: u, password: p}",
      "  - {name: h1, type: http, server: 10.0.0.2, port: 8080}",
    ].join("\n"));
    expect(nodes.map(node => node.protocol)).toEqual(["socks", "http"]);
    expect(compileOutbound(nodes[0], "a")).toMatchObject({ type: "socks", username: "u" });
    expect(compileOutbound(nodes[1], "b")).toMatchObject({ type: "http", server_port: 8080 });
  });
});

describe("h2/quic transports (#3)", () => {
  it("compiles VLESS h2 URI to sing-box http transport", () => {
    const { nodes } = parseSubscription(
      "vless://11111111-1111-4111-8111-111111111111@example.com:443?type=h2&security=tls&host=cdn.example.com&path=%2Fh2#h2-node",
    );
    expect(compileOutbound(nodes[0], "proxy").transport).toMatchObject({
      type: "http", host: ["cdn.example.com"], path: "/h2",
    });
  });

  it("compiles Clash quic network", () => {
    const { nodes } = parseSubscription([
      "proxies:",
      "  - {name: q1, type: vless, server: example.com, port: 443, uuid: 11111111-1111-4111-8111-111111111111, network: quic, tls: true}",
    ].join("\n"));
    expect(compileOutbound(nodes[0], "proxy").transport).toEqual({ type: "quic" });
  });
});
