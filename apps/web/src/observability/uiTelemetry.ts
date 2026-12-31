import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";
import * as Exit from "effect/Exit";

import { resolveThreadRouteTarget } from "../threadRoutes";
import { performanceTimeToEpochNanos, recordClientSpan } from "./clientTracer";

const MAX_ROUTE_LENGTH = 96;
const MAX_ERROR_SUMMARY_LENGTH = 160;
const ACTION_RATE_LIMIT = 60;
const ACTION_RATE_WINDOW_MS = 10_000;
const INP_RATE_LIMIT = 20;
const LONG_TASK_RATE_LIMIT = 30;
const ERROR_RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;
const ERROR_DEDUPE_WINDOW_MS = 5_000;
const ERROR_DEDUPE_MAX = 128;
const INP_INTERACTION_MAX = 128;
const NAV_ANCESTOR_MAX_DEPTH = 24;

const STATIC_ROUTE_SEGMENTS = new Set([
  "about",
  "access",
  "agents",
  "appearance",
  "approve-agent",
  "archived",
  "beta",
  "bot",
  "browser",
  "chat",
  "communication",
  "connect",
  "connect-agent",
  "connections",
  "devices",
  "diagnostics",
  "diffs",
  "draft",
  "general",
  "guest",
  "integrations",
  "issues",
  "keybindings",
  "labs",
  "linked",
  "maintenance",
  "meituan",
  "new",
  "open-source-licenses",
  "pair",
  "projects",
  "providers",
  "pull-requests",
  "requirements",
  "scheduled-tasks",
  "secrets",
  "settings",
  "skills",
  "snap-shot",
  "source-control",
  "storage",
  "tags",
  "tasks",
  "threads",
  "tools",
  "usage",
  "voice",
  "welcome",
  "workflows",
  "worktrees",
]);

const INTERACTIVE_SELECTOR =
  'button, a, [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [data-ui-action]';

const ACTION_TOKEN_ATTRIBUTES = [
  "data-ui-action",
  "data-testid",
  "data-command-id",
  "data-sidebar",
  "data-slot",
] as const;

const TEXT_INPUT_TYPES = new Set([
  "",
  "date",
  "datetime-local",
  "email",
  "file",
  "month",
  "number",
  "password",
  "search",
  "tel",
  "text",
  "time",
  "url",
  "week",
]);

const DISCRETE_INTERACTION_EVENTS = new Set([
  "click",
  "keydown",
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "touchstart",
  "touchend",
  "input",
  "submit",
]);

const SECRET_PREFIX_PATTERN = /(?:^|[^A-Za-z0-9])(?:sk-|ghp_|gho_|github_pat_|bearer|eyj)/i;

interface MatchSnapshot {
  readonly routeId?: string | undefined;
  readonly params: Readonly<Record<string, string | undefined>>;
}

interface SessionDescriptor {
  readonly key: string | null;
  readonly kind: "server" | "draft" | "linked" | null;
  readonly environmentId: string | null;
}

interface RateLimiter {
  allow(timestamp: number): boolean;
  reset(): void;
}

function createRateLimiter(limit: number, windowMs: number): RateLimiter {
  let timestamps: number[] = [];
  return {
    allow(timestamp: number) {
      timestamps = timestamps.filter((entry) => timestamp - entry < windowMs);
      if (timestamps.length >= limit) return false;
      timestamps.push(timestamp);
      return true;
    },
    reset() {
      timestamps = [];
    },
  };
}

function defaultNowMs(): number {
  try {
    if (typeof performance !== "undefined") {
      const value = performance.now();
      if (Number.isFinite(value)) return value;
    }
  } catch {}
  try {
    return Date.now();
  } catch {
    return 0;
  }
}

function defaultEpochNanos(perfMs: number): bigint {
  return performanceTimeToEpochNanos(perfMs);
}

let moduleNowMs: () => number = defaultNowMs;
let moduleEpochNanos: (perfMs: number) => bigint = defaultEpochNanos;
let currentRouteTemplate = "unknown";
let currentSession: SessionDescriptor = { key: null, kind: null, environmentId: null };
const actionLimiter = createRateLimiter(ACTION_RATE_LIMIT, ACTION_RATE_WINDOW_MS);

function stripQueryAndHash(value: string): string {
  const queryIndex = value.indexOf("?");
  const hashIndex = value.indexOf("#");
  let end = value.length;
  if (queryIndex >= 0) end = Math.min(end, queryIndex);
  if (hashIndex >= 0) end = Math.min(end, hashIndex);
  return value.slice(0, end);
}

function clampRoute(route: string): string {
  const normalized = route.length === 0 ? "/" : route;
  return normalized.length > MAX_ROUTE_LENGTH ? normalized.slice(0, MAX_ROUTE_LENGTH) : normalized;
}

function sanitizeRouteId(routeId: string): string {
  const cleaned = stripQueryAndHash(routeId.trim()).replace(/\\/g, "/");
  if (cleaned.length === 0) return "";
  const withLeading = cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
  const segments = withLeading.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return "/";
  const safeSegments = segments.map((segment) => {
    if (/^\$[A-Za-z0-9_]+$/.test(segment)) return segment;
    if (/^_[A-Za-z0-9_-]+$/.test(segment)) return segment;
    if (STATIC_ROUTE_SEGMENTS.has(segment)) return segment;
    if (SECRET_PREFIX_PATTERN.test(segment)) return ":id";
    if (/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(segment)) return segment;
    return ":id";
  });
  return clampRoute(`/${safeSegments.join("/")}`);
}

