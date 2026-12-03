import { describe, it, expect } from "vitest";
import { centralRequest, type Request } from "./model.js";

const line = (item: string, inputs: Record<string, unknown> = {}) => ({ item, inputs });
const voucher: Request = { context: {}, lines: [line("voucher", { form: "locker" })] };
const withShipping: Request = { context: {}, lines: [line("voucher", { form: "locker" }), line("wysylka")] };
const courseToo: Request = { context: {}, lines: [line("uss"), line("voucher")], ways: [{ what: "with the online course", lines: [line("uss_online"), line("voucher")] }] };

describe("the reading taken of several", () => {
  it("is the one closest to the others, not the odd one", () => {
    expect(centralRequest([courseToo, voucher, withShipping])).not.toBe(courseToo);
    expect(centralRequest([courseToo, voucher, voucher])).toBe(voucher);
  });
  it("is the first when there are fewer than three or all are alike", () => {
    expect(centralRequest([courseToo, voucher])).toBe(courseToo);
    expect(centralRequest([withShipping, { ...withShipping }, { ...withShipping }])).toBe(withShipping);
  });
});
