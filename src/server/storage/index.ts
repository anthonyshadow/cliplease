import "server-only";
import { deriveSubkey } from "../crypto/token-cipher";
import { env, r2Config } from "../env";
import { createLocalStorage, type LocalStorage } from "./local";
import { createR2Storage } from "./r2";

// Private object storage (02 §5.9, 07 D61, D80): keys only, signed short-lived URLs only. STORAGE_DRIVER picks Cloudflare
// R2 (P23) or the local driver (development and test only, 07 D51).

/** The headers a single PUT sends: the signed type, and If-None-Match: * so a key is written once (Q-36, Q-253). */
export type PutHeaders = { "Content-Type": string; "If-None-Match": "*" };

export interface ObjectStorage {
  /**
   * A single PUT (posters). It signs the exact type and size and is written once (owner answers Q-36, Q-253): the body
   * must match both, and a second PUT to the key answers 412.
   */
  presignPut(i: {
    key: string;
    contentType: string;
    contentLength: number;
    expiresIn: number;
  }): Promise<{ url: string; headers: PutHeaders }>;
  createMultipart(i: {
    key: string;
    contentType: string;
  }): Promise<{ uploadId: string }>;
  /** An UploadPart URL for a part of exactly `contentLength` bytes: no checksum parameters (R2, 07 D80). */
  presignPart(i: {
    key: string;
    uploadId: string;
    partNumber: number;
    contentLength: number;
    expiresIn: number;
  }): Promise<string>;
  listParts(i: {
    key: string;
    uploadId: string;
  }): Promise<
    Array<{ partNumber: number; size: number; etag: string }> | "no_such_upload"
  >;
  completeMultipart(i: {
    key: string;
    uploadId: string;
    parts: Array<{ partNumber: number; etag: string }>;
  }): Promise<void>;
  /** A missing upload is fine (NoSuchUpload → ok). */
  abortMultipart(i: { key: string; uploadId: string }): Promise<void>;
  head(
    key: string,
  ): Promise<{ size: number; contentType: string | null } | null>;
  /** Bytes `start`..`end` inclusive; fewer when the object is shorter. */
  readRange(key: string, start: number, end: number): Promise<Uint8Array>;
  presignGet(i: {
    key: string;
    expiresIn: number;
    disposition: string;
    contentType?: string;
  }): Promise<string>;
  putSmall(key: string, body: Uint8Array, contentType: string): Promise<void>;
  /** The caller reads or cancels `body`: on R2 an unread body holds one of the client's pooled connections. */
  getStream(key: string): Promise<{
    body: ReadableStream<Uint8Array>;
    contentType: string | null;
    size: number;
  } | null>;
  /** A missing object is fine. */
  delete(key: string): Promise<void>;
  /** Every object under a folder `prefix` (ending in `/`) and when it was written; [] when there is none. */
  list(prefix: string): Promise<Array<{ key: string; lastModified: Date }>>;
}

let local: LocalStorage | undefined;

/** The local driver behind STORAGE_DRIVER=local (07 D51 allows it only in development and test). */
export function localDriver(): LocalStorage {
  local ??= createLocalStorage({
    appUrl: env.APP_URL,
    subkey: deriveSubkey("local-storage-url"),
  });
  return local;
}

let r2: ObjectStorage | undefined;

/** The driver env.STORAGE_DRIVER names: one R2 client per process, or the local driver. */
export function storage(): ObjectStorage {
  if (env.STORAGE_DRIVER === "local") return localDriver();
  r2 ??= createR2Storage(r2Config());
  return r2;
}
