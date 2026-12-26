import { run } from "../main";

const endpoint = process.env.FIXTURE_JWKS;
run({
  cliSeconds: 1,
  fetchKeys: (_url, init) => fetch(endpoint!, init),
});
