import { expect, test } from "vitest";
import { ApiError } from "../src/api.js";
import { problem } from "../src/ui/States.js";

test("a refused credential reads as the server's one sentence, without the codes (CC-021)", () => {
  const message =
    "body holds a github credential at line 3, so this request was not accepted; remove it and send it again";
  const details = ["CREDENTIAL_REFUSED", "github", "body", "line 3"];
  expect(problem(new ApiError("INVALID_INPUT", message, 400, details))).toBe(`${message}.`);
});
