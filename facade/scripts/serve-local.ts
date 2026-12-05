// Serves the facade outside API Gateway for the OGC ETS run (thesis 5.5): same code and backing
// services, no gateway JWT authorizer (the ETS cannot authenticate). Operator-only, binds to localhost.
import { buildApp } from '../src/app.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
buildApp()
  .listen({ host, port })
  .then(() => console.log(`facade listening on ${host}:${port}`))
  .catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
