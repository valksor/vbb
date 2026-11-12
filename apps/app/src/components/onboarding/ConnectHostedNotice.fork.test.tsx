// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DevicesStep } from "./OnboardingViews";
import {
  CONNECT_HOSTED_NOTICE,
  CONNECT_PRIVACY_URL,
  ConnectHostedNotice,
} from "./ConnectHostedNotice.fork";

afterEach(cleanup);

const handlers = {
  mobileLinks: { android: "https://example.test/a", ios: "https://example.test/i" },
  onAddMachine: () => {},
  onCopyConnectUrl: () => {},
  onToggleConnectSetup: () => {},
  otherMachineCount: 0,
};

describe("ConnectHostedNotice", () => {
  it("says who runs accounts and Connect and links the privacy policy", () => {
    render(<ConnectHostedNotice />);

    expect(screen.getByText(new RegExp(CONNECT_HOSTED_NOTICE, "u"))).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Privacy policy" }).getAttribute("href"),
    ).toBe(CONNECT_PRIVACY_URL);
  });

  it.each([
    [{ status: "off" as const }],
    [{ status: "unavailable" as const }],
    [{ status: "on" as const, url: "https://x.getbb.app" }],
  ])("shows next to the Connect row when Connect is %o", (connect) => {
    render(
      <DevicesStep
        {...handlers}
        connect={connect}
        connectSetup={null}
        connectSetupOpen={false}
      />,
    );

    expect(screen.getAllByText(new RegExp(CONNECT_HOSTED_NOTICE, "u"))).toHaveLength(1);
  });
});
