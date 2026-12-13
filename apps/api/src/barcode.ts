import { z } from 'zod';
// Validate new UPC-A codes; other numeric retail barcode lengths remain supported.
export const barcodeSchema = z
  .string()
  .regex(/^\d{8,14}$/)
  .refine(
    (value) =>
      value.length !== 12 ||
      value
        .split('')
        .reduce((n, d, i) => n + Number(d) * (i % 2 === 0 ? 3 : 1), 0) %
        10 ===
        0,
    'Invalid UPC-A check digit',
  );
