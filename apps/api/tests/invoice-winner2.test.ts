import { describe, expect, it } from "vitest";
import { extractInvoiceHeader, parseOcrText, parseVisionInvoice } from "../src/invoice.js";
describe("vision winner path after b249bbf", () => {
  it("Sam separated instant savings label still nets total", () => {
    const text = ["SAM CLUB","ITEM ONE 60.00","ITEM TWO 50.00","SUBTOTAL 110.00","INSTANT SAVINGS TOTAL","10.00-","TOTAL 100.00"].join("\n");
    const h = extractInvoiceHeader(text);
    expect(h.savingsCents).toBe(1000);
    expect(h.totalCents).toBe(10000);
  });
  it("Sam savings derived from subtotal minus net total when amount column separated", () => {
    const text = ["SAM CLUB","SUBTOTAL 110.00","INSTANT SAVINGS","TOTAL 110.00","AMOUNT DUE 100.00"].join("\n");
    const h = extractInvoiceHeader(text);
    expect(h.savingsCents).toBe(1000);
    expect(h.totalCents).toBe(10000);
  });
  it("7-Eleven priced items are not replaced by header junk simple rows", () => {
    const text = ["7-ELEVEN STORE 12345","123 MAIN STREET 10.00","REGISTER 2 20.00","CASHIER JOHN 30.00","THANK YOU 40.00","COCA COLA 20OZ 2.49","SNICKERS BAR 1.99","TOTAL 4.48"].join("\n");
    const r = parseOcrText(text);
    const names = r.lines.map((l:any)=>String(l.name).toUpperCase()).join("|");
    expect(names).toContain("COCA");
    expect(names).not.toContain("CASHIER");
    expect(names).not.toContain("REGISTER");
  });
  it("United exception summary rows are not item rows and qty is preserved", () => {
    const rows = ["UNITED CUSTOM DISTRIBUTION","EXCEPTION REPORT","012345678905 ZYN COOL MINT 6MG 5 4.00 20.00","098765432109 VELO PLUS MINT 2 5.00 10.00","Total Cases 7","Grand Total 30.00"];
    const r = parseVisionInvoice(rows.join("\n"), rows);
    const names = r.lines.map((l:any)=>String(l.name).toUpperCase()).join("|");
    expect(names).not.toContain("GRAND TOTAL");
    expect(names).not.toContain("CASES");
    expect(r.lines.some((l:any)=>l.qty===5)).toBe(true);
  });
});
