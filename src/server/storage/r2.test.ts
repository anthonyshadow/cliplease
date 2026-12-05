import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { R2_TEST_ENV } from "../../../tests/helpers/r2-env";
import { r2Config } from "../env";
import { contentDisposition } from "./content-disposition";
import { MultipartError, StorageKeyError } from "./errors";
import { posterPrefix } from "./keys";
import { GET_URL_TTL_S, PART_URL_TTL_S, PUT_URL_TTL_S } from "./limits";
import { createR2Storage } from "./r2";

// P23 Task 5, with no network: presigning is computed locally, and every other call is answered by a stub request
// handler with the XML R2 sends (the S3 wire format), so the SDK's own parsing and error names are what's tested.

const CONFIG = r2Config(R2_TEST_ENV);
const HOST = `${R2_TEST_ENV.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
const ORIGINAL =
  "originals/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333.mp4";
const POSTER =
  "posters/22222222-2222-4222-8222-222222222222/44444444-4444-4444-8444-444444444444.jpg";

/** Presigning keeps no state, so one driver serves every URL test. */
const presigner = createR2Storage(CONFIG);

/** Every query parameter name, lowercased. */
const paramNames = (url: URL) =>
  [...url.searchParams.keys()].map((k) => k.toLowerCase());

function expectServerUrl(raw: string, key: string) {
  const url = new URL(raw);
  expect(url.protocol).toBe("https:");
  expect(url.host).toBe(HOST);
  // Path-style: the bucket, then the server key and nothing else.
  expect(url.pathname).toBe(`/${CONFIG.bucket}/${key}`);
  expect(paramNames(url).filter((n) => n.includes("checksum"))).toEqual([]);
  expect(raw).not.toContain(CONFIG.secretAccessKey);
  return url;
}

describe("presigned URLs (P23 Task 5)", () => {
  it("signs a cover's PUT for an hour with its exact type, size and If-None-Match, and no checksum", async () => {
    const { url, headers } = await presigner.presignPut({
      key: POSTER,
      contentType: "image/jpeg",
      contentLength: 123_456,
      expiresIn: PUT_URL_TTL_S,
    });
    const u = expectServerUrl(url, POSTER);
    expect(u.searchParams.get("X-Amz-Expires")).toBe("3600");
    // Owner answers Q-36 and Q-253: the browser must send exactly these, and R2 answers 412 to a second PUT.
    expect(u.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host;if-none-match",
    );
    expect(headers).toEqual({
      "Content-Type": "image/jpeg",
      "If-None-Match": "*",
    });
  });

  it("signs an UploadPart for an hour with its upload id, number and exact size, no content type and no checksum", async () => {
    const url = await presigner.presignPart({
      key: ORIGINAL,
      uploadId: "upload-id-1",
      partNumber: 3,
      contentLength: 16 * 1024 ** 2,
      expiresIn: PART_URL_TTL_S,
    });
    const u = expectServerUrl(url, ORIGINAL);
    expect(u.searchParams.get("uploadId")).toBe("upload-id-1");
    expect(u.searchParams.get("partNumber")).toBe("3");
    expect(u.searchParams.get("X-Amz-Expires")).toBe("3600");
    // A body of any other size fails the signature: R2 stores no more than the part's share of the declared file.
    expect(u.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;host",
    );
    expect(paramNames(u).filter((n) => n.includes("content-type"))).toEqual([]);
  });

  it("signs a download for 5 minutes with the exact Content-Disposition", async () => {
    const disposition = contentDisposition(
      "attachment",
      "ClipLease-CL-7K3M-9QX2-original.mov",
    );
    const url = await presigner.presignGet({
      key: ORIGINAL,
      expiresIn: GET_URL_TTL_S,
      disposition,
    });
    const u = expectServerUrl(url, ORIGINAL);
    expect(u.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(u.searchParams.get("response-content-disposition")).toBe(
      disposition,
    );
    expect(u.searchParams.has("response-content-type")).toBe(false);
  });

  it("adds the response type when it is given", async () => {
    const url = await presigner.presignGet({
      key: ORIGINAL,
      expiresIn: GET_URL_TTL_S,
      disposition: contentDisposition("attachment", "a.mp4"),
      contentType: "video/mp4",
    });
    expect(new URL(url).searchParams.get("response-content-type")).toBe(
      "video/mp4",
    );
  });
});

type Answer = {
  status: number;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
};

type Seen = {
  method: string;
  path: string;
  query: Record<string, string | null | string[]>;
  headers: Record<string, string>;
};

const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>${body}`;

