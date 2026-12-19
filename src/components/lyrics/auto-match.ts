import platform from "@/platform";

import { matchWithSources } from "./auto-match-core";

export {
  AUTO_MATCH_VERSION,
  extractTitleCandidates,
  extractSongInfo,
  titleIncludesSong,
  songsMatchTitle,
  type AutoMatchOutcome,
  type AutoLyricsResult,
} from "./auto-match-core";
export const autoMatchLyrics = matchWithSources.bind(null, platform);
