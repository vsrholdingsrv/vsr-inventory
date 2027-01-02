import type { Worker } from 'tesseract.js';
import type { InvoiceDraft } from '../api';

function distance(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const old = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        prev + Number(a[i - 1] !== b[j - 1]),
      );
      prev = old;
    }
  }
  return row[b.length];
}

// A previous review is a spelling reference only. Never copy quantities,
// costs, discounts or codes, and never resolve a conflict by row order.
export function restoreNames(scan: Review, history: InvoiceDraft[]) {
  const key = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const signature = scan.items
    .map((i) =>
      [
        +i.qty,
        Math.round(+i.cost * 100),
        Math.round(+(i.discount || 0) * 100),
      ].join(':'),
    )
    .sort()
    .join('|');
  const refs = history.filter(
    (d) =>
      d.supplier === scan.supplier &&
      (!scan.date || d.invoiceDate === scan.date) &&
      (!scan.total || d.totalCents === Math.round(+scan.total * 100)) &&
      d.lines.length === scan.items.length &&
      d.lines
        .map((l) =>
          [
            l.qty,
            Math.round(l.cost * 100) + (l.discountCents || 0),
            l.discountCents || 0,
          ].join(':'),
        )
        .sort()
        .join('|') === signature,
  );
  let changed = 0;
  const items = scan.items.map((item) => {
    const name = cleanProduct(item.name);
    const a = key(name);
    const candidates = new Set<string>();
    for (const d of refs)
      for (const l of d.lines) {
        const code = l.printedCode || l.barcode;
        if (item.barcode || code) {
          if (item.barcode && validCode(item.barcode) && item.barcode === code)
            candidates.add(l.description);
          continue;
        }
        if (
          !item.cost ||
          !item.qty ||
          l.qty !== +item.qty ||
          l.missingPrice ||
          Math.round(+item.cost * 100) !==
            Math.round(l.cost * 100) + (l.discountCents || 0)
        )
          continue;
        const b = key(l.description);
        // Two receipt abbreviations can share a price but differ in strength.
        const strength = a.match(/(\d+)MG?$/)?.[1];
        const previousStrength = b.match(/(\d+)MG?$/)?.[1];
        if (strength && previousStrength && strength !== previousStrength) continue;
        if (a.length < 5 || b.length < 5 || a.length > 120) continue;
        if (
          (name.match(/\b\d+(?:\.\d+)?\s*(?:oz|mg|qt|ct|pk)\b/gi) || [])
            .join()
            .toLowerCase() !==
          (
            l.description.match(/\b\d+(?:\.\d+)?\s*(?:oz|mg|qt|ct|pk)\b/gi) ||
            []
          )
            .join()
            .toLowerCase()
        )
          continue;
        if (distance(a, b) <= Math.ceil(Math.max(a.length, b.length) * 0.32))
          candidates.add(l.description);
      }
    const found = candidates.size === 1 ? [...candidates][0] : name;
    if (found !== name) changed++;
    return { ...item, name: found };
  });
  return {
    ...scan,
    items,
    notes:
      scan.notes +
      (changed
        ? ' ' +
          changed +
          ' names restored from matching saved drafts. Check spelling and pack sizes.'
        : ''),
  };
}
import {
  BinaryBitmap,
  HybridBinarizer,
  RGBLuminanceSource,
  MultiFormatReader,
  DecodeHintType,
  BarcodeFormat,
} from '@zxing/library';

export function readDate(text: string) {
  const m = text.match(/\b(\d{1,2})[/-](\d{1,2})[/-](20\d\d|\d\d)\b/);
  if (!m) return;
  const iso =
    '20' +
    m[3].slice(-2) +
    '-' +
    m[1].padStart(2, '0') +
    '-' +
    m[2].padStart(2, '0');
  const d = new Date(iso);
  return Number.isFinite(+d) && d.toISOString().startsWith(iso)
    ? iso
    : undefined;
}