const s3Error = (status: number, code: string): Answer => ({
  status,
  headers: { "content-type": "application/xml" },
  body: xml(`<Error><Code>${code}</Code><Message>${code}</Message></Error>`),
});

/** A 200 with an XML body. */
const ok = (body: string): Answer => ({ status: 200, body: xml(body) });

/** A driver whose requests the given answers serve in order; `seen` records each request. */
function offline(...answers: Answer[]) {
  const seen: Seen[] = [];
  const storage = createR2Storage(CONFIG, {
    requestHandler: {
      handle: async (request: Seen) => {
        seen.push({
          method: request.method,
          path: request.path,
          query: { ...request.query },
          headers: { ...request.headers },
        });
        const answer = answers.shift();
        if (!answer) throw new Error("offline: no answer left");
        return {
          response: {
            statusCode: answer.status,
            headers: answer.headers ?? {},
            body: Readable.from([Buffer.from(answer.body ?? "")]),
          },
        };
      },
    },
  });
  return { storage, seen };
}

const partXml = (n: number, size: number) =>
  `<Part><PartNumber>${n}</PartNumber><ETag>"etag-${n}"</ETag><Size>${size}</Size></Part>`;

describe("multipart calls", () => {
  it("creates an upload with the original's type", async () => {
    const { storage, seen } = offline(
      ok(
        `<InitiateMultipartUploadResult><Bucket>${CONFIG.bucket}</Bucket><Key>${ORIGINAL}</Key><UploadId>upload-9</UploadId></InitiateMultipartUploadResult>`,
      ),
    );
    await expect(
      storage.createMultipart({ key: ORIGINAL, contentType: "video/mp4" }),
    ).resolves.toEqual({ uploadId: "upload-9" });
    expect(seen).toMatchObject([
      {
        method: "POST",
        path: `/${CONFIG.bucket}/${ORIGINAL}`,
        headers: { "content-type": "video/mp4" },
      },
    ]);
  });

  it("lists every part across pages", async () => {
    const { storage, seen } = offline(
      ok(
        `<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>2</NextPartNumberMarker>${partXml(1, 16)}${partXml(2, 16)}</ListPartsResult>`,
      ),
      ok(
        `<ListPartsResult><IsTruncated>false</IsTruncated>${partXml(3, 5)}</ListPartsResult>`,
      ),
    );
    await expect(
      storage.listParts({ key: ORIGINAL, uploadId: "upload-9" }),
    ).resolves.toEqual([
      { partNumber: 1, size: 16, etag: '"etag-1"' },
      { partNumber: 2, size: 16, etag: '"etag-2"' },
      { partNumber: 3, size: 5, etag: '"etag-3"' },
    ]);
    expect(seen.map((r) => r.query["part-number-marker"])).toEqual([
      undefined,
      "2",
    ]);
    expect(seen[0]?.query.uploadId).toBe("upload-9");
  });

  it("answers no_such_upload for a gone upload", async () => {
    const { storage } = offline(s3Error(404, "NoSuchUpload"));
    await expect(
      storage.listParts({ key: ORIGINAL, uploadId: "gone" }),
    ).resolves.toBe("no_such_upload");
  });

  it("completes with the server's ETags", async () => {
    const { storage, seen } = offline(
      ok(
        `<CompleteMultipartUploadResult><Key>${ORIGINAL}</Key><ETag>"whole-2"</ETag></CompleteMultipartUploadResult>`,
      ),
    );
    await storage.completeMultipart({
      key: ORIGINAL,
      uploadId: "upload-9",
      parts: [
        { partNumber: 1, etag: '"etag-1"' },
        { partNumber: 2, etag: '"etag-2"' },
      ],
    });
    expect(seen[0]?.query.uploadId).toBe("upload-9");
  });

  it.each([
    ["NoSuchUpload", 404, "no_such_upload"],
    ["InvalidPart", 400, "invalid_part"],
    ["InvalidPartOrder", 400, "invalid_part"],
    ["EntityTooSmall", 400, "invalid_part"],
  ] as const)(
    "maps %s (HTTP %i) on complete to MultipartError(%s)",
    async (code, status, reason) => {
      const { storage } = offline(s3Error(status, code));
      const completed = storage.completeMultipart({
        key: ORIGINAL,
        uploadId: "u",
        parts: [],
      });
      await expect(completed).rejects.toBeInstanceOf(MultipartError);
      await expect(completed).rejects.toMatchObject({ reason });
    },
  );

  it("passes any other failure on as it is", async () => {
    const { storage } = offline(s3Error(403, "AccessDenied"));
    await expect(
      storage.completeMultipart({ key: ORIGINAL, uploadId: "u", parts: [] }),
    ).rejects.toMatchObject({ name: "AccessDenied" });
  });

  const abort = (answer: Answer) =>
    offline(answer).storage.abortMultipart({ key: ORIGINAL, uploadId: "u" });

  it.each([
    ["an abort", { status: 204 }],
    ["a gone upload", s3Error(404, "NoSuchUpload")],
  ])("treats %s as done", async (_, answer) => {
    await expect(abort(answer)).resolves.toBeUndefined();
  });

  it("passes a refused abort on", async () => {
    await expect(abort(s3Error(403, "AccessDenied"))).rejects.toMatchObject({
      name: "AccessDenied",
    });
  });
});

