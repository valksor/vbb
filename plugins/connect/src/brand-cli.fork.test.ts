import { BRAND_CLI } from "@bb/domain/plugin-cli";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_LOGIN_COMMAND,
  ACCOUNT_STATUS_COMMAND,
  CONNECT_BRAND_CLI,
} from "./brand-cli.fork.js";

describe("connect brand CLI name", () => {
  it("is the brand CLI name the rest of the product uses", () => {
    expect(CONNECT_BRAND_CLI).toBe(BRAND_CLI);
    expect(ACCOUNT_STATUS_COMMAND).toBe(`${BRAND_CLI} account status`);
    expect(ACCOUNT_LOGIN_COMMAND).toBe(`${BRAND_CLI} account login`);
  });
});
