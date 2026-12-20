// 填词歌（旋律沿用原曲、歌词整首重写的同人二创）在歌词平台上搜不到；标题里写的原曲名反而会被当成歌名，配上原曲的歌词。
// 标题带这些标记就不按标题搜，直接从视频画面识别。偶尔有标题写「原曲」的普通翻唱也会走这条路，结果仍是画面上的歌词，一般不会更差
const TIANCI_MARKS = /填词|填翻|改词|原曲|替换/;

export const looksLikeTianci = (title: string) => TIANCI_MARKS.test(title);