describe("object calls", () => {
  it("heads an object's size and type, and a missing one as null", async () => {
    const { storage } = offline(
      {
        status: 200,
        headers: { "content-length": "130000000", "content-type": "video/mp4" },
      },
      { status: 404 },
    );
    await expect(storage.head(ORIGINAL)).resolves.toEqual({
      size: 130_000_000,
      contentType: "video/mp4",
    });
    await expect(storage.head(ORIGINAL)).resolves.toBeNull();
  });

  it("reads a byte range, and none past the end", async () => {
    const bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
    const { storage, seen } = offline(
      {
        status: 206,
        headers: { "content-range": "bytes 0-7/8", "content-length": "8" },
        body: bytes,
      },
      s3Error(416, "InvalidRange"),
    );
    await expect(storage.readRange(ORIGINAL, 0, 11)).resolves.toEqual(bytes);
    expect(seen[0]?.headers.range).toBe("bytes=0-11");
    await expect(storage.readRange(ORIGINAL, 100, 111)).resolves.toEqual(
      new Uint8Array(),
    );
  });

  it("streams an object with its type and size, and a missing one as null", async () => {
    const { storage } = offline(
      {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": "3" },
        body: new Uint8Array([255, 216, 255]),
      },
      s3Error(404, "NoSuchKey"),
    );
    const object = await storage.getStream(POSTER);
    expect(object?.contentType).toBe("image/jpeg");
    expect(object?.size).toBe(3);
    const read = object
      ? new Uint8Array(await new Response(object.body).arrayBuffer())
      : null;
    expect(read).toEqual(new Uint8Array([255, 216, 255]));
    await expect(storage.getStream(POSTER)).resolves.toBeNull();
  });

  it("puts a small object with its type and length, and no checksum header", async () => {
    const { storage, seen } = offline({
      status: 200,
      headers: { etag: '"x"' },
    });
    await storage.putSmall(POSTER, new Uint8Array([1, 2, 3]), "image/jpeg");
    expect(seen).toMatchObject([
      {
        method: "PUT",
        headers: { "content-type": "image/jpeg", "content-length": "3" },
      },
    ]);
    expect(Object.keys(seen[0]?.headers ?? {})).not.toContainEqual(
      expect.stringContaining("checksum"),
    );
  });

  it("deletes a key", async () => {
    const { storage, seen } = offline({ status: 204 });
    await storage.delete(POSTER);
    expect(seen).toMatchObject([
      { method: "DELETE", path: `/${CONFIG.bucket}/${POSTER}` },
    ]);
  });

  it("lists a folder across pages, in R2's order", async () => {
    const prefix = posterPrefix("22222222-2222-4222-8222-222222222222");
    const contents = (key: string, at: string) =>
      `<Contents><Key>${prefix}${key}</Key><LastModified>${at}</LastModified><Size>3</Size></Contents>`;
    const { storage, seen } = offline(
      ok(
        `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>next-1</NextContinuationToken>${contents("b.jpg", "2026-12-01T10:00:00.000Z")}</ListBucketResult>`,
      ),
      ok(
        `<ListBucketResult><IsTruncated>false</IsTruncated>${contents("a.jpg", "2026-12-02T10:00:00.000Z")}</ListBucketResult>`,
      ),
    );
    await expect(storage.list(prefix)).resolves.toEqual([
      { key: `${prefix}b.jpg`, lastModified: new Date("2026-12-01T10:00:00Z") },
      { key: `${prefix}a.jpg`, lastModified: new Date("2026-12-02T10:00:00Z") },
    ]);
    expect(seen.map((r) => r.query["continuation-token"])).toEqual([
      undefined,
      "next-1",
    ]);
    expect(seen[0]?.query.prefix).toBe(prefix);
  });

  it("refuses a folder prefix without its slash", async () => {
    await expect(offline().storage.list("posters/x")).rejects.toBeInstanceOf(
      StorageKeyError,
    );
  });
});
