import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const GT_PACKAGES = new Set(["gt-i18n", "gt-react", "gt-react-native"]);
const GT_PACKAGE_PATTERN = /["']gt-(?:i18n|react|react-native)["']/;
const GT_DIRECT_TAGS = new Set(["gt", "msg", "tx"]);
const GT_HOOK_SOURCES = new Set(["useGT", "getGT", "GT"]);
const GT_VALUE_HELPERS = new Set(["plural", "ordinal", "select", "num", "number", "date", "time"]);
const GT_BRANCH_HELPERS = new Set(["plural", "ordinal", "select"]);

interface PlaceholderBinding {
  readonly name: string;
  readonly normalizedExpr: string;
  readonly displayExpr: string;
  readonly node: ESTree.Node;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow binding the same GT template placeholder name to different expressions in one message.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    if (!GT_PACKAGE_PATTERN.test(sourceCode.text)) return {};

    const gtImports = new Map<string, string>();
    const gtTags = new Set<string>();

    const normalizeExpression = (node: ESTree.Node): string => {
      const unwrapped = Option.getOrElse(unwrapExpression(node), () => node);
      const tokens = sourceCode.getTokens(unwrapped);
      const parts: string[] = [];
      for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i]!;
        const next = tokens[i + 1];
        if (
          token.type === "Punctuator" &&
          token.value === "," &&
          next?.type === "Punctuator" &&
          (next.value === ")" || next.value === "}" || next.value === "]")
        ) {
          continue;
        }
        parts.push(`${token.type}:${token.value}`);
      }
      return parts.join(" ");
    };

    const displayExpression = (node: ESTree.Node): string => {
      const unwrapped = Option.getOrElse(unwrapExpression(node), () => node);
      return sourceCode.getText(unwrapped).replace(/\s+/g, " ");
    };

    const helperKind = (name: string): string | null => {
      const imported = gtImports.get(name);
      if (imported !== undefined) return imported;
      return null;
    };

    const tagIdentifierName = (tag: ESTree.Expression): string | null => {
      const unwrapped = Option.getOrElse(unwrapExpression(tag), () => tag);
      if (unwrapped.type === "Identifier") return unwrapped.name;
      if (unwrapped.type === "CallExpression") {
        const callee = Option.getOrElse(unwrapExpression(unwrapped.callee), () => unwrapped.callee);
        if (callee.type === "Identifier") return callee.name;
      }
      return null;
    };

    const collectObjectBindings = (
      obj: ESTree.ObjectExpression,
      bindings: PlaceholderBinding[],
    ) => {
      for (const prop of obj.properties) {
        if (prop.type !== "Property" || prop.computed) continue;
        const name = getPropertyName(prop.key);
        if (Option.isNone(name)) continue;
        bindings.push({
          name: name.value,
          normalizedExpr: normalizeExpression(prop.value),
          displayExpr: displayExpression(prop.value),
          node: prop,
        });
      }
    };

    const collectTemplateBindings = (
      quasi: ESTree.TemplateLiteral,
      bindings: PlaceholderBinding[],
    ) => {
      for (const expression of quasi.expressions) {
        collectHoleBindings(expression, bindings);
      }
    };

    const collectHoleBindings = (node: ESTree.Node, bindings: PlaceholderBinding[]) => {
      const unwrapped = Option.getOrElse(unwrapExpression(node), () => node);
      if (unwrapped.type === "ObjectExpression") {
        collectObjectBindings(unwrapped, bindings);
        return;
      }
      if (unwrapped.type === "ConditionalExpression") {
        collectHoleBindings(unwrapped.consequent, bindings);
        collectHoleBindings(unwrapped.alternate, bindings);
        return;
      }
      if (unwrapped.type === "TaggedTemplateExpression") {
        const innerTag = tagIdentifierName(unwrapped.tag);
        if (innerTag !== null && helperKind(innerTag) === "part") {
          collectTemplateBindings(unwrapped.quasi, bindings);
        }
        return;
      }
      if (unwrapped.type === "CallExpression") {
        const callee = Option.getOrElse(unwrapExpression(unwrapped.callee), () => unwrapped.callee);
        if (callee.type !== "Identifier") return;
        const kind = helperKind(callee.name);
        if (kind === null || !GT_VALUE_HELPERS.has(kind)) return;
        const firstArg = unwrapped.arguments[0];
        if (firstArg !== undefined && firstArg.type !== "SpreadElement") {
          const arg0 = Option.getOrElse(unwrapExpression(firstArg), () => firstArg);
          if (arg0.type === "ObjectExpression") {
            collectObjectBindings(arg0, bindings);
          }
        }
        if (GT_BRANCH_HELPERS.has(kind)) {
          const secondArg = unwrapped.arguments[1];
          if (secondArg !== undefined && secondArg.type !== "SpreadElement") {
            const arg1 = Option.getOrElse(unwrapExpression(secondArg), () => secondArg);
            if (arg1.type === "ObjectExpression") {
              for (const prop of arg1.properties) {
                if (prop.type === "Property") {
                  collectHoleBindings(prop.value, bindings);
                }
              }
            }
          }
        }
      }
    };

    return {
      ImportDeclaration(node) {
        if (typeof node.source.value !== "string" || !GT_PACKAGES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") continue;
          const importedName =
            specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : String(specifier.imported.value);
          const localName = specifier.local.name;
          gtImports.set(localName, importedName);
          if (GT_DIRECT_TAGS.has(importedName)) {
            gtTags.add(localName);
          } else if (GT_HOOK_SOURCES.has(importedName)) {
            gtTags.add("gt");
          }
        }
      },
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || node.init === null) return;
        let init: ESTree.Node = Option.getOrElse(unwrapExpression(node.init), () => node.init!);
        if (init.type === "AwaitExpression") {
          const awaited = init.argument;
          init = Option.getOrElse(unwrapExpression(awaited), () => awaited);
        }
        if (init.type !== "CallExpression") return;
        const callee = Option.getOrElse(unwrapExpression(init.callee), () => init.callee);
        if (callee.type !== "Identifier") return;
        const imported = gtImports.get(callee.name);
        if (imported === "useGT" || imported === "getGT") {
          gtTags.add(node.id.name);
        }
      },
      TaggedTemplateExpression(node) {
        const tagName = tagIdentifierName(node.tag);
        if (tagName === null || helperKind(tagName) === "part" || !gtTags.has(tagName)) return;

        const bindings: PlaceholderBinding[] = [];
        collectTemplateBindings(node.quasi, bindings);

        const firstByName = new Map<string, PlaceholderBinding>();
        for (const binding of bindings) {
          const existing = firstByName.get(binding.name);
          if (existing === undefined) {
            firstByName.set(binding.name, binding);
            continue;
          }
          if (existing.normalizedExpr !== binding.normalizedExpr) {
            context.report({
              node: binding.node,
              message: `GT template placeholder "${binding.name}" is bound to different expressions (${existing.displayExpr} vs ${binding.displayExpr}), which throws at runtime when values differ. Give each distinct value its own placeholder name.`,
            });
          }
        }
      },
    };
  },
});
