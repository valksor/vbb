// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrivacySettingsSection } from "./SettingsView";

afterEach(cleanup);

function renderSection(telemetryAvailable: boolean) {
  render(
    <PrivacySettingsSection
      disabled={false}
      enabled={false}
      onEnabledChange={vi.fn()}
      onStreamerModeChange={vi.fn()}
      onTelemetryEnabledChange={vi.fn()}
      streamerMode={false}
      telemetryAvailable={telemetryAvailable}
      telemetryEnabled
    />,
  );
}

describe("PrivacySettingsSection telemetry toggle", () => {
  it("shows the toggle when the server can send telemetry", () => {
    renderSection(true);

    expect(
      screen.getByRole("switch", { name: "Share anonymous usage data" }),
    ).toBeTruthy();
    expect(screen.getByText(/to help improve vbb\./u)).toBeTruthy();
  });

  it("hides the toggle, and only the toggle, when telemetry is unavailable", () => {
    renderSection(false);

    expect(
      screen.queryByRole("switch", { name: "Share anonymous usage data" }),
    ).toBeNull();
    expect(screen.queryByText(/anonymous usage data/u)).toBeNull();
    expect(screen.getByText("Privacy & diagnostics")).toBeTruthy();
    expect(screen.getAllByRole("switch").length).toBe(2);
  });
});
