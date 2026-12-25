// @vitest-environment node
import { expect, it, vi } from "vitest";

import { lastResortTracks, lookupDashNode, matchesDashLastResort } from "../web-server/dash-last-resort";
const address = vi.hoisted(() => ({ ip: "123.14.15.16" }));
vi.mock("node:dns", () => ({
  lookup: (_host: string, _family: number, cb: (error: null, ip: string) => void) => cb(null, address.ip),
}));
const host = "xy123x14x15x16xy.mcdn.bilivideo.cn";
const edgeHost = "xy113x207x85x214xy.edge.mountaintoys.cn";
const baseUrl =
  "https://" +
  host +
  ":8082/v1/resource/upgcxcode/45/23/12345/12345-1-30280.m4s?os=mcdn&mcdnid=12345678&sign=abcdef&deadline=4102444800&upsig=test";
const edgeNb3Url = baseUrl.replace(host, edgeHost).replace("12345-1-30280.m4s", "12345_nb3-1-30280.m4s");
const track = { id: 30280, mime_type: "audio/mp4", base_url: baseUrl };
const target = new URL("https://api.bilibili.com/x/player/wbi/playurl?cid=12345");
it("checks the connected address, not only the name", async () => {
  const resolve = (hostname = host) =>
    new Promise((ok, fail) => lookupDashNode(hostname, { family: 4 }, (error, ip) => (error ? fail(error) : ok(ip))));
  expect(await resolve()).toBe(address.ip);
  address.ip = "113.207.85.214";
  expect(await resolve(edgeHost)).toBe("113.207.85.214");
  address.ip = "123.14.15.16";
  for (const ip of ["127.0.0.1", "123.14.15.17"]) {
    address.ip = ip;
    await expect(resolve()).rejects.toThrow("Unexpected media node");
    await expect(resolve(edgeHost)).rejects.toThrow("Unexpected media node");
  }
  address.ip = "123.14.15.16";
});
it("rejects private hosts, wrong audio, credentials and ambiguous or unsigned paths", () => {
  expect(matchesDashLastResort(baseUrl, "12345", 30280)).toBe(true);
  expect(matchesDashLastResort(baseUrl.replace("12345-1-30280.m4s", "12345_nb3-1-30280.m4s"), "12345", 30280)).toBe(
    true,
  );
  expect(matchesDashLastResort(edgeNb3Url, "12345", 30280)).toBe(true);
  for (const url of [
    baseUrl.replace("123x14x15x16", "127x0x0x1"),
    edgeNb3Url.replace("113x207x85x214", "10x0x0x1"),
    edgeNb3Url.replace(edgeHost, "lnn8313b.edge.mountaintoys.cn"),
    baseUrl.replace("12345-1-30280.m4s", "12345_-1-30280.m4s"),
    baseUrl.replace("12345-1-30280.m4s", "12345-evil-1-30280.m4s"),
    baseUrl.replace("12345-1-30280.m4s", "extra/12345_nb3-1-30280.m4s"),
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
  expect(
    select({
      audio: [
        {
          id: 30216,
          mimeType: "audio/mp4",
          baseUrl: baseUrl.replace("12345-1-30280.m4s", "12345_nb3-1-30216.m4s"),
          backupUrl: [edgeNb3Url.replace(edgeHost + ":8082/v1/resource", "lnn8313b.edge.mountaintoys.cn:4483")],
        },
        {
          id: 30280,
          mimeType: "audio/mp4",
          baseUrl: edgeNb3Url.replace(edgeHost + ":8082/v1/resource", "lnn8313b.edge.mountaintoys.cn:4483"),
          backupUrl: [edgeNb3Url],
        },
      ],
    }),
  ).toEqual([
    expect.objectContaining({ id: 30216, value: baseUrl.replace("12345-1-30280.m4s", "12345_nb3-1-30216.m4s") }),
    expect.objectContaining({ id: 30280, value: edgeNb3Url }),
  ]);
  for (const dash of [
    { video: [track] },
    { audio: [track, allowed] },
    { audio: [track], dolby: { audio: [allowed] } },
    { audio: [track], flac: { audio: allowed } },
  ]) {
    expect(select(dash)).toEqual([]);
  }
});
