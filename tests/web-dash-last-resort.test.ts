// @vitest-environment node
import { expect, it, vi } from "vitest";

import { lastResortTracks, lookupDashNode, matchesDashLastResort } from "../web-server/dash-last-resort";

const address = vi.hoisted(() => ({ ip: "123.14.15.16" }));
vi.mock("node:dns", () => ({
  lookup: (_host: string, _family: number, cb: (error: null, ip: string) => void) => cb(null, address.ip),
}));

const host = "xy123x14x15x16xy.mcdn.bilivideo.cn";
const edgeXyHost = "xy113x207x85x214xy.edge.mountaintoys.cn";
const edgeNamedHost = "lnn8313b.edge.mountaintoys.cn";
const otherPcdnHost = "node01.szbdyd.com";

const baseUrl =
  "https://" +
  host +
  ":8082/v1/resource/upgcxcode/45/23/12345/12345-1-30280.m4s?os=mcdn&mcdnid=12345678&sign=abcdef&deadline=4102444800&upsig=test";
const edgeNb3Url = baseUrl.replace(host, edgeXyHost).replace("12345-1-30280.m4s", "12345_nb3-1-30280.m4s");
const edge4483Url =
  "https://" +
  edgeNamedHost +
  ":4483/upgcxcode/45/23/12345/12345_nb3-1-30280.m4s?e=4102444800&os=mcdn&mcdnid=12345678&deadline=4102444800&upsig=test";
const szbdyd443Url =
  "https://" +
  otherPcdnHost +
  "/upgcxcode/45/23/12345/12345_da2-1-30257.m4s?os=mcdn&mcdnid=12345678&deadline=4102444800&upsig=test";

const track = { id: 30280, mime_type: "audio/mp4", base_url: baseUrl };
const target = new URL("https://api.bilibili.com/x/player/wbi/playurl?cid=12345");

it("enforces public IPv4 on all nodes and exact IP match on xy-encoded nodes", async () => {
  const resolve = (hostname = host) =>
    new Promise((ok, fail) => lookupDashNode(hostname, { family: 4 }, (error, ip) => (error ? fail(error) : ok(ip))));

  expect(await resolve()).toBe("123.14.15.16");

  address.ip = "113.207.85.214";
  expect(await resolve(edgeXyHost)).toBe("113.207.85.214");

  address.ip = "219.235.64.7";
  expect(await resolve(edgeNamedHost)).toBe("219.235.64.7");
  await expect(resolve(edgeXyHost)).rejects.toThrow("Unexpected media node");

  for (const octets of [
    [127, 0, 0, 1],
    [10, 0, 0, 5],
    [172, 16, 0, 1],
    [192, 168, 1, 1],
    [100, 64, 0, 1],
    [169, 254, 169, 254],
  ]) {
    address.ip = octets.join(".");
    await expect(resolve(host)).rejects.toThrow("Unexpected media node");
    await expect(resolve(edgeNamedHost)).rejects.toThrow("Unexpected media node");
  }
  address.ip = "123.14.15.16";
});

it("accepts general MCDN variants while rejecting private, unsigned, privileged-port and mismatched paths", () => {
  expect(matchesDashLastResort(baseUrl, "12345", 30280)).toBe(true);
  expect(matchesDashLastResort(baseUrl.replace("12345-1-30280.m4s", "12345_nb3-1-30280.m4s"), "12345", 30280)).toBe(
    true,
  );
  expect(matchesDashLastResort(edgeNb3Url, "12345", 30280)).toBe(true);
  expect(matchesDashLastResort(edge4483Url, "12345", 30280)).toBe(true);
  expect(matchesDashLastResort(szbdyd443Url, "12345", 30257)).toBe(true);

  for (const url of [
    baseUrl.replace("123x14x15x16", "127x0x0x1"),
    edgeNb3Url.replace("113x207x85x214", "10x0x0x1"),
    baseUrl.replace(host, "123.14.15.16"),
    baseUrl.replace(host, "evil.example.com"),
    baseUrl.replace(host, host + "."),
    baseUrl.replace(host, "localhost"),
    baseUrl.replace(host, "localhost."),
    baseUrl.replace(host, "internal.local"),
    baseUrl.replace(":8082", ":22"),
    baseUrl.replace(":8082", ":80"),
    baseUrl.replace(":8082", ":6379"),
    baseUrl.replace(":8082", ":8083"),
    baseUrl.replace("12345-1-30280.m4s", "12345_-1-30280.m4s"),
    baseUrl.replace("12345-1-30280.m4s", "12345-evil-1-30280.m4s"),
    baseUrl.replace("12345-1-30280.m4s", "extra/12345_nb3-1-30280.m4s"),
    baseUrl.replace("https://", "https://user@"),
    baseUrl.replace("30280", "30216"),
    baseUrl.replace("30280", "80"),
    edge4483Url.replace("upsig=test", "other=test"),
    baseUrl + "&os=mcdn",
    baseUrl.replace("https:", "http:"),
  ]) {
    expect(matchesDashLastResort(url, "12345", 30280)).toBe(false);
  }
  expect(matchesDashLastResort(baseUrl.replace("30280", "80"), "12345", 80)).toBe(false);
});

it("prioritizes xy:8082 nodes first while preserving verified MCDN backups across standard audio tracks", () => {
  const select = (dash: object) => lastResortTracks({ code: 0, data: { dash } }, target);

  expect(
    select({
      audio: [
        {
          id: 30257,
          mimeType: "audio/mp4",
          baseUrl: szbdyd443Url,
        },
        {
          id: 30280,
          mimeType: "audio/mp4",
          baseUrl: edge4483Url,
          backupUrl: [edgeNb3Url],
        },
      ],
    }),
  ).toEqual([
    expect.objectContaining({ id: 30257, values: [szbdyd443Url] }),
    expect.objectContaining({ id: 30280, values: [edgeNb3Url, edge4483Url] }),
  ]);

  const allowed = { baseUrl: "https://upos-sz-test.bilivideo.com/upgcxcode/file.m4s?deadline=1" };
  for (const dash of [
    { video: [track] },
    { audio: [track, allowed] },
    { audio: [track], dolby: { audio: [allowed] } },
    { audio: [track], flac: { audio: allowed } },
  ]) {
    expect(select(dash)).toEqual([]);
  }
});
