# VSR Inventory — client website (standalone)

Public brochure site for VSR Inventory. Static only: one `index.html`, no build step,
no server, no data collection. The enquiry form opens the visitor's email app
(mailto: vsrholdingsrv@gmail.com) — nothing is sent from the page itself.

Content is the Dec 9, 2026 refresh of the Muse-hosted site (build e463ceaa):
hero + Jan 5, 2027 Verifone discovery-call status, simulated live demo, How it works,
9-step launch playbook, 6 core + 8 December 2026 features, Commander status timeline,
BNK Oil pilot, pricing (Core $49–$79 / Pro $99–$149, launch hypothesis), contact.

Honest lines preserved throughout: the live Commander connection is still in
progress, the demo runs on a simulated feed, BNK Oil is a pilot, not a paying
customer, and pricing is a hypothesis confirmed in writing before switch-on.

## Recommended hosting: same private repo + Render (code stays private)

The site lives in its own folder so it can be pushed without touching the app:

1. Copy this folder to `website/` inside the private repo `vsrholdingsrv/vsr-inventory`.
2. In Render, create a new Static Site from that repo, publish directory `website/`.
3. Render gives a public link (e.g. `https://vsr-inventory-website.onrender.com`).
   Share that link freely — visitors can only read the page; the code stays private
   and the working app at `vsr-inventory-1.onrender.com` is untouched.

## Alternative: new public repo + GitHub Pages (code becomes public)

1. Create a new public repo (e.g. `vsrholdingsrv/vsr-inventory-website`), push this
   folder to it.
2. Enable GitHub Pages (Settings → Pages → Deploy from branch, main, root).
3. Public link: `https://vsrholdingsrv.github.io/vsr-inventory-website/`.
   Anyone with the link can read the page — and anyone can also read the site's code.

## Updating it

Edit `index.html` and re-push. Keep the Commander-status language, the pricing
disclaimer, the BNK Oil facts, and the contact details exactly as written unless
Rudrasaiprasad approves a change.
