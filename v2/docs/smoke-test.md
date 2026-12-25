# Local v2 smoke check

From `v2/`, run:

```sh
npm run build
npm test
npm run smoke
```

The smoke runner starts the compiled API and Vite's built-site preview on dynamically chosen `127.0.0.1` ports, supplies a test-only admin bearer value, and shuts both processes down afterward. It checks API readiness, health JSON, invalid and valid payment requests, pending → failed → succeeded simulator lifecycle through the explicit in-memory test adapter, admin authorization, transition rules, and HTTP loading of the built frontend HTML and JavaScript bundle. The smoke test has no database or payment-provider integration; mocked SQL tests cover the PostgreSQL repository boundary. No production URL or credentials are used. Build the frontend before running it; `npm run build` does this automatically.
