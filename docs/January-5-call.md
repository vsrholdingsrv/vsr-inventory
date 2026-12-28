# January 5 — VSR Inventory and Verifone

Goal: agree on a supported integration path, a test environment, cost and a technical contact. No paid commitment on this call.

## Five-minute demo
1. Open the app before the meeting so the free API has time to start. Use an isolated sample store.
2. Open Invoice Scan and load the sample. Show one matched line and one blocked UPC. Leave the invoice in draft.
3. Show the ledger, per-store pricing and CSV preview. Explain that live sync is pending. Simulated sales still change inventory in the selected store.
4. Show the Reports simulation toggle. Keep test activity out of production stores.

## Questions to resolve
- Which Commander versions and supported back-office interfaces cover sales, price books and fuel? Is a local connector required?
- Can you supply a free sandbox, documentation, example exports and certification checklist? Which items require a license or fee?
- Which IDs identify stores, registers, transactions and lines? How are voids, refunds, promotions, tax, offline replay and business-day close represented?
- Can we start with read-only sales? What limits, polling intervals, retry rules and history windows apply?
- For price updates, what approvals, acknowledgements, effective times and rollback options are supported?
- Which fuel values are available (grade, pump totals, tank readings, deliveries), in what units and at what frequency?
- What network, credential rotation and data handling rules apply? VSR should receive no payment card data.
- Who owns the next action and when can we validate a single sample store?

## Record before leaving
Technical contact: ___   Documentation: ___   Sandbox date: ___
One-time and recurring fees: ___   Certification steps: ___   Next meeting: ___
