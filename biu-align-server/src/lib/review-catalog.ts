// 仅供本机沙盒共用的虚构投稿。用稳定的 BV 和分 P，刷新后仍能按相同身份复核。
export const reviewSongs = ["晴天", "七里香", "稻香", "夜曲", "青花瓷", "花海", "搁浅", "轨迹", "简单爱", "安静"];
export const reviewFolderId = 89001001;
export const reviewFolderTitle = "失效歌曲替换测试";
export const reviewCases = [
  "正常确认",
  "多个候选",
  "错歌排第一",
  "手动搜索",
  "查询出错",
  "已替换",
  "替换后再次失效",
  "候选下架",
  "歌单已有",
  "多分 P",
];
export function reviewVideo(song: number, version: number) {
  const index = song * 10 + version;
  const bvid = "BV1" + String(710000000 + index).replaceAll("0", "Z");
  const digits = Array.from(bvid);
  [digits[3], digits[9]] = [digits[9], digits[3]];
  [digits[4], digits[7]] = [digits[7], digits[4]];
  const alphabet = "FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf";
  const aid = Number(
    (digits.slice(3).reduce((n, ch) => n * 58n + BigInt(alphabet.indexOf(ch)), 0n) & ((1n << 51n) - 1n)) ^
      23442827791579n,
  );
  const name = reviewSongs[song];
  const opEd = song === 9 && version === 4;
  const multi = song === 9 && version === 1;
  const title = opEd
    ? "安静 · OP & ED 合集"
    : version === 0
      ? "周杰伦《" + name + "》"
      : multi
        ? "演唱作品精选合集"
        : name + " - 周杰伦｜" + ["", "歌词版", "高清版", "收藏版", "手搜版", "现场版"][version];
  const page = multi ? 2 : 1;
  const duration = 60;
  const part = opEd ? "OP · 安静" : multi ? "周杰伦《安静》" : "P1";
  const cid = 720000000 + index;
  const pages = [
    ...(multi ? [{ cid: 730000001, page: 1, part: "片头", duration: 10 }] : []),
    { cid, page, part, duration },
    ...(opEd ? [{ cid: 730000002, page: 2, part: "ED · 片尾曲", duration: 55 }] : []),
  ];
  return {
    song,
    version,
    aid,
    bvid,
    title,
    duration,
    page,
    part,
    cid,
    pages,
    videos: pages.length,
    owner: { name: ["旧投稿", "旋律档案", "唱片收藏室", "回声电台", "音乐剪辑室", "现场录音馆"][version] },
  };
}
export const reviewVideos = reviewSongs.flatMap((_, i) => [0, 1, 2, 3, 4, 5].map(v => reviewVideo(i, v)));
