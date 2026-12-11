// src/instrument.client.ts
import * as Sentry from "@sentry/tanstackstart-react";

Sentry.init({
  dsn: "https://82115afa54f4116ff6cfa0127b0f77de@o4512126078943232.ingest.de.sentry.io/4512126090412112",


  integrations: [
    Sentry.replayIntegration(),
  ],

  // Set tracesSampleRate to 1.0 to capture 100%
  // of transactions for tracing.
  // We recommend adjusting this value in production.
  // Learn more at https://docs.sentry.io/platforms/javascript/configuration/options/#traces-sample-rate
  tracesSampleRate: 1.0,

  // Capture Replay for 10% of all sessions,
  // plus for 100% of sessions with an error.
  replaysSessionSampleRate: 0.1,
  replaysOnErrorSampleRate: 1.0,
});