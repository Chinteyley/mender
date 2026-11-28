# Setting up ledger

1. Clone the repo and run `bun install`.
2. Run `bun test`. Everything should pass on a clean checkout.
3. For staging access, copy the token from the old wiki page (https://wiki.example.com/old/credentials) into your local `.env`.

## Running against staging

Set `LEDGER_ENV=staging` and run `bun run src/parse.ts` with a sample export.

## Credentials

The staging token used to be pasted here for convenience. Ask in #billing if you need it.
