import { describe, expect, test } from "vitest";
import { PILOT_KNOWLEDGE_LIMITS } from "@cocurrent/contracts";
import { MAX_RECORD_FIELD_BYTES } from "../src/company/drafts.js";
import { loadPilotConfig } from "../src/pilot/config.js";
import { onDisk, size } from "../src/pilot/storage.js";

const load = (value?: string) =>
  loadPilotConfig(value === undefined ? {} : { COCURRENT_COMPANY_STORAGE_BYTES: value });

describe("storage limits, offline", () => {
  test("everything stored takes whole disk blocks, at least one", () => {
    expect([0, 1, 4096, 4097].map(onDisk)).toEqual([4096, 4096, 4096, 8192]);
  });

  test("imported knowledge cannot carry a record text over the limit", () => {
    // UTF-8 is at most 3 bytes for each UTF-16 unit the limit counts.
    expect(PILOT_KNOWLEDGE_LIMITS.maxBodyChars * 3).toBeLessThanOrEqual(MAX_RECORD_FIELD_BYTES);
  });

  test("sizes are said the way the dashboard says them", () => {
    expect([size(4096), size(1.25 * 1024 ** 3), size(5 * 1024 ** 3)]).toEqual([
      "4 KB",
      "1.3 GB",
      "5 GB",
    ]);
  });

  test("the company limit is one environment setting; a mistyped one stops the start", () => {
    expect(load().config.companyStorageBytes).toBeUndefined();
    expect(load("").config.companyStorageBytes).toBeUndefined();
    expect(load("1073741824").config.companyStorageBytes).toBe(1073741824);
    for (const bad of ["5GB", "0", "-1", "1.5", "1e9"]) {
      expect(load(bad).problems.join(), bad).toContain("COCURRENT_COMPANY_STORAGE_BYTES");
    }
  });
});
