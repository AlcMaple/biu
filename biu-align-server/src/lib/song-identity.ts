import { foldVariants } from "./variant-fold.js";
const MAX_CANDIDATES = 4;
const BRACKET_PAIRS = /【[^】]*】|\[[^\]]*\]|（[^）]*）|\([^)]*\)|「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/g;
const BOOK_QUOTE = /《([^》]+)》/;
const CORNER_QUOTE = /[「『]([^」』]+)[」』]/;
// 无引号时只认大写标记，避免把 Ed Sheeran 或 In The End 当成主题歌说明。
const SONG_MARK =
  /(?:\b(?:OP|ED|OST)\d*(?![a-zA-Z])(?:\s*主题[曲歌])?|插曲|主题[曲歌]|片头[曲歌]|片尾[曲歌]|角色歌)\s*[:：]?\s*/;
const SONG_MARK_BEFORE_QUOTE =
  /(?:\b(?:OP|ED|OST|IN)\d*(?![a-z])(?:\s*主题[曲歌])?|插曲|主题[曲歌]|片头[曲歌]|片尾[曲歌]|角色歌)\s*[:：]?\s*(?:[「『]([^」』]+)[」』]|《([^》]+)》)/i;
const ARTIST_LIST = /[、,，&＆]/;
const SEPARATORS = /\s*[-－—–]\s*|\s*\/\s*|\s+covered?\s+by\s+|\s*cover\s*[:：]?\s+|\s+feat\.?\s+/i;
// 英文噪声词必须是独立单词：不加边界时「Redo」里的 ed 会被当成 ED 删成「R o」
/** 标题里的非歌名噪声词；遇到新的噪声往这里补 */
const NOISE_WORDS =
  /(翻唱|翻调|填词|中字|搬运|官方|原创|完整版|高音质|动态歌词|歌词版|歌词|字幕版|无损|(?<![a-z])(?:MV|PV|Official|Lyric\s*Video|Hi-?Res|OP\d*|ED\d*)(?![a-z]))/gi;

// 「$・¥・€」这类纯符号歌名剥掉标点符号后是空串，会让它与任何曲库结果都对不上；此时退回只去空白，保留符号本身
export const normalize = (s: string) => {
  const folded = foldVariants(s.normalize("NFKC").toLowerCase());
  return folded.replace(/[\s\p{P}\p{S}]/gu, "") || folded.replace(/\s/g, "");
};

// 只有完整歌名比对才把汉字之间的「の」视为「的」，不改歌手名、推荐的身份判定或实际发出的搜索词。
export const songTitleKey = (s: string) => normalize(s).replace(/(?<=\p{Script=Han})の(?=\p{Script=Han})/gu, "的");

const cleanTitle = (s: string) =>
  s
    .replace(NOISE_WORDS, " ")
    .replace(/\s+YH\s*$/i, " ")
    .replace(/\s+/g, " ")
    .trim();

export const extractThemeTitle = (rawTitle: string) => {
  const quote = rawTitle.match(SONG_MARK_BEFORE_QUOTE);
  if (quote) return cleanTitle(quote[1] ?? quote[2]);
  const stripped = rawTitle.replace(BRACKET_PAIRS, " ").replace(/《[^》]*》/g, " ");
  const mark = SONG_MARK.exec(stripped);
  if (!mark) return "";
  return cleanTitle(stripped.slice(mark.index + mark[0].length).split(SEPARATORS)[0]);
};

// 「」可能是歌名，也可能是歌词摘句；保留多个候选，由曲库的歌名、歌手和时长裁决。
export const extractTitleCandidates = (rawTitle: string): string[] => {
  const out: string[] = [];
  const push = (s?: string) => {
    const t = s ? cleanTitle(s) : "";
    if (t && !out.includes(t)) out.push(t);
  };

  push(extractThemeTitle(rawTitle));

  const stripped = rawTitle
    .replace(/\s*covered?\s+by\s+.*$/i, " ")
    .replace(BRACKET_PAIRS, " ")
    .replace(/\s+\S{1,12}(?:翻唱|翻调)/g, " ")
    .replace(/《[^》]*》/g, " ");
  const book = rawTitle.match(BOOK_QUOTE)?.[1];
  const corner = rawTitle.match(CORNER_QUOTE)?.[1];
  if (book && corner) {
    // 《》与「」都可能是作品名。只认括号外独立出现的整词，不拿歌词摘句中的一部分来印证。
    const words = stripped.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
    for (const quoted of [book, corner]) {
      const key = songTitleKey(cleanTitle(quoted));
      if (key.length <= 2) continue;
      const repeated = words.find(word => songTitleKey(word) === key);
      if (!repeated) continue;
      push(quoted);
      push(repeated);
      push(book);
      push(corner);
      return out.slice(0, MAX_CANDIDATES);
    }
  }
  push(book);
  const parts = stripped
    .split(SEPARATORS)
    .map(p => p.replace(NOISE_WORDS, " ").trim())
    .filter(Boolean);

  if (parts.length > 1) {
    // 「歌手-歌名」与「歌名-歌手」都常见，两侧都当候选，让曲库结果裁决
    // 含顿号/逗号的多半是歌手列表，排到最后
    const reversed = parts.slice().reverse();
    [...reversed.filter(p => !ARTIST_LIST.test(p)), ...reversed.filter(p => ARTIST_LIST.test(p))].forEach(push);
    push(corner);
  } else {
    push(corner);
    push(parts[0]);
  }
  push(stripped);
  push(rawTitle.replace(BRACKET_PAIRS, " "));
  return out.slice(0, MAX_CANDIDATES);
};

export function identity(title: string, part?: string) {
  const raw = part && !/^\s*(?:p\s*)?\d+\s*$/i.test(part) ? part : title;
  const versions =
    /翻唱|翻调|現場|现场|伴奏|填[詞词翻]|改[詞词]|原曲|替换|变速|串烧|加速|降速|慢速|混音|纯音乐|改编|演唱会|(?<![a-z])(?:cover|live|remix)(?![a-z])|instrumental|sped up|slowed/i;
  const keys = (s: string) =>
    extractTitleCandidates(s)
      .map(normalize)
      .filter(k => k.length >= 2 && k.length <= 64);
  const tokens = [...new Set([...keys(raw), ...keys(title)])].slice(0, 6);
  const quoted = raw.match(BOOK_QUOTE)?.[1];
  const parts = raw
    .replace(BRACKET_PAIRS, "")
    .split(/[｜|]/)[0]
    .split(SEPARATORS)
    .map(s => normalize(cleanTitle(s)))
    .filter(Boolean);
  const name = quoted ? normalize(quoted) : undefined;
  const artist = quoted ? normalize(cleanTitle(raw.replace(/《[^》]*》/g, "").replace(BRACKET_PAIRS, ""))) : undefined;
  return { tokens, parts, name, artist, ambiguous: versions.test(title + " " + raw) };
}

export function compatible(a: ReturnType<typeof identity>, b: ReturnType<typeof identity>) {
  if (a.ambiguous || b.ambiguous) return false;
  const pairs = ({ name, artist, parts }: typeof a) =>
    name && artist ? [[name, artist]] : parts.length === 2 ? [parts, [parts[1], parts[0]]] : [];
  return pairs(a).some(([n, s]) => n.length >= 2 && n !== s && s && pairs(b).some(([m, t]) => n === m && s === t));
}
