import type { IdentifyMatch } from "../utils/api/endpoints/identify.ts";
import RouteLink from "./RouteLink";

export function RecognizedMatchCard({ match }: { match: IdentifyMatch }) {
  const albumHref = match.library?.albumId
    ? `/album/${encodeURIComponent(String(match.library.albumId))}${
        match.library.trackId
          ? `?track=${encodeURIComponent(String(match.library.trackId))}`
          : ""
      }`
    : null;
  const searchHref = `/search?q=${encodeURIComponent(
    [match.title, match.artistName].filter(Boolean).join(" "),
  )}`;
  return (
    <section className="recognized-match" aria-label="Recognized song">
      <span className="recognized-match__eyebrow">Recognized</span>
      <div className="recognized-match__body">
        {match.artworkUrl ? (
          <img className="recognized-match__art" src={match.artworkUrl} alt="" />
        ) : null}
        <div className="recognized-match__copy">
          <strong className="recognized-match__title">{match.title}</strong>
          <span className="recognized-match__meta">
            {[match.artistName, match.albumTitle].filter(Boolean).join(" · ")}
          </span>
          <span className="recognized-match__actions">
            <span
              className={`recognized-match__badge${
                match.library ? "" : " recognized-match__badge--missing"
              }`}
            >
              {match.library ? "In your library" : "Not in your library"}
            </span>
            {albumHref ? (
              <RouteLink className="recognized-match__link" to={albumHref}>
                Open the album
              </RouteLink>
            ) : null}
            {!match.library ? (
              <RouteLink className="recognized-match__link" to={searchHref}>
                Find it to download
              </RouteLink>
            ) : null}
            {match.shazamUrl ? (
              <a
                className="recognized-match__link"
                href={match.shazamUrl}
                target="_blank"
                rel="noreferrer"
              >
                Shazam
              </a>
            ) : null}
          </span>
        </div>
      </div>
    </section>
  );
}
