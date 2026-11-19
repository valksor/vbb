// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DevicesStep } from "./OnboardingViews";
import { TooltipProvider } from "@bb/shared-ui/tooltip";
import {
  CONNECT_HOSTED_NOTICE,
  CONNECT_PRIVACY_URL,
  ConnectHostedNotice,
} from "./ConnectHostedNotice.fork";

afterEach(cleanup);

describe("ConnectHostedNotice", () => {
  it("uses the sentence the connect plugin prints when it pairs", () => {
    expect(CONNECT_HOSTED_NOTICE).toBe(
      "Accounts and Connect are run by the bb project at getbb.app.",
    );
  });

  it("says who runs accounts and Connect and links the privacy policy", () => {
    render(<ConnectHostedNotice />);

    expect(screen.getByText(new RegExp(CONNECT_HOSTED_NOTICE, "u"))).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Privacy policy" }).getAttribute("href"),
    ).toBe(CONNECT_PRIVACY_URL);
  });

  it.each([false, true])(
    "shows once on the redesigned devices step when it carries the Connect section (machines shown: %s)",
    (showMachines) => {
      render(
        <TooltipProvider>
          <DevicesStep
            hostName="bee"
            connectSection={<li>connect setup</li>}
            showMachines={showMachines}
            addMachinePanel={null}
            onAddMachine={() => {}}
            onCloseAddMachine={() => {}}
          />
        </TooltipProvider>,
      );

      expect(screen.getAllByText(new RegExp(CONNECT_HOSTED_NOTICE, "u"))).toHaveLength(1);
      expect(
        screen.getByRole("link", { name: "Privacy policy" }).getAttribute("href"),
      ).toBe(CONNECT_PRIVACY_URL);
    },
  );

  it("stays off the redesigned devices step when Connect contributes nothing", () => {
    render(
      <TooltipProvider>
        <DevicesStep
          hostName="bee"
          connectSection={null}
          showMachines
          addMachinePanel={null}
          onAddMachine={() => {}}
          onCloseAddMachine={() => {}}
        />
      </TooltipProvider>,
    );

    expect(screen.queryByText(new RegExp(CONNECT_HOSTED_NOTICE, "u"))).toBeNull();
  });
});