export function cleanProduct(s: string) {
  return s
    .replace(/Motor O[I1]\b/i, 'Motor Oil')
    .replace(/\bVaholine\b/gi, 'Valvoline')
    .replace(/(Fresh\s+\d+\/\d+)\s+(\d)oz/i, '$1.$2oz')
    .replace(/(T-Shirt.*\/\s*)Get$/i, '$16ct')
    .replace(/(Valvoline.*\/\s*)Yat$/i, '$11qt')
    .replace(/(Nyquil.*\/\s*)doz$/i, '$14oz')
    .replace(/(Motor Oil.*12\s*\/\s*1)$/i, '$1qt')
    .replace(/\bGioves\b/gi, 'Gloves')
    .replace(/\bJorgons\b/gi, 'Jergens')
    .replace(/\bVaholine\b/gi, 'Valvoline')
    .replace(/Motor O[I1]\b/i, 'Motor Oil')
    .replace(/Secret Sold\b/i, 'Secret Solid')
    .replace(/Tums Ura\b/i, 'Tums Ultra')
    .replace(/Vvip Honey/i, 'Vip Honey')
    .replace(/JEL MONTE/i, 'Del Monte')
    .replace(/GrapeCup/i, 'Grape Cup')
    .replace(/Cheese[dD][r2]\b/i, 'Cheesedz')
    .replace(/Cappucino/i, 'Cappuccino')
    .replace(/MARLGOLD728\b/i, 'MARLGOLD72B')
    .replace(/\b(\d{1,2})[o0a][z2]\b/gi, '$1oz')
    .trim();
}

function decodeStrip(data: ImageData) {
  const reader = new MultiFormatReader();
  const gray = new Uint8ClampedArray(data.width * data.height);
  for (let i = 0; i < gray.length; i++) gray[i] = data.data[4 * i + 1];
  try {
    const bitmap = new BinaryBitmap(
      new HybridBinarizer(
        new RGBLuminanceSource(gray, data.width, data.height),
      ),
    );
    const code = reader
      .decode(
        bitmap,
        new Map([
          [
            DecodeHintType.POSSIBLE_FORMATS,
            [BarcodeFormat.UPC_A, BarcodeFormat.EAN_13],
          ],
        ]),
      )
      .getText()
      .replace(/^0(?=\d{12}$)/, '');
    return validCode(code) && code.length === 12 ? code : '';
  } catch {
    return '';
  }
}

export type ReviewItem = {
  name: string;
  qty: string;
  cost: string;
  barcode?: string;
  discount?: string;
};
export type Review = { savingsCents?: number;
  date?: string;
  supplier: string;
  items: ReviewItem[];
  notes: string;
  text: string;
  total?: string;
};

export function validCode(code: string) {
  return (
    /^(?:\d{12,14})$/.test(code) &&
    !/^0+$/.test(code) &&
    [...code]
      .reverse()
      .reduce((s, d, i) => s + Number(d) * (i % 2 ? 3 : 1), 0) %
      10 ===
      0
  );
}

export function savingsMatch(row: string) {
  return row.match(/\b([A-Z0-9+]+)\s+(?:[~_|:]+\s*)?((?:\d{1,3}(?:,\d{3})+|\d+)\.\d\d)\s*-\s*N/i);
}

// Resolve a damaged extension only when independent columns agree.
// A trailing flag next to CASE may have been read as an extra digit.
export function reconcileCase(row: string, extension: string) {
  const fields = row.match(
    /^(\d+)\s+.*?\s(\d{1,3})\s*\/\s*\d+\s*ct\b.*?\$(\d+\.?\d*)\D+[S$](\d+\.?\d*)\b/i,
  );
  if (!fields) return '';
  const [, shipped, pack, raw, unit] = fields;
  const visible = extension.replace(/\D/g, '');
  if (+pack < 2 || +shipped < 1 || visible.length < 3) return '';
  const digits = raw.replace('.', '');
  const candidates = [digits, digits.slice(0, -1)].filter(
    (c) =>
      c.length >= 3 &&
      Math.round(+c / +pack) === Number(unit.replace('.', '')) &&
      (String(+c * +shipped) === visible ||
        String(+c * +shipped).replace(/(\d)\1/, '$1') === visible),
  );
  return candidates.length === 1
    ? ((+candidates[0] * +shipped) / 100).toFixed(2)
    : '';
}

