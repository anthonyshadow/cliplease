import "server-only";

/** Thrown by completeMultipart: the upload is gone, or its parts don't make one file under R2's rules. */
export class MultipartError extends Error {
  constructor(readonly reason: "no_such_upload" | "invalid_part") {
    super(reason);
    this.name = "MultipartError";
  }
}

/**
 * A key, upload id or folder prefix a driver refuses before any I/O: the local driver's path traversal or stray
 * character; any driver's list prefix without its trailing `/`.
 */
export class StorageKeyError extends Error {
  constructor() {
    super("invalid storage key");
    this.name = "StorageKeyError";
  }
}
