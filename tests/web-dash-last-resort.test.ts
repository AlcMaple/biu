// @vitest-environment node
import { expect, it, vi } from "vitest";

import { lastResortTracks, lookupDashNode, matchesDashLastResort } from "../web-server/dash-last-resort";
const address = vi.hoisted(() => ({ ip: "123.14.15.16" }));
vi.mock("node:dns", () => ({
  lookup: (_host: string, _family: number, cb: (error: null, ip: string) => void) => cb(null, address.ip),
}));
const host = "xy123x14x15x16xy.mcdn.bilivideo.cn";
const baseUrl =
  "https://" +
  host +
  ":8082/v1/resource/upgcxcode/45/23/12345/12345-1-30280.m4s?os=mcdn&mcdnid=12345678&sign=abcdef&deadline=4102444800&upsig=test";
const track = { id: 30280, mime_type: "audio/mp4", base_url: baseUrl };
const target = new URL("https://api.bilibili.com/x/player/wbi/playurl?cid=12345");
it("checks the connected address, not only the name", async () => {
  const resolve = () =>
    new Promise((ok, fail) => lookupDashNode(host, { family: 4 }, (error, ip) => (error ? fail(error) : ok(ip))));
  expect(await resolve()).toBe(address.ip);
  for (const ip of ["127.0.0.1", "123.14.15.17"]) {
    address.ip = ip;
    await expect(resolve()).rejects.toThrow("Unexpected media node");
  }
});
it("rejects private hosts, wrong audio, credentials and ambiguous or unsigned paths", () => {
  expect(matchesDashLastResort(baseUrl, "12345", 30280)).toBe(true);
  for (const url of [
    baseUrl.replace("123x14x15x16", "127x0x0x1"),
    baseUrl.replace("https://", "https://user@"),
    baseUrl.replace("30280", "30216"),
    baseUrl.replace("upsig=", "other="),
    baseUrl + "&os=mcdn",
    baseUrl.replace("https:", "http:"),
  ]) {
    expect(matchesDashLastResort(url, "12345", 30280)).toBe(false);
  }
});
it("never substitutes video or competes with an eligible track, even an expired one", () => {
  const allowed = { baseUrl: "https://upos-sz-test.bilivideo.com/upgcxcode/file.m4s?deadline=1" };
  const select = (dash: object) => lastResortTracks({ code: 0, data: { dash } }, target);
  expect(select({ audio: [track] })).toHaveLength(1);
  for (const dash of [
    { video: [track] },
    { audio: [track, allowed] },
    { audio: [track], dolby: { audio: [allowed] } },
    { audio: [track], flac: { audio: allowed } },
  ]) {
    expect(select(dash)).toEqual([]);
  }
});