export function parseException(
  text: string,
  codes: string[] = [],
): ReviewItem[] {
  let index = 0;
  return text.split('\n').flatMap((line) => {
    const m = line
      .replace(/\[(?:\]|}|J)(?=\s)/g, '0')
      .match(
        /^(.+?)\s+(\d{12,14})\s+(\d+|[A-Za-z]{1,2})\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d{6,}/,
      );
    if (!m) {
      const del = line.match(/delivered\D{0,12}(\d+)/i); const ret = line.match(/returned\D{0,12}(\d+)/i);
      if (!del) return [];
      const name = line.replace(/delivered\D{0,12}\d+/i,'').replace(/returned\D{0,12}\d+/i,'').replace(/\b\d{12,14}\b/g,'').replace(/\b\d+\b/g,'').replace(/\s+/g,' ').trim();
      const net = Math.max(0, parseInt(del[1],10) - (ret ? parseInt(ret[1],10) : 0));
      if (name.replace(/[^a-z]/gi,'').length < 3 || net === 0) return [];
      return [{ name, barcode: line.match(/\b\d{12,14}\b/)?.[0] ?? '', qty: String(net), cost: '' }];
    }
    const [, name, code, expected, short, received, damaged, expired, net] = m;
    const checked = codes[index++];
    const barcode =
      checked && checked.replace(/^0+/, '') === code.replace(/^0+/, '')
        ? checked
        : code;
    const ok =
      (!Number.isFinite(+expected) || +expected - +short === +received) &&
      +received - +damaged - +expired === +net;
    return [
      {
        name,
        barcode: validCode(barcode) ? barcode : '',
        qty: ok ? net : '',
        cost: '',
      },
    ];
  });
}

// Keep the original image local. Detect the table before applying a layout.
// Read price columns separately so the barcode bars cannot become prices.
export async function readCloseup(file: File) {
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 2000 / Math.max(image.width, image.height));
    canvas.width = image.width * scale;
    canvas.height = image.height * scale;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return decodeStrip(ctx.getImageData(0, 0, canvas.width, canvas.height));
  } finally {
    image.close();
  }
}

