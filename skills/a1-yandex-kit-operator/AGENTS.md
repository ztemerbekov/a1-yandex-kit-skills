# Editing a1-yandex-kit-operator

First read the repo contract: ../../CLAUDE.md.

## What this skill must never do

- Write without an explicit owner imperative carrying an exact target, action
  and value. «Проверь», «покажи», «разбери», «найди» stay read-only; a missing
  business value (promotion rule, webhook URL/event) becomes one concrete
  question, never an inferred value.
- Change the catalog. Prices, stock, categories, characteristics and media
  belong to `a1-yandex-kit-catalog`.
- Claim clean coverage from a partial read. The review reads every order page
  up to `total_count`; a failed page turns into an exact coverage statement.
- Retry a mutation after timeout/5xx/abort — one attempt, then report the
  outcome as completed, failed or ambiguous.
- Promise operations the KIT API lacks: refunds, arbitrary order/payment/
  delivery statuses, contacting the client, detecting «непросмотренные заказы»
  (no read/unread field exists).

## What to preserve when editing

- The 8-step review workflow order and the distinction between confirmed
  findings and «Требует проверки» (promo overlap, webhook event coverage).
- Russian report vocabulary: «Текущий операционный статус» / «Срочный
  операционный срез», the Выполнено/Не выполнено/Неоднозначно counters, and
  the closing line about the missing order-view flag.
- The link to `../a1-yandex-kit/references/merchant-communication.md`.
- `metadata.version` is bumped by hand (see CLAUDE.md «Version sync»).

## How to verify an edit

Check the edit against every criterion in
`../../docs/OPERATOR-SKILL-VERIFICATION.md` (scenario tests live in
`packages/mcp/src/scenarios/operator-skill-*.test.ts`), then run
`npm test` and `npm run validate:agent-plugin`.
