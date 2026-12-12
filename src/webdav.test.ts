import { describe, expect, it } from "vitest";
import {
  defaultWebDavSettings,
  sanitizeWebDavSettings,
  webDavConfigured,
  webDavFileUrl,
} from "./webdav";

describe("webdav settings", () => {
  it("joins base URL and remote path with encoding", () => {
    expect(webDavFileUrl({
      url: "https://dav.example.test/remote.php/dav/files/user/",
      username: "user",
      remotePath: "relaydesk/my backup.enc.json",
      lastSyncAt: null,
    })).toBe("https://dav.example.test/remote.php/dav/files/user/relaydesk/my%20backup.enc.json");
  });

  it("requires HTTPS except on loopback and rejects embedded credentials", () => {
    const base = { ...defaultWebDavSettings, username: "u" };
    expect(() => webDavFileUrl({ ...base, url: "http://dav.example.test/" })).toThrow("HTTPS");
    expect(webDavFileUrl({ ...base, url: "http://127.0.0.1:8080/dav" })).toContain("127.0.0.1");
    expect(() => webDavFileUrl({ ...base, url: "https://u:p@dav.example.test/" })).toThrow("不要写进");
    expect(() => webDavFileUrl({ ...base, url: "https://dav.example.test", remotePath: "../escape" })).toThrow("路径无效");
    expect(() => webDavFileUrl({ ...base, url: "" })).toThrow("填写");
  });

  it("sanitizes persisted settings and never carries a password field", () => {
    const clean = sanitizeWebDavSettings({
      url: " https://dav.example.test/dav ",
      username: " user ",
      remotePath: "",
      lastSyncAt: 123,
      password: "should-be-dropped",
    });
    expect(clean).toEqual({
      url: "https://dav.example.test/dav",
      username: "user",
      remotePath: defaultWebDavSettings.remotePath,
      lastSyncAt: 123,
    });
    expect("password" in clean).toBe(false);
    expect(sanitizeWebDavSettings("junk")).toEqual(defaultWebDavSettings);
    expect(webDavConfigured({ ...clean })).toBe(true);
    expect(webDavConfigured(defaultWebDavSettings)).toBe(false);
  });
});
