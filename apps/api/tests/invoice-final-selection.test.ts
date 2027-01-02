import { describe, expect, it } from 'vitest';
import { chooseBestLineSet, cleanInvoiceLines, liveTotalCents, selectFinalLines } from '../src/invoice';
const sam = Array.from({length:18},(_,i)=>({name:'Sam Item '+String.fromCharCode(65+i)+' Pack',qty:1,unitCostCents:6000+i*37,totalCents:6000+i*37}));
const merged = Array.from({length:175},(_,i)=>({name:'Garbled'+(i%10)+' Variant'+i,qty:1,unitCostCents:1000+i,totalCents:1000+i}));
describe('final row selection',()=>{
 it('merged 175 does not replace vision rows 18 (Sam)',()=>{ expect(selectFinalLines(sam,merged,115779)).toHaveLength(18); });
 it('chooseBest rejects bloated merged set vs structured rows',()=>{ expect(chooseBestLineSet([sam,merged],115779)).toHaveLength(18); });
 it('clean names beat garbled digit-suffix variants',()=>{ const clean=[{name:'Cheese Danish',qty:1,unitCostCents:199,totalCents:199},{name:'Cappuccino',qty:2,unitCostCents:149,totalCents:298}]; const garbled=[{name:'Cheesedz0',qty:1,unitCostCents:199,totalCents:199},{name:'Cappucino2',qty:2,unitCostCents:149,totalCents:298},{name:'Extra Junk9',qty:1,unitCostCents:50,totalCents:50}]; expect(selectFinalLines(clean,garbled,497).map((l:any)=>l.name)).toEqual(['Cheese Danish','Cappuccino']); });
 it('United grand picks last plausible 3594.14 not 3586.64/7.50',()=>{ const raw:any={grandTotalCents:358664,candidateTotals:[{label:'GRAND TOTAL',amountCents:358664,kind:'grand'},{label:'GRAND TOTAL',amountCents:750,kind:'grand'},{label:'GRAND TOTAL',amountCents:359414,kind:'grand'}],lines:[]}; expect(liveTotalCents(358664,raw,raw)).toBe(359414); });
});
describe('collapsed final selection',()=>{ it('vision 18 beats collapsed final 6 (Sam 1157.79)',()=>{ const collapsed=Array.from({length:6},(_,i)=>({name:'Grouped Item '+String.fromCharCode(65+i),qty:1,unitCostCents:19296,totalCents:19296})); expect(selectFinalLines(sam,collapsed,115779)).toHaveLength(18); }); });

describe('live collapsed final (756ce85 retest)',()=>{
 const names=['Coca Cola 12pk','Pepsi Zero 12pk','Doritos Nacho','Snickers King','Red Bull 8oz','Gatorade Blue','Twix Bar','Mtn Dew 20oz','Kit Kat Wafer','Skittles Original','Fritos Scoops','Lays Sour Cream','Oreo Pack','Pringles Original','Vitamin Water','Monster Green','Trident Gum','Hershey Bar','Cheetos Crunchy','Sprite 12pk'];
 it('United total 3594.14: merged expands collapsed vision 3',()=>{const collapsed=[{name:'United Group A',qty:1,unitCostCents:120000,totalCents:120000},{name:'United Group B',qty:1,unitCostCents:120000,totalCents:120000},{name:'United Group C',qty:1,unitCostCents:119414,totalCents:119414}];const merged=names.map((name,i)=>({name,qty:1,unitCostCents:i<19?17970:17984,totalCents:i<19?17970:17984}));expect(selectFinalLines(collapsed,merged,359414).length).toBeGreaterThanOrEqual(17);});
 it('Sam 1157.79/8.80 total 1148.99: 18 items beat final 14',()=>{const vision14=names.slice(0,14).map((name,i)=>({name,qty:1,unitCostCents:i<13?8207:8208,totalCents:i<13?8207:8208}));const merged18=names.slice(0,18).map((name,i)=>({name,qty:1,unitCostCents:i<17?6432:6435,totalCents:i<17?6432:6435}));expect(selectFinalLines(vision14,merged18,114899).length).toBeGreaterThan(14);});
 it('clean prune never collapses to a handful',()=>{const lines=[...names,'Fanta Orange','Dr Pepper','Arizona Tea','Nerds Rope'].map(name=>({name,qty:1,unitCostCents:10000,totalCents:10000}));const out=cleanInvoiceLines(lines as any,{invoiceTotalCents:184615} as any);expect(out.length).toBeGreaterThanOrEqual(12);});
});

describe("phone candidate use",()=>{
it("United live phone 13 beats 3 garbage vision",()=>{const garbage=[{name:"Garbage Alpha",qty:1,unitCostCents:100,totalCents:100},{name:"Garbage Beta",qty:1,unitCostCents:100,totalCents:100},{name:"Garbage Gamma",qty:1,unitCostCents:100,totalCents:100}];const phone=["Coca Cola 20oz", "Pepsi 20oz", "Snickers Bar", "Doritos Nacho", "Lays Classic", "Red Bull 8oz", "Monster Energy", "Gatorade Blue", "Water Dasani", "Coffee Cup", "Donut Glazed", "Muffin Blueberry", "Sandwich Turkey"].map((name,i)=>({name,qty:1,unitCostCents:1000+i*137,totalCents:1000+i*137}));expect(selectFinalLines(garbage as any,phone as any,359414).length).toBe(13);});
});
