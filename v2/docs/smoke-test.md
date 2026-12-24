# Local v2 smoke check

From `v2/`, run:

```sh
npm run build
npm test
npm run smoke
```

The smoke runner starts the compiled API and Vite's built-site preview on dynamically chosen `127.0.0.1` ports, supplies a test-only admin bearer value, and shuts both processes down afterward. It checks API readiness, health JSON, invalid and valid draft-payment requests, the pending in-memory payment list, missing/valid admin authorization, and HTTP loading of the built frontend HTML and JavaScript bundle. No database, production URL, credentials, or payment provider is used. Build the frontend before running it; `npm run build` does this automatically.
