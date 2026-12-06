import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildConnectCliClerkAuthorizeUrl,
  connectCliAuthRoutesEnabled,
  connectCliSignInRedirectUrl,
} from "./connectCliAuth";

const TEST_PUBLISHABLE_KEY = `pk_test_${btoa("witty-mole-42.clerk.accounts.dev$")}`;

describe("connectCliAuth", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("cannot enable hosted Connect or redirect to Clerk using environment variables", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", TEST_PUBLISHABLE_KEY);
    vi.stubEnv("VITE_CLERK_CLI_OAUTH_CLIENT_ID", "oauthapp_123");

    const request = { state: "state-1", challenge: "challenge-1", loopbackPort: 34338 };
    const currentHref = "http://127.0.0.1:5173/";
    expect(connectCliAuthRoutesEnabled()).toBe(false);
    expect(buildConnectCliClerkAuthorizeUrl(request)).toBeNull();
    expect(connectCliSignInRedirectUrl(request, currentHref)).toBe(currentHref);
  });
});