function sanitizePathname(pathname: string): string {
  const cleaned = stripQueryAndHash(pathname.trim()).replace(/\\/g, "/");
  if (cleaned.length === 0) return "unknown";
  const withLeading = cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
  const segments = withLeading.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return "/";
  const safeSegments = segments.map((segment) =>
    STATIC_ROUTE_SEGMENTS.has(segment) ? segment : ":id",
  );
  return clampRoute(`/${safeSegments.join("/")}`);
}

/** Reduces a router route id or pathname to a low-cardinality route template with no values. */
export function sanitizeRouteTemplate(input: {
  readonly routeId?: string | undefined;
  readonly pathname?: string | undefined;
}): string {
  try {
    const routeId = typeof input.routeId === "string" ? input.routeId.trim() : "";
    if (routeId.length > 0) {
      const sanitized = sanitizeRouteId(routeId);
      if (sanitized.length > 0) return sanitized;
    }
    const pathname = typeof input.pathname === "string" ? input.pathname.trim() : "";
    if (pathname.length > 0) return sanitizePathname(pathname);
    return "unknown";
  } catch {
    return "unknown";
  }
}

/** Validates a low-cardinality telemetry token, rejecting credentials, paths and user text. */
export function sanitizeTelemetryToken(
  raw: string | null | undefined,
  maxLength = 64,
): string | null {
  try {
    if (typeof raw !== "string") return null;
    if (raw.length === 0 || raw.length > 256) return null;
    if (/[\s/\\?#=@&]/.test(raw)) return null;
    if (/(?:^|[^A-Za-z0-9])(?:sk-|ghp_|gho_|github_pat_|bearer|eyj)/i.test(raw)) return null;
    const limit = Number.isFinite(maxLength)
      ? Math.max(1, Math.min(64, Math.floor(maxLength)))
      : 64;
    const normalized = raw
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "id")
      .replace(/[0-9a-f]{8,}/gi, "id")
      .replace(/\d{4,}/g, "id");
    if (normalized.length === 0) return null;
    const sliced = normalized.slice(0, limit);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(sliced)) return null;
    return sliced;
  } catch {
    return null;
  }
}

interface DomElementLike {
  readonly tagName?: unknown;
  readonly parentElement?: unknown;
  readonly getAttribute?: (name: string) => string | null;
  readonly matches?: (selector: string) => boolean;
  readonly closest?: (selector: string) => unknown;
}

function asDomElement(value: unknown, depth = 0): DomElementLike | null {
  if (depth > 4 || typeof value !== "object" || value === null) return null;
  const candidate = value as {
    readonly tagName?: unknown;
    readonly parentElement?: unknown;
  };
  if (typeof candidate.tagName === "string") return value as DomElementLike;
  // Click targets can be Text nodes (e.g. the label inside a button); fall back to their parent.
  if (candidate.parentElement !== null && candidate.parentElement !== undefined) {
    return asDomElement(candidate.parentElement, depth + 1);
  }
  return null;
}

function readAttribute(element: DomElementLike, name: string): string | null {
  try {
    return typeof element.getAttribute === "function" ? element.getAttribute(name) : null;
  } catch {
    return null;
  }
}

function tagNameOf(element: DomElementLike): string {
  try {
    return typeof element.tagName === "string" ? element.tagName.toLowerCase() : "";
  } catch {
    return "";
  }
}

function matchesSelector(element: DomElementLike, selector: string): boolean {
  try {
    if (typeof element.matches === "function") return element.matches(selector);
    if (typeof element.closest === "function") return element.closest(selector) === element;
  } catch {}
  return false;
}

function parentElementOf(element: DomElementLike): DomElementLike | null {
  try {
    return asDomElement(element.parentElement);
  } catch {
    return null;
  }
}

function isTextInputElement(element: DomElementLike): boolean {
  const tag = tagNameOf(element);
  if (tag === "textarea") return true;
  if (tag === "input") {
    const type = (readAttribute(element, "type") ?? "text").trim().toLowerCase();
    return TEXT_INPUT_TYPES.has(type);
  }
  const contentEditable = readAttribute(element, "contenteditable");
  if (contentEditable !== null && contentEditable.trim().toLowerCase() !== "false") {
    return true;
  }
  return false;
}

function findLandmark(start: DomElementLike): string {
  let cursor: DomElementLike | null = start;
  let fallback: string | null = null;
  for (let depth = 0; cursor !== null && depth <= NAV_ANCESTOR_MAX_DEPTH; depth += 1) {
    // The command palette is the highest-priority landmark: keep walking ancestors so a palette
    // dialog's outer marker always wins over its inner dialog/listbox roles.
    if (matchesSelector(cursor, "[data-command-palette]")) return "command_palette";
    const tag = tagNameOf(cursor);
    const role = (readAttribute(cursor, "role") ?? "").trim().toLowerCase();
    if (matchesSelector(cursor, '[data-slot="sidebar"]') || tag === "aside") {
      if (
        fallback === null ||
        fallback === "menu" ||
        fallback === "nav" ||
        fallback === "header" ||
        fallback === "main"
      ) {
        fallback = "sidebar";
      }
    } else if (role === "dialog" || role === "alertdialog") {
      if (
        fallback === null ||
        fallback === "menu" ||
        fallback === "header" ||
        fallback === "nav" ||
        fallback === "main"
      ) {
        fallback = "dialog";
      }
    } else if (role === "menu" || role === "listbox") {
      if (fallback === null) fallback = "menu";
    } else if (tag === "header") {
      if (fallback === null) fallback = "header";
    } else if (tag === "nav") {
      if (fallback === null) fallback = "nav";
    } else if (tag === "main") {
      if (fallback === null) fallback = "main";
    }
    cursor = parentElementOf(cursor);
  }
  return fallback ?? "page";
}

