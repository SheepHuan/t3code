import { Editor } from "@tiptap/core";
import { TaskList } from "@tiptap/extension-task-list";
import { TextSelection } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDocJson,
  buildTiptapContent,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  ComposerTaskItemExtension,
  serializeEditorDoc,
  splitOrLiftListItem,
} from "./composer-rich-text-doc";

// ProseMirror's DOM observer can flush on a timer after a test ends, which
// throws once its DOM is gone, so every editor is acquired with `using`.
function makeEditor(value: string): Editor & Disposable {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({
        bulletList: false,
        orderedList: false,
        listItem: false,
        codeBlock: false,
        blockquote: false,
        heading: false,
        horizontalRule: false,
        trailingNode: false,
        listKeymap: false,
      }),
      ...ComposerListExtensions,
      TaskList,
      ComposerTaskItemExtension,
      ComposerCodeBlockExtension,
      ...ComposerBlockExtensions,
    ],
    content: buildDocJson(value, (name) => ({ label: name, description: null })),
  });
  return Object.assign(editor, { [Symbol.dispose]: () => editor.destroy() });
}

function placeCaret(editor: Editor, text: string, offset = 0) {
  let caret = -1;
  editor.state.doc.descendants((node, pos) => {
    if (caret < 0 && node.isText && node.text!.includes(text)) {
      caret = pos + node.text!.indexOf(text) + offset;
    }
  });
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, caret)));
}

function storedDraft(editor: Editor) {
  const stored = serializeEditorDoc(editor.state.doc).value;
  using reloaded = makeEditor(stored);
  expect(reloaded.state.doc.toString()).toBe(editor.state.doc.toString());
  return stored;
}

describe("Backspace at the start of a line", () => {
  it.each([["p\n```ts\nl1\n```", "p\nl1"]])(
    "removes the fence of %j rather than joining its code up",
    (value, expected) => {
      using editor = makeEditor(value);
      placeCaret(editor, "l1");
      editor.commands.keyboardShortcut("Backspace");
      expect(storedDraft(editor)).toBe(expected);
    },
  );

  // Markdown only lets a numbered list that starts at 1 interrupt a line of text.
  it.each([
    ["1. a\n2. b\n3. c", "b", "1. a\n\nb\n\n3. c"],
    ["1. a\n2. b\n3. c", "a", "a\n\n2. b\n3. c"],
  ])(
    "sends the numbered items left under a line lifted out of %j as a list",
    (value, line, expected) => {
      using editor = makeEditor(value);
      placeCaret(editor, line);
      editor.commands.keyboardShortcut("Backspace");
      expect(storedDraft(editor)).toBe(expected);
    },
  );
});

describe("blocks that a list item or quote cannot hold", () => {
  it("puts lines pasted at the end of an item after the list", () => {
    using editor = makeEditor("- a");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    const lines = buildTiptapContent("one\ntwo", (name) => ({ label: name, description: null }));
    editor.commands.insertContent(lines);
    expect(storedDraft(editor)).toBe("- a\n\none\ntwo");
  });
});

describe("editing a pasted diff", () => {
  it("keeps a line inside the hunk literal and turns one after it into a list", () => {
    using editor = makeEditor("@@ -1,2 +1,2 @@\n fn\n-before\n+after\nitem\nprose");
    placeCaret(editor, "-before", 1);
    editor.view.dispatch(editor.state.tr.insertText("  "));
    placeCaret(editor, "item");
    editor.view.dispatch(editor.state.tr.insertText("- "));
    expect(storedDraft(editor)).toBe("@@ -1,2 +1,2 @@\n fn\n-  before\n+after\n- item\n\nprose");
  });
});

describe("Enter in a list item", () => {
  it.each([
    [
      "- first\n- [x] middle\n  - child\n- last",
      "- first\n- [ ] \n- [x] middle\n  - child\n- last",
    ],
    ["+ [X]\tab", "+ [ ]\t\n+ [X]\tab"],
  ])("keeps the checked item on the original line for %j", (value, expected) => {
    using editor = makeEditor(value);
    placeCaret(editor, value.includes("middle") ? "middle" : "ab", 0);
    expect(splitOrLiftListItem(editor, () => true)).toBe(true);
    expect(storedDraft(editor)).toBe(expected);
  });

  it.each([
    [
      "8. Plan\n9. Build\n   - Test\n     - Deep",
      "8. Plan\n9. \n10. Build\n    - Test\n      - Deep",
    ],
    [
      "- Root\n\t8. Plan\n\t9. Build\n\t    - Test",
      "- Root\n\t8. Plan\n\t9. \n\t10. Build\n\t     - Test",
    ],
    ["1. Plan\n10. Build\n   - Test", "1. Plan\n2. \n3. Build\n   - Test"],
  ])("keeps nested items under the sibling it renumbers in %j", (value, expected) => {
    using editor = makeEditor(value);
    placeCaret(editor, "Plan", 4);
    expect(splitOrLiftListItem(editor, () => true)).toBe(true);
    expect(storedDraft(editor)).toBe(expected);
  });

  it.each([
    ["9. Build\n   - Test", "9. Bu\n10. ild\n    - Test"],
    ["99. Build\n    - Test\n      - Deep", "99. Bu\n100. ild\n     - Test\n       - Deep"],
  ])("keeps nested items under the item it splits off as 10 in %j", (value, expected) => {
    using editor = makeEditor(value);
    placeCaret(editor, "Build", 2);
    expect(splitOrLiftListItem(editor, () => true)).toBe(true);
    expect(storedDraft(editor)).toBe(expected);
  });

  it.each([
    ["* [x] done", "* [x] done\n* [ ] "],
    ["* [x] parent\n  * [x] ", "* [x] parent\n* "],
    ["* [ ] ", ""],
  ])("continues or leaves the task list from %j", (value, expected) => {
    using editor = makeEditor(value);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    expect(splitOrLiftListItem(editor, () => true)).toBe(true);
    expect(storedDraft(editor)).toBe(expected);
  });
});
