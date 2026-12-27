// oxlint-disable-next-line t3code/no-dom-test-environment -- This package has no browser test project; jsdom exercises the walker in-process.
// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  MASKED_VALUE,
  resetSnapshotRefs,
  resolveSnapshotRef,
  snapshotPage,
} from "./snapshotWalker.ts";

beforeEach(() => {
  resetSnapshotRefs();
  document.body.innerHTML = "";
});

describe("snapshotPage", () => {
  it("renders an ariaSnapshot-compatible tree with refs and link URLs", () => {
    document.body.innerHTML = `
      <main>
        <h1>Example</h1>
        <button id="save">Save</button>
        <a href="/docs">Docs</a>
      </main>`;
    const snapshot = snapshotPage();
    expect(snapshot.accessibilityTree).toContain('- heading "Example"');
    expect(snapshot.accessibilityTree).toContain('- button "Save" [ref=e1]');
    expect(snapshot.accessibilityTree).toContain('- link "Docs" [ref=e2]');
    expect(snapshot.accessibilityTree).toContain("- /url: /docs");
    expect(resolveSnapshotRef("e1")).toBe(document.getElementById("save"));
  });

  it("masks password fields and never emits their real value", () => {
    document.body.innerHTML = `
      <label>Password <input id="pw" type="password" value="hunter2"></label>`;
    const snapshot = snapshotPage({ includeVisibleText: true });
    expect(snapshot.accessibilityTree).toContain(MASKED_VALUE);
    expect(snapshot.accessibilityTree).not.toContain("hunter2");
    expect(snapshot.visibleText).not.toContain("hunter2");
  });

  it("walks open shadow roots and resolves their refs", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const shadow = host.attachShadow({ mode: "open" });
    const button = document.createElement("button");
    button.textContent = "Shadow";
    shadow.append(button);

    const snapshot = snapshotPage();
    expect(snapshot.accessibilityTree).toContain('- button "Shadow"');
    expect(resolveSnapshotRef("e1")).toBe(button);
  });

  it("drops hidden subtrees", () => {
    document.body.innerHTML = `
      <button id="visible">Visible</button>
      <button id="hidden" style="display:none">Hidden</button>
      <div aria-hidden="true"><button>Also hidden</button></div>`;
    const snapshot = snapshotPage();
    expect(snapshot.accessibilityTree).toContain("Visible");
    expect(snapshot.accessibilityTree).not.toContain("Hidden");
    expect(snapshot.accessibilityTree).not.toContain("Also hidden");
  });

  it("invalidates refs when a new snapshot replaces the generation", () => {
    document.body.innerHTML = `<button id="first">First</button>`;
    snapshotPage();
    const first = resolveSnapshotRef("e1");
    expect(first).toBe(document.getElementById("first"));

    document.body.innerHTML = `<p>No controls here.</p>`;
    snapshotPage();
    expect(resolveSnapshotRef("e1")).toBeNull();
    expect(resolveSnapshotRef("e404")).toBeNull();
  });

  it("keeps only interactive controls when asked", () => {
    document.body.innerHTML = `
      <p>Long explanation copy.</p>
      <button>Act</button>`;
    const snapshot = snapshotPage({ interactiveOnly: true });
    expect(snapshot.accessibilityTree).toContain('- button "Act"');
    expect(snapshot.accessibilityTree).not.toContain("Long explanation copy.");
  });

  it("quotes values that start with YAML-significant characters", () => {
    document.body.innerHTML = `
      <p>{foo}</p>
      <p>- item</p>
      <p>plain text</p>`;
    const snapshot = snapshotPage();
    expect(snapshot.accessibilityTree).toContain('- paragraph: "{foo}"');
    expect(snapshot.accessibilityTree).toContain('- paragraph: "- item"');
    expect(snapshot.accessibilityTree).toContain("- paragraph: plain text");
  });

  it("preserves live refs across diff snapshots and evicts removed elements", () => {
    document.body.innerHTML = `<button id="drop">Drop</button><button id="keep">Keep</button>`;
    const first = snapshotPage();
    expect(first.accessibilityTree).toContain('- button "Drop" [ref=e1]');
    expect(first.accessibilityTree).toContain('- button "Keep" [ref=e2]');

    document.getElementById("drop")!.remove();
    const added = document.createElement("button");
    added.id = "added";
    added.textContent = "Added";
    document.body.append(added);

    const diff = snapshotPage({ diff: true });
    expect(diff.accessibilityTree).toContain('- button "Keep" [ref=e2]');
    expect(diff.accessibilityTree).toContain('- button "Added" [ref=e3]');
    expect(resolveSnapshotRef("e1")).toBeNull();
    expect(resolveSnapshotRef("e2")).toBe(document.getElementById("keep"));
    expect(resolveSnapshotRef("e3")).toBe(added);
  });

  it("scopes the walk to a CSS subtree root", () => {
    document.body.innerHTML = `
      <button id="outside">Outside</button>
      <section id="region"><h2>Inside</h2><button>Inner</button></section>`;
    const snapshot = snapshotPage({ scope: "subtree", rootLocator: "#region" });
    expect(snapshot.accessibilityTree).toContain('- heading "Inside"');
    expect(snapshot.accessibilityTree).not.toContain("Outside");
  });

  it("omits refs on native select options while keeping the select ref and selected flag", () => {
    document.body.innerHTML = `
      <select aria-label="Forum">
        <option value="a">Alpha</option>
        <option value="b" selected>Beta</option>
      </select>`;
    const snapshot = snapshotPage();
    expect(snapshot.accessibilityTree).toContain('- combobox "Forum" [ref=e1]: Beta');
    expect(snapshot.accessibilityTree).toContain('- option "Alpha"');
    expect(snapshot.accessibilityTree).toContain('- option "Beta" [selected]');
    expect(snapshot.accessibilityTree).not.toMatch(/option "Alpha"[^\n]*\[ref=/);
    expect(snapshot.accessibilityTree).not.toMatch(/option "Beta"[^\n]*\[ref=/);
  });
});
