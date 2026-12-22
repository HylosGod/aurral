export const GRANULAR_PERMISSIONS = {
  accessPlaylists: true,
  addArtist: true,
  addAlbum: true,
  changeMonitoring: false,
  deleteArtist: false,
  deleteAlbum: false,
  deleteTrack: false,
};

export const granularPerms = [
  { key: "accessPlaylists", label: "Access playlists" },
  { key: "addArtist", label: "Add artist (and add them to monitoring)" },
  { key: "addAlbum", label: "Add album" },
  { key: "changeMonitoring", label: "Change or stop artist monitoring" },
  { key: "deleteArtist", label: "Delete artists" },
  { key: "deleteAlbum", label: "Delete albums" },
  { key: "deleteTrack", label: "Delete tracks" },
] as const;
