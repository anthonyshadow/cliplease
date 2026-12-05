import "server-only";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { R2Config } from "../env";
import { MultipartError, StorageKeyError } from "./errors";
import type { ObjectStorage } from "./index";

// Cloudflare R2 behind ObjectStorage (02 §5.9, 07 D61, D80; research/infra.md §1). Path-style URLs on the account
// endpoint (r2Config's), so every signed URL's host is <accountId>.r2.cloudflarestorage.com (one connect-src host for
// P31b). No checksum is computed or asked for unless an operation requires one: a part URL carries no checksum
// parameter, and a browser PUT sends none. Nothing here logs: a signed URL, a key or a credential never reaches a log.

/** S3 error codes R2 answers that mean the parts don't make one object (07 D80: equal parts but the last). */
const INVALID_PART = new Set([
  "InvalidPart",
  "InvalidPartOrder",
  "EntityTooSmall",
]);

/** The S3 error code of an R2 failure, or null for anything else (a network error, a bug). */
function errorCode(error: unknown): string | null {
  return error instanceof S3ServiceException ? error.name : null;
}

const hasCode = (code: string) => (error: unknown) => errorCode(error) === code;

/** `run`'s result, or `fallback` when it fails as `when` says (the local driver's unlessMissing, for S3 codes). */
async function unless<T, F>(
  when: (error: unknown) => boolean,
  fallback: F,
  run: () => Promise<T>,
): Promise<T | F> {
  try {
    return await run();
  } catch (error) {
    if (when(error)) return fallback;
    throw error;
  }
}

// A listing's rows carry every field R2 always sends, or the listing is broken.
function listedPart(p: { PartNumber?: number; Size?: number; ETag?: string }) {
  if (p.PartNumber === undefined || p.Size === undefined || !p.ETag) {
    throw new Error("r2: a listed part has no number, size or ETag");
  }
  return { partNumber: p.PartNumber, size: p.Size, etag: p.ETag };
}

function listedObject(o: { Key?: string; LastModified?: Date }) {
  if (!o.Key || !o.LastModified) {
    throw new Error("r2: a listed object has no key or date");
  }
  return { key: o.Key, lastModified: o.LastModified };
}

/** `clientOptions`: the unit tests answer the client's requests offline through `requestHandler`. */
export function createR2Storage(
  config: R2Config,
  clientOptions: Pick<S3ClientConfig, "requestHandler"> = {},
): ObjectStorage {
  const Bucket = config.bucket;
  const client = new S3Client({
    ...clientOptions,
    region: "auto",
    endpoint: config.endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  return {
    async presignPut({ key, contentType, contentLength, expiresIn }) {
      // The cover's locks (owner answers Q-36, Q-253): the exact type and size, and written once (R2 answers 412 to a
      // second PUT). The presigner leaves Content-Type unsigned unless named.
      const url = await getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket,
          Key: key,
          ContentType: contentType,
          ContentLength: contentLength,
          IfNoneMatch: "*",
        }),
        { expiresIn, signableHeaders: new Set(["content-type"]) },
      );
      return {
        url,
        headers: { "Content-Type": contentType, "If-None-Match": "*" },
      };
    },

    async createMultipart({ key, contentType }) {
      const { UploadId } = await client.send(
        new CreateMultipartUploadCommand({
          Bucket,
          Key: key,
          ContentType: contentType,
        }),
      );
      if (!UploadId) throw new Error("r2: CreateMultipartUpload gave no id");
      return { uploadId: UploadId };
    },

    async presignPart({ key, uploadId, partNumber, contentLength, expiresIn }) {
      // No ContentType (07 D80): the browser's part PUT sends none. The part's size is signed, so R2 refuses any other
      // body: a part URL stores no more than its share of the declared file.
      return getSignedUrl(
        client,
        new UploadPartCommand({
          Bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
          ContentLength: contentLength,
        }),
        { expiresIn },
      );
    },

    async listParts({ key, uploadId }) {
      return unless(
        hasCode("NoSuchUpload"),
        "no_such_upload" as const,
        async () => {
          const parts: Array<ReturnType<typeof listedPart>> = [];
          let marker: string | undefined;
          do {
            const page = await client.send(
              new ListPartsCommand({
                Bucket,
                Key: key,
                UploadId: uploadId,
                PartNumberMarker: marker,
              }),
            );
            parts.push(...(page.Parts ?? []).map(listedPart));
            marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
          } while (marker);
          return parts;
        },
      );
    },

    async completeMultipart({ key, uploadId, parts }) {
      try {
        await client.send(
          new CompleteMultipartUploadCommand({
            Bucket,
            Key: key,
            UploadId: uploadId,
            MultipartUpload: {
              Parts: parts.map((p) => ({
                PartNumber: p.partNumber,
                ETag: p.etag,
              })),
            },
          }),
        );
      } catch (error) {
        const code = errorCode(error);
        if (code === "NoSuchUpload") throw new MultipartError("no_such_upload");
        if (code && INVALID_PART.has(code)) {
          throw new MultipartError("invalid_part");
        }
        throw error;
      }
    },

    async abortMultipart({ key, uploadId }) {
      await unless(hasCode("NoSuchUpload"), undefined, () =>
        client.send(
          new AbortMultipartUploadCommand({
            Bucket,
            Key: key,
            UploadId: uploadId,
          }),
        ),
      );
    },

    async head(key) {
      // A HEAD has no body, so a missing key comes back as NotFound.
      return unless(hasCode("NotFound"), null, async () => {
        const o = await client.send(
          new HeadObjectCommand({ Bucket, Key: key }),
        );
        return {
          size: o.ContentLength ?? 0,
          contentType: o.ContentType ?? null,
        };
      });
    },

    async readRange(key, start, end) {
      // A range that starts past the end: no bytes, as the local driver reads them.
      return unless(hasCode("InvalidRange"), new Uint8Array(), async () => {
        const o = await client.send(
          new GetObjectCommand({
            Bucket,
            Key: key,
            Range: `bytes=${start}-${end}`,
          }),
        );
        return o.Body ? await o.Body.transformToByteArray() : new Uint8Array();
      });
    },

    async presignGet({ key, expiresIn, disposition, contentType }) {
      return getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket,
          Key: key,
          ResponseContentDisposition: disposition,
          ResponseContentType: contentType,
        }),
        { expiresIn },
      );
    },

    async putSmall(key, body, contentType) {
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ContentLength: body.byteLength,
        }),
      );
    },

    async getStream(key) {
      return unless(hasCode("NoSuchKey"), null, async () => {
        const o = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        if (!o.Body) return null;
        return {
          body: o.Body.transformToWebStream(),
          contentType: o.ContentType ?? null,
          size: o.ContentLength ?? 0,
        };
      });
    },

    async delete(key) {
      // S3 answers 204 for a key that isn't there.
      await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },

    async list(prefix) {
      if (!prefix.endsWith("/")) throw new StorageKeyError();
      const objects: Array<ReturnType<typeof listedObject>> = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
        objects.push(...(page.Contents ?? []).map(listedObject));
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return objects;
    },
  };
}
