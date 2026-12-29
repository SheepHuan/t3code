import { RegistryContext } from "@effect/atom-react";
import { DEFAULT_CLIENT_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { environmentSummaries } from "../../state/presentation";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarEnvironmentRailSwitcher } from "./SidebarEnvironmentFilter";
import { SidebarProjectScopeMenu } from "./SidebarProjectScopeMenu";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");
const environments = [
  { environmentId: laptop, label: "Laptop" },
  { environmentId: server, label: "Server" },
];

function createConnectedRegistry(stack: DisposableStack, connectedIds: readonly EnvironmentId[]) {
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(environmentSummaries.connectedEnvironmentIdsAtom, connectedIds),
    ],
  });
  registry.mount(environmentSummaries.connectedEnvironmentIdsAtom);
  stack.defer(() => registry.dispose());
  return registry;
}

function renderScopeMenu(registry: AtomRegistry.AtomRegistry, sidebarWidth = 256) {
  return (
    <RegistryContext value={registry}>
      <SidebarProvider>
        <div data-slot="sidebar-inner" style={{ width: `${sidebarWidth}px`, paddingInline: "8px" }}>
          <SidebarProjectScopeMenu
            scopeGroups={[]}
            scopedProjectGroups={[]}
            projectScopeKeys={[]}
            showProjectEnvironments={false}
            primaryEnvironmentId={laptop}
            environmentMachineById={new Map()}
            keybindings={[]}
            canPinProjectGroup={() => false}
            onToggleProjectGroupPin={() => {}}
            onSetProjectScopeKeys={() => {}}
            onToggleProjectScopeKey={() => {}}
            onOpenProjectSettings={() => {}}
          />
        </div>
      </SidebarProvider>
    </RegistryContext>
  );
}

function renderRailSwitcher(input: {
  readonly environments: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }[];
  readonly connectedIds: readonly EnvironmentId[];
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onChange?: (next: ReadonlySet<EnvironmentId>) => void;
}) {
  return (
    <SidebarProvider>
      <SidebarMenu className="w-auto items-center">
        <SidebarEnvironmentRailSwitcher
          environments={input.environments}
          connectedEnvironmentIds={new Set(input.connectedIds)}
          excludedEnvironmentIds={input.excludedEnvironmentIds}
          machineByEnvironmentId={new Map()}
          primaryEnvironmentId={laptop}
          onChange={input.onChange ?? vi.fn()}
        />
      </SidebarMenu>
    </SidebarProvider>
  );
}

it("auto-hides the rail environment switcher when only a single environment is configured", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });

  await using screen = await render(
    renderRailSwitcher({
      environments: [environments[0]!],
      connectedIds: [laptop],
      excludedEnvironmentIds: new Set(),
    }),
  );
  expect(screen.container.querySelector('[data-shortcut="environments"]')).toBeNull();
});

it("reflects live environment online state, solo actions, and privacy tagging in the rail switcher", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const onChange = vi.fn();

  await using screen = await render(
    renderRailSwitcher({
      environments,
      connectedIds: [laptop, server],
      excludedEnvironmentIds: new Set(),
      onChange,
    }),
  );
  const trigger = screen.getByRole("button", { name: "Environments", exact: true });
  await expect.element(trigger).toBeVisible();
  expect(screen.container.querySelector("[data-environment-status]")).toBeNull();
  expect(trigger.element()).not.toHaveAttribute("aria-describedby");

  await screen.rerender(
    renderRailSwitcher({
      environments,
      connectedIds: [laptop],
      excludedEnvironmentIds: new Set(),
      onChange,
    }),
  );
  await expect.element(trigger).toHaveAccessibleDescription("1/2 online");
  expect(screen.container.querySelector('[data-environment-status="partial"]')).not.toBeNull();

  await trigger.click();
  const popover = page.getByRole("dialog");
  await expect.element(popover.getByText("1/2 online")).toBeVisible();

  const laptopCheckbox = page.getByRole("checkbox", { name: "Laptop" });
  const serverCheckbox = page.getByRole("checkbox", { name: "Server" });
  await expect.element(laptopCheckbox).toHaveAccessibleDescription("This machine Connected");
  await expect.element(serverCheckbox).toHaveAccessibleDescription("Offline");
  expect(
    laptopCheckbox
      .element()
      .closest("[data-environment-connected]")
      ?.getAttribute("data-environment-connected"),
  ).toBe("true");
  expect(
    serverCheckbox
      .element()
      .closest("[data-environment-connected]")
      ?.getAttribute("data-environment-connected"),
  ).toBe("false");
  expect(
    laptopCheckbox.element().closest("label")?.querySelector('[data-privacy="project"]')
      ?.textContent,
  ).toBe("Laptop");

  await screen.rerender(
    renderRailSwitcher({
      environments,
      connectedIds: [],
      excludedEnvironmentIds: new Set(),
      onChange,
    }),
  );
  await expect.element(trigger).toHaveAccessibleDescription("Offline");
  expect(screen.container.querySelector('[data-environment-status="offline"]')).not.toBeNull();
  await expect.element(popover.getByText("0/2 online")).toBeVisible();

  await serverCheckbox.click();
  expect(onChange).toHaveBeenCalledWith(new Set([server]));

  await serverCheckbox.hover();
  const onlyServerButton = page.getByRole("button", { name: "Only Server", exact: true });
  await vi.waitFor(() => {
    expect(getComputedStyle(onlyServerButton.element()).opacity).toBe("1");
  });
  await onlyServerButton.click();
  expect(onChange).toHaveBeenLastCalledWith(new Set([laptop]));

  await screen.rerender(
    renderRailSwitcher({
      environments,
      connectedIds: [laptop, server],
      excludedEnvironmentIds: new Set([server]),
      onChange,
    }),
  );
  const filteredTrigger = screen.getByRole("button", {
    name: "Environments · Laptop",
    exact: true,
  });
  await expect.element(filteredTrigger).toBeVisible();
  await expect
    .element(filteredTrigger)
    .toHaveAccessibleDescription("1/2 environments · all online");
  expect(screen.container.querySelector("[data-filter-active]")).not.toBeNull();
  expect(screen.container.querySelector("[data-environment-status]")).toBeNull();
});

it("tracks sidebar width while the thread filter popup is open", async () => {
  using stack = new DisposableStack();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const registry = createConnectedRegistry(stack, [laptop, server]);

  await using screen = await render(renderScopeMenu(registry, 240));
  const trigger = screen.getByRole("combobox", { name: "Filter threads", exact: true });
  await expect.element(trigger).toBeVisible();

  await trigger.click();
  const readPopupShellWidth = () =>
    Math.round(
      document
        .querySelector<HTMLElement>('[data-slot="combobox-popup"]')
        ?.parentElement?.getBoundingClientRect().width ?? 0,
    );
  await vi.waitFor(() => expect(readPopupShellWidth()).toBe(224));

  await screen.rerender(renderScopeMenu(registry, 300));
  await vi.waitFor(() => expect(readPopupShellWidth()).toBe(284));
});