function readActionToken(element: DomElementLike): string | null {
  for (const attribute of ACTION_TOKEN_ATTRIBUTES) {
    const value = readAttribute(element, attribute);
    if (value === null) continue;
    const token = sanitizeTelemetryToken(value, 48);
    if (token !== null) return token;
  }
  const role = readAttribute(element, "role");
  if (role !== null) {
    const token = sanitizeTelemetryToken(role.trim().toLowerCase(), 32);
    if (token !== null) return token;
  }
  const tag = tagNameOf(element);
  if (tag.length > 0) return sanitizeTelemetryToken(tag, 32);
  return null;
}

function resolveActionCategory(input: {
  readonly landmark: string;
  readonly role: string;
  readonly tag: string;
}): string {
  if (input.landmark === "command_palette") return "command_palette";
  // `role="option"` inside a sidebar listbox is a navigation/control entry, not a menu item.
  if (input.landmark === "menu" || input.role.startsWith("menuitem")) {
    return "menu";
  }
  if (input.tag === "a" || input.landmark === "nav") return "navigation";
  return "control";
}

/**
 * Reads only whitelisted structural attributes from an interactive control. Never reads text,
 * labels, values, links or media attributes, which can carry thread titles, paths or user input.
 */
export function extractSanitizedActionTarget(
  target: EventTarget | null,
): { readonly actionId: string; readonly category: string; readonly landmark: string } | null {
  try {
    const start = asDomElement(target);
    if (start === null) return null;
    let cursor: DomElementLike | null = start;
    for (let depth = 0; cursor !== null && depth <= NAV_ANCESTOR_MAX_DEPTH; depth += 1) {
      if (isTextInputElement(cursor)) return null;
      cursor = parentElementOf(cursor);
    }
    let interactive: DomElementLike | null = null;
    cursor = start;
    for (let depth = 0; cursor !== null && depth <= NAV_ANCESTOR_MAX_DEPTH; depth += 1) {
      if (matchesSelector(cursor, INTERACTIVE_SELECTOR)) {
        interactive = cursor;
        break;
      }
      cursor = parentElementOf(cursor);
    }
    if (interactive === null) return null;
    const landmark = findLandmark(interactive);
    const token = readActionToken(interactive);
    if (token === null) return null;
    const role = (readAttribute(interactive, "role") ?? "").trim().toLowerCase();
    const category = resolveActionCategory({ landmark, role, tag: tagNameOf(interactive) });
    return { actionId: `${landmark}.${token}`, category, landmark };
  } catch {
    return null;
  }
}

function sanitizeErrorName(raw: string | null, fallback: string): string {
  if (raw === null) return fallback;
  const trimmed = raw.trim();
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,31}$/.test(trimmed)) return fallback;
  if (SECRET_PREFIX_PATTERN.test(trimmed)) return fallback;
  return trimmed;
}

function readErrorName(error: unknown): string | null {
  try {
    if (typeof error === "object" && error !== null && "name" in error) {
      const value = (error as { readonly name?: unknown }).name;
      return typeof value === "string" ? value : null;
    }
  } catch {}
  return null;
}

function readErrorMessage(error: unknown, message: string | undefined, fallback: string): string {
  try {
    if (typeof message === "string" && message.length > 0) return message;
    if (typeof error === "string" && error.length > 0) return error;
    if (typeof error === "object" && error !== null && "message" in error) {
      const value = (error as { readonly message?: unknown }).message;
      if (typeof value === "string" && value.length > 0) return value;
    }
    if (error !== undefined && error !== null) {
      const text = String(error);
      if (text.length > 0 && text !== "[object Object]") return text;
    }
  } catch {}
  return fallback;
}

