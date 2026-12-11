// src/router.tsx
import * as Sentry from "@sentry/tanstackstart-react";
import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

export const getRouter = () => {
  // The root route expects this context and uses the client for all queries.
  // Keep one QueryClient per router instance so SSR requests never share cache.
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        // Data is fresh for 60 s (1 min) — significantly reduces DB load.
        staleTime: 60_000,
        // Keep unused cache for 10 minutes before garbage-collecting.
        gcTime: 10 * 60_000,
        // Only retry once on failure.
        retry: 1,
      },
    },
  });

  const router = createRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    defaultPreloadStaleTime: 0,
  });

  if (!router.isServer) {
    Sentry.addIntegration(
      Sentry.tanstackRouterBrowserTracingIntegration(router)
    );
  }

  return router;
};
