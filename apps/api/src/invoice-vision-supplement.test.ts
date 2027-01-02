import {describe,it,expect} from 'vitest';
import {supplementInvoiceLines,resolveTotalCents,selectFinalLines} from './invoice.js';
const L=(name:string,qty:number,u:number)=>({name,qty,unitCostCents:u,totalCents:qty*u});
const W='APPLE BANANA CHERRY DELTA EAGLE FALCON GRAPE HOTEL INDIA JUNGLE KILO LEMON MANGO NOVA OCEAN PIANO QUEEN RIVER SOLAR TANGO'.split(' ');
describe('live Vision supplement',()=>{
it('United surcharge',()=>{expect(resolveTotalCents(358664,undefined,{subtotalCents:358664,surchargeCents:750,lines:[L('APPLE',1,24851)]} as any)).toBe(359414)});
it('Sam 4 to 18',()=>{const out=supplementInvoiceLines(W.slice(0,4).map(w=>L(w,1,1000)) as any,W.slice(4,18).map(w=>L(w,1,7934)) as any,{invoiceTotalCents:115779});expect(out.length).toBe(18)});
it('7Eleven Cappuccino2',()=>{const out=supplementInvoiceLines([L('CHEESEDZ',1,500)] as any,[L('CAPPUCCINO',2,300)] as any,{invoiceTotalCents:1100});expect(out.find(l=>l.name.includes('CAPPUCCINO'))?.qty).toBe(2)});
it('merged wins low coverage',()=>{expect(selectFinalLines(W.slice(0,4).map(w=>L(w,1,1000)) as any,W.slice(0,18).map(w=>L(w,1,6000)) as any,115779).length).toBe(18)});
});
