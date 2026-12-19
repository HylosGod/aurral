// Turns a spoken request into library search queries, most literal first.
// "Crooked Smile by J Cole" is searched as spoken, then without the leading
// command words and finally without the "by" separator, because the library
// search matches titles and artists together.

const LEADING_COMMAND =
  /^(?:(?:hey|ok)\s+)?(?:aurral[,\s]+)?(?:please\s+)?(?:play|put on|search for|find|listen to)\s+/i;

const collapse = (value: string) => value.replace(/\s+/g, " ").trim();

export function voiceQueryVariants(raw: string) {
  const spoken = collapse(String(raw));
  if (!spoken) return [];
  const withoutCommand = collapse(spoken.replace(LEADING_COMMAND, ""));
  const withoutBy = collapse(withoutCommand.replace(/\s+by\s+/i, " "));
  return [...new Set([spoken, withoutCommand, withoutBy])].filter(Boolean);
}

export const normalizeVoiceText = (value: string) =>
  String(value)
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
