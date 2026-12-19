// Turns a spoken request into library search queries, most literal first.
// "Crooked Smile by J Cole" is searched as spoken, then without the leading
// command words and finally without the "by" separator, because the library
// search matches titles and artists together.

const LEADING_COMMAND =
  /^(?:(?:hey|ok)\s+)?(?:aurral[,\s]+)?(?:please\s+)?(?:play|put on|search for|find|listen to)\s+/i;

const collapse = (value: string) => value.replace(/\s+/g, " ").trim();

const SHORTHAND: Record<string, string> = {
  txt: "text",
  txts: "texts",
  msg: "message",
  msgs: "messages",
  thru: "through",
  nite: "night",
  luv: "love",
  boyz: "boys",
  girlz: "girls",
};
const LONGHAND = Object.fromEntries(
  Object.entries(SHORTHAND).map(([short, long]) => [long, short]),
);

const replaceWords = (value: string, map: Record<string, string>) =>
  value.replace(/\p{L}+/gu, (word) => map[word.toLowerCase()] ?? word);

export const expandAbbreviations = (value: string) => replaceWords(value, SHORTHAND);
const contractAbbreviations = (value: string) => replaceWords(value, LONGHAND);

const abbreviationVariants = (value: string) =>
  [expandAbbreviations(value), contractAbbreviations(value)].filter(
    (variant) => variant !== value,
  );

const NUMBER_WORDS: Record<string, string> = {
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  sixty: "60",
  seventy: "70",
  eighty: "80",
  ninety: "90",
};

/** Albums are often titled with digits ("1 on a 1") while people say words. */
export const digitizeNumberWords = (value: string) =>
  value.replace(
    /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b/gi,
    (word) => NUMBER_WORDS[word.toLowerCase()] ?? word,
  );

export function voiceQueryVariants(raw: string) {
  const spoken = collapse(String(raw));
  if (!spoken) return [];
  const withoutCommand = collapse(spoken.replace(LEADING_COMMAND, ""));
  const withoutBy = collapse(withoutCommand.replace(/\s+by\s+/i, " "));
  const bases = [spoken, withoutCommand, withoutBy];
  return [
    ...new Set(
      bases.flatMap((base) => [
        base,
        ...abbreviationVariants(base),
        digitizeNumberWords(base),
        digitizeNumberWords(expandAbbreviations(base)),
      ]),
    ),
  ].filter(Boolean);
}

export const normalizeVoiceText = (value: string) =>
  expandAbbreviations(String(value))
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** "Flower Boy by Tyler the Creator" -> album title and artist hint. */
export function albumQueryParts(raw: string) {
  const text = collapse(String(raw));
  const match = /^(.*?)\s+by\s+(.*)$/i.exec(text);
  if (!match) return { title: text, artist: "" };
  const [, title = "", artist = ""] = match;
  return { title: title.trim(), artist: artist.trim() };
}

/** Drop "(feat. ...)" / "[remix]" decorations from a provider's track title. */
export const coreTrackTitle = (value: string) =>
  String(value)
    .replace(/\s*[[(][^)\]]*[)\]]/g, " ")
    .replace(/\b(?:feat|featuring|ft)\.?\s+.*$/i, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The lead artist of a provider's credit list. A single comma is usually part
 * of the name ("Tyler, The Creator"); two or more separate a list of artists.
 */
export const primaryArtistName = (value: string) => {
  const text = String(value).trim();
  const commaParts = text.split(",");
  const base = commaParts.length > 2 ? (commaParts[0] ?? "") : text;
  return (
    base
      .split(/\s*(?:&|\band\b|\bfeat\.?\b|\bfeaturing\b|\bwith\b)\s*/i)[0]
      ?.trim() ?? ""
  );
};

export type SearchCandidate = { query: string; artist?: string };

/**
 * Search candidates for a recognized track, in order. The lead artist comes
 * first (a collaboration is still the lead's song), then the full credit (a
 * band like Earth, Wind & Fire is one artist), then the title, and finally the
 * artist alone so a track missing from every provider still opens a catalog.
 */
export function searchCandidates({
  title,
  artistName,
  libraryArtistName,
}: {
  title: string;
  artistName: string;
  libraryArtistName?: string | null;
}): SearchCandidate[] {
  const core = coreTrackTitle(title);
  const fullArtist = String(libraryArtistName || artistName || "").trim();
  const leadArtist = primaryArtistName(fullArtist);
  const candidates: SearchCandidate[] = [
    { query: [leadArtist, core].filter(Boolean).join(" ") },
    { query: [fullArtist, core].filter(Boolean).join(" ") },
    { query: core },
    ...(leadArtist ? [{ query: leadArtist, artist: leadArtist }] : []),
    ...(fullArtist && fullArtist !== leadArtist
      ? [{ query: fullArtist, artist: fullArtist }]
      : []),
  ];
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (!candidate.query || seen.has(candidate.query)) return false;
    seen.add(candidate.query);
    return true;
  });
}

/** How well a library track answers a spoken query, used to pick a variant. */
export function scoreVoiceTrack(track: { title: string; artistName: string }, query: string) {
  const wanted = normalizeVoiceText(query);
  const title = normalizeVoiceText(track.title);
  const artist = normalizeVoiceText(track.artistName);
  if (!wanted || !title) return { points: 0, exact: false };
  if (title === wanted) return { points: 3, exact: true };
  if (title.includes(wanted) || wanted.includes(title)) return { points: 2, exact: false };
  if (artist === wanted) return { points: 2, exact: false };
  const words = wanted.split(" ").filter(Boolean);
  const wordsHeard = new Set(`${title} ${artist}`.split(" ").filter(Boolean));
  const related = words.length > 0 && words.every((word) => wordsHeard.has(word));
  return { points: related ? 1 : 0, exact: false };
}

export function matchesAlbum(
  album: { title: string; artistName: string },
  { title, artist }: { title: string; artist: string },
) {
  const albumTitle = normalizeVoiceText(album.title);
  if (!albumTitle || albumTitle !== normalizeVoiceText(title)) return false;
  if (!artist) return true;
  const albumArtist = normalizeVoiceText(album.artistName);
  const wanted = normalizeVoiceText(artist);
  return Boolean(
    albumArtist && wanted && (albumArtist.includes(wanted) || wanted.includes(albumArtist)),
  );
}
