import "server-only";
import fs from "node:fs/promises";
import path from "node:path";
import { assertKycKey, type KycStorage } from "./kyc-types";

export class LocalKycStorage implements KycStorage {
  readonly provider = "LOCAL";

  constructor(private readonly root: string, private readonly origin: string) {}

  async quarantineUploadTarget(key: string) {
    assertKycKey("quarantine", key);
    return this.origin.replace(/\/$/, "") + "/api/v1/vendor/kyc/" + key.split("/")[2] + "/content";
  }

  private async write(key: string, bytes: Buffer, flag: "w" | "wx") {
    const file = path.join(this.root, key);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, bytes, { flag, mode: 0o600 });
  }

  private async read(key: string) {
    try {
      return await fs.readFile(path.join(this.root, key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async putQuarantine(key: string, bytes: Buffer) {
    assertKycKey("quarantine", key);
    await this.write(key, bytes, "w");
  }

  async readQuarantine(key: string) {
    assertKycKey("quarantine", key);
    return this.read(key);
  }

  async deleteQuarantine(key: string) {
    assertKycKey("quarantine", key);
    await fs.rm(path.join(this.root, key), { force: true });
  }

  async putReviewedImmutable(key: string, bytes: Buffer) {
    assertKycKey("reviewed", key);
    await this.write(key, bytes, "wx");
  }

  async readReviewed(key: string) {
    assertKycKey("reviewed", key);
    return this.read(key);
  }

  async deleteReviewed(key: string) {
    assertKycKey("reviewed", key);
    await fs.rm(path.join(this.root, key), { force: true });
  }
}
