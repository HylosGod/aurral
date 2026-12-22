type DiscographyKind = "albums" | "singles" | "compilations" | "archive";

export function artistReleaseKind({
  type,
  secondaryTypes = [],
  typeKnown,
}: {
  type?: string;
  secondaryTypes?: readonly string[];
  typeKnown?: boolean;
}): DiscographyKind {
  // A remix is a normal release of the artist, not archive material.
  if (
    typeKnown === false ||
    secondaryTypes.some((entry) => entry !== "Compilation" && entry !== "Remix")
  )
    return "archive";
  if (type === "Compilation" || secondaryTypes.includes("Compilation")) return "compilations";
  if (type === "Album") return "albums";
  if (type === "EP" || type === "Single") return "singles";
  return "archive";
}
