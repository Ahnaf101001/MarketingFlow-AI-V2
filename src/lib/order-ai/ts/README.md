# order-ai

- `orderMath.ts` prices orders (revision 3.3)
- `orderReader.ts` reads messages and keeps one order active
- `fulfilment.ts` checks risk, picks couriers, handles express and dashboard alerts
- `training_orders.jsonl` holds 396 labelled example messages

Run `npm test` (macOS, Linux or Git Bash). Run `npm run build` to get JavaScript in `dist`.
Needs Node.js 18 or later. See sections 3 to 10 of the PDF for how to connect it.
