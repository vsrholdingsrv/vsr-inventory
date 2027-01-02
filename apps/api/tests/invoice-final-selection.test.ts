import { describe, expect, it } from 'vitest';
import { chooseBestLineSet, liveTotalCents, selectFinalLines } from '../src/invoice';
const sam = Array.from({length:18},(_,i)=>({name:'Sam Item '+String.fromCharCode(65+i)+' Pack',qty:1,unitCostCents:6000+i*37,totalCents:6000+i*37}));
const merged = Array.from({length:175},(_,i)=>({name:'Garbled'+(i%10)+' Variant'+i,qty:1,unitCostCents:1000+i,totalCents:1000+i}));
describe('final row selection',()=>{
 it('merged 175 does not replace vision rows 18 (Sam)',()=>{ expect(selectFinalLines(sam,merged,115779)).toHaveLength(18); });
 it('chooseBest rejects bloated merged set vs structured rows',()=>{ expect(chooseBestLineSet([sam,merged],115779)).toHaveLength(18); });
 it('clean names beat garbled digit-suffix variants',()=>{ const clean=[{name:'Cheese Danish',qty:1,unitCostCents:199,totalCents:199},{name:'Cappuccino',qty:2,unitCostCents:149,totalCents:298}]; const garbled=[{name:'Cheesedz0',qty:1,unitCostCents:199,totalCents:199},{name:'Cappucino2',qty:2,unitCostCents:149,totalCents:298},{name:'Extra Junk9',qty:1,unitCostCents:50,totalCents:50}]; expect(selectFinalLines(clean,garbled,497).map((l:any)=>l.name)).toEqual(['Cheese Danish','Cappuccino']); });
 it('United grand picks last plausible 3594.14 not 3586.64/7.50',()=>{ const raw:any={grandTotalCents:358664,candidateTotals:[{label:'GRAND TOTAL',amountCents:358664,kind:'grand'},{label:'GRAND TOTAL',amountCents:750,kind:'grand'},{label:'GRAND TOTAL',amountCents:359414,kind:'grand'}],lines:[]}; expect(liveTotalCents(358664,raw,raw)).toBe(359414); });
});
describe('collapsed final selection',()=>{ it('vision 18 beats collapsed final 6 (Sam 1157.79)',()=>{ const collapsed=Array.from({length:6},(_,i)=>({name:'Grouped Item '+String.fromCharCode(65+i),qty:1,unitCostCents:19296,totalCents:19296})); expect(selectFinalLines(sam,collapsed,115779)).toHaveLength(18); }); });
