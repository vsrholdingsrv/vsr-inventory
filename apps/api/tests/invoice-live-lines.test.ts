import { describe, expect, it } from 'vitest';
import { cleanInvoiceLines, selectFinalLines } from '../src/invoice';
import { mergeStripRows } from '../src/vision';
const mk=(n:number,cents:number,p='Item')=>Array.from({length:n},(_,i)=>({name:p+' prod'+i+'x'+(i*13+7)+' variety'+(i*29+3),barcode:String(200000000000+i*17),qty:1,unitCostCents:cents+i,totalCents:cents+i}));
describe('live 51f924b line garbage',()=>{
 it('United: merged fuller set beats 13-line strip despite >60 lines',()=>{const best=mk(13,1900,'United');const merged=mk(90,3900,'UnitedFull');expect(selectFinalLines(best as any,merged as any,358664).length).toBeGreaterThan(60);});
 it('Sam: merged 18 beats vision 14 when net closer to total',()=>{const best=mk(14,6680,'Sam');const merged=mk(18,6400,'SamFull');expect(selectFinalLines(best as any,merged as any,116779)).toHaveLength(18);});
 it('7-Eleven header fragments are garbage, real line kept',()=>{const lines=[{name:'Number',qty:0,unitCostCents:0,totalCents:0},{name:'tage Check In Damaged Out Of Code Number',qty:0,unitCostCents:0,totalCents:0,barcode:'00035751114270'},{name:'FTG GrapeCup',qty:2,unitCostCents:150,totalCents:300,barcode:'00052548519803'}];const out=cleanInvoiceLines(lines as any);expect(out.map((l:any)=>l.name)).toEqual(['FTG GrapeCup']);});
 it('strip overlap with OCR variants does not duplicate rows',()=>{const a=['COKE 12PK 1 12.99','PEPSI 12PK 1 11.99','SPRITE 12PK 1 10.99','FANTA 12PK 1 9.99'];const b=['PEPSI 12PK 1 11.99','SPRITE 12PK 1 10.99','FANTA 12PK 1 9.99','DR PEPPER 12PK 1 8.99','ARIZONA TEA 1 7.99'];const out=mergeStripRows([a,b]);expect(out).toHaveLength(6);expect(out[out.length-1]).toContain('ARIZONA');});
 it('strip overlap tolerates a misread price in overlap',()=>{const a=['COKE 12PK 1 12.99','PEPSI 12PK 1 11.99','SPRITE 12PK 1 10.99','FANTA 12PK 1 9.99','MUG ROOTBEER 1 6.99'];const b=['SPRITE 12PK 1 10.99','FANTA 12PK 1 9.99','MUG ROOTBEER 1 6.99','DR PEPPER 12PK 1 8.99'];expect(mergeStripRows([a,b])).toHaveLength(6);});
});
