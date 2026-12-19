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
