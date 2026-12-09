export interface MediaInfo {
  id: string;
  originalName: string;
  mime: string;
  size: number;
  sha256: string;
  expiresAt: number;
}

/** Implemented by the media store (Phase 4). The messaging service only depends on this. */
export interface MediaResolver {
  get(id: string): MediaInfo | undefined;
  /** Reads the stored bytes; implementations must refuse expired or missing files. */
  read(id: string): Promise<Buffer>;
}