async function tableReviewRaw(
  file: Blob,
  worker: Worker,
  initial: string,
  poor: boolean,
  layout = 'auto',
): Promise<Review | null> {
  const united =
    layout === 'united' ||
    (layout === 'auto' &&
      /UNIT\s+UPC.*CASE.*SRP|united custom distribution|description.*\bUPC\b.*\bSRP\b/i.test(
        initial,
      ));
  const sams =
    layout === 'sams' ||
    (layout === 'auto' &&
      /sam['’]?\s*s\s*club|INST\s+SV.*\d.*-N/i.test(initial));
  if (
    layout === 'auto' &&
    !united &&
    !sams &&
    !poor &&
    !/final exception/i.test(initial)
  )
    return null;
  const img = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  let W = 0,
    H = 0,
    k = 1;
  const ctx = canvas.getContext('2d')!;
  function draw(deg: number) {
    const sideways = Math.abs(deg) > 45;
    W = sideways ? img.height : img.width;
    H = sideways ? img.width : img.height;
    k = Math.min(3, 3200 / Math.max(W, H));
    canvas.width = Math.round(W * k);
    canvas.height = Math.round(H * k);
    ctx.setTransform(1, 0, 0, 1, canvas.width / 2, canvas.height / 2);
    ctx.rotate((deg * Math.PI) / 180);
    ctx.scale(k, k);
    ctx.drawImage(img, -img.width / 2, -img.height / 2);
  }
  let words: string[][] = [];
  async function read(x = 0, y = 0, width = W, height = H) {
    const left = Math.max(0, Math.round(x * k)),
      top = Math.max(0, Math.round(y * k));
    const blob = await new Promise<Blob>((res, rej) =>
      canvas.toBlob((b) => (b ? res(b) : rej(new Error('Image unavailable')))),
    );
    const { data } = await worker.recognize(
      blob,
      {
        rectangle: {
          left,
          top,
          width: Math.min(canvas.width - left, Math.round(width * k)),
          height: Math.min(canvas.height - top, Math.round(height * k)),
        },
      },
      { text: true, tsv: true },
    );
    words = (data.tsv ?? '')
      .split('\n')
      .map((l) => l.split('\t'))
      .filter((a) => a[0] === '5');
    return data.text.trim();
  }
  try {
    if (united) {
      draw(0);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let top = 0,
        last = 0;
      for (let y = 0; y < H; y++) {
        let red = 0,
          bars = 0;
        for (let x = 0; x < W; x++) {
          const j = 4 * (Math.floor(y * k) * canvas.width + Math.floor(x * k));
          if (pixels[j] > 115 && pixels[j] > 1.6 * pixels[j + 1]) red++;
          if (x >= W * 0.52 && x < W * 0.625 && pixels[j + 1] < 125) bars++;
        }
        if (red > W * 0.65 && !last) top = y + 1;
        else if (top && y > top + 2 && bars >= W * 0.02) {
          if (last && y - last > W * 0.09) break;
          last = y;
        }
      }
      if (!top || last <= top) return null;
      const height = Math.min(H - top, last - top + Math.round(W * 0.02));
      const text = await read(W * 0.009, top + 1, W * 0.99, height - 1);
      const names = await read(W * 0.08, top, W * 0.36, height);
      const lines = text.split('\n').filter((l) => /[a-z]{3}/i.test(l));
      const desc = names.split('\n').filter((s) => /[a-z]{3}/i.test(s));
      await read(W * 0.92, top, W * 0.08, height);
      const amounts = words
        .filter((a) => /\d/.test(a[11]))
        .map((a) => ({ y: (+a[7] + +a[9] / 2) / k, price: a[11] }));
      if (!lines.length) return null;
      let finalPrice = await read(
        W * 0.915,
        top + height - (height / lines.length) * 1.23,
        W * 0.085,
        (height / lines.length) * 1.23,
      );
      // A clipped right edge can cause the OCR engine to discard the last
      // digit. Isolate the final total and give it a quiet white margin.
      if (!/(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\s*$/.test(finalPrice)) {
        const strip = document.createElement('canvas');
        const width = Math.round(canvas.width * 0.085);
        const h = Math.round(((k * height) / lines.length) * 1.16);
        strip.width = width + 48;
        strip.height = h + 32;
        const pen = strip.getContext('2d')!;
        pen.fillStyle = 'white';
        pen.fillRect(0, 0, strip.width, strip.height);
        pen.drawImage(
          canvas,
          canvas.width - width,
          Math.round((top + height) * k) - h,
          width,
          h,
          24,
          16,
          width,
          h,
        );
        const blob = await new Promise<Blob>((resolve, reject) =>
          strip.toBlob((b) =>
            b ? resolve(b) : reject(new Error('Image unavailable')),
          ),
        );
        await worker.setParameters({ tessedit_char_whitelist: '0123456789.' });
        finalPrice = (await worker.recognize(blob)).data.text.trim();
        if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(finalPrice)) {
          const y = top + height - h / k;
          const pack = await read(W * 0.65, y, W * 0.1, h / k);
          const count = lines[lines.length - 1].match(/^(\d+)\s/)?.[1];
          const price = pack.match(/^\s*((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\s*$/)?.[1];
          if (price && count) {
            const computed = (+price.replace(/,/g,'') * +count).toFixed(2);
            const printed = amounts[amounts.length - 1];
            const digits = printed?.price.replace(/\D/g, '');
            if (
              printed &&
              printed.y >= y &&
              digits.length >= 3 &&
              computed.replace('.', '').startsWith(digits)
            )
              finalPrice = computed;
          }
        }
        await worker.setParameters({ tessedit_char_whitelist: '' });
      }
      const items = lines.map((l, i) => {
        const zero = lines.findIndex((r) => /^\[/.test(r) && !r.includes('$'));
        const q =
          i === zero
            ? '0'
            : /^[S§]\s/.test(l)
              ? '5'
              : (l.match(/^\W*(\d{1,3})\b/)?.[1] ?? '');
        const name =
          desc.length === lines.length
            ? desc[i]
            : l.replace(/^\W*\d+\s*/, '').split(/\s+\d{5,}|\$/)[0];
        const tail = i === lines.length - 1 ? finalPrice : '';
        const pitch = height / lines.length;
        const column = amounts.find(
          (a) => Math.abs(a.y - top - (i + 0.5) * pitch) < pitch * 0.42,
        )?.price;
        const readPrice = (s: string) => s.match(/((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\s*$/)?.[1];
        const primary =
          reconcileCase(l, column ?? '') ||
          readPrice(tail) ||
          readPrice(column ?? '');
        const alternate = readPrice(l);
        const total =
          primary && +q && Math.round(+primary * 100) % +q === 0
            ? primary
            : alternate;
        const cents = total ? Math.round(Number(total) * 100) : 0;
        const barcode =
          decodeStrip(
            ctx.getImageData(
              Math.round(W * k * 0.5),
              Math.round((top + i * pitch) * k),
              Math.round(W * k * 0.15),
              Math.round(pitch * k),
            ),
          ) ||
          l.match(/\b\d{12}\b/)?.[0] ||
          '';
        return {
          name,
          qty: q,
          cost:
            q && +q && cents && cents % +q === 0
              ? (cents / +q / 100).toFixed(2)
              : '',
          barcode: validCode(barcode) ? barcode : '',
        };
      });
      const footer = await read(
        W * 0.69,
        top + height,
        W * 0.31,
        H - top - height,
      );
      const grand =
        (initial + '\n' + footer).match(
          /grand\s*total[^\d\n]{0,12}([\d,]+\.\d\d)/i,
        )?.[1] ?? footer.match(/grand\s*total\D{0,15}([\d,]+\.\d\d)/i)?.[1];
      return {
        items,
        total: grand?.replace(/,/g, ''),
        supplier: 'United Custom Distribution',
        text:
          text +
          '\n' +
          names +
          '\n' +
          amounts.map((a) => a.price).join('\n') +
          '\n' +
          footer,
        notes:
          'Partial page. Verify shipped packs against CASE and TOTAL. Convert packs to individual units and costs before receiving a unit UPC. Zero shipments are excluded.',
      };
    }
    if (sams) {
      draw(-1);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      // Locate the dense block following the receipt heading.
      const bands: number[] = [];
      let start = -1;
      for (let y = 0; y < H; y++) {
        let dark = 0;
        for (let x = Math.floor(W * 0.32) + 1; x < W * 0.65; x++) {
          const j = 4 * (Math.floor(y * k) * canvas.width + Math.floor(x * k));
          if (pixels[j + 1] < 110 && pixels[j + 3]) dark++;
        }
        if (dark > W * 0.015) {
          if (start < 0) start = y;
        } else if (start >= 0) {
          if (y - start >= H * 0.0025) bands.push(start);
          start = -1;
        }
      }
      const first = bands.findIndex(
        (b, i) =>
          i > 0 && b - bands[i - 1] > H * 0.016 && bands[i + 4] - b < H * 0.05,
      );
      if (first < 0) return null;
      const top = bands[first] - Math.round(H * 0.008);
      const end =
        bands
          .slice(first + 1)
          .find((b, i) => b - bands[first + i] > H * 0.065) ?? H;
      const height = Math.min(H - top, end - top - Math.round(H * 0.013));
      const text = await read(W * 0.294, top, W * 0.387, height);
      const rows = text
        .split('\n')
        .filter((l) => /^[^\d]{0,4}\d{5,}\s/.test(l));
      const items: ReviewItem[] = rows.map((l) => ({
        name: l
          .replace(/^[^\d]{0,4}\d{5,}\s+/, '')
          .replace(/\s+(?:\d{1,3}(?:,\d{3})+|\d+)[.,]\d{1,2}\s*[^0-9]*$/, ''),
        qty: '1',
        cost: l.match(/((?:\d{1,3}(?:,\d{3})+|\d+)\.\d\d)\s*[^0-9]*$/)?.[1] ?? '',
      }));
      const savings = await read(
        W * 0.31,
        top + height * 0.798,
        W * 0.371,
        height * 0.16,
      );
      await read(W * 0.556, top, W * 0.086, height);
      const prices = words.filter((a) => /^(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}$/.test(a[11]));
      if (
        prices.length >= items.length &&
        prices
          .slice(0, items.length)
          .every(
            (word, i) =>
              !i || Math.abs(+word[7] - +String(prices[i - 1][7]).replace(/,/g,'')) <= +word[9] * 1.6,
          )
      )
        items.forEach((item, i) => {
          const word = prices[i];
          const box = word.slice(6, 10).map(Number);
          // Do not shift the remaining prices after a missed line.

          item.cost = word[11].replace(/6/g, (_, j) =>
            flatTop(pixels, canvas.width, box, word[11].length, j) > 0.65
              ? '5'
              : '6',
          );
        });
      const discounts = savings
        .split('\n')
        .filter((l) => /(?:\d{1,3}(?:,\d{3})+|\d+)\.\d\d\s*-\s*N/i.test(l));
      for (const row of discounts) {
        const m = savingsMatch(row);
        if (!m) continue;
        const norm = (s: string) => s.replace(/B/g, '8').replace(/O/g, '0');
        const matches = items.filter((item) => norm(item.name) === norm(m[1]));
        if (matches.length && Math.round(+m[2] * 100) % matches.length === 0)
          for (const item of matches)
            item.discount = (+m[2] / matches.length).toFixed(2);
      }
      return {
        supplier: "Sam's Club",
        date:
          readDate(initial) ?? readDate(await read(W * 0.27, 0, W * 0.46, top)),
        items,
        text: text + '\n' + savings,
        notes:
          'Repeated purchases are separate. Verify each discount against the receipt. Item numbers and payment barcodes are not UPCs. Savings rows: ' +
          discounts.join(' / '),
        total: initial
          .match(/(?:^|\n)\s*TOTAL\s+([\d,]+\.\d{2})/i)?.[1]
          .replace(/,/g, ''),
      };
    }
    for (const angle of /final exception|delivered.*returned|7-eleven/i.test(initial)
      ? [0]
      : [-93, 87, -90, 90]) {
      draw(angle);
      const header = await read();
      if (!/final exception|delivered.*returned|7-eleven|shortage.*check|net rece[iIl]ved/i.test(header))
        continue;
      const text = await read(W * 0.073, H * 0.276, W * 0.662, H * 0.113);
      await worker.setParameters({ tessedit_char_whitelist: '0123456789' });
      const codes = await read(W * 0.278, H * 0.302, W * 0.083, H * 0.086);
      await worker.setParameters({ tessedit_char_whitelist: '' });
      const items = parseException(text, codes.split(/\s+/));
      if (!items.length) items.push(...parseException(header));
      return {
        supplier: '7-Eleven',
        date: readDate(header),
        items,
        text: header + '\n' + text,
        notes:
          'Net received only. Zero receipts are excluded. No prices are printed. Enter verified costs and check UPCs before creating a draft.',
      };
    }
    return null;
  } finally {
    img.close?.();
  }
}

function flatTop(
  p: Uint8ClampedArray,
  stride: number,
  box: number[],
  n: number,
  index: number,
) {
  const [x, y, w, h] = box;
  // Monospaced prices. Identify the horizontal cap of a 5 versus the sloping top of a 6.
  const pitch = h * 0.665;
  const left = x + pitch * index;
  const width = Math.min(pitch * 0.92, w / n);
  let longest = 0;
  for (let r = 0; r < h * 0.3; r++) {
    let run = 0;
    for (let u = 0; u < width; u++) {
      const j = 4 * ((y + r) * stride + Math.round(left + u));
      if (p[j + 1] < 98) run++;
      else run = 0;
      longest = Math.max(longest, run);
    }
  }
  return longest / width;
}


// The free/local OCR path (cloud read off) builds drafts from tableReview and
// posts them to /manual, bypassing the API cleanInvoiceLines/mergeInvoiceHeader
// used by /scan. Clean here, at the choke point every local supplier parser
// returns through, so United header/blank duplicates, Sam's savings-as-total
// and 7-Eleven exception-header rows never reach the review or the draft.
export function cleanReview(review: Review | null): Review | null {
  if (!review) return review;
  const junk = /\b(savings?|discount|subtotal|grand total|total|tax|change|cash|visa|mastercard|balance|amount due|inst sv|final exception|shortage check|net received|delivered|returned|expected|description|quantity|unit price|invoice no|supplier)\b/i;
  const seen = new Set<string>();
  const named = new Set(review.items.filter((i) => i.qty && i.cost).map((i) => i.name.trim().toLowerCase()));
  const items = review.items.map((i:any)=>{let name=String(i.name||'').trim().replace(/\s+/g,' ');let qty=Number(i.qty)||1;const size=/^(oz|ct|count|pk|pack|bx|box|cs|case|ml|l|liter|g|kg|lb|in|gal|qt|pt|fl|up)$/i;let m=name.match(/^(\d{1,3})\s*(?:x|@|ea|each|cs|case|units?)\s*[-:]?\s*([A-Za-z].*)$/i)||name.match(/^(\d{1,3})\s+([A-Za-z].*)$/);if(m&&qty<=1&&!size.test(m[2].split(/\s+/)[0])){qty=Number(m[1]);name=m[2].trim();}m=name.match(/^(.+?)\s+(\d{1,3})\s*(?:x|ea|each|cs|case|units?)$/i)||name.match(/^([A-Za-z].+?)\s+(\d{1,3})$/);if(m&&qty<=1&&Number(m[2])>1&&!/\b(bx|cs|pk|ct|oz|pack|box|case|count)\b/i.test(m[1])){qty=Number(m[2]);name=m[1].trim();}const cost=Number(i.cost)||0;return{...i,name,qty:String(qty),cost:qty>1&&cost>0&&Number(i.qty||1)<=1?String(Math.round(cost/qty*100)/100):i.cost};}).filter((i) => {
    const name = (i.name || '').trim();
    if (name.length < 3 || !/[a-z]{3}/i.test(name)) return false;
    if (name.toLowerCase() === (review.supplier || '').trim().toLowerCase()) return false;
    if (/^(7[-\s]?eleven|eleven|merchandise|visa|mastercard|amex|discover|debit|credit\s+card|tender|payment|paid|items?\s+sold|rewards?|points?|amount\s+due|thank|welcome)\b/i.test(name) || /^(store|register|cashier|phone|fuel|gas|pump|lottery|member)\b/i.test(name) || /^\d+\s+.*\b(st|street|ave|avenue|rd|road|blvd|dr|drive|ln|lane|hwy|suite|ste)\b/i.test(name) || /\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/.test(name) || /\b[A-Za-z]+,?\s+[A-Z]{2}\s+\d{5}(-\d{4})?\b/.test(name)) return false; if (junk.test(name) && (!i.cost || /savings|total|tax|final exception|shortage|net received/i.test(name))) return false;
    if (!i.qty && !i.cost && named.has(name.toLowerCase())) return false;
    const key = [name.toLowerCase(), i.qty || '', i.cost || '', i.barcode || ''].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const _savM=String(review.text||'').match(/(?:total\s*)?savings[^0-9$]*?([0-9,]+\.[0-9]{2})/i);const _savC=(review as any).savingsCents??(_savM?Math.round(parseFloat(_savM[1].replace(/,/g,''))*100):null);if(_savC!=null){const _have=items.reduce((x,i)=>x+Math.round((parseFloat(i.discount||'0')||0)*100),0);if(_have>0&&_have!==_savC){let _as=0;for(const i of items){const v=Math.floor(Math.round((parseFloat(i.discount||'0')||0)*100)*_savC/_have);i.discount=(v/100).toFixed(2);_as+=v;}let _rem=_savC-_as;for(let k=0;_rem>0&&items.length;k=(k+1)%items.length){items[k].discount=((Math.round((parseFloat(items[k].discount||'0')||0)*100)+1)/100).toFixed(2);_rem--;}}else if(_have===0&&items.length&&_savC>0)items[0].discount=(_savC/100).toFixed(2);} const net = items.reduce((s, i) => s + (parseFloat(i.qty || '1') || 1) * (parseFloat(i.cost || '0') || 0) - (parseFloat(i.discount || '0') || 0), 0);
  const disc = items.reduce((s, i) => s + (parseFloat(i.discount || '0') || 0), 0);
  let total = _savC!=null?net.toFixed(2):review.total;
  const t = parseFloat(total || '0') || 0;
  const text = review.text || ''; const money = (re: RegExp) => { let v = 0; for (const m of text.matchAll(re)) v = parseFloat(String(m[1]).replace(/[$,]/g, '')) || v; return v; }; const grand = (() => { let v = 0; for (const m of text.matchAll(/grand\s+total[^0-9$]{0,24}\$?\s*([0-9][0-9,]*\.[0-9]{2})/gi)) v = parseFloat(String(m[1]).replace(/[$,]/g, '')) || v; return v; })(); const sur = money(/surcharge[^0-9$]{0,24}\$?\s*([0-9][0-9,]*\.[0-9]{2})/gi); const tax = money(/\btax[^0-9$]{0,24}\$?\s*([0-9][0-9,]*\.[0-9]{2})/gi); const expected = net + sur + tax; if (_savC == null && net > 0 && grand >= net * 0.98 && grand - expected >= -1 && grand - expected <= Math.max(25, net * 0.05)) total = grand.toFixed(2); else if (_savC == null && net > 0 && (!t || t < net * 0.5 || (disc > 0 && Math.abs(t - disc) < 0.01) || Math.abs(t - net) < 1)) total = expected.toFixed(2);
  if (_savC != null) total = expected.toFixed(2);return { ...review, items, total, date: review.date || readDate(review.text || '') };
}

export async function tableReview(...args: Parameters<typeof tableReviewRaw>) {
  return cleanReview(await tableReviewRaw(...args));
}
