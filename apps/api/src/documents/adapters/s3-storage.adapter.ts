import { Logger } from "@nestjs/common";
import { randomUUID } from "crypto";
import * as path from "path";
import { DocumentStorageAdapter } from "./document-storage.adapter";
import { amzDateOf, encodeSegment, sha256Hex, signV4 } from "./s3-signer.util";

export interface S3StorageConfig {
  endpoint: string; // e.g. https://<account>.r2.cloudflarestorage.com or https://s3.ap-south-1.amazonaws.com
  bucket: string;
  region: string; // "auto" for R2, the bucket's region for AWS
  accessKeyId: string;
  secretAccessKey: string;
  prefix?: string; // optional key prefix, e.g. "documents/"
}

/** Reads S3 settings from the environment; null when they are not all set. */
export function s3ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): S3StorageConfig | null {
  const endpoint = env.S3_ENDPOINT?.replace(/\/+$/, "");
  const bucket = env.S3_BUCKET;
  const accessKeyId = env.S3_ACCESS_KEY_ID;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, bucket, region: env.S3_REGION || "auto", accessKeyId, secretAccessKey, prefix: env.S3_PREFIX ?? "documents/" };
}

/**
 * Document vault on S3-compatible object storage, so uploads survive redeploys on hosts with an
 * ephemeral disk (gap #17). Same contract as LocalDiskStorageAdapter: random storage keys (the
 * user's file name never becomes part of the key), private objects, path-style URLs. Enabled with
 * DOCUMENT_STORAGE=s3 + S3_* variables; otherwise the local-disk adapter is used exactly as before.
 * Documents already stored on disk keep working only while that disk exists — move them first.
 */
export class S3StorageAdapter implements DocumentStorageAdapter {
  private readonly logger = new Logger("S3Storage");

  constructor(private cfg: S3StorageConfig) {}

  private objectPath(storageKey: string) {
    if (!/^[A-Za-z0-9._\/-]+$/.test(storageKey) || storageKey.includes("..")) throw new Error("Invalid storage key");
    const key = `${this.cfg.prefix ?? ""}${storageKey}`;
    return `/${encodeSegment(this.cfg.bucket)}/${key.split("/").map(encodeSegment).join("/")}`;
  }

  private async send(method: "PUT" | "GET" | "DELETE", storageKey: string, body?: Buffer): Promise<Response> {
    const url = new URL(this.cfg.endpoint);
    const p = this.objectPath(storageKey);
    const payloadHash = sha256Hex(body ?? "");
    const headers: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDateOf(new Date()),
    };
    if (body) headers["content-type"] = "application/octet-stream";
    const authorization = signV4({ method, path: p, query: "", headers, payloadHash, region: this.cfg.region, accessKeyId: this.cfg.accessKeyId, secretAccessKey: this.cfg.secretAccessKey });
    const { host: _host, ...sendHeaders } = headers;
    return fetch(`${url.origin}${p}`, { method, headers: { ...sendHeaders, authorization }, body: body ? new Uint8Array(body) : undefined });
  }

  async save(buffer: Buffer, suggestedFileName: string): Promise<string> {
    const rawExt = path.extname(suggestedFileName);
    const ext = /^\.[a-z0-9]{1,8}$/i.test(rawExt) ? rawExt.toLowerCase() : "";
    const storageKey = `${randomUUID()}${ext}`;
    const res = await this.send("PUT", storageKey, buffer);
    if (!res.ok) throw new Error(`Object storage upload failed (${res.status})`);
    this.logger.log(`Stored document as ${storageKey}`);
    return storageKey;
  }

  async read(storageKey: string): Promise<Buffer> {
    const res = await this.send("GET", storageKey);
    if (!res.ok) throw new Error(`Object storage read failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  async delete(storageKey: string): Promise<void> {
    const res = await this.send("DELETE", storageKey);
    if (!res.ok && res.status !== 404) throw new Error(`Object storage delete failed (${res.status})`);
  }
}