function sanitizeErrorMessage(message: string, fallback: string): string {
  try {
    const firstLine = (message.split(/\r?\n/)[0] ?? "").trim();
    let text = firstLine
      .replace(/\b(?:https?|wss?|file):\/\/[^\s"'<>]+/gi, "<url>")
      .replace(
        /\b(?:wsTicket|dpop|access_token|refresh_token|id_token|authorization|password|secret|api_?key|token|code|key)\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi,
        "<redacted>",
      )
      .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, "<redacted>")
      .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "<redacted>")
      .replace(/\b(?:sk-|ghp_|gho_|github_pat_|xox[a-z]-)[A-Za-z0-9_-]+/gi, "<redacted>")
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>")
      .replace(/(?:\/(?:Users|home|tmp|var|private)|[A-Za-z]:\\)[^\s"'`<>)\]]*/g, "<path>")
      .replace(/\s+/g, " ")
      .trim();
    if (text.length > MAX_ERROR_SUMMARY_LENGTH) {
      text = text.slice(0, MAX_ERROR_SUMMARY_LENGTH);
    }
    return text.length > 0 ? text : fallback;
  } catch {
    return fallback;
  }
}

function sanitizeScriptBasename(filename: string | undefined): string | null {
  if (typeof filename !== "string") return null;
  const cleaned = stripQueryAndHash(filename.trim()).replace(/\\/g, "/");
  const base = cleaned.slice(cleaned.lastIndexOf("/") + 1);
  if (base.length === 0 || base.length > 64) return null;
  if (SECRET_PREFIX_PATTERN.test(base)) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(base)) return null;
  return base;
}

function buildErrorSource(
  filename: string | undefined,
  lineno: number | undefined,
  colno: number | undefined,
): string | undefined {
  const base = sanitizeScriptBasename(filename);
  if (base === null) return undefined;
  const line =
    typeof lineno === "number" && Number.isFinite(lineno) && lineno >= 0
      ? Math.trunc(lineno)
      : null;
  const column =
    typeof colno === "number" && Number.isFinite(colno) && colno >= 0 ? Math.trunc(colno) : null;
  if (line !== null && column !== null) return `${base}:${line}:${column}`;
  if (line !== null) return `${base}:${line}`;
  return base;
}

/** Strips URLs, credentials, emails and absolute paths from an uncaught error summary. */
export function sanitizeErrorSummary(input: {
  readonly kind: "error" | "unhandledrejection";
  readonly error?: unknown;
  readonly message?: string | undefined;
  readonly filename?: string | undefined;
  readonly lineno?: number | undefined;
  readonly colno?: number | undefined;
}): { readonly errorName: string; readonly summary: string; readonly source?: string | undefined } {
  const fallbackName = input.kind === "unhandledrejection" ? "UnhandledRejection" : "Error";
  try {
    const errorName = sanitizeErrorName(readErrorName(input.error), fallbackName);
    const rawMessage = readErrorMessage(input.error, input.message, errorName);
    const summary = sanitizeErrorMessage(rawMessage, errorName);
    const source = buildErrorSource(input.filename, input.lineno, input.colno);
    return { errorName, summary, ...(source !== undefined ? { source } : {}) };
  } catch {
    return { errorName: fallbackName, summary: fallbackName };
  }
}

function reportUiAction(category: string, actionId: string, landmark: string, route: string): void {
  const timestamp = moduleNowMs();
  const elapsedNs = moduleEpochNanos(timestamp);
  recordClientSpan({
    name: "ui.action",
    startTimeNs: elapsedNs,
    endTimeNs: elapsedNs,
    attributes: {
      "ui.action.id": actionId,
      "ui.action.category": category,
      "ui.action.landmark": landmark,
      "ui.route": route,
    },
  });
}

export interface UiActionInput {
  readonly category: string;
  readonly action: string;
  readonly landmark?: string | undefined;
  readonly route?: string | undefined;
}

export function recordUiAction(input: UiActionInput): void {
  try {
    const category = sanitizeTelemetryToken(input.category, 32);
    const action = sanitizeTelemetryToken(input.action, 48);
    if (category === null || action === null) return;
    const landmark = sanitizeTelemetryToken(input.landmark ?? "page", 32) ?? "page";
    const actionId = sanitizeTelemetryToken(`${landmark}.${action}`, 64);
    if (actionId === null) return;
    const route =
      input.route === undefined
        ? currentRouteTemplate
        : sanitizeRouteTemplate({ pathname: input.route });
    if (!actionLimiter.allow(moduleNowMs())) return;
    reportUiAction(category, actionId, landmark, route);
  } catch {}
}

function normalizeParams(params: unknown): Readonly<Record<string, string | undefined>> {
  const result: Record<string, string | undefined> = {};
  if (typeof params !== "object" || params === null) return result;
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

function readLastMatch(router: AnyRouter): MatchSnapshot | null {
  try {
    const matches = router.state.matches;
    const last = matches.at(-1) as
      | { readonly routeId?: unknown; readonly params?: unknown }
      | undefined;
    if (last === undefined) return null;
    return {
      routeId: typeof last.routeId === "string" ? last.routeId : undefined,
      params: normalizeParams(last.params),
    };
  } catch {
    return null;
  }
}

function readRouterPathname(router: AnyRouter): string | undefined {
  try {
    const pathname = router.state.location.pathname;
    return typeof pathname === "string" ? pathname : undefined;
  } catch {
    return undefined;
  }
}

function readEventPathname(
  location: { readonly pathname?: unknown } | undefined,
): string | undefined {
  return location !== undefined && typeof location.pathname === "string"
    ? location.pathname
    : undefined;
}

function resolveSession(match: MatchSnapshot | null): SessionDescriptor {
  if (match === null) return { key: null, kind: null, environmentId: null };
  const routeId = match.routeId ?? "";
  const params = match.params;
  if (routeId.includes("/linked/") || params.linkedThreadId !== undefined) {
    const linkedEnvironmentId = params.linkedEnvironmentId ?? null;
    const linkedThreadId = params.linkedThreadId ?? null;
    if (linkedThreadId === null) return { key: null, kind: null, environmentId: null };
    return {
      key: `linked:${linkedEnvironmentId ?? ""}:${linkedThreadId}`,
      kind: "linked",
      environmentId: linkedEnvironmentId,
    };
  }
  const target = resolveThreadRouteTarget({
    environmentId: params.environmentId,
    threadId: params.threadId,
    draftId: params.draftId,
  });
  if (target?.kind === "server") {
    return {
      key: scopedThreadKey(target.threadRef),
      kind: "server",
      environmentId: target.threadRef.environmentId,
    };
  }
  if (target?.kind === "draft") {
    return { key: `draft:${target.draftId}`, kind: "draft", environmentId: null };
  }
  return { key: null, kind: null, environmentId: null };
}

function defaultIsPageHidden(): boolean {
  try {
    if (typeof document === "undefined") return false;
    return document.visibilityState === "hidden" || document.hidden === true;
  } catch {
    return false;
  }
}

function readDocument(): Document | null {
  try {
    return typeof document !== "undefined" ? document : null;
  } catch {
    return null;
  }
}

function readWindow(): Window | null {
  try {
    return typeof window !== "undefined" ? window : null;
  } catch {
    return null;
  }
}

function readLocationOrigin(): string | null {
  try {
    if (typeof location !== "undefined" && typeof location.origin === "string") {
      return location.origin;
    }
  } catch {}
  return null;
}

function readLocationHref(): string | undefined {
  try {
    if (typeof location !== "undefined" && typeof location.href === "string") {
      return location.href;
    }
  } catch {}
  return undefined;
}

interface EventTimingEntryLike extends PerformanceEntry {
  readonly interactionId?: number;
  readonly processingStart?: number;
  readonly processingEnd?: number;
  readonly target?: unknown;
}

interface LongTaskAttributionLike {
  readonly name?: string;
  readonly containerType?: string;
  readonly containerSrc?: string;
}

interface LongTaskEntryLike extends PerformanceEntry {
  readonly attribution?: ReadonlyArray<LongTaskAttributionLike>;
}

interface PerformanceObserverEntryListLike {
  getEntries(): ReadonlyArray<PerformanceEntry>;
}

interface PerformanceObserverLike {
  observe(options: Record<string, unknown>): void;
  disconnect?(): void;
}

interface PerformanceObserverConstructorLike {
  new (
    callback: (list: PerformanceObserverEntryListLike, observer: PerformanceObserverLike) => void,
  ): PerformanceObserverLike;
  readonly supportedEntryTypes?: ReadonlyArray<string>;
}

function readPerformanceObserver(): PerformanceObserverConstructorLike | null {
  try {
    if (typeof PerformanceObserver === "undefined") return null;
    return PerformanceObserver as unknown as PerformanceObserverConstructorLike;
  } catch {
    return null;
  }
}

function classifyLongTaskOrigin(name: string): "same-origin" | "cross-origin" | "unknown" {
  try {
    const origin = readLocationOrigin();
    if (origin === null) return "unknown";
    const url = new URL(name, readLocationHref());
    if (url.protocol !== "http:" && url.protocol !== "https:") return "unknown";
    return url.origin === origin ? "same-origin" : "cross-origin";
  } catch {
    return "unknown";
  }
}

function classifyLongTaskAttribution(
  attribution: ReadonlyArray<LongTaskAttributionLike> | undefined,
): "self" | "same-origin" | "cross-origin" | "iframe" | "unknown" {
  if (!Array.isArray(attribution) || attribution.length === 0) return "unknown";
  let sawSelf = false;
  for (const item of attribution) {
    if (typeof item !== "object" || item === null) continue;
    const containerType =
      typeof item.containerType === "string" ? item.containerType.toLowerCase() : "";
    if (containerType === "iframe" || containerType === "frame") return "iframe";
    const name = typeof item.name === "string" ? item.name : "";
    if (name.length > 0 && name !== "self") {
      const classified = classifyLongTaskOrigin(name);
      if (classified !== "unknown") return classified;
      continue;
    }
    sawSelf = true;
  }
  return sawSelf ? "self" : "unknown";
}

export interface UiTelemetryOptions {
  readonly now?: () => number;
  readonly epochNanos?: (perfMs: number) => bigint;
  readonly isPageHidden?: () => boolean;
  readonly requestAnimationFrame?: (callback: () => void) => number;
  readonly cancelAnimationFrame?: (handle: number) => void;
}

/** Starts browser interaction telemetry and returns a disposer that removes every listener. */
export function startUiTelemetry(router: AnyRouter, options: UiTelemetryOptions = {}): () => void {
  const now = options.now ?? defaultNowMs;
  const epochNanos = options.epochNanos ?? defaultEpochNanos;
  const isPageHidden = options.isPageHidden ?? defaultIsPageHidden;
  const raf =
    options.requestAnimationFrame ??
    ((callback: () => void): number => {
      if (typeof requestAnimationFrame === "function") {
        return requestAnimationFrame(() => callback());
      }
      callback();
      return -1;
    });
  const caf =
    options.cancelAnimationFrame ??
    ((handle: number): void => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle);
    });
  const rafSafe = (callback: () => void): number | null => {
    try {
      return raf(callback);
    } catch {
      return null;
    }
  };
  const cafSafe = (handle: number | null): void => {
    if (handle === null) return;
    try {
      caf(handle);
    } catch {}
  };

  let disposed = false;
  let activeNav: {
    readonly startPerfMs: number;
    readonly startEpochNs: bigint;
    readonly fromRoute: string;
    readonly fromSession: SessionDescriptor;
  } | null = null;
  let pendingFirstFrame: {
    cancel(): void;
    finishHidden(): void;
  } | null = null;

  const initialMatch = readLastMatch(router);
  let hasInitialMatch = initialMatch !== null;
  currentRouteTemplate = sanitizeRouteTemplate({
    routeId: initialMatch?.routeId,
    pathname: readRouterPathname(router),
  });
  currentSession = resolveSession(initialMatch);
  moduleNowMs = now;
  moduleEpochNanos = epochNanos;
  actionLimiter.reset();

  const cleanups: Array<() => void> = [];
  const addCleanup = (cleanup: () => void) => {
    cleanups.push(cleanup);
  };

  const cancelPendingFirstFrame = () => {
    const pending = pendingFirstFrame;
    pendingFirstFrame = null;
    try {
      pending?.cancel();
    } catch {}
  };

  const onBeforeLoad = (event: {
    readonly fromLocation?: { readonly pathname?: unknown } | undefined;
  }) => {
    try {
      const perf = now();
      const fromMatch = readLastMatch(router);
      const fromPathname = readEventPathname(event.fromLocation) ?? readRouterPathname(router);
      const fromRoute =
        currentRouteTemplate !== "unknown"
          ? currentRouteTemplate
          : sanitizeRouteTemplate({ routeId: fromMatch?.routeId, pathname: fromPathname });
      const fromSession =
        currentSession.key !== null || currentSession.kind !== null
          ? currentSession
          : resolveSession(fromMatch);
      activeNav = {
        startPerfMs: perf,
        startEpochNs: epochNanos(perf),
        fromRoute,
        fromSession,
      };
    } catch {}
  };

  const scheduleFirstFrame = (
    startPerfMs: number,
    commitPerfMs: number,
    emit: (firstFrameMs: number, pageHidden: boolean, endPerfMs: number) => void,
  ) => {
    let done = false;
    let handle1: number | null = null;
    let handle2: number | null = null;
    const cleanup = () => {
      cafSafe(handle1);
      handle1 = null;
      cafSafe(handle2);
      handle2 = null;
    };
    const task = {
      cancel() {
        if (done) return;
        done = true;
        cleanup();
        if (pendingFirstFrame === task) pendingFirstFrame = null;
      },
      finishHidden() {
        if (done || !isPageHidden()) return;
        done = true;
        cleanup();
        if (pendingFirstFrame === task) pendingFirstFrame = null;
        // A hidden page may never paint; end the span at commit rather than when hidden.
        if (!disposed) emit(0, true, commitPerfMs);
      },
    };
    pendingFirstFrame = task;
    handle1 = rafSafe(() => {
      handle1 = null;
      if (done || disposed) return;
      handle2 = rafSafe(() => {
        handle2 = null;
        if (done || disposed) return;
        done = true;
        cleanup();
        if (pendingFirstFrame === task) pendingFirstFrame = null;
        const endPerfMs = now();
        const firstFrameMs = Math.max(0, endPerfMs - startPerfMs);
        emit(firstFrameMs, false, endPerfMs);
      });
    });
  };

  const onResolved = (event: {
    readonly toLocation?: { readonly pathname?: unknown } | undefined;
  }) => {
    try {
      const perf = now();
      const toMatch = readLastMatch(router);
      const toPathname = readEventPathname(event.toLocation) ?? readRouterPathname(router);
      const toRoute = sanitizeRouteTemplate({
        routeId: toMatch?.routeId,
        pathname: toPathname,
      });
      const toSession = resolveSession(toMatch);
      if (!hasInitialMatch) {
        // Cold start resolves the first real route after mount; that is the baseline, not a switch.
        hasInitialMatch = true;
        activeNav = null;
        currentRouteTemplate = toRoute;
        currentSession = toSession;
        return;
      }
      const nav = activeNav;
      activeNav = null;
      const startPerfMs = nav?.startPerfMs ?? perf;
      const startEpochNs = nav?.startEpochNs ?? epochNanos(startPerfMs);
      const fromRoute = nav?.fromRoute ?? currentRouteTemplate;
      const fromSession = nav?.fromSession ?? currentSession;
      currentRouteTemplate = toRoute;
      currentSession = toSession;
      const commitMs = Math.max(0, perf - startPerfMs);
      const shouldReportRoute = fromRoute !== toRoute;
      const shouldReportThread = toSession.key !== null && toSession.key !== fromSession.key;
      if (!shouldReportRoute && !shouldReportThread) return;
      cancelPendingFirstFrame();
      const crossEnvironment =
        toSession.environmentId !== null &&
        fromSession.environmentId !== null &&
        toSession.environmentId !== fromSession.environmentId;
      const emit = (firstFrameMs: number, pageHidden: boolean, endPerfMs: number) => {
        if (disposed) return;
        const endEpochNs = epochNanos(endPerfMs);
        if (shouldReportRoute) {
          recordClientSpan({
            name: "ui.navigation.route_change",
            startTimeNs: startEpochNs,
            endTimeNs: endEpochNs,
            attributes: {
              "ui.route.from": fromRoute,
              "ui.route.to": toRoute,
              "ui.navigation.commit_ms": commitMs,
              "ui.navigation.first_frame_ms": firstFrameMs,
              "ui.navigation.page_hidden": pageHidden,
            },
          });
        }
        if (shouldReportThread) {
          recordClientSpan({
            name: "ui.navigation.thread_switch",
            startTimeNs: startEpochNs,
            endTimeNs: endEpochNs,
            attributes: {
              "ui.route.from": fromRoute,
              "ui.route.to": toRoute,
              "ui.thread.kind": toSession.kind ?? "server",
              "ui.thread.cross_environment": crossEnvironment,
              "ui.navigation.commit_ms": commitMs,
              "ui.navigation.first_frame_ms": firstFrameMs,
              "ui.navigation.page_hidden": pageHidden,
            },
          });
        }
      };
      if (isPageHidden()) {
        emit(0, true, perf);
        return;
      }
      scheduleFirstFrame(startPerfMs, perf, emit);
    } catch {}
  };

  try {
    const unsubscribeBeforeLoad = router.subscribe("onBeforeLoad", onBeforeLoad);
    if (typeof unsubscribeBeforeLoad === "function") addCleanup(unsubscribeBeforeLoad);
  } catch {}
  try {
    const unsubscribeResolved = router.subscribe("onResolved", onResolved);
    if (typeof unsubscribeResolved === "function") addCleanup(unsubscribeResolved);
  } catch {}

  const doc = readDocument();
  if (doc !== null) {
    const onClick = (event: Event) => {
      try {
        const target = extractSanitizedActionTarget(event.target);
        if (target === null) return;
        if (!actionLimiter.allow(now())) return;
        reportUiAction(target.category, target.actionId, target.landmark, currentRouteTemplate);
      } catch {}
    };
    try {
      doc.addEventListener("click", onClick, { capture: true, passive: true });
      addCleanup(() => {
        try {
          doc.removeEventListener("click", onClick, { capture: true });
        } catch {}
      });
    } catch {}
    const onVisibilityChange = () => {
      try {
        pendingFirstFrame?.finishHidden();
      } catch {}
    };
    try {
      doc.addEventListener("visibilitychange", onVisibilityChange);
      addCleanup(() => {
        try {
          doc.removeEventListener("visibilitychange", onVisibilityChange);
        } catch {}
      });
    } catch {}
  }

  const win = readWindow();
  const errorLimiter = createRateLimiter(ERROR_RATE_LIMIT, RATE_WINDOW_MS);
  const errorDedupe = new Map<string, number>();
  const reportError = (
    kind: "error" | "unhandledrejection",
    sanitized: ReturnType<typeof sanitizeErrorSummary>,
  ) => {
    const timestamp = now();
    const dedupeKey = `${kind}|${sanitized.errorName}|${sanitized.summary}`;
    const last = errorDedupe.get(dedupeKey);
    if (last !== undefined && timestamp - last < ERROR_DEDUPE_WINDOW_MS) return;
    if (!errorLimiter.allow(timestamp)) return;
    errorDedupe.set(dedupeKey, timestamp);
    if (errorDedupe.size > ERROR_DEDUPE_MAX) {
      for (const [key, at] of errorDedupe) {
        if (timestamp - at >= ERROR_DEDUPE_WINDOW_MS) errorDedupe.delete(key);
      }
    }
    const elapsedNs = epochNanos(timestamp);
    const attributes: Record<string, unknown> = {
      "ui.error.kind": kind,
      "ui.error.name": sanitized.errorName,
      "ui.error.summary": sanitized.summary,
      "ui.route": currentRouteTemplate,
    };
    if (sanitized.source !== undefined) {
      attributes["ui.error.source"] = sanitized.source;
    }
    recordClientSpan({
      name: "ui.error",
      startTimeNs: elapsedNs,
      endTimeNs: elapsedNs,
      exit: Exit.fail(sanitized.summary),
      attributes,
    });
  };
  if (win !== null) {
    const onWindowError = (event: ErrorEvent) => {
      try {
        const sanitized = sanitizeErrorSummary({
          kind: "error",
          error: event.error,
          message: typeof event.message === "string" ? event.message : undefined,
          filename: typeof event.filename === "string" ? event.filename : undefined,
          lineno: typeof event.lineno === "number" ? event.lineno : undefined,
          colno: typeof event.colno === "number" ? event.colno : undefined,
        });
        reportError("error", sanitized);
      } catch {}
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      try {
        const sanitized = sanitizeErrorSummary({
          kind: "unhandledrejection",
          error: event.reason,
        });
        reportError("unhandledrejection", sanitized);
      } catch {}
    };
    try {
      win.addEventListener("error", onWindowError);
      addCleanup(() => {
        try {
          win.removeEventListener("error", onWindowError);
        } catch {}
      });
    } catch {}
    try {
      win.addEventListener("unhandledrejection", onUnhandledRejection);
      addCleanup(() => {
        try {
          win.removeEventListener("unhandledrejection", onUnhandledRejection);
        } catch {}
      });
    } catch {}
  }

  const observerCtor = readPerformanceObserver();
  let eventObserver: PerformanceObserverLike | null = null;
  let longTaskObserver: PerformanceObserverLike | null = null;
  const inpLimiter = createRateLimiter(INP_RATE_LIMIT, RATE_WINDOW_MS);
  const longTaskLimiter = createRateLimiter(LONG_TASK_RATE_LIMIT, RATE_WINDOW_MS);
  const inpByInteraction = new Map<number, number>();

  const handleInpEntries = (entries: ReadonlyArray<PerformanceEntry>) => {
    for (const raw of entries) {
      try {
        const entry = raw as EventTimingEntryLike;
        const duration =
          typeof entry.duration === "number" && Number.isFinite(entry.duration)
            ? entry.duration
            : 0;
        if (duration <= 200) continue;
        const eventType = sanitizeTelemetryToken(
          typeof entry.name === "string" ? entry.name.toLowerCase() : "",
          32,
        );
        if (eventType === null) continue;
        const interactionId =
          typeof entry.interactionId === "number" &&
          Number.isFinite(entry.interactionId) &&
          entry.interactionId > 0
            ? entry.interactionId
            : 0;
        if (interactionId === 0 && !DISCRETE_INTERACTION_EVENTS.has(eventType)) continue;
        if (interactionId > 0) {
          const previous = inpByInteraction.get(interactionId);
          if (previous !== undefined && previous >= duration) continue;
          if (inpByInteraction.size >= INP_INTERACTION_MAX) {
            const oldest = inpByInteraction.keys().next().value;
            if (typeof oldest === "number") inpByInteraction.delete(oldest);
          }
          inpByInteraction.set(interactionId, duration);
        }
        if (!inpLimiter.allow(now())) continue;
        const startTime = Number.isFinite(entry.startTime)
          ? entry.startTime
          : Math.max(0, now() - duration);
        const processingStart =
          typeof entry.processingStart === "number" && Number.isFinite(entry.processingStart)
            ? entry.processingStart
            : startTime;
        const processingEnd =
          typeof entry.processingEnd === "number" && Number.isFinite(entry.processingEnd)
            ? entry.processingEnd
            : processingStart;
        const attributes: Record<string, unknown> = {
          "ui.route": currentRouteTemplate,
          "ui.event.type": eventType,
          "ui.inp.duration_ms": duration,
          "ui.inp.input_delay_ms": Math.max(0, processingStart - startTime),
          "ui.inp.processing_ms": Math.max(0, processingEnd - processingStart),
          "ui.inp.presentation_delay_ms": Math.max(0, startTime + duration - processingEnd),
          "ui.inp.interaction_id_present": interactionId > 0,
        };
        const action = extractSanitizedActionTarget(entry.target as EventTarget | null);
        if (action !== null) attributes["ui.action.id"] = action.actionId;
        recordClientSpan({
          name: "ui.performance.inp",
          startTimeNs: epochNanos(startTime),
          endTimeNs: epochNanos(startTime + duration),
          attributes,
        });
      } catch {}
    }
  };

  const handleLongTaskEntries = (entries: ReadonlyArray<PerformanceEntry>) => {
    for (const raw of entries) {
      try {
        const entry = raw as LongTaskEntryLike;
        const duration =
          typeof entry.duration === "number" && Number.isFinite(entry.duration)
            ? entry.duration
            : 0;
        if (duration <= 100) continue;
        if (!longTaskLimiter.allow(now())) continue;
        const startTime = Number.isFinite(entry.startTime)
          ? entry.startTime
          : Math.max(0, now() - duration);
        recordClientSpan({
          name: "ui.performance.long_task",
          startTimeNs: epochNanos(startTime),
          endTimeNs: epochNanos(startTime + duration),
          attributes: {
            "ui.route": currentRouteTemplate,
            "ui.long_task.duration_ms": duration,
            "ui.long_task.attribution": classifyLongTaskAttribution(entry.attribution),
          },
        });
      } catch {}
    }
  };

  const supportedEntryTypes = observerCtor?.supportedEntryTypes;
  if (observerCtor !== null && supportedEntryTypes?.includes("event")) {
    try {
      eventObserver = new observerCtor((list) => {
        try {
          handleInpEntries(list.getEntries());
        } catch {}
      });
      eventObserver.observe({ type: "event", buffered: false, durationThreshold: 200 });
    } catch {
      try {
        eventObserver?.disconnect?.();
      } catch {}
      eventObserver = null;
    }
  }
  if (observerCtor !== null && supportedEntryTypes?.includes("longtask")) {
    try {
      longTaskObserver = new observerCtor((list) => {
        try {
          handleLongTaskEntries(list.getEntries());
        } catch {}
      });
      longTaskObserver.observe({ type: "longtask", buffered: false });
    } catch {
      try {
        longTaskObserver?.disconnect?.();
      } catch {}
      longTaskObserver = null;
    }
  }

  return () => {
    if (disposed) return;
    disposed = true;
    cancelPendingFirstFrame();
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup();
      } catch {}
    }
    try {
      eventObserver?.disconnect?.();
    } catch {}
    try {
      longTaskObserver?.disconnect?.();
    } catch {}
    eventObserver = null;
    longTaskObserver = null;
    if (moduleNowMs === now) moduleNowMs = defaultNowMs;
    if (moduleEpochNanos === epochNanos) moduleEpochNanos = defaultEpochNanos;
    actionLimiter.reset();
  };
}
